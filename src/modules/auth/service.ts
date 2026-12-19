import bcrypt from 'bcrypt';
import type { Role, User } from '@prisma/client';
import { env, otpDevModeEnabled } from '../../config/env';
import { generateRefreshToken, hashToken, refreshTokenExpiry, signAccessToken } from '../../lib/jwt';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { getSmsProvider } from '../../lib/sms';
import { userDTO, userInclude } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { writeAudit, writeAuditAsync, type AuditContext } from '../audit/service';
import { checkAccountsPerIp } from '../fraud/service';
import { requestDeletion } from '../users/service';
import { evaluateOtp, generateOtp, hashOtp } from './otp';

export interface ClientMeta {
  ip?: string | null;
  userAgent?: string | null;
}

const OTP_WINDOW_MS = 15 * 60 * 1000;
const OTP_MAX_PER_WINDOW = 5;
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
/** A refresh token re-presented within this window after rotation is treated as a benign race. */
const REFRESH_REUSE_GRACE_MS = 30 * 1000;
// Real bcrypt hash of a random secret; keeps login timing uniform when the email does not exist.
let dummyHash: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  dummyHash ??= bcrypt.hash(generateRefreshToken(), env.BCRYPT_ROUNDS);
  return dummyHash;
}

function assertActive(user: Pick<User, 'status'>) {
  if (user.status === 'SUSPENDED') throw ApiError.forbidden('Your account is suspended. Contact support.');
  if (user.status === 'DELETED') throw ApiError.forbidden('This account has been deleted');
}

async function loadUser(id: string) {
  const user = await prisma.user.findUnique({ where: { id }, include: userInclude });
  if (!user) throw ApiError.notFound('User not found');
  return user;
}

export async function issueTokens(user: { id: string; role: Role }, meta: ClientMeta) {
  const accessToken = signAccessToken(user.id, user.role);
  const refreshToken = generateRefreshToken();
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      userAgent: meta.userAgent?.slice(0, 500) ?? null,
      ip: meta.ip?.slice(0, 64) ?? null,
      expiresAt: refreshTokenExpiry(),
    },
  });
  return { accessToken, refreshToken };
}

// ───────────────────────────── OTP ─────────────────────────────

export async function requestOtp(phone: string, purpose: 'LOGIN' | 'DELETE' = 'LOGIN'): Promise<{ expiresInSec: number; devCode?: string }> {
  const existing = await prisma.user.findUnique({ where: { phone }, select: { status: true } });
  if (existing && purpose === 'LOGIN') assertActive(existing);
  const since = new Date(Date.now() - OTP_WINDOW_MS);
  const recent = await prisma.otpCode.findMany({
    where: { phone, createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (recent.length >= OTP_MAX_PER_WINDOW) throw ApiError.rateLimited('Too many OTP requests. Try again in 15 minutes.');
  if (recent[0] && Date.now() - recent[0].createdAt.getTime() < OTP_RESEND_COOLDOWN_MS) {
    throw ApiError.rateLimited('Please wait 30 seconds before requesting another OTP');
  }

  const code = generateOtp();
  const ttl = env.OTP_TTL_SECONDS;
  // Invalidate older unconsumed codes so only the latest one works.
  await prisma.otpCode.updateMany({ where: { phone, consumedAt: null }, data: { consumedAt: new Date() } });
  const record = await prisma.otpCode.create({
    data: { phone, codeHash: hashOtp(phone, code), expiresAt: new Date(Date.now() + ttl * 1000) },
  });

  try {
    await getSmsProvider().sendOtp(phone, code, ttl);
  } catch (err) {
    await prisma.otpCode.delete({ where: { id: record.id } }).catch(() => undefined);
    throw err;
  }
  return otpDevModeEnabled ? { expiresInSec: ttl, devCode: code } : { expiresInSec: ttl };
}

/** Checks the code and uses it up. Throws when it is wrong, old or already used. */
async function consumeOtp(phone: string, code: string): Promise<void> {
  const record = await prisma.otpCode.findFirst({ where: { phone, consumedAt: null }, orderBy: { createdAt: 'desc' } });
  const check = evaluateOtp(record, phone, code);

  if (check === 'NOT_FOUND' || check === 'CONSUMED') throw ApiError.badRequest('OTP not found or already used. Request a new OTP.');
  if (check === 'EXPIRED') throw ApiError.badRequest('OTP expired. Request a new OTP.');
  if (check === 'TOO_MANY_ATTEMPTS') {
    await prisma.otpCode.update({ where: { id: record!.id }, data: { consumedAt: new Date() } });
    throw ApiError.rateLimited('Too many incorrect attempts. Request a new OTP.');
  }

  // Atomically count this attempt (guards against parallel brute force on the same code).
  const counted = await prisma.otpCode.updateMany({
    where: { id: record!.id, consumedAt: null, attempts: { lt: env.OTP_MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (counted.count !== 1) throw ApiError.rateLimited('Too many incorrect attempts. Request a new OTP.');

  if (check === 'INVALID') {
    const remaining = Math.max(0, env.OTP_MAX_ATTEMPTS - (record!.attempts + 1));
    throw ApiError.badRequest('Incorrect OTP', { remainingAttempts: remaining });
  }

  const consumed = await prisma.otpCode.updateMany({ where: { id: record!.id, consumedAt: null }, data: { consumedAt: new Date() } });
  if (consumed.count !== 1) throw ApiError.badRequest('OTP already used. Request a new OTP.');
}

/** Account deletion asked on the website: the code proves the phone number, and no account is created. */
export async function requestDeletionByOtp(phone: string, code: string, reason: string | undefined, meta: ClientMeta) {
  await consumeOtp(phone, code);
  const user = await prisma.user.findUnique({ where: { phone }, select: { id: true, role: true } });
  if (!user) throw ApiError.notFound('There is no account with this phone number');
  return requestDeletion(user.id, reason, { actorId: user.id, actorRole: user.role, ip: meta.ip, userAgent: meta.userAgent });
}

export async function verifyOtp(phone: string, code: string, role: 'USER' | 'INFLUENCER' | undefined, meta: ClientMeta) {
  await consumeOtp(phone, code);

  let user = await prisma.user.findUnique({ where: { phone }, include: userInclude });
  let isNewUser = false;
  if (!user) {
    isNewUser = true;
    try {
      user = await prisma.user.create({
        data: {
          phone,
          role: role ?? 'USER',
          profile: { create: {} },
          wallet: { create: {} },
        },
        include: userInclude,
      });
    } catch (err) {
      // Parallel signup race on the unique phone: load the winner.
      user = await prisma.user.findUnique({ where: { phone }, include: userInclude });
      if (!user) throw err;
      isNewUser = false;
    }
  }
  assertActive(user);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  const tokens = await issueTokens(user, meta);
  void checkAccountsPerIp({ ip: meta.ip, userId: user.id });
  if (isNewUser) {
    writeAuditAsync({ actorId: user.id, actorRole: user.role, ip: meta.ip, userAgent: meta.userAgent }, { action: 'USER_SIGNUP', entityType: 'USER', entityId: user.id, after: { role: user.role } });
  }
  return { ...tokens, user: userDTO(user), isNewUser };
}

// ───────────────────────────── Password login ─────────────────────────────

export async function login(email: string, password: string, meta: ClientMeta) {
  const user = await prisma.user.findUnique({ where: { email }, include: userInclude });
  const hash = user?.passwordHash ?? (await getDummyHash());
  const valid = await bcrypt.compare(password, hash);
  if (!user || !user.passwordHash || !valid) throw ApiError.unauthorized('Invalid email or password');
  assertActive(user);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  const tokens = await issueTokens(user, meta);
  void checkAccountsPerIp({ ip: meta.ip, userId: user.id });
  if (user.role === 'ADMIN') {
    writeAuditAsync({ actorId: user.id, actorRole: user.role, ip: meta.ip, userAgent: meta.userAgent }, { action: 'ADMIN_LOGIN', entityType: 'USER', entityId: user.id });
  }
  return { ...tokens, user: userDTO(user) };
}

// ───────────────────────────── Refresh / logout ─────────────────────────────

export async function refresh(refreshToken: string, meta: ClientMeta) {
  const tokenHash = hashToken(refreshToken);
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash }, include: { user: { select: { id: true, role: true, status: true } } } });
  if (!row) throw ApiError.unauthorized('Invalid refresh token');

  if (row.revokedAt) {
    if (Date.now() - row.revokedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
      // Token reuse after rotation → likely theft. Revoke every session of this user.
      await prisma.refreshToken.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } });
      logger.warn({ userId: row.userId }, 'refresh token reuse detected; all sessions revoked');
      writeAuditAsync({ actorId: row.userId, ip: meta.ip, userAgent: meta.userAgent }, { action: 'REFRESH_TOKEN_REUSE', entityType: 'USER', entityId: row.userId });
    }
    throw ApiError.unauthorized('Refresh token revoked');
  }
  if (row.expiresAt.getTime() <= Date.now()) throw ApiError.unauthorized('Refresh token expired');
  assertActive(row.user);

  const rotated = await prisma.refreshToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (rotated.count !== 1) throw ApiError.unauthorized('Refresh token revoked');
  return issueTokens(row.user, meta);
}

export async function logout(userId: string, refreshToken: string) {
  await prisma.refreshToken.updateMany({
    where: { tokenHash: hashToken(refreshToken), userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function revokeAllSessions(userId: string) {
  await prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

// ───────────────────────────── Account ─────────────────────────────

export async function me(userId: string) {
  return userDTO(await loadUser(userId));
}

export async function changePassword(userId: string, currentPassword: string | undefined, newPassword: string, actor: AuditContext) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, passwordHash: true } });
  if (!user) throw ApiError.notFound('User not found');
  if (user.passwordHash) {
    if (!currentPassword) throw ApiError.validation('currentPassword is required to change your password');
    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) throw ApiError.badRequest('Current password is incorrect');
  }
  const passwordHash = await bcrypt.hash(newPassword, env.BCRYPT_ROUNDS);
  await prisma.user.update({ where: { id: userId }, data: { passwordHash } });
  await writeAudit(actor, { action: user.passwordHash ? 'PASSWORD_CHANGED' : 'PASSWORD_SET', entityType: 'USER', entityId: userId });
}

export async function setFcmToken(userId: string, fcmToken: string) {
  await prisma.$transaction([
    // A device token belongs to one account at a time.
    prisma.user.updateMany({ where: { fcmToken, id: { not: userId } }, data: { fcmToken: null } }),
    prisma.user.update({ where: { id: userId }, data: { fcmToken } }),
  ]);
}

export async function hashPassword(password: string) {
  return bcrypt.hash(password, env.BCRYPT_ROUNDS);
}
