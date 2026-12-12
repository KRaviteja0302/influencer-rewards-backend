import type { Package, PackageRequest, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { toNum } from '../../utils/response';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins, notifyUserAsync } from '../notifications/service';
import { campaignUsage, liveCampaignsLabel, lockUser } from './limits';
import type { PackageBody, PackageRequestsQuery } from './schema';

const DAY_MS = 24 * 60 * 60 * 1000;

export function packageDTO(p: Package) {
  return {
    id: p.id,
    name: p.name,
    tagline: p.tagline,
    pricePaise: toNum(p.pricePaise),
    durationDays: p.durationDays,
    maxLiveCampaigns: p.maxLiveCampaigns,
    features: p.features,
    badge: p.badge,
    theme: p.theme,
    sortOrder: p.sortOrder,
    isActive: p.isActive,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/** An ACTIVE request whose end date has passed is reported as EXPIRED. */
export function effectiveStatus(r: Pick<PackageRequest, 'status' | 'endsAt'>, now = new Date()) {
  return r.status === 'ACTIVE' && r.endsAt !== null && r.endsAt <= now ? ('EXPIRED' as const) : r.status;
}

export function packageRequestDTO(r: PackageRequest) {
  return {
    id: r.id,
    packageId: r.packageId,
    packageName: r.packageName,
    pricePaise: toNum(r.pricePaise),
    durationDays: r.durationDays,
    maxLiveCampaigns: r.maxLiveCampaigns,
    status: effectiveStatus(r),
    rejectionReason: r.rejectionReason,
    reviewedAt: r.reviewedAt,
    startsAt: r.startsAt,
    endsAt: r.endsAt,
    createdAt: r.createdAt,
  };
}

const adminInclude = {
  user: { select: { id: true, phone: true, email: true, role: true, profile: { select: { fullName: true } } } },
} satisfies Prisma.PackageRequestInclude;

const ORDER: Prisma.PackageOrderByWithRelationInput[] = [{ sortOrder: 'asc' }, { createdAt: 'asc' }];

// ───────────────────────────── App ─────────────────────────────

/** Cards for the app: the campaign limit is always the first line, so it cannot differ from the real limit. */
export async function listActive() {
  const rows = await prisma.package.findMany({ where: { isActive: true }, orderBy: ORDER });
  return rows.map((p) => ({ ...packageDTO(p), features: [liveCampaignsLabel(p.maxLiveCampaigns), ...p.features] }));
}

/** The user's running package, their most recent request (whatever its status) and how many campaigns they may have. */
export async function mine(userId: string) {
  const [active, latest, campaigns] = await Promise.all([
    prisma.packageRequest.findFirst({ where: { userId, status: 'ACTIVE', endsAt: { gt: new Date() } }, orderBy: { startsAt: 'desc' } }),
    prisma.packageRequest.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } }),
    campaignUsage(userId),
  ]);
  return {
    active: active ? packageRequestDTO(active) : null,
    latest: latest ? packageRequestDTO(latest) : null,
    campaigns,
  };
}

/** Records the chosen package as PENDING. Choosing another one replaces a request that is still waiting. */
export async function select(userId: string, packageId: string) {
  const pkg = await prisma.package.findFirst({ where: { id: packageId, isActive: true } });
  if (!pkg) throw ApiError.notFound('This package is no longer available');

  const { request, isNew } = await prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const pending = await tx.packageRequest.findFirst({ where: { userId, status: 'PENDING' } });
    if (pending?.packageId === pkg.id) return { request: pending, isNew: false };
    const running = await tx.packageRequest.findFirst({ where: { userId, packageId, status: 'ACTIVE', endsAt: { gt: new Date() } } });
    if (running) throw ApiError.conflict(`${pkg.name} is already active on your account`);
    if (pending) await tx.packageRequest.update({ where: { id: pending.id }, data: { status: 'CANCELLED' } });
    const request = await tx.packageRequest.create({
      data: { userId, packageId: pkg.id, packageName: pkg.name, pricePaise: pkg.pricePaise, durationDays: pkg.durationDays, maxLiveCampaigns: pkg.maxLiveCampaigns },
    });
    return { request, isNew: true };
  });

  if (isNew) {
    void notifyAdmins('CONFIG_MANAGE', {
      type: 'SYSTEM',
      title: 'New package request',
      body: `A user chose the ${pkg.name} package.`,
      data: { packageRequestId: request.id },
    });
  }
  return packageRequestDTO(request);
}

// ───────────────────────────── Admin: packages ─────────────────────────────

export async function adminList() {
  return (await prisma.package.findMany({ orderBy: ORDER })).map(packageDTO);
}

function toData(body: PackageBody) {
  return { ...body, tagline: body.tagline || null, badge: body.badge || null, pricePaise: BigInt(body.pricePaise) };
}

export async function create(body: PackageBody, actor: AuditContext) {
  const after = packageDTO(await prisma.package.create({ data: toData(body) }));
  await writeAudit(actor, { action: 'PACKAGE_CREATED', entityType: 'PACKAGE', entityId: after.id, before: null, after });
  return after;
}

export async function update(id: string, body: PackageBody, actor: AuditContext) {
  const before = await prisma.package.findUnique({ where: { id } });
  if (!before) throw ApiError.notFound('Package not found');
  const after = packageDTO(await prisma.package.update({ where: { id }, data: toData(body) }));
  await writeAudit(actor, { action: 'PACKAGE_UPDATED', entityType: 'PACKAGE', entityId: id, before: packageDTO(before), after });
  return after;
}

export async function remove(id: string, actor: AuditContext) {
  const before = await prisma.package.findUnique({ where: { id } });
  if (!before) throw ApiError.notFound('Package not found');
  await prisma.package.delete({ where: { id } });
  await writeAudit(actor, { action: 'PACKAGE_DELETED', entityType: 'PACKAGE', entityId: id, before: packageDTO(before), after: null });
  return { deleted: true };
}

// ───────────────────────────── Admin: requests ─────────────────────────────

type AdminRow = Prisma.PackageRequestGetPayload<{ include: typeof adminInclude }>;
const adminRequestDTO = (r: AdminRow) => ({ ...packageRequestDTO(r), user: r.user });

export async function listRequests(query: PackageRequestsQuery) {
  const where: Prisma.PackageRequestWhereInput = {
    status: query.status,
    ...(query.q
      ? { OR: [{ user: { phone: { contains: query.q } } }, { user: { profile: { fullName: { contains: query.q, mode: 'insensitive' } } } }] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.packageRequest.findMany({ where, include: adminInclude, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.packageRequest.count({ where }),
  ]);
  return { data: rows.map(adminRequestDTO), meta: pageMeta(query, total) };
}

type Decision = { approve: true } | { approve: false; reason: string };

async function review(id: string, decision: Decision, actor: AuditContext): Promise<AdminRow> {
  const found = await prisma.packageRequest.findUnique({ where: { id } });
  if (!found) throw ApiError.notFound('Package request not found');
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, found.userId);
    const r = await tx.packageRequest.findUniqueOrThrow({ where: { id } });
    if (r.status !== 'PENDING') throw ApiError.conflict(`This request is already ${r.status.toLowerCase()}`);
    const now = new Date();
    if (decision.approve) {
      // The new package replaces the one that is running.
      await tx.packageRequest.updateMany({ where: { userId: r.userId, status: 'ACTIVE', endsAt: { gt: now } }, data: { status: 'CANCELLED' } });
    }
    const updated = await tx.packageRequest.update({
      where: { id },
      data: {
        ...(decision.approve
          ? { status: 'ACTIVE', startsAt: now, endsAt: new Date(now.getTime() + r.durationDays * DAY_MS) }
          : { status: 'REJECTED', rejectionReason: decision.reason }),
        reviewedById: actor.actorId,
        reviewedAt: now,
      },
      include: adminInclude,
    });
    await writeAudit(
      actor,
      {
        action: decision.approve ? 'PACKAGE_REQUEST_APPROVED' : 'PACKAGE_REQUEST_REJECTED',
        entityType: 'PACKAGE_REQUEST',
        entityId: id,
        before: packageRequestDTO(r),
        after: packageRequestDTO(updated),
      },
      tx,
    );
    return updated;
  });
}

export async function approveRequest(id: string, actor: AuditContext) {
  const r = await review(id, { approve: true }, actor);
  notifyUserAsync(r.userId, {
    type: 'SYSTEM',
    title: 'Package activated',
    body: `Your ${r.packageName} package is active for ${r.durationDays} days: ${liveCampaignsLabel(r.maxLiveCampaigns).toLowerCase()} at one time.`,
    data: { packageRequestId: r.id },
  });
  return adminRequestDTO(r);
}

export async function rejectRequest(id: string, reason: string, actor: AuditContext) {
  const r = await review(id, { approve: false, reason }, actor);
  notifyUserAsync(r.userId, {
    type: 'SYSTEM',
    title: 'Package request not approved',
    body: `${r.packageName}: ${reason}`,
    data: { packageRequestId: r.id },
  });
  return adminRequestDTO(r);
}
