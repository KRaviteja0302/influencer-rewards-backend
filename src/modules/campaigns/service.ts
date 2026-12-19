import crypto from 'node:crypto';
import { Prisma, type CampaignStatus } from '@prisma/client';
import { formatINR, remainingBudget } from '../../lib/money';
import { isUniqueViolation, prisma, withTx } from '../../lib/prisma';
import { storeImage } from '../../lib/storage';
import { CONFIG_DEFAULTS, getConfig } from '../../services/systemConfig';
import { generateLinkCode } from '../../lib/linkCode';
import {
  campaignDTO,
  campaignIncludeWithLinks,
  maskedUserSummary,
  submissionDTO,
  submissionInclude,
  type CampaignWithRelations,
} from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { campaignStatsDetailed, statsForCampaigns } from '../analytics/service';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins, notifyUserAsync } from '../notifications/service';
import { lockRow } from '../wallet/ledger';
import { allowedCounts, COUNT_TASKS, countDeal, countPlatformFee, countPricePaise, countTaskActivity, enabledTasksFor, getCountTasks, TASK_LABELS, TASK_PLATFORM, targetLabel } from './countTasks';
import { chargeCampaignFee, getEnabled, getFees, paidPeopleFor, platformFeeOn, priceTooLow, refreshCustomPlatforms, refundCampaignFee } from './fees';
import { canTransition, PUBLIC_VISIBLE_STATUSES, syncCampaignStatuses, syncOne } from './status';
import { defaultActivity, findCustom, googleVisitActivity, isRewardFree, OTHER_PLATFORM, platformName, platformOf } from './platform';
import { DEFAULT_CAMPAIGN_DAYS } from './schema';
import { batches } from '../slots/queue';
import type {
  BatchesQuery,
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

/** Everyone who registered is VERIFIED, until an admin blocks them. */
async function requireVerifiedInfluencer(userId: string) {
  const inf = await getInfluencerForUser(userId);
  if (inf.verificationStatus !== 'VERIFIED') throw ApiError.forbidden('Your influencer account is blocked. Please contact support.');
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

/**
 * Campaigns visible to users: ACTIVE/APPROVED, within dates, with remaining budget (or reward-free).
 * Left out: campaigns where all of this user's work is accepted (they stay in the user's activities).
 * Fair order, so every influencer gets their people:
 *  1. campaigns this user already did go last;
 *  2. campaigns with a free slot (or where this user holds one) come before those that are taken right now;
 *  3. the one furthest from its target first (slots taken so far, or budget used when there are no slots);
 *  4. then the oldest.
 */
export async function listPublic(query: ListCampaignsQuery, userId: string) {
  await syncCampaignStatuses();
  const { skip, take } = skipTake(query);
  const search = query.q ? `%${query.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
  const where = Prisma.sql`
    c.status IN ('ACTIVE'::"CampaignStatus", 'APPROVED'::"CampaignStatus")
    AND c.start_date <= (now() AT TIME ZONE 'UTC') AND c.end_date > (now() AT TIME ZONE 'UTC')
    AND (CASE
      -- Count-based: everyone can see it (and wait) until all slots are COMPLETED.
      WHEN s.campaign_id IS NOT NULL THEN s.completed_slots < s.total_slots
      ELSE (b.total_paise - b.reserved_paise - b.spent_paise) > 0
      OR NOT EXISTS (SELECT 1 FROM campaign_activities a WHERE a.campaign_id = c.id AND a.reward_paise > 0) END)
    AND (NOT EXISTS (SELECT 1 FROM campaign_activities a WHERE a.campaign_id = c.id AND a.is_active)
      OR EXISTS (
        SELECT 1 FROM campaign_activities a WHERE a.campaign_id = c.id AND a.is_active AND a.max_per_user > (
          SELECT count(*) FROM activity_submissions x
          WHERE x.activity_id = a.id AND x.user_id = ${userId}::uuid AND x.status = 'APPROVED')))
    ${search ? Prisma.sql`AND (c.title ILIKE ${search} OR c.description ILIKE ${search} OR i.display_name ILIKE ${search})` : Prisma.empty}`;
  const [ids, countRows] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM campaigns c
      JOIN campaign_budgets b ON b.campaign_id = c.id
      LEFT JOIN campaign_slots s ON s.campaign_id = c.id
      JOIN influencers i ON i.id = c.influencer_id
      WHERE ${where}
      ORDER BY
        (EXISTS (SELECT 1 FROM campaign_activities a WHERE a.campaign_id = c.id AND a.is_active)
          AND NOT EXISTS (
            SELECT 1 FROM campaign_activities a WHERE a.campaign_id = c.id AND a.is_active AND NOT EXISTS (
              SELECT 1 FROM activity_submissions x
              WHERE x.activity_id = a.id AND x.user_id = ${userId}::uuid AND x.status IN ('PENDING', 'APPROVED')))),
        (s.campaign_id IS NOT NULL AND s.completed_slots + s.reserved_slots >= s.total_slots
          AND NOT EXISTS (
            SELECT 1 FROM campaign_reservations r
            WHERE r.campaign_id = c.id AND r.user_id = ${userId}::uuid AND r.status = 'RESERVED')),
        CASE
          WHEN s.campaign_id IS NOT NULL THEN (s.completed_slots + s.reserved_slots)::numeric / s.total_slots
          WHEN b.total_paise > 0 THEN (b.spent_paise + b.reserved_paise)::numeric / b.total_paise
          -- No target to measure: the middle, so it neither blocks the top nor disappears.
          ELSE 0.5 END,
        c.created_at, c.id
      LIMIT ${take} OFFSET ${skip}`,
    prisma.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM campaigns c
      JOIN campaign_budgets b ON b.campaign_id = c.id
      LEFT JOIN campaign_slots s ON s.campaign_id = c.id
      JOIN influencers i ON i.id = c.influencer_id
      WHERE ${where}`,
  ]);
  const campaignIds = ids.map((r) => r.id);
  const [rows, progress, joined] = await Promise.all([
    prisma.campaign.findMany({ where: { id: { in: campaignIds } }, include: campaignIncludeWithLinks }),
    myProgress(campaignIds, userId),
    joinedCounts(campaignIds),
  ]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const data = ids
    .map((r) => byId.get(r.id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c))
    .map((c): Record<string, unknown> => ({
      ...campaignDTO(c, { publicView: true }),
      myProgress: progress.get(c.id) ?? [],
      people: peopleOf(c, joined.get(c.id) ?? 0),
    }));
  return { data, meta: pageMeta(query, Number(countRows[0]?.count ?? 0)) };
}

/** This user's proofs per campaign: how many of each activity in each status. */
async function myProgress(campaignIds: string[], userId: string) {
  const rows = await prisma.activitySubmission.groupBy({
    by: ['campaignId', 'activityId', 'status'],
    where: { campaignId: { in: campaignIds }, userId },
    _count: { _all: true },
  });
  const map = new Map<string, { activityId: string; submissionStatus: string; count: number }[]>();
  for (const r of rows) {
    const list = map.get(r.campaignId) ?? [];
    list.push({ activityId: r.activityId, submissionStatus: r.status, count: r._count._all });
    map.set(r.campaignId, list);
  }
  return map;
}

/** Different users with a proof that is accepted or being checked. */
async function joinedCounts(campaignIds: string[]) {
  if (campaignIds.length === 0) return new Map<string, number>();
  const rows = await prisma.$queryRaw<{ id: string; n: number }[]>`
    SELECT campaign_id AS id, count(DISTINCT user_id)::int AS n FROM activity_submissions
    WHERE campaign_id IN (${Prisma.join(campaignIds.map((id) => Prisma.sql`${id}::uuid`))}) AND status IN ('PENDING', 'APPROVED')
    GROUP BY campaign_id`;
  return new Map(rows.map((r) => [r.id, r.n]));
}

/** How many users joined and how many more can. `left` is null when there is no limit (no reward). */
function peopleOf(c: CampaignWithRelations, submitted: number) {
  if (c.slots) {
    const joined = c.slots.completedSlots + c.slots.reservedSlots;
    return { joined, left: c.slots.totalSlots - joined };
  }
  const perUser = c.activities.filter((a) => a.isActive).reduce((sum, a) => sum + a.rewardPaise * BigInt(a.maxPerUser), 0n);
  if (perUser <= 0n || !c.budget) return { joined: submitted, left: null };
  return { joined: submitted, left: Number(remainingBudget(c.budget) / perUser) };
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

  const dto = campaignDTO(campaign, { includeLinks: isAdmin || isOwner, publicView: !isAdmin && !isOwner });
  if (!isAdmin && !isOwner) {
    dto.myProgress = (await myProgress([id], user.id)).get(id) ?? [];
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

/** Price per link for each app, plus the influencer's spendable wallet balance. */
export async function fees(user: Express.AuthUser) {
  const [feesPaise, enabled, platformFee] = await Promise.all([getFees(), getEnabled(), getConfig('campaign.platformFee')]);
  // Only influencers (and admins) see the platform fee.
  const seesFee = user.role !== 'USER';
  // Apps the admin added: the app shows them and checks links with these websites.
  const custom = (await refreshCustomPlatforms()).map((c) => ({ key: c.key, name: c.name, domains: c.domains }));
  let availablePaise: number | null = null;
  if (user.role === 'INFLUENCER') {
    const w = await prisma.wallet.findUnique({ where: { userId: user.id }, select: { availablePaise: true } });
    availablePaise = Number(w?.availablePaise ?? 0n);
  }
  // Count-based tasks switched on (e.g. Instagram likes): the app asks how many and shows the price.
  const tasks = await getCountTasks();
  const countTasks = COUNT_TASKS.filter((t) => tasks[t].enabled).map((t) => ({
    task: t,
    platform: TASK_PLATFORM[t],
    name: TASK_LABELS[t].name,
    unit: TASK_LABELS[t].unit,
    // Each choice with its full price, e.g. 50 likes ₹20, 100 likes ₹40. The app shows only these.
    options: allowedCounts(tasks[t]).map((count) => {
      const pricePaise = countPricePaise(tasks[t], count)!;
      return { count, pricePaise, ...(seesFee ? { platformFeePaise: countPlatformFee(tasks[t], count, pricePaise, platformFee) } : {}) };
    }),
    // For apps built before options: price per person, smallest and largest count.
    pricePaise: Math.round(tasks[t].pricePaise / tasks[t].size),
    min: tasks[t].size,
    max: tasks[t].size * tasks[t].maxPacks,
    watchMinutes: t === 'YOUTUBE_LONG' ? (tasks[t].watchMinutes ?? 15) : null,
  }));
  return {
    feesPaise,
    enabled,
    custom,
    countTasks,
    availablePaise,
    ...(seesFee
      ? {
          // The part of each price that is the platform fee.
          platformFeesPaise: Object.fromEntries(Object.entries(feesPaise).map(([k, v]) => [k, Number(platformFeeOn(BigInt(v), platformFee))])),
          // Older apps add this on top of the price. The fee is inside the price now, so nothing is added.
          platformFee: { type: 'FIXED', value: 0 },
        }
      : {}),
  };
}

// ───────────────────────────── Mutations ─────────────────────────────

export async function create(userId: string, body: CreateCampaignBody, actor: AuditContext) {
  const inf = await requireVerifiedInfluencer(userId);
  await refreshCustomPlatforms();
  const platform = platformOf(body.reelUrl);
  if (platform === OTHER_PLATFORM) {
    const message = 'This link is not from an app we support';
    throw ApiError.validation(message, [{ path: 'reelUrl', message }]);
  }
  if (!(await getEnabled())[platform]) {
    const message = `${platformName(platform)} campaigns are turned off right now. Please use another app`;
    throw ApiError.validation(message, [{ path: 'reelUrl', message }]);
  }
  const rewardFree = isRewardFree(platform);
  // Count-based (e.g. 100 likes): price, reward and the task come from the admin's task settings.
  const tasks = await getCountTasks();
  const taskChoices = enabledTasksFor(platform, tasks);
  const target = body.target;
  if (target) {
    const s = tasks[target.task];
    if (TASK_PLATFORM[target.task] !== platform) {
      const message = `${TASK_LABELS[target.task].name} is for ${platformName(TASK_PLATFORM[target.task])} links`;
      throw ApiError.validation(message, [{ path: 'target', message }]);
    }
    if (!s.enabled) {
      const message = `${TASK_LABELS[target.task].name} is turned off right now`;
      throw ApiError.validation(message, [{ path: 'target', message }]);
    }
    if (countPricePaise(s, target.count) === null) {
      const choices = allowedCounts(s);
      const message =
        choices.length === 1
          ? `One link gets ${s.size} ${TASK_LABELS[target.task].unit}. Please choose ${s.size}`
          : `Choose ${choices.slice(0, 3).join(', ')}${choices.length > 3 ? ' … ' + choices[choices.length - 1] : ''} ${TASK_LABELS[target.task].unit}`;
      throw ApiError.validation(message, [{ path: 'target', message }]);
    }
  } else if (taskChoices.length > 0) {
    const names = taskChoices.map((t) => TASK_LABELS[t].name.toLowerCase()).join(' or ');
    const message = `Choose ${names} and how many you need. If you do not see this, please update the app.`;
    throw ApiError.validation(message, [{ path: 'target', message }]);
  }
  const targetSetting = target ? tasks[target.task] : null;
  const deal = target && targetSetting ? await countDeal(targetSetting, target.count) : null;

  // We pay the users, so only the admin's settings decide the reward, the tasks and the budget.
  // body.rewardPaise, budgetPaise and activities (older website) are ignored.
  const rewards: Record<string, number> = { ...CONFIG_DEFAULTS['campaign.rewardsPaise'], ...(await getConfig('campaign.rewardsPaise')) };
  const customApp = findCustom(platform);
  if (customApp) rewards[platform] = customApp.rewardPaise;
  // Count-based: the users share the price after the platform fee. Other links: the app's "Reward per user".
  const rewardPaise = deal ? deal.rewardPaise : rewardFree ? 0 : Number(rewards[platform] ?? (await getConfig('campaign.defaultRewardPaise')));
  // Google: the review is never paid; a separate visit-photo task can be (admin setting).
  // Links without a count: only as many paid users as the price can pay after the platform fee.
  const paidReward = rewardFree ? Number(rewards.GOOGLE_VISIT ?? 0) : rewardPaise;
  const people = target ? target.count : await paidPeopleFor(platform, paidReward);
  // The unpaid review can be posted without the visit task; every other link needs at least one paid user.
  if (!rewardFree && people < 1) throw priceTooLow();
  const visitPaise = rewardFree && people > 0 ? paidReward : 0;
  const budgetPaise = people * (rewardFree ? visitPaise : rewardPaise);
  const activities =
    target && targetSetting
      ? [countTaskActivity(target.task, targetSetting, rewardPaise)]
      : [defaultActivity(platform, rewardPaise), ...(visitPaise > 0 ? [googleVisitActivity(visitPaise)] : [])];
  const now = new Date();
  const startDate = body.startDate ?? now;
  const endDate = body.endDate ?? new Date(startDate.getTime() + DEFAULT_CAMPAIGN_DAYS * 86_400_000);
  if (endDate <= startDate) {
    throw ApiError.validation('endDate must be after startDate', [{ path: 'endDate', message: 'endDate must be after startDate' }]);
  }

  // Auto-approve: campaigns go live straight away
  // (admins can still pause / cancel). Controlled by system config.
  const autoApprove = Boolean(await getConfig('campaign.autoApprove'));
  const status: CampaignStatus = autoApprove ? (startDate <= now ? 'ACTIVE' : 'APPROVED') : 'PENDING_APPROVAL';

  let campaign;
  let feePaise = 0n;
  for (let attempt = 0; ; attempt++) {
    try {
      campaign = await withTx(async (tx) => {
        const id = crypto.randomUUID();
        await tx.campaign.create({
          data: {
            id,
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
            targetTask: target?.task ?? null,
            targetCount: target?.count ?? null,
            missingRefundPaise: BigInt(deal?.rewardPaise ?? 0),
            budget: { create: { totalPaise: BigInt(budgetPaise) } },
            // One slot per person needed; users take them first come, first served.
            slots: target && targetSetting ? { create: { totalSlots: target.count, batchSize: targetSetting.size } } : undefined,
            activities: {
              create: activities.map((a) => ({
                type: a.type,
                title: a.title,
                instructions: a.instructions,
                rewardPaise: BigInt(a.rewardPaise),
                requiresEvidence: true,
                maxPerUser: a.maxPerUser ?? 1,
              })),
            },
            // Every campaign gets a tracking link right away so it can be shared.
            links: { create: { code: generateLinkCode(), label: 'Default' } },
          },
        });
        // The price for this link is taken from the wallet before the campaign reaches users.
        feePaise = await chargeCampaignFee(tx, {
          userId,
          campaignId: id,
          title: body.title,
          platform,
          amount: deal ? BigInt(deal.pricePaise) : undefined,
          platformFee: deal ? BigInt(deal.platformFeePaise) : undefined,
          what: target ? targetLabel(target.task, target.count) : undefined,
          expectedTotalPaise: body.expectedTotalPaise,
        });
        return tx.campaign.findUniqueOrThrow({ where: { id }, include: campaignIncludeWithLinks });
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
    after: { title: campaign.title, platform, status, budgetPaise, feePaise, activities: activities.length, target: target ?? null },
  });
  if (feePaise > 0n) {
    notifyUserAsync(userId, {
      type: 'WALLET',
      title: `${formatINR(feePaise)} taken from your wallet`,
      body: autoApprove
        ? `"${campaign.title}" is live for users now.`
        : `"${campaign.title}" is waiting for admin approval. If it is rejected, the money comes back.`,
      data: { campaignId: campaign.id },
    });
  }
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
  const platform = platformOf(campaign.reelUrl);
  if (body.reelUrl && platformOf(body.reelUrl) !== platform) {
    // The price depends on the app, so a campaign keeps its app.
    const message = `This campaign is for a ${platformName(platform)} link. For another app, please create a new campaign`;
    throw ApiError.validation(message, [{ path: 'reelUrl', message }]);
  }
  const startDate = body.startDate ?? campaign.startDate;
  const endDate = body.endDate ?? campaign.endDate;
  if (endDate <= startDate) throw ApiError.validation('endDate must be after startDate', [{ path: 'endDate', message: 'endDate must be after startDate' }]);
  if (endDate.getTime() <= Date.now()) throw ApiError.validation('endDate must be in the future', [{ path: 'endDate', message: 'endDate must be in the future' }]);

  // Reward, tasks and budget are the admin's: body.budgetPaise and body.activities (older website) are ignored.
  let feePaise = 0n;
  const updated = await withTx(async (tx) => {
    // A rejected campaign got its money back, so re-sending it is charged again.
    if (campaign.status === 'REJECTED') {
      await lockRow(tx, 'campaigns', campaignId);
      const fresh = await tx.campaign.findUniqueOrThrow({ where: { id: campaignId }, select: { status: true, feePaise: true } });
      if (fresh.status !== 'REJECTED') throw ApiError.conflict('Campaign status changed, please retry');
      if (fresh.feePaise === 0n) {
        // Count-based: charged again at today's price per link (same share of a link if the size changed).
        const task = COUNT_TASKS.find((t) => t === campaign.targetTask);
        const count = campaign.targetCount ?? 0;
        const deal = task && count > 0 ? await countDeal((await getCountTasks())[task], count) : null;
        if (deal) {
          // Today's price, so also today's share for each user.
          const reward = BigInt(deal.rewardPaise);
          await tx.campaign.update({ where: { id: campaignId }, data: { missingRefundPaise: reward } });
          await tx.campaignActivity.updateMany({ where: { campaignId }, data: { rewardPaise: reward } });
          await tx.campaignBudget.update({ where: { campaignId }, data: { totalPaise: reward * BigInt(count) } });
        } else {
          // Same reward, but only as many users as today's price can pay.
          const reward = Math.max(0, ...campaign.activities.map((a) => Number(a.rewardPaise)));
          const people = await paidPeopleFor(platform, reward);
          if (reward > 0 && people < 1) throw priceTooLow();
          await tx.campaignBudget.update({ where: { campaignId }, data: { totalPaise: BigInt(people * reward) } });
        }
        feePaise = await chargeCampaignFee(tx, {
          userId,
          campaignId,
          title: body.title ?? campaign.title,
          platform,
          amount: deal ? BigInt(deal.pricePaise) : undefined,
          platformFee: deal ? BigInt(deal.platformFeePaise) : undefined,
          what: task ? targetLabel(task, count) : undefined,
          expectedTotalPaise: null,
        });
      }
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
        // Not approved yet, so a cancel gives the whole price back.
        approvedAt: null,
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
  if (feePaise > 0n) {
    notifyUserAsync(userId, {
      type: 'WALLET',
      title: `${formatINR(feePaise)} taken from your wallet`,
      body: `"${updated.title}" was sent again for admin approval.`,
      data: { campaignId },
    });
  }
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
    target = campaign.startDate.getTime() <= Date.now() ? 'ACTIVE' : 'APPROVED';
  }
  if (!canTransition(campaign.status, target, 'OWNER')) {
    throw ApiError.conflict(`Cannot ${action} a campaign in status ${campaign.status}`);
  }
  const refund = await withTx(async (tx) => {
    const r = await tx.campaign.updateMany({ where: { id: campaignId, status: campaign.status }, data: { status: target } });
    if (r.count !== 1) throw ApiError.conflict('Campaign status changed concurrently, please retry');
    // Cancelled before it ever went live: the price comes back.
    return target === 'CANCELLED' ? refundCampaignFee(tx, campaignId, userId) : null;
  });
  if (refund) {
    notifyUserAsync(userId, {
      type: 'WALLET',
      title: `${formatINR(refund.amountPaise)} back in your wallet`,
      body: `"${refund.title}" was cancelled before it went live, so the money was returned.`,
      data: { campaignId },
    });
  }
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

/** Batch-wise list of who holds and who completed the slots (phones masked for the influencer). */
export async function campaignBatches(campaignId: string, user: Express.AuthUser, query: BatchesQuery) {
  const isAdmin = user.role === 'ADMIN';
  if (!isAdmin) await getOwnedCampaign(user.id, campaignId);
  return batches(campaignId, query.batch, { maskPhones: !isAdmin });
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
