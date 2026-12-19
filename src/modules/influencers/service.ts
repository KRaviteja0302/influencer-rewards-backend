import type { Prisma } from '@prisma/client';
import { isUniqueViolation, prisma } from '../../lib/prisma';
import { campaignDTO, campaignInclude, influencerDTO } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { campaignsByStatus, clicksDaily, influencerTotals, resolveRange } from '../analytics/service';
import { writeAudit, type AuditContext } from '../audit/service';
import { syncCampaignStatuses } from '../campaigns/status';
import { notifyAdmins, notifyUserAsync } from '../notifications/service';
import type { AdminInfluencersQuery, RegisterBody, SocialBody, UpdateInfluencerBody, VerifyBody } from './schema';

const include = { socialAccounts: { orderBy: { createdAt: 'asc' } } } satisfies Prisma.InfluencerInclude;

export async function getInfluencerByUser(userId: string) {
  const inf = await prisma.influencer.findUnique({ where: { userId }, include });
  if (!inf) throw ApiError.notFound('Influencer profile not found. Register as an influencer first.');
  return inf;
}

/** Influencers start at once: no admin approval. An admin can block one later (`verify`). */
export async function register(userId: string, body: RegisterBody, actor: AuditContext) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, influencer: { select: { id: true } } } });
  if (!user) throw ApiError.notFound('User not found');
  if (user.role === 'ADMIN') throw ApiError.forbidden('Admins cannot register as influencers');
  if (user.influencer) throw ApiError.conflict('Influencer profile already exists');

  try {
    const inf = await prisma.$transaction(async (tx) => {
      const created = await tx.influencer.create({
        data: {
          userId,
          displayName: body.displayName,
          bio: body.bio,
          category: body.category,
          verificationStatus: 'VERIFIED',
          verifiedAt: new Date(),
          ...(body.instagramHandle && body.instagramProfileUrl
            ? {
                socialAccounts: {
                  create: {
                    platform: 'INSTAGRAM' as const,
                    handle: body.instagramHandle.toLowerCase(),
                    profileUrl: body.instagramProfileUrl,
                    followersCount: body.followersCount,
                    isPrimary: true,
                  },
                },
              }
            : {}),
        },
        include,
      });
      await tx.user.update({ where: { id: userId }, data: { role: 'INFLUENCER' } });
      return created;
    });
    await writeAudit(actor, { action: 'INFLUENCER_REGISTERED', entityType: 'INFLUENCER', entityId: inf.id, after: { displayName: inf.displayName, handle: body.instagramHandle ?? null } });
    void notifyAdmins('INFLUENCERS_MANAGE', {
      type: 'VERIFICATION',
      title: 'New influencer joined',
      body: `${inf.displayName}${body.instagramHandle ? ` (@${body.instagramHandle})` : ''} registered as an influencer.`,
      data: { influencerId: inf.id },
    });
    return influencerDTO(inf);
  } catch (err) {
    if (isUniqueViolation(err, 'handle') || isUniqueViolation(err, 'platform')) {
      throw ApiError.conflict('This Instagram handle is already registered by another influencer');
    }
    if (isUniqueViolation(err, 'user_id') || isUniqueViolation(err, 'userId')) throw ApiError.conflict('Influencer profile already exists');
    throw err;
  }
}

export async function getMe(userId: string) {
  return influencerDTO(await getInfluencerByUser(userId));
}

export async function updateMe(userId: string, body: UpdateInfluencerBody) {
  const inf = await getInfluencerByUser(userId);
  return influencerDTO(await prisma.influencer.update({ where: { id: inf.id }, data: body, include }));
}

/** Replaces the primary Instagram account. A blocked influencer stays blocked. */
export async function updateSocial(userId: string, body: SocialBody, actor: AuditContext) {
  const inf = await getInfluencerByUser(userId);
  const handle = body.instagramHandle.toLowerCase();
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const primary = inf.socialAccounts.find((s) => s.isPrimary && s.platform === 'INSTAGRAM') ?? inf.socialAccounts[0];
      if (primary) {
        await tx.influencerSocialAccount.update({
          where: { id: primary.id },
          data: { handle, profileUrl: body.instagramProfileUrl, followersCount: body.followersCount ?? null, isPrimary: true },
        });
      } else {
        await tx.influencerSocialAccount.create({
          data: { influencerId: inf.id, platform: 'INSTAGRAM', handle, profileUrl: body.instagramProfileUrl, followersCount: body.followersCount, isPrimary: true },
        });
      }
      return tx.influencer.update({
        where: { id: inf.id },
        data: { updatedAt: new Date() },
        include,
      });
    });
    await writeAudit(actor, {
      action: 'INFLUENCER_SOCIAL_UPDATED',
      entityType: 'INFLUENCER',
      entityId: inf.id,
      before: { handles: inf.socialAccounts.map((s) => s.handle) },
      after: { handle },
    });
    void notifyAdmins('INFLUENCERS_MANAGE', {
      type: 'VERIFICATION',
      title: 'Influencer changed their Instagram account',
      body: `${inf.displayName} updated their Instagram account to @${handle}.`,
      data: { influencerId: inf.id },
    });
    return influencerDTO(updated);
  } catch (err) {
    if (isUniqueViolation(err)) throw ApiError.conflict('This Instagram handle is already registered by another influencer');
    throw err;
  }
}

export async function dashboard(userId: string) {
  const inf = await getInfluencerByUser(userId);
  await syncCampaignStatuses();
  const range = resolveRange(undefined, undefined, 30);
  const [totals, byStatus, recent, daily] = await Promise.all([
    influencerTotals(inf.id),
    campaignsByStatus(inf.id),
    prisma.campaign.findMany({ where: { influencerId: inf.id }, orderBy: { createdAt: 'desc' }, take: 5, include: campaignInclude }),
    clicksDaily({ influencerId: inf.id, ...range }),
  ]);
  return {
    totals,
    campaignsByStatus: byStatus,
    recentCampaigns: recent.map((c) => campaignDTO(c)),
    clicksLast30Days: daily.map(({ date, total, unique }) => ({ date, total, unique })),
  };
}

// ───────────────────────────── Admin ─────────────────────────────

export async function adminList(query: AdminInfluencersQuery) {
  const where: Prisma.InfluencerWhereInput = {
    verificationStatus: query.verificationStatus,
    ...(query.q
      ? {
          OR: [
            { displayName: { contains: query.q, mode: 'insensitive' } },
            { socialAccounts: { some: { handle: { contains: query.q.replace(/^@/, '').toLowerCase() } } } },
            { user: { phone: { contains: query.q } } },
            { user: { email: { contains: query.q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.influencer.findMany({
      where,
      orderBy: { createdAt: query.order },
      ...skipTake(query),
      include: {
        ...include,
        user: { select: { id: true, phone: true, email: true, status: true, createdAt: true, profile: { select: { fullName: true, avatarUrl: true } } } },
        _count: { select: { campaigns: true } },
      },
    }),
    prisma.influencer.count({ where }),
  ]);
  return {
    data: rows.map((r) => ({
      ...influencerDTO(r),
      user: {
        id: r.user.id,
        phone: r.user.phone,
        email: r.user.email,
        status: r.user.status,
        createdAt: r.user.createdAt,
        fullName: r.user.profile?.fullName ?? null,
        avatarUrl: r.user.profile?.avatarUrl ?? null,
      },
      campaignsCount: r._count.campaigns,
    })),
    meta: pageMeta(query, total),
  };
}

/** Block (REJECTED) or allow again (VERIFIED). A blocked influencer cannot create or edit campaigns. */
export async function verify(influencerId: string, body: VerifyBody, actor: AuditContext) {
  const inf = await prisma.influencer.findUnique({ where: { id: influencerId }, include });
  if (!inf) throw ApiError.notFound('Influencer not found');
  const updated = await prisma.influencer.update({
    where: { id: influencerId },
    data:
      body.decision === 'VERIFIED'
        ? { verificationStatus: 'VERIFIED', rejectionReason: null, verifiedAt: new Date(), verifiedById: actor.actorId ?? null }
        : { verificationStatus: 'REJECTED', rejectionReason: body.reason ?? null, verifiedAt: null, verifiedById: actor.actorId ?? null },
    include,
  });
  await writeAudit(actor, {
    action: body.decision === 'VERIFIED' ? 'INFLUENCER_VERIFIED' : 'INFLUENCER_REJECTED',
    entityType: 'INFLUENCER',
    entityId: influencerId,
    before: { verificationStatus: inf.verificationStatus },
    after: { verificationStatus: updated.verificationStatus, reason: body.reason ?? null },
  });
  notifyUserAsync(inf.userId, {
    type: 'VERIFICATION',
    title: body.decision === 'VERIFIED' ? 'Your influencer account is open again' : 'Your influencer account is blocked',
    body:
      body.decision === 'VERIFIED'
        ? 'You can create campaigns again.'
        : `Reason: ${body.reason}. If you think this is a mistake, contact support.`,
    data: { influencerId },
  });
  return influencerDTO(updated);
}
