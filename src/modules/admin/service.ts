import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { isUniqueViolation, prisma } from '../../lib/prisma';
import { deleteQuietly, storedKeyOf } from '../../lib/storage';
import { CONFIG_DESCRIPTIONS, invalidateConfigCache, listConfigs, validateConfigValue } from '../../services/systemConfig';
import { userDTO, userInclude, walletDTO } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, type AuditContext } from '../audit/service';
import { hashPassword, revokeAllSessions } from '../auth/service';
import { notifyUserAsync } from '../notifications/service';
import { CAMPAIGN_PLATFORMS, platformName, platformOf } from '../campaigns/platform';
import { refreshCustomPlatforms } from '../campaigns/fees';
import { recentForUser } from '../transactions/service';
import type { AdminUsersQuery, CreateAdminBody, UpdateAdminBody } from './schema';

// ───────────────────────────── Users ─────────────────────────────

export async function listUsers(query: AdminUsersQuery) {
  const where: Prisma.UserWhereInput = {
    role: query.role,
    status: query.status,
    ...(query.q
      ? {
          OR: [
            { phone: { contains: query.q } },
            { email: { contains: query.q, mode: 'insensitive' } },
            { profile: { fullName: { contains: query.q, mode: 'insensitive' } } },
            { profile: { instagramHandle: { contains: query.q.replace(/^@/, ''), mode: 'insensitive' } } },
          ],
        }
      : {}),
  };
  const sortable = ['createdAt', 'lastLoginAt', 'phone', 'email'];
  const field = query.sort && sortable.includes(query.sort) ? query.sort : 'createdAt';
  const [rows, total] = await Promise.all([
    prisma.user.findMany({ where, include: { ...userInclude, wallet: true }, orderBy: { [field]: query.order }, ...skipTake(query) }),
    prisma.user.count({ where }),
  ]);
  return {
    data: rows.map((u) => ({ ...userDTO(u), lastLoginAt: u.lastLoginAt, deletionRequestedAt: u.deletionRequestedAt, wallet: u.wallet ? walletDTO(u.wallet) : null })),
    meta: pageMeta(query, total),
  };
}

export async function getUser(id: string) {
  const u = await prisma.user.findUnique({ where: { id }, include: { ...userInclude, wallet: true } });
  if (!u) throw ApiError.notFound('User not found');
  const [recentTransactions, submissionsCount, submissionsByStatus, withdrawalsCount, openFraudFlags, clicksCount] = await Promise.all([
    recentForUser(id, 10),
    prisma.activitySubmission.count({ where: { userId: id } }),
    prisma.activitySubmission.groupBy({ by: ['status'], where: { userId: id }, _count: { _all: true } }),
    prisma.withdrawal.count({ where: { userId: id } }),
    prisma.fraudFlag.count({ where: { userId: id, status: 'OPEN' } }),
    prisma.clickEvent.count({ where: { userId: id } }),
  ]);
  const earningsByApp = await earningsByAppForUser(id);
  return {
    ...userDTO(u),
    lastLoginAt: u.lastLoginAt,
    deletionRequestedAt: u.deletionRequestedAt,
    wallet: u.wallet ? walletDTO(u.wallet) : null,
    recentTransactions,
    submissionsCount,
    submissionsByStatus: Object.fromEntries(submissionsByStatus.map((s) => [s.status, s._count._all])),
    withdrawalsCount,
    openFraudFlags,
    clicksCount,
    earningsByApp,
  };
}

/** Money a user got (approved) and is waiting for (pending), per app. */
async function earningsByAppForUser(userId: string) {
  const groups = await prisma.activitySubmission.groupBy({
    by: ['campaignId', 'status'],
    where: { userId, status: { in: ['APPROVED', 'PENDING'] } },
    _sum: { rewardPaise: true },
    _count: { _all: true },
  });
  const campaigns = await prisma.campaign.findMany({
    where: { id: { in: [...new Set(groups.map((g) => g.campaignId))] } },
    select: { id: true, reelUrl: true },
  });
  const platformById = new Map(campaigns.map((c) => [c.id, platformOf(c.reelUrl)]));
  type Row = { platform: string; name: string; earnedPaise: number; pendingPaise: number; approvedCount: number };
  const blank = (p: string): Row => ({ platform: p, name: platformName(p), earnedPaise: 0, pendingPaise: 0, approvedCount: 0 });
  const out = new Map<string, Row>(CAMPAIGN_PLATFORMS.map((p) => [p, blank(p)]));
  for (const g of groups) {
    const p = platformById.get(g.campaignId) ?? 'INSTAGRAM';
    if (!out.has(p)) out.set(p, blank(p));
    const row = out.get(p)!;
    const sum = Number(g._sum.rewardPaise ?? 0n);
    if (g.status === 'APPROVED') {
      row.earnedPaise += sum;
      row.approvedCount += g._count._all;
    } else row.pendingPaise += sum;
  }
  return [...out.values()];
}

async function assertCanManage(targetId: string, actor: Express.AuthUser) {
  if (targetId === actor.id) throw ApiError.forbidden('You cannot perform this action on your own account');
  const target = await prisma.user.findUnique({ where: { id: targetId }, include: { adminUser: true } });
  if (!target) throw ApiError.notFound('User not found');
  if (target.role === 'ADMIN' && !actor.admin?.isSuperAdmin) throw ApiError.forbidden('Only a super admin can manage admin accounts');
  if (target.adminUser?.isSuperAdmin && !actor.admin?.isSuperAdmin) throw ApiError.forbidden('Only a super admin can manage super admins');
  return target;
}

export async function setUserStatus(id: string, status: 'ACTIVE' | 'SUSPENDED', reason: string, actor: Express.AuthUser, ctx: AuditContext) {
  const target = await assertCanManage(id, actor);
  if (target.status === 'DELETED') throw ApiError.conflict('Deleted accounts cannot be changed');
  const u = await prisma.user.update({ where: { id }, data: { status }, include: userInclude });
  if (status === 'SUSPENDED') await revokeAllSessions(id);
  await writeAudit(ctx, { action: status === 'SUSPENDED' ? 'USER_SUSPENDED' : 'USER_REACTIVATED', entityType: 'USER', entityId: id, before: { status: target.status }, after: { status, reason } });
  if (status === 'ACTIVE') {
    notifyUserAsync(id, { type: 'SYSTEM', title: 'Account reactivated', body: 'Your account has been reactivated.' });
  }
  return userDTO(u);
}

/** Work that must be finished first, so nobody loses money or leaves a live campaign without an owner. */
async function assertNothingOpen(userId: string) {
  const [screenshots, withdrawals, topups, campaigns, refunds] = await Promise.all([
    prisma.activitySubmission.count({ where: { userId, status: 'PENDING' } }),
    prisma.withdrawal.count({ where: { userId, status: { in: ['REQUESTED', 'APPROVED', 'PROCESSING'] } } }),
    prisma.walletTopup.count({ where: { userId, status: 'PENDING' } }),
    prisma.campaign.count({ where: { influencer: { userId }, status: { in: ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'PAUSED'] } } }),
    prisma.campaign.count({ where: { influencer: { userId }, status: { in: ['COMPLETED', 'CANCELLED'] }, approvedAt: { not: null }, missingRefundPaise: { gt: 0 }, settledAt: null } }),
  ]);
  const open = [
    screenshots && `${screenshots} screenshot(s) to check`,
    withdrawals && `${withdrawals} withdrawal(s) to pay or reject`,
    topups && `${topups} add-money request(s) to check`,
    campaigns && `${campaigns} campaign(s) to complete or cancel`,
    refunds && `${refunds} ended campaign(s) with a refund still to come (check their screenshots)`,
  ].filter(Boolean);
  if (open.length) throw ApiError.conflict(`Finish these first: ${open.join(', ')}`);
}

/**
 * Privacy deletion: removes personal details, screenshots, photo and notifications.
 * Money records (wallet, withdrawals, add-money) and audit logs are kept for tax, accounts and fraud checks.
 * Keep the Privacy Policy and /delete-account pages in step with this function.
 */
export async function deleteUser(id: string, reason: string, actor: Express.AuthUser, ctx: AuditContext) {
  const target = await assertCanManage(id, actor);
  if (target.status === 'DELETED') throw ApiError.conflict('User already deleted');
  await assertNothingOpen(id);
  const profile = await prisma.userProfile.findUnique({ where: { userId: id }, select: { avatarUrl: true } });
  const evidence = await prisma.evidenceFile.findMany({ where: { submission: { userId: id } }, select: { storageKey: true } });
  const anonPhone = `DEL${crypto.randomBytes(6).toString('hex').toUpperCase()}`; // 15 chars, unique
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id },
      data: {
        phone: anonPhone,
        email: null,
        passwordHash: null,
        fcmToken: null,
        status: 'DELETED',
        deletionRequestedAt: target.deletionRequestedAt ?? new Date(),
      },
    });
    await tx.userProfile.updateMany({
      where: { userId: id },
      data: { fullName: null, avatarUrl: null, dateOfBirth: null, gender: null, city: null, state: null, instagramHandle: null, upiId: null },
    });
    const inf = await tx.influencer.findUnique({ where: { userId: id }, select: { id: true } });
    if (inf) {
      await tx.influencerSocialAccount.deleteMany({ where: { influencerId: inf.id } });
      await tx.influencer.update({ where: { id: inf.id }, data: { displayName: 'Deleted influencer', bio: null, category: null } });
    }
    await tx.evidenceFile.deleteMany({ where: { submission: { userId: id } } });
    await tx.activitySubmission.updateMany({ where: { userId: id }, data: { instagramUsername: null, note: null } });
    await tx.notification.deleteMany({ where: { userId: id } });
    await tx.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.otpCode.deleteMany({ where: { phone: target.phone } });
    await tx.clickEvent.updateMany({ where: { userId: id }, data: { ip: null, userAgent: null } });
    await tx.adminUser.deleteMany({ where: { userId: id } });
    await writeAudit(ctx, { action: 'USER_DELETED', entityType: 'USER', entityId: id, before: { status: target.status, role: target.role }, after: { status: 'DELETED', reason } }, tx);
  });
  const avatarKey = storedKeyOf(profile?.avatarUrl);
  await deleteQuietly([...evidence.map((e) => e.storageKey), ...(avatarKey ? [avatarKey] : [])]);
  return {};
}

// ───────────────────────────── Admins ─────────────────────────────

export async function listAdmins() {
  const rows = await prisma.user.findMany({ where: { role: 'ADMIN' }, include: userInclude, orderBy: { createdAt: 'asc' } });
  return rows.map((u) => ({ ...userDTO(u), lastLoginAt: u.lastLoginAt }));
}

export async function createAdmin(body: CreateAdminBody, actor: Express.AuthUser, ctx: AuditContext) {
  if (body.isSuperAdmin && !actor.admin?.isSuperAdmin) throw ApiError.forbidden('Only a super admin can create super admins');
  const passwordHash = await hashPassword(body.password);
  try {
    const u = await prisma.user.create({
      data: {
        phone: body.phone,
        email: body.email,
        passwordHash,
        role: 'ADMIN',
        profile: { create: { fullName: body.fullName } },
        wallet: { create: {} },
        adminUser: { create: { fullName: body.fullName, isSuperAdmin: body.isSuperAdmin ?? false, permissions: body.permissions } },
      },
      include: userInclude,
    });
    await writeAudit(ctx, { action: 'ADMIN_CREATED', entityType: 'USER', entityId: u.id, after: { email: body.email, permissions: body.permissions, isSuperAdmin: body.isSuperAdmin ?? false } });
    return userDTO(u);
  } catch (err) {
    if (isUniqueViolation(err)) throw ApiError.conflict('A user with this phone or email already exists');
    throw err;
  }
}

export async function updateAdmin(userId: string, body: UpdateAdminBody, actor: Express.AuthUser, ctx: AuditContext) {
  const target = await prisma.user.findUnique({ where: { id: userId }, include: { adminUser: true } });
  if (!target || target.role !== 'ADMIN' || !target.adminUser) throw ApiError.notFound('Admin not found');
  const isSelf = userId === actor.id;
  if (isSelf && (body.status === 'SUSPENDED' || body.isSuperAdmin === false || body.permissions)) {
    throw ApiError.forbidden('You cannot change your own admin permissions or status');
  }
  if ((body.isSuperAdmin !== undefined || target.adminUser.isSuperAdmin) && !actor.admin?.isSuperAdmin) {
    throw ApiError.forbidden('Only a super admin can change super admin accounts');
  }
  if (body.isSuperAdmin === false && target.adminUser.isSuperAdmin) {
    const supers = await prisma.adminUser.count({ where: { isSuperAdmin: true, user: { status: 'ACTIVE' } } });
    if (supers <= 1) throw ApiError.conflict('At least one active super admin must remain');
  }
  const u = await prisma.user.update({
    where: { id: userId },
    data: {
      status: body.status,
      adminUser: { update: { permissions: body.permissions, isSuperAdmin: body.isSuperAdmin } },
    },
    include: userInclude,
  });
  if (body.status === 'SUSPENDED') await revokeAllSessions(userId);
  await writeAudit(ctx, {
    action: 'ADMIN_UPDATED',
    entityType: 'USER',
    entityId: userId,
    before: { permissions: target.adminUser.permissions, isSuperAdmin: target.adminUser.isSuperAdmin, status: target.status },
    after: body,
  });
  return userDTO(u);
}

// ───────────────────────────── Config ─────────────────────────────

export async function getConfigs() {
  return listConfigs();
}

export async function putConfig(key: string, value: unknown, ctx: AuditContext) {
  const parsed = validateConfigValue(key, value);
  const before = await prisma.systemConfig.findUnique({ where: { key } });
  const row = await prisma.systemConfig.upsert({
    where: { key },
    create: { key, value: parsed, description: CONFIG_DESCRIPTIONS[key] ?? null, updatedById: ctx.actorId ?? null },
    update: { value: parsed, updatedById: ctx.actorId ?? null },
  });
  invalidateConfigCache(key);
  if (key === 'campaign.customPlatforms') await refreshCustomPlatforms();
  await writeAudit(ctx, { action: 'CONFIG_UPDATED', entityType: 'SYSTEM_CONFIG', entityId: key, before: before?.value ?? null, after: row.value });
  return { key: row.key, value: row.value, description: row.description, updatedAt: row.updatedAt };
}
