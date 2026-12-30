import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import type { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { prisma, withTx } from '../../lib/prisma';
import { userDTO, userInclude } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, writeAuditAsync, type AuditContext } from '../audit/service';
import { checkAccountsPerIp } from '../fraud/service';
import { notifyAdmins } from '../notifications/service';
import { deviceHash, isWeakPin, lockMinutesAfter, minutesText, triesLeft } from './pin';
import type { AdminPinRequestsQuery } from './schema';
import { issueTokens, revokeAllSessions, type ClientMeta } from './service';

type Role = 'USER' | 'INFLUENCER';

function assertActive(user: { status: string }) {
  if (user.status === 'SUSPENDED') throw ApiError.forbidden('Your account is suspended. Contact support.');
  if (user.status === 'DELETED') throw ApiError.forbidden('This account has been deleted');
}

function assertStrong(pin: string) {
  if (isWeakPin(pin)) throw ApiError.validation('This PIN is too easy to guess. Choose another one.', [{ path: 'pin', message: 'Too easy to guess' }]);
}

function sameDevice(stored: string | null, deviceId: string): boolean {
  if (!stored) return false;
  const a = Buffer.from(stored, 'hex');
  const b = Buffer.from(deviceHash(deviceId), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function actorOf(user: { id: string; role: string }, meta: ClientMeta): AuditContext {
  return { actorId: user.id, actorRole: user.role as AuditContext['actorRole'], ip: meta.ip, userAgent: meta.userAgent };
}

async function signIn(userId: string, meta: ClientMeta, isNewUser = false) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, include: userInclude });
  const tokens = await issueTokens(user, meta);
  void checkAccountsPerIp({ ip: meta.ip, userId: user.id });
  return { status: 'LOGGED_IN' as const, ...tokens, user: userDTO(user), isNewUser };
}

/**
 * Checks a PIN. Every try is counted under a row lock before the (slow) check, so tries sent at
 * the same time cannot get past the lock.
 */
async function checkPin(userId: string, pinHash: string, pin: string): Promise<void> {
  const now = Date.now();
  type Counted = { lockedFor: number } | { failures: number; lockMin: number | null };
  const counted = await withTx(async (tx): Promise<Counted> => {
    const rows = await tx.$queryRaw<{ failures: number; locked_until: Date | null }[]>`
      SELECT pin_failed_attempts AS failures, pin_locked_until AS locked_until FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const row = rows[0];
    if (!row) throw ApiError.notFound('There is no account with this number');
    if (row.locked_until && row.locked_until.getTime() > now) return { lockedFor: row.locked_until.getTime() - now };
    const failures = row.failures + 1;
    const lockMin = lockMinutesAfter(failures);
    await tx.user.update({
      where: { id: userId },
      data: { pinFailedAttempts: failures, ...(lockMin ? { pinLockedUntil: new Date(now + lockMin * 60_000) } : {}) },
    });
    return { failures, lockMin };
  });
  if ('lockedFor' in counted) {
    throw ApiError.rateLimited(`Too many wrong PINs. Try again in ${minutesText(counted.lockedFor)}, or tap Forgot PIN.`);
  }
  if (await bcrypt.compare(pin, pinHash)) {
    await prisma.user.update({ where: { id: userId }, data: { pinFailedAttempts: 0, pinLockedUntil: null } });
    return;
  }
  if (counted.lockMin) {
    throw ApiError.rateLimited(`Too many wrong PINs. Try again in ${minutesText(counted.lockMin * 60_000)}, or tap Forgot PIN.`);
  }
  const left = triesLeft(counted.failures);
  throw ApiError.badRequest(`Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.`, { triesLeft: left });
}

/** Whether the number has an account and a PIN, so the app knows which screen to show. */
export async function pinStatus(phone: string) {
  const user = await prisma.user.findUnique({ where: { phone }, select: { status: true, pinHash: true } });
  if (user) assertActive(user);
  return { hasAccount: !!user, hasPin: !!user?.pinHash };
}

export async function loginWithPin(phone: string, pin: string, deviceId: string, meta: ClientMeta) {
  const user = await prisma.user.findUnique({ where: { phone }, select: { id: true, role: true, status: true, pinHash: true } });
  if (!user) throw ApiError.notFound('There is no account with this number. Create a PIN to sign up.');
  assertActive(user);
  if (user.role === 'ADMIN') throw ApiError.forbidden('Admins sign in on the website');
  if (!user.pinHash) throw ApiError.conflict('This account has no PIN yet. Tap Forgot PIN to set one.');
  await checkPin(user.id, user.pinHash, pin);
  // This phone is now the one the account is used on (for Forgot PIN).
  await prisma.user.update({ where: { id: user.id }, data: { deviceIdHash: deviceHash(deviceId), lastLoginAt: new Date() } });
  return signIn(user.id, meta);
}

/** New number: makes the account with its PIN and signs in. A known number goes the Forgot PIN way. */
export async function setupPin(phone: string, pin: string, deviceId: string, role: Role | undefined, meta: ClientMeta) {
  assertStrong(pin);
  const existing = await prisma.user.findUnique({ where: { phone }, select: { id: true, pinHash: true } });
  if (existing?.pinHash) throw ApiError.conflict('This number already has a PIN. Sign in with it, or tap Forgot PIN.');
  if (existing) return forgotPin(phone, pin, deviceId, meta);

  const pinHash = await bcrypt.hash(pin, env.BCRYPT_ROUNDS);
  let user;
  try {
    user = await prisma.user.create({
      data: {
        phone,
        role: role ?? 'USER',
        pinHash,
        deviceIdHash: deviceHash(deviceId),
        lastLoginAt: new Date(),
        profile: { create: {} },
        wallet: { create: {} },
      },
      select: { id: true, role: true },
    });
  } catch {
    // Two sign-ups for the same number at once: the first one wins.
    throw ApiError.conflict('This number already has an account. Sign in with your PIN.');
  }
  writeAuditAsync(actorOf(user, meta), { action: 'USER_SIGNUP', entityType: 'USER', entityId: user.id, after: { role: user.role, method: 'PIN' } });
  return signIn(user.id, meta, true);
}

/**
 * Forgot PIN. On the phone the account was last used on, the new PIN is set at once.
 * From any other phone an admin must allow it first (they call the number to check).
 */
export async function forgotPin(phone: string, pin: string, deviceId: string, meta: ClientMeta) {
  assertStrong(pin);
  const user = await prisma.user.findUnique({ where: { phone }, select: { id: true, role: true, status: true, deviceIdHash: true } });
  if (!user) throw ApiError.notFound('There is no account with this number. Create a PIN to sign up.');
  assertActive(user);
  if (user.role === 'ADMIN') throw ApiError.forbidden('Admins sign in on the website');

  if (!sameDevice(user.deviceIdHash, deviceId)) {
    const hash = deviceHash(deviceId);
    const pending = await prisma.pinResetRequest.findFirst({ where: { userId: user.id, status: 'PENDING' }, select: { id: true } });
    if (pending) {
      await prisma.pinResetRequest.update({ where: { id: pending.id }, data: { deviceIdHash: hash } });
    } else {
      const req = await prisma.pinResetRequest.create({ data: { userId: user.id, deviceIdHash: hash } });
      writeAuditAsync(actorOf(user, meta), { action: 'PIN_RESET_REQUESTED', entityType: 'USER', entityId: user.id, after: { requestId: req.id } });
      void notifyAdmins('USERS_MANAGE', {
        type: 'SYSTEM',
        title: 'Forgot PIN request',
        body: `${phone} forgot the PIN on a new phone. Call the number to check, then allow it in Forgot PIN requests.`,
        data: { pinRequestId: req.id, userId: user.id },
      });
    }
    return { status: 'SENT_TO_ADMIN' as const };
  }

  const pinHash = await bcrypt.hash(pin, env.BCRYPT_ROUNDS);
  await withTx(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { pinHash, pinFailedAttempts: 0, pinLockedUntil: null, pinChangedAt: new Date(), lastLoginAt: new Date() },
    });
    await tx.pinResetRequest.updateMany({ where: { userId: user.id, status: 'PENDING' }, data: { status: 'REJECTED', handledAt: new Date() } });
    await writeAudit(actorOf(user, meta), { action: 'PIN_RESET', entityType: 'USER', entityId: user.id }, tx);
  });
  // Anyone signed in with the old PIN is signed out.
  await revokeAllSessions(user.id);
  return signIn(user.id, meta);
}

/** Signed in: sets the first PIN (accounts made with OTP) or changes it. */
export async function changePin(userId: string, currentPin: string | undefined, pin: string, deviceId: string, actor: AuditContext) {
  assertStrong(pin);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, pinHash: true } });
  if (!user) throw ApiError.notFound('User not found');
  if (user.pinHash) {
    if (!currentPin) throw ApiError.validation('Enter your current PIN', [{ path: 'currentPin', message: 'Required' }]);
    await checkPin(user.id, user.pinHash, currentPin);
  }
  const pinHash = await bcrypt.hash(pin, env.BCRYPT_ROUNDS);
  await prisma.user.update({
    where: { id: userId },
    data: { pinHash, deviceIdHash: deviceHash(deviceId), ...(user.pinHash ? { pinChangedAt: new Date() } : {}) },
  });
  await writeAudit(actor, { action: user.pinHash ? 'PIN_CHANGED' : 'PIN_SET', entityType: 'USER', entityId: userId });
}

// ───────────────────────────── Admin ─────────────────────────────

const adminInclude = {
  user: { select: { id: true, phone: true, email: true, role: true, status: true, lastLoginAt: true, profile: { select: { fullName: true, avatarUrl: true } } } },
} satisfies Prisma.PinResetRequestInclude;
type AdminRow = Prisma.PinResetRequestGetPayload<{ include: typeof adminInclude }>;

function adminDTO(r: AdminRow) {
  return { id: r.id, status: r.status, createdAt: r.createdAt, handledAt: r.handledAt, user: r.user };
}

export async function adminListPinRequests(query: AdminPinRequestsQuery) {
  const contains = { contains: query.q, mode: 'insensitive' as const };
  const where: Prisma.PinResetRequestWhereInput = {
    status: query.status,
    ...(query.q ? { OR: [{ user: { phone: contains } }, { user: { email: contains } }, { user: { profile: { fullName: contains } } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.pinResetRequest.findMany({ where, include: adminInclude, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.pinResetRequest.count({ where }),
  ]);
  return { data: rows.map(adminDTO), meta: pageMeta(query, total) };
}

/** Allow: the phone that asked becomes the account's phone, so Forgot PIN works there. Reject: nothing changes. */
export async function handlePinRequest(id: string, allow: boolean, actor: AuditContext) {
  const row = await withTx(async (tx) => {
    const req = await tx.pinResetRequest.findUnique({ where: { id }, select: { userId: true, deviceIdHash: true, status: true } });
    if (!req) throw ApiError.notFound('Request not found');
    if (req.status !== 'PENDING') throw ApiError.conflict('This request was already handled');
    if (allow) {
      await tx.user.update({ where: { id: req.userId }, data: { deviceIdHash: req.deviceIdHash, pinFailedAttempts: 0, pinLockedUntil: null } });
    }
    const status = allow ? 'ALLOWED' : 'REJECTED';
    const updated = await tx.pinResetRequest.update({
      where: { id },
      data: { status, handledById: actor.actorId ?? null, handledAt: new Date() },
      include: adminInclude,
    });
    await writeAudit(actor, { action: allow ? 'PIN_RESET_ALLOWED' : 'PIN_RESET_REJECTED', entityType: 'USER', entityId: req.userId, after: { requestId: id, status } }, tx);
    return updated;
  });
  return adminDTO(row);
}
