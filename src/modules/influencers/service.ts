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
          verificationStatus: 'PENDING',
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
      title: 'New influencer awaiting verification',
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
  // A rejected creator re-sends their profile by saving it again.
  const resubmit = inf.verificationStatus === 'REJECTED';
  const updated = await prisma.influencer.update({
    where: { id: inf.id },
    data: { ...body, ...(resubmit ? { verificationStatus: 'PENDING' as const, rejectionReason: null, verifiedAt: null, verifiedById: null } : {}) },
    include,
  });
  if (resubmit) {
    void notifyAdmins('INFLUENCERS_MANAGE', {
      type: 'VERIFICATION',
      title: 'Influencer re-submitted for verification',
      body: `${updated.displayName} sent their profile again.`,
      data: { influencerId: updated.id },
    });
  }
  return influencerDTO(updated);
}

/** Replaces the primary Instagram account and re-submits for verification. */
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
        data: { verificationStatus: 'PENDING', rejectionReason: null, verifiedAt: null, verifiedById: null },
        include,
      });
    });
    await writeAudit(actor, {
      action: 'INFLUENCER_SOCIAL_UPDATED',
      entityType: 'INFLUENCER',
      entityId: inf.id,
      before: { verificationStatus: inf.verificationStatus, handles: inf.socialAccounts.map((s) => s.handle) },
      after: { verificationStatus: 'PENDING', handle },
    });
    void notifyAdmins('INFLUENCERS_MANAGE', {
      type: 'VERIFICATION',
      title: 'Influencer re-submitted verification',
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
    title: body.decision === 'VERIFIED' ? 'You are verified!' : 'Verification rejected',
    body:
      body.decision === 'VERIFIED'
        ? 'Your influencer profile is verified. You can now create campaigns.'
        : `Your influencer verification was rejected: ${body.reason}. Update your Instagram details to re-submit.`,
    data: { influencerId },
  });
  return influencerDTO(updated);
}
