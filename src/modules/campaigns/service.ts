import { Prisma, type CampaignStatus } from '@prisma/client';
import { isUniqueViolation, prisma, withTx } from '../../lib/prisma';
import { storeImage } from '../../lib/storage';
import { getConfig } from '../../services/systemConfig';
import { generateLinkCode } from '../../lib/linkCode';
import {
  campaignDTO,
  campaignIncludeWithLinks,
  maskedUserSummary,
  submissionDTO,
  submissionInclude,
} from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { campaignStatsDetailed, statsForCampaigns } from '../analytics/service';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins } from '../notifications/service';
import { coveredByPackage, isHiddenByPackage, OPEN_STATUSES, reserveCampaignPlace } from '../packages/limits';
import { getRuleMap, validateActivitiesAgainstRules } from '../rewards/service';
import { canTransition, PUBLIC_VISIBLE_STATUSES, syncCampaignStatuses, syncOne } from './status';
import { defaultActivity, isRewardFree, NO_REVIEW_REWARD_MESSAGE, platformOf } from './platform';
import { DEFAULT_CAMPAIGN_DAYS } from './schema';
import type {
  CampaignSubmissionsQuery,
  CreateCampaignBody,
  ListCampaignsQuery,
  MineQuery,
  StatsQuery,
  UpdateCampaignBody,
} from './schema';

const EDITABLE: CampaignStatus[] = ['DRAFT', 'PENDING_APPROVAL', 'REJECTED'];

export async function getInfluencerForUser(userId: string) {
  const inf = await prisma.influencer.findUnique({ where: { userId }, select: { id: true, verificationStatus: true, displayName: true } });
  if (!inf) throw ApiError.forbidden('Influencer profile required');
  return inf;
}

async function requireVerifiedInfluencer(userId: string) {
  const inf = await getInfluencerForUser(userId);
  if (inf.verificationStatus !== 'VERIFIED') throw ApiError.forbidden('Your influencer profile must be VERIFIED to create or edit campaigns');
  return inf;
}

/** Loads a campaign owned by the user's influencer profile (404 otherwise, avoids enumeration). */
export async function getOwnedCampaign(userId: string, campaignId: string) {
  const inf = await getInfluencerForUser(userId);
  const campaign = await prisma.campaign.findUnique({ where: { id: campaignId }, include: campaignIncludeWithLinks });
  if (!campaign || campaign.influencerId !== inf.id) throw ApiError.notFound('Campaign not found');
  const status = await syncOne(campaign);
  return { influencer: inf, campaign: { ...campaign, status } };
}

// ───────────────────────────── Listing ─────────────────────────────

/** Campaigns visible to users: ACTIVE/APPROVED, within dates, with remaining budget (or reward-free) and covered by the influencer's package. */
export async function listPublic(query: ListCampaignsQuery) {
  await syncCampaignStatuses();
  const { skip, take } = skipTake(query);
  const search = query.q ? `%${query.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
  const where = Prisma.sql`
    c.status IN ('ACTIVE'::"CampaignStatus", 'APPROVED'::"CampaignStatus")
    AND c.start_date <= (now() AT TIME ZONE 'UTC') AND c.end_date > (now() AT TIME ZONE 'UTC')
    AND ${coveredByPackage}
    AND ((b.total_paise - b.reserved_paise - b.spent_paise) > 0
      OR NOT EXISTS (SELECT 1 FROM campaign_activities a WHERE a.campaign_id = c.id AND a.reward_paise > 0))
    ${search ? Prisma.sql`AND (c.title ILIKE ${search} OR c.description ILIKE ${search} OR i.display_name ILIKE ${search})` : Prisma.empty}`;
  const [ids, countRows] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM campaigns c
      JOIN campaign_budgets b ON b.campaign_id = c.id
      JOIN influencers i ON i.id = c.influencer_id
      WHERE ${where}
      ORDER BY c.created_at DESC
      LIMIT ${take} OFFSET ${skip}`,
    prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM campaigns c
      JOIN campaign_budgets b ON b.campaign_id = c.id
      JOIN influencers i ON i.id = c.influencer_id
      WHERE ${where}`,
  ]);
  const rows = await prisma.campaign.findMany({ where: { id: { in: ids.map((r) => r.id) } }, include: campaignIncludeWithLinks });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const data = ids.map((r) => byId.get(r.id)).filter((c): c is NonNullable<typeof c> => Boolean(c)).map((c) => campaignDTO(c, { publicView: true }));
  return { data, meta: pageMeta(query, Number(countRows[0]?.count ?? 0)) };
}

export async function getById(id: string, user: Express.AuthUser) {
  const campaign = await prisma.campaign.findUnique({ where: { id }, include: campaignIncludeWithLinks });
  if (!campaign) throw ApiError.notFound('Campaign not found');
  campaign.status = await syncOne(campaign);

  const isAdmin = user.role === 'ADMIN';
  let isOwner = false;
  if (user.role === 'INFLUENCER') {
    const inf = await prisma.influencer.findUnique({ where: { userId: user.id }, select: { id: true } });
    isOwner = inf?.id === campaign.influencerId;
  }
  if (!isAdmin && !isOwner && !PUBLIC_VISIBLE_STATUSES.includes(campaign.status)) throw ApiError.notFound('Campaign not found');

  const hiddenByPackage = await isHiddenByPackage(campaign);
  const dto = campaignDTO(campaign, { includeLinks: isAdmin || isOwner, publicView: !isAdmin && !isOwner });
  if (isAdmin || isOwner) dto.hiddenByPackage = hiddenByPackage;
  if (!isAdmin && !isOwner) {
    const progress = await prisma.activitySubmission.groupBy({
      by: ['activityId', 'status'],
      where: { campaignId: id, userId: user.id },
      _count: { _all: true },
    });
    // People who already took part can still open it to see their result.
    if (hiddenByPackage && progress.length === 0) throw ApiError.notFound('Campaign not found');
    dto.myProgress = progress.map((p) => ({ activityId: p.activityId, submissionStatus: p.status, count: p._count._all }));
  }
  return dto;
}

export async function listMine(userId: string, query: MineQuery) {
  const inf = await getInfluencerForUser(userId);
  await syncCampaignStatuses();
  const where: Prisma.CampaignWhereInput = {
    influencerId: inf.id,
    status: query.status,
    ...(query.q ? { title: { contains: query.q, mode: 'insensitive' } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.campaign.findMany({ where, include: campaignIncludeWithLinks, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.campaign.count({ where }),
  ]);
  const stats = await statsForCampaigns(rows);
  return {
    data: rows.map((c) => ({ ...campaignDTO(c, { includeLinks: true }), stats: stats.get(c.id) })),
    meta: pageMeta(query, total),
  };
}

// ───────────────────────────── Mutations ─────────────────────────────

export async function create(userId: string, body: CreateCampaignBody, actor: AuditContext) {
  const inf = await requireVerifiedInfluencer(userId);
  const platform = platformOf(body.reelUrl);
  const rewardFree = isRewardFree(platform);
  if (rewardFree && (body.rewardPaise !== undefined || body.budgetPaise !== undefined || body.activities)) {
    throw ApiError.validation(NO_REVIEW_REWARD_MESSAGE, [{ path: 'reelUrl', message: NO_REVIEW_REWARD_MESSAGE }]);
  }
  const rewardPaise = rewardFree ? 0 : (body.rewardPaise ?? Number(await getConfig('campaign.defaultRewardPaise')));
  const budgetPaise = rewardFree ? 0 : (body.budgetPaise ?? Number(await getConfig('campaign.defaultBudgetPaise')));
  const activities = body.activities ?? [defaultActivity(platform, rewardPaise)];
  if (activities.some((a) => a.rewardPaise > budgetPaise)) {
    throw ApiError.validation('Reward per user must not exceed the total budget', [
      { path: 'budgetPaise', message: 'Reward per user must not exceed the total budget' },
    ]);
  }
  // Reward rules set min/max rewards, so they do not apply to reward-free review campaigns.
  const evidence = rewardFree ? activities.map(() => true) : validateActivitiesAgainstRules(activities, await getRuleMap());

  const now = new Date();
  const startDate = body.startDate ?? now;
  const endDate = body.endDate ?? new Date(startDate.getTime() + DEFAULT_CAMPAIGN_DAYS * 86_400_000);
  if (endDate <= startDate) {
    throw ApiError.validation('endDate must be after startDate', [{ path: 'endDate', message: 'endDate must be after startDate' }]);
  }

  // Auto-approve: campaigns from verified influencers go live straight away
  // (admins can still pause / cancel). Controlled by system config.
  const autoApprove = Boolean(await getConfig('campaign.autoApprove'));
  const status: CampaignStatus = autoApprove ? (startDate <= now ? 'ACTIVE' : 'APPROVED') : 'PENDING_APPROVAL';

  let campaign;
  for (let attempt = 0; ; attempt++) {
    try {
      campaign = await withTx(async (tx) => {
        await reserveCampaignPlace(tx, userId);
        return tx.campaign.create({
          data: {
            influencerId: inf.id,
            title: body.title,
            description: body.description ?? '',
            instructions: body.instructions,
            reelUrl: body.reelUrl,
            imageUrl: body.imageUrl,
            startDate,
            endDate,
            status,
            approvedAt: autoApprove ? now : null,
            budget: { create: { totalPaise: BigInt(budgetPaise) } },
            activities: {
              create: activities.map((a, i) => ({
                type: a.type,
                title: a.title,
                instructions: a.instructions,
                rewardPaise: BigInt(a.rewardPaise),
                requiresEvidence: evidence[i]!,
                maxPerUser: a.maxPerUser ?? 1,
              })),
            },
            // Every campaign gets a tracking link right away so it can be shared.
            links: { create: { code: generateLinkCode(), label: 'Default' } },
          },
          include: campaignIncludeWithLinks,
        });
      });
      break;
    } catch (err) {
      if (attempt < 4 && isUniqueViolation(err, 'code')) continue;
      throw err;
    }
  }

  await writeAudit(actor, {
    action: autoApprove ? 'CAMPAIGN_CREATED_AUTO_APPROVED' : 'CAMPAIGN_CREATED',
    entityType: 'CAMPAIGN',
    entityId: campaign.id,
    after: { title: campaign.title, platform, status, budgetPaise, activities: activities.length },
  });
  void notifyAdmins('CAMPAIGNS_MANAGE', {
    type: 'CAMPAIGN',
    title: autoApprove ? 'New campaign published' : 'Campaign awaiting approval',
    body: autoApprove
      ? `${inf.displayName} published "${campaign.title}". It is live for users.`
      : `${inf.displayName} submitted "${campaign.title}" for approval.`,
    data: { campaignId: campaign.id },
  });
  return campaignDTO(campaign, { includeLinks: true });
}

export async function update(userId: string, campaignId: string, body: UpdateCampaignBody, actor: AuditContext) {
  await requireVerifiedInfluencer(userId);
  const { campaign } = await getOwnedCampaign(userId, campaignId);
  if (!EDITABLE.includes(campaign.status)) {
    throw ApiError.conflict(`Campaign cannot be edited in status ${campaign.status}`);
  }
  const rewardFree = isRewardFree(platformOf(campaign.reelUrl));
  if (body.reelUrl && isRewardFree(platformOf(body.reelUrl)) !== rewardFree) {
    const message = 'A campaign cannot be changed to or from a Google review link. Please create a new campaign';
    throw ApiError.validation(message, [{ path: 'reelUrl', message }]);
  }
  if (rewardFree && (body.budgetPaise !== undefined || body.activities)) {
    throw ApiError.validation(NO_REVIEW_REWARD_MESSAGE, [{ path: 'reelUrl', message: NO_REVIEW_REWARD_MESSAGE }]);
  }
  const startDate = body.startDate ?? campaign.startDate;
  const endDate = body.endDate ?? campaign.endDate;
  if (endDate <= startDate) throw ApiError.validation('endDate must be after startDate', [{ path: 'endDate', message: 'endDate must be after startDate' }]);
  if (endDate.getTime() <= Date.now()) throw ApiError.validation('endDate must be in the future', [{ path: 'endDate', message: 'endDate must be in the future' }]);

  const budgetPaise = body.budgetPaise !== undefined ? BigInt(body.budgetPaise) : (campaign.budget?.totalPaise ?? 0n);
  const activities = body.activities;
  let evidence: boolean[] = [];
  if (activities) {
    evidence = validateActivitiesAgainstRules(activities, await getRuleMap());
    if (activities.some((a) => BigInt(a.rewardPaise) > budgetPaise)) throw ApiError.validation('Each activity reward must be ≤ budgetPaise');
    const subs = await prisma.activitySubmission.count({ where: { campaignId } });
    if (subs > 0) throw ApiError.conflict('Activities cannot be replaced once submissions exist');
  } else if (campaign.activities.some((a) => a.rewardPaise > budgetPaise)) {
    throw ApiError.validation('Each activity reward must be ≤ budgetPaise');
  }

  const updated = await prisma.$transaction(async (tx) => {
    // Re-sending a rejected campaign takes a place again.
    if (!OPEN_STATUSES.includes(campaign.status)) await reserveCampaignPlace(tx, userId);
    if (body.budgetPaise !== undefined) {
      const b = campaign.budget;
      if (b && budgetPaise < b.reservedPaise + b.spentPaise) throw ApiError.conflict('Budget cannot be lower than reserved + spent');
      await tx.campaignBudget.upsert({
        where: { campaignId },
        create: { campaignId, totalPaise: budgetPaise },
        update: { totalPaise: budgetPaise },
      });
    }
    if (activities) {
      await tx.campaignActivity.deleteMany({ where: { campaignId } });
      await tx.campaignActivity.createMany({
        data: activities.map((a, i) => ({
          campaignId,
          type: a.type,
          title: a.title,
          instructions: a.instructions,
          rewardPaise: BigInt(a.rewardPaise),
          requiresEvidence: evidence[i]!,
          maxPerUser: a.maxPerUser ?? 1,
        })),
      });
    }
    return tx.campaign.update({
      where: { id: campaignId },
      data: {
        title: body.title,
        description: body.description,
        instructions: body.instructions,
        reelUrl: body.reelUrl,
        imageUrl: body.imageUrl,
        startDate: body.startDate,
        endDate: body.endDate,
        status: 'PENDING_APPROVAL',
        rejectionReason: null,
      },
      include: campaignIncludeWithLinks,
    });
  });
  await writeAudit(actor, {
    action: 'CAMPAIGN_UPDATED',
    entityType: 'CAMPAIGN',
    entityId: campaignId,
    before: { status: campaign.status, title: campaign.title, budgetPaise: campaign.budget?.totalPaise },
    after: { status: updated.status, fields: Object.keys(body) },
  });
  if (campaign.status !== 'PENDING_APPROVAL') {
    void notifyAdmins('CAMPAIGNS_MANAGE', {
      type: 'CAMPAIGN',
      title: 'Campaign re-submitted for approval',
      body: `"${updated.title}" was edited and re-submitted.`,
      data: { campaignId },
    });
  }
  return campaignDTO(updated, { includeLinks: true });
}

async function ownerTransition(userId: string, campaignId: string, action: 'pause' | 'resume' | 'cancel', actor: AuditContext) {
  const { campaign } = await getOwnedCampaign(userId, campaignId);
  let target: CampaignStatus;
  if (action === 'pause') target = 'PAUSED';
  else if (action === 'cancel') target = 'CANCELLED';
  else {
    if (campaign.status !== 'PAUSED') throw ApiError.conflict(`Only PAUSED campaigns can be resumed (current: ${campaign.status})`);
    if (campaign.endDate.getTime() <= Date.now()) throw ApiError.conflict('Campaign has already ended');
    if (await isHiddenByPackage(campaign)) throw ApiError.conflict('Your package does not cover this campaign. Choose or renew a package first.');
    target = campaign.startDate.getTime() <= Date.now() ? 'ACTIVE' : 'APPROVED';
  }
  if (!canTransition(campaign.status, target, 'OWNER')) {
    throw ApiError.conflict(`Cannot ${action} a campaign in status ${campaign.status}`);
  }
  const r = await prisma.campaign.updateMany({ where: { id: campaignId, status: campaign.status }, data: { status: target } });
  if (r.count !== 1) throw ApiError.conflict('Campaign status changed concurrently, please retry');
  await writeAudit(actor, {
    action: ({ pause: 'CAMPAIGN_PAUSED', resume: 'CAMPAIGN_RESUMED', cancel: 'CAMPAIGN_CANCELLED' } as const)[action],
    entityType: 'CAMPAIGN',
    entityId: campaignId,
    before: { status: campaign.status },
    after: { status: target },
  });
  const fresh = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId }, include: campaignIncludeWithLinks });
  return campaignDTO(fresh, { includeLinks: true });
}

export const pause = (u: string, id: string, a: AuditContext) => ownerTransition(u, id, 'pause', a);
export const resume = (u: string, id: string, a: AuditContext) => ownerTransition(u, id, 'resume', a);
export const cancel = (u: string, id: string, a: AuditContext) => ownerTransition(u, id, 'cancel', a);

export async function uploadImage(file: Express.Multer.File | undefined) {
  if (!file) throw ApiError.validation('file is required');
  const stored = await storeImage('campaigns', file);
  return { url: stored.url };
}

// ───────────────────────────── Stats & submissions (owner / admin) ─────────────────────────────

export async function stats(campaignId: string, user: Express.AuthUser, query: StatsQuery) {
  let campaign;
  if (user.role === 'ADMIN') {
    campaign = await prisma.campaign.findUnique({ where: { id: campaignId }, include: { budget: true } });
    if (!campaign) throw ApiError.notFound('Campaign not found');
  } else {
    campaign = (await getOwnedCampaign(user.id, campaignId)).campaign;
  }
  return campaignStatsDetailed(campaign, query);
}

export async function ownerSubmissions(userId: string, campaignId: string, query: CampaignSubmissionsQuery) {
  await getOwnedCampaign(userId, campaignId);
  const where: Prisma.ActivitySubmissionWhereInput = { campaignId, status: query.status };
  const [rows, total] = await Promise.all([
    prisma.activitySubmission.findMany({
      where,
      orderBy: { createdAt: query.order },
      ...skipTake(query),
      include: { ...submissionInclude, user: { select: { id: true, phone: true, profile: { select: { fullName: true } } } } },
    }),
    prisma.activitySubmission.count({ where }),
  ]);
  return {
    data: rows.map((s) => ({ ...submissionDTO(s), user: maskedUserSummary(s.user) })),
    meta: pageMeta(query, total),
  };
}
