import { Prisma, type CampaignStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { remainingBudget, utilizationPct } from '../../lib/money';
import { toNum } from '../../utils/response';
import { getConfig } from '../../services/systemConfig';

export interface CampaignStats {
  totalClicks: number;
  uniqueClicks: number;
  repeatClicks: number;
  verifiedConversions: number;
  pendingActivities: number;
  rejectedActivities: number;
  budgetTotalPaise: number;
  budgetSpentPaise: number;
  budgetReservedPaise: number;
  budgetRemainingPaise: number;
  utilizationPct: number;
}

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** YYYY-MM-DD in IST. */
export function istDate(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Inclusive list of IST dates between from and to. */
export function dateSeries(from: Date, to: Date): string[] {
  const out: string[] = [];
  const start = Date.parse(`${istDate(from)}T00:00:00Z`);
  const end = Date.parse(`${istDate(to)}T00:00:00Z`);
  for (let t = start; t <= end && out.length < 400; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export function resolveRange(from?: Date, to?: Date, defaultDays = 30): { from: Date; to: Date } {
  const end = to ?? new Date();
  const start = from ?? new Date(end.getTime() - (defaultDays - 1) * DAY_MS);
  return { from: start, to: end };
}

export function buildStats(input: {
  total: number;
  unique: number;
  conversions: number;
  pending: number;
  rejected: number;
  budget: { totalPaise: bigint; reservedPaise: bigint; spentPaise: bigint };
}): CampaignStats {
  return {
    totalClicks: input.total,
    uniqueClicks: input.unique,
    repeatClicks: Math.max(0, input.total - input.unique),
    verifiedConversions: input.conversions,
    pendingActivities: input.pending,
    rejectedActivities: input.rejected,
    budgetTotalPaise: toNum(input.budget.totalPaise),
    budgetSpentPaise: toNum(input.budget.spentPaise),
    budgetReservedPaise: toNum(input.budget.reservedPaise),
    budgetRemainingPaise: toNum(remainingBudget(input.budget)),
    utilizationPct: utilizationPct(input.budget),
  };
}

/** Batched stats for many campaigns (one groupBy per metric, no N+1). */
export async function statsForCampaigns(
  campaigns: { id: string; budget: { totalPaise: bigint; reservedPaise: bigint; spentPaise: bigint } | null }[],
): Promise<Map<string, CampaignStats>> {
  const ids = campaigns.map((c) => c.id);
  const result = new Map<string, CampaignStats>();
  if (ids.length === 0) return result;
  const [clicks, conversions, subs] = await Promise.all([
    prisma.clickEvent.groupBy({ by: ['campaignId', 'isUnique'], where: { campaignId: { in: ids } }, _count: { _all: true } }),
    prisma.conversion.groupBy({ by: ['campaignId'], where: { campaignId: { in: ids } }, _count: { _all: true } }),
    prisma.activitySubmission.groupBy({
      by: ['campaignId', 'status'],
      where: { campaignId: { in: ids }, status: { in: ['PENDING', 'REJECTED'] } },
      _count: { _all: true },
    }),
  ]);
  for (const c of campaigns) {
    const cc = clicks.filter((x) => x.campaignId === c.id);
    const total = cc.reduce((s, x) => s + x._count._all, 0);
    const unique = cc.filter((x) => x.isUnique).reduce((s, x) => s + x._count._all, 0);
    result.set(
      c.id,
      buildStats({
        total,
        unique,
        conversions: conversions.find((x) => x.campaignId === c.id)?._count._all ?? 0,
        pending: subs.find((x) => x.campaignId === c.id && x.status === 'PENDING')?._count._all ?? 0,
        rejected: subs.find((x) => x.campaignId === c.id && x.status === 'REJECTED')?._count._all ?? 0,
        budget: c.budget ?? { totalPaise: 0n, reservedPaise: 0n, spentPaise: 0n },
      }),
    );
  }
  return result;
}

interface ClickFilter {
  campaignId?: string;
  influencerId?: string;
  from: Date;
  to: Date;
}

function clickWhereSql(f: ClickFilter): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`created_at >= ${f.from}`, Prisma.sql`created_at <= ${f.to}`];
  if (f.campaignId) parts.push(Prisma.sql`campaign_id = ${f.campaignId}::uuid`);
  if (f.influencerId) parts.push(Prisma.sql`influencer_id = ${f.influencerId}::uuid`);
  return Prisma.join(parts, ' AND ');
}

export async function clicksDaily(f: ClickFilter): Promise<{ date: string; total: number; unique: number; repeat: number }[]> {
  const rows = await prisma.$queryRaw<{ date: string; total: number; uniq: number }[]>`
    SELECT to_char((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date,
           count(*)::int AS total,
           (count(*) FILTER (WHERE is_unique))::int AS uniq
    FROM click_events
    WHERE ${clickWhereSql(f)}
    GROUP BY 1 ORDER BY 1`;
  const byDate = new Map(rows.map((r) => [r.date, r]));
  return dateSeries(f.from, f.to).map((date) => {
    const r = byDate.get(date);
    const total = r ? Number(r.total) : 0;
    const unique = r ? Number(r.uniq) : 0;
    return { date, total, unique, repeat: total - unique };
  });
}

export async function clickDevices(f: ClickFilter): Promise<{ deviceType: string; count: number }[]> {
  const rows = await prisma.clickEvent.groupBy({
    by: ['deviceType'],
    where: {
      campaignId: f.campaignId,
      influencerId: f.influencerId,
      createdAt: { gte: f.from, lte: f.to },
    },
    _count: { _all: true },
  });
  return rows
    .map((r) => ({ deviceType: r.deviceType ?? 'unknown', count: r._count._all }))
    .sort((a, b) => b.count - a.count);
}

export async function campaignStatsDetailed(
  campaign: { id: string; budget: { totalPaise: bigint; reservedPaise: bigint; spentPaise: bigint } | null },
  range: { from?: Date; to?: Date },
) {
  const r = resolveRange(range.from, range.to);
  const hasRange = Boolean(range.from || range.to);
  const createdAt = hasRange ? { gte: r.from, lte: r.to } : undefined;
  const [total, unique, conversions, pending, rejected, daily, devices] = await Promise.all([
    prisma.clickEvent.count({ where: { campaignId: campaign.id, createdAt } }),
    prisma.clickEvent.count({ where: { campaignId: campaign.id, isUnique: true, createdAt } }),
    prisma.conversion.count({ where: { campaignId: campaign.id, createdAt } }),
    prisma.activitySubmission.count({ where: { campaignId: campaign.id, status: 'PENDING' } }),
    prisma.activitySubmission.count({ where: { campaignId: campaign.id, status: 'REJECTED', createdAt } }),
    clicksDaily({ campaignId: campaign.id, ...r }),
    clickDevices({ campaignId: campaign.id, ...r }),
  ]);
  return {
    ...buildStats({ total, unique, conversions, pending, rejected, budget: campaign.budget ?? { totalPaise: 0n, reservedPaise: 0n, spentPaise: 0n } }),
    daily,
    devices,
  };
}

export async function influencerTotals(influencerId: string): Promise<CampaignStats> {
  const campaignWhere = { campaign: { influencerId } };
  const [clicks, conversions, subs, budget] = await Promise.all([
    prisma.clickEvent.groupBy({ by: ['isUnique'], where: { influencerId }, _count: { _all: true } }),
    prisma.conversion.count({ where: campaignWhere }),
    prisma.activitySubmission.groupBy({ by: ['status'], where: { ...campaignWhere, status: { in: ['PENDING', 'REJECTED'] } }, _count: { _all: true } }),
    prisma.campaignBudget.aggregate({ where: campaignWhere, _sum: { totalPaise: true, reservedPaise: true, spentPaise: true } }),
  ]);
  const total = clicks.reduce((s, x) => s + x._count._all, 0);
  const unique = clicks.filter((x) => x.isUnique).reduce((s, x) => s + x._count._all, 0);
  return buildStats({
    total,
    unique,
    conversions,
    pending: subs.find((s) => s.status === 'PENDING')?._count._all ?? 0,
    rejected: subs.find((s) => s.status === 'REJECTED')?._count._all ?? 0,
    budget: {
      totalPaise: budget._sum.totalPaise ?? 0n,
      reservedPaise: budget._sum.reservedPaise ?? 0n,
      spentPaise: budget._sum.spentPaise ?? 0n,
    },
  });
}

export async function campaignsByStatus(influencerId?: string): Promise<Record<CampaignStatus, number>> {
  const rows = await prisma.campaign.groupBy({ by: ['status'], where: influencerId ? { influencerId } : {}, _count: { _all: true } });
  const out = {
    DRAFT: 0, PENDING_APPROVAL: 0, APPROVED: 0, ACTIVE: 0, PAUSED: 0, REJECTED: 0, COMPLETED: 0, CANCELLED: 0,
  } as Record<CampaignStatus, number>;
  for (const r of rows) out[r.status] = r._count._all;
  return out;
}

// ───────────────────────────── Admin ─────────────────────────────

export async function adminClicks(query: { from?: Date; to?: Date; campaignId?: string }) {
  const r = resolveRange(query.from, query.to);
  const [daily, devices, top] = await Promise.all([
    clicksDaily({ campaignId: query.campaignId, ...r }),
    clickDevices({ campaignId: query.campaignId, ...r }),
    prisma.$queryRaw<{ campaign_id: string; title: string; total: number; uniq: number }[]>`
      SELECT ce.campaign_id, c.title, count(*)::int AS total, (count(*) FILTER (WHERE ce.is_unique))::int AS uniq
      FROM click_events ce JOIN campaigns c ON c.id = ce.campaign_id
      WHERE ce.created_at >= ${r.from} AND ce.created_at <= ${r.to}
      ${query.campaignId ? Prisma.sql`AND ce.campaign_id = ${query.campaignId}::uuid` : Prisma.empty}
      GROUP BY ce.campaign_id, c.title
      ORDER BY total DESC
      LIMIT 10`,
  ]);
  return {
    daily,
    topCampaigns: top.map((t) => ({ campaignId: t.campaign_id, title: t.title, total: Number(t.total), unique: Number(t.uniq) })),
    devices,
  };
}

export async function adminDashboard() {
  const r = resolveRange(undefined, undefined, 30);
  const [
    users,
    influencers,
    pendingInfluencers,
    activeCampaigns,
    pendingCampaigns,
    pendingSubmissions,
    pendingWithdrawals,
    openFraudFlags,
    totalClicks,
    uniqueClicks,
    rewards,
    paidOut,
    clicksLast30Days,
    signups,
    payouts,
  ] = await Promise.all([
    prisma.user.count({ where: { role: 'USER', status: { not: 'DELETED' } } }),
    prisma.influencer.count(),
    prisma.influencer.count({ where: { verificationStatus: 'PENDING' } }),
    prisma.campaign.count({ where: { status: 'ACTIVE' } }),
    prisma.campaign.count({ where: { status: 'PENDING_APPROVAL' } }),
    prisma.activitySubmission.count({ where: { status: 'PENDING' } }),
    prisma.withdrawal.count({ where: { status: { in: ['REQUESTED', 'APPROVED', 'PROCESSING'] } } }),
    prisma.fraudFlag.count({ where: { status: 'OPEN' } }),
    prisma.clickEvent.count(),
    prisma.clickEvent.count({ where: { isUnique: true } }),
    prisma.conversion.aggregate({ _sum: { rewardPaise: true } }),
    prisma.paymentTransaction.aggregate({ where: { status: 'SUCCESS' }, _sum: { amountPaise: true } }),
    clicksDaily(r),
    prisma.$queryRaw<{ date: string; count: number }[]>`
      SELECT to_char((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date, count(*)::int AS count
      FROM users WHERE created_at >= ${r.from} AND created_at <= ${r.to}
      GROUP BY 1 ORDER BY 1`,
    prisma.$queryRaw<{ date: string; amount: bigint }[]>`
      SELECT to_char((updated_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date, COALESCE(sum(amount_paise), 0)::bigint AS amount
      FROM payment_transactions WHERE status = 'SUCCESS' AND updated_at >= ${r.from} AND updated_at <= ${r.to}
      GROUP BY 1 ORDER BY 1`,
  ]);
  const signupMap = new Map(signups.map((s) => [s.date, Number(s.count)]));
  const payoutMap = new Map(payouts.map((p) => [p.date, toNum(p.amount)]));
  const days = dateSeries(r.from, r.to);
  return {
    users,
    influencers,
    pendingInfluencers,
    activeCampaigns,
    pendingCampaigns,
    pendingSubmissions,
    pendingWithdrawals,
    openFraudFlags,
    totalClicks,
    uniqueClicks,
    totalRewardsPaise: toNum(rewards._sum.rewardPaise),
    totalPaidOutPaise: toNum(paidOut._sum.amountPaise),
    clicksLast30Days: clicksLast30Days.map(({ date, total, unique }) => ({ date, total, unique })),
    signupsLast30Days: days.map((date) => ({ date, count: signupMap.get(date) ?? 0 })),
    payoutsLast30Days: days.map((date) => ({ date, amountPaise: payoutMap.get(date) ?? 0 })),
  };
}

// ───────────────────────────── Money audit ─────────────────────────────

type SumRow = { role: string; source: string; type: string; status: string; amount: bigint; n: number };

/**
 * Where the money went, for the admin's audit page.
 * Period totals use the ledger row time; balances and the bank check are "now", all time.
 */
export async function adminMoneyAudit(query: { from?: Date; to?: Date }) {
  const r = resolveRange(query.from, query.to);
  const opening = await getConfig('audit.openingBalance');
  const start = opening.asOf ? new Date(`${opening.asOf}T00:00:00+05:30`) : new Date(0);
  const [ledger, withdrawals, openWithdrawals, balances, allTime, daily, influencerRows, userRows, platformFees, liveRewards] = await Promise.all([
    prisma.$queryRaw<SumRow[]>`
      SELECT u.role::text AS role, wt.source::text AS source, wt.type::text AS type, wt.status::text AS status,
             COALESCE(sum(wt.amount_paise), 0)::bigint AS amount, count(*)::int AS n
      FROM wallet_transactions wt JOIN wallets w ON w.id = wt.wallet_id JOIN users u ON u.id = w.user_id
      WHERE wt.created_at >= ${r.from} AND wt.created_at <= ${r.to}
      GROUP BY 1, 2, 3, 4`,
    prisma.$queryRaw<{ amount: bigint; n: number }[]>`
      SELECT COALESCE(sum(amount_paise), 0)::bigint AS amount, count(*)::int AS n
      FROM withdrawals WHERE status = 'PAID' AND updated_at >= ${r.from} AND updated_at <= ${r.to}`,
    prisma.$queryRaw<{ amount: bigint; n: number }[]>`
      SELECT COALESCE(sum(amount_paise), 0)::bigint AS amount, count(*)::int AS n
      FROM withdrawals WHERE status IN ('REQUESTED', 'APPROVED', 'PROCESSING')`,
    prisma.$queryRaw<{ role: string; available: bigint; pending: bigint; locked: bigint; n: number }[]>`
      SELECT u.role::text AS role, COALESCE(sum(w.available_paise), 0)::bigint AS available,
             COALESCE(sum(w.pending_paise), 0)::bigint AS pending, COALESCE(sum(w.locked_paise), 0)::bigint AS locked,
             count(*)::int AS n
      FROM wallets w JOIN users u ON u.id = w.user_id GROUP BY 1`,
    sinceStart(start),
    dailyMoney(r.from, r.to),
    prisma.$queryRaw<{ user_id: string; name: string | null; phone: string; added: bigint; fees: bigint; refunds: bigint; balance: bigint }[]>`
      SELECT u.id AS user_id, i.display_name AS name, u.phone,
        COALESCE(sum(wt.amount_paise) FILTER (WHERE wt.source = 'TOPUP' AND wt.type = 'CREDIT' AND wt.status = 'COMPLETED'), 0)::bigint AS added,
        COALESCE(sum(wt.amount_paise) FILTER (WHERE wt.source = 'CAMPAIGN_FUNDING' AND wt.type = 'DEBIT' AND wt.status = 'COMPLETED'), 0)::bigint AS fees,
        COALESCE(sum(wt.amount_paise) FILTER (WHERE wt.source = 'CAMPAIGN_REFUND' AND wt.type = 'CREDIT' AND wt.status = 'COMPLETED'), 0)::bigint AS refunds,
        (w.available_paise + w.pending_paise + w.locked_paise)::bigint AS balance
      FROM wallet_transactions wt JOIN wallets w ON w.id = wt.wallet_id JOIN users u ON u.id = w.user_id
      LEFT JOIN influencers i ON i.user_id = u.id
      WHERE u.role = 'INFLUENCER' AND wt.created_at >= ${r.from} AND wt.created_at <= ${r.to}
      GROUP BY u.id, i.display_name, u.phone, w.available_paise, w.pending_paise, w.locked_paise
      ORDER BY added DESC, fees DESC
      LIMIT 200`,
    prisma.$queryRaw<{ user_id: string; name: string | null; phone: string; earned: bigint; waiting: bigint; withdrawn: bigint; balance: bigint }[]>`
      SELECT u.id AS user_id, p.full_name AS name, u.phone,
        COALESCE(sum(wt.amount_paise) FILTER (WHERE wt.source = 'REWARD' AND wt.type = 'CREDIT' AND wt.status = 'COMPLETED'), 0)::bigint AS earned,
        COALESCE(sum(wt.amount_paise) FILTER (WHERE wt.source = 'REWARD' AND wt.type = 'CREDIT' AND wt.status = 'PENDING'), 0)::bigint AS waiting,
        COALESCE(sum(wt.amount_paise) FILTER (WHERE wt.source = 'WITHDRAWAL' AND wt.type = 'DEBIT' AND wt.status = 'COMPLETED'), 0)::bigint AS withdrawn,
        (w.available_paise + w.pending_paise + w.locked_paise)::bigint AS balance
      FROM wallet_transactions wt JOIN wallets w ON w.id = wt.wallet_id JOIN users u ON u.id = w.user_id
      LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.role = 'USER' AND wt.created_at >= ${r.from} AND wt.created_at <= ${r.to}
      GROUP BY u.id, p.full_name, u.phone, w.available_paise, w.pending_paise, w.locked_paise
      ORDER BY earned DESC, withdrawn DESC
      LIMIT 200`,
    // Platform fee of campaigns paid for in this period (0 again after a refund).
    prisma.$queryRaw<{ amount: bigint }[]>`
      SELECT COALESCE(sum(c.platform_fee_paise), 0)::bigint AS amount
      FROM campaigns c JOIN LATERAL (
        SELECT max(wt.created_at) AS paid_at FROM wallet_transactions wt
        WHERE wt.reference_type = 'CAMPAIGN' AND wt.reference_id = c.id AND wt.source = 'CAMPAIGN_FUNDING' AND wt.type = 'DEBIT'
      ) t ON true
      WHERE c.platform_fee_paise > 0 AND t.paid_at >= ${r.from} AND t.paid_at <= ${r.to}`,
    // The most that campaigns can still pay to users or give back for missing likes (screenshots already sent are in the user wallets as waiting).
    prisma.$queryRaw<{ amount: bigint }[]>`
      SELECT COALESCE(sum(GREATEST(b.total_paise - b.spent_paise - b.reserved_paise, 0)), 0)::bigint AS amount
      FROM campaign_budgets b JOIN campaigns c ON c.id = b.campaign_id
      WHERE c.status IN ('PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'PAUSED')
        OR (c.status IN ('COMPLETED', 'CANCELLED') AND c.missing_refund_paise > 0 AND c.settled_at IS NULL)`,
  ]);

  const sum = (f: (row: SumRow) => boolean) => ledger.filter(f).reduce((s, row) => s + toNum(row.amount), 0);
  const count = (f: (row: SumRow) => boolean) => ledger.filter(f).reduce((s, row) => s + Number(row.n), 0);
  const isTopup = (x: SumRow) => x.source === 'TOPUP' && x.type === 'CREDIT' && x.status === 'COMPLETED';
  const isFee = (x: SumRow) => x.source === 'CAMPAIGN_FUNDING' && x.type === 'DEBIT' && x.status === 'COMPLETED';
  const isRefund = (x: SumRow) => x.source === 'CAMPAIGN_REFUND' && x.type === 'CREDIT' && x.status === 'COMPLETED';
  const isRewardPaid = (x: SumRow) => x.source === 'REWARD' && x.type === 'CREDIT' && x.status === 'COMPLETED';
  const isRewardWaiting = (x: SumRow) => x.source === 'REWARD' && x.type === 'CREDIT' && x.status === 'PENDING';

  const feesPaise = sum(isFee);
  const refundsPaise = sum(isRefund);
  const incomePaise = feesPaise - refundsPaise;
  const rewardsPaise = sum(isRewardPaid);

  const bal = (role: string) => {
    const b = balances.find((x) => x.role === role);
    const available = toNum(b?.available);
    const pending = toNum(b?.pending);
    const locked = toNum(b?.locked);
    return { availablePaise: available, pendingPaise: pending, lockedPaise: locked, totalPaise: available + pending + locked, wallets: Number(b?.n ?? 0) };
  };
  const influencerBalance = bal('INFLUENCER');
  const userBalance = bal('USER');
  const topupsAll = allTime.inPaise;
  const paidAll = allTime.outPaise;
  const openingPaise = opening.amountPaise;
  const bankPaise = openingPaise + topupsAll - paidAll;
  const liveRewardsPaise = toNum(liveRewards[0]?.amount);

  // Bank balance at the end of each day: opening + money in − money out, counted from the start day.
  const before = await sinceStart(start, r.from);
  let bank = openingPaise + before.inPaise - before.outPaise;
  const startDay = opening.asOf || '0000-00-00';
  const byDay = new Map(daily.map((d) => [d.date, d]));
  const days = dateSeries(r.from, r.to).map((date) => {
    const d = byDay.get(date);
    const inPaise = toNum(d?.in_paise);
    const outPaise = toNum(d?.out_paise);
    if (date >= startDay) bank += inPaise - outPaise;
    return {
      date,
      inPaise,
      outPaise,
      incomePaise: toNum(d?.fees) - toNum(d?.refunds),
      rewardsPaise: toNum(d?.rewards),
      bankPaise: date >= startDay ? bank : null,
    };
  });

  return {
    from: r.from.toISOString(),
    to: r.to.toISOString(),
    period: {
      topupsPaise: sum(isTopup),
      topupsCount: count(isTopup),
      campaignFeesPaise: feesPaise,
      campaignFeesCount: count(isFee),
      refundsPaise,
      refundsCount: count(isRefund),
      incomePaise,
      /** Part of incomePaise. */
      platformFeesPaise: toNum(platformFees[0]?.amount),
      rewardsPaidPaise: rewardsPaise,
      rewardsPaidCount: count(isRewardPaid),
      rewardsWaitingPaise: sum(isRewardWaiting),
      rewardsWaitingCount: count(isRewardWaiting),
      withdrawalsPaidPaise: toNum(withdrawals[0]?.amount),
      withdrawalsPaidCount: Number(withdrawals[0]?.n ?? 0),
      adjustmentsInPaise: sum((x) => x.source === 'ADJUSTMENT' && x.type === 'CREDIT' && x.status === 'COMPLETED'),
      adjustmentsOutPaise: sum((x) => x.source === 'ADJUSTMENT' && x.type === 'DEBIT' && x.status === 'COMPLETED'),
      profitPaise: incomePaise - rewardsPaise,
    },
    now: {
      influencerBalance,
      userBalance,
      withdrawalsOpenPaise: toNum(openWithdrawals[0]?.amount),
      withdrawalsOpenCount: Number(openWithdrawals[0]?.n ?? 0),
      openingBalancePaise: openingPaise,
      openingAsOf: opening.asOf,
      // Counted from the opening day (or from the start when no day is set).
      topupsAllTimePaise: topupsAll,
      withdrawalsPaidAllTimePaise: paidAll,
      // Opening balance + money received from influencers − money sent to users.
      bankShouldHavePaise: bankPaise,
      liveRewardsPaise,
      // Bank − money that belongs to influencers and users − what live campaigns can still pay.
      yoursPaise: bankPaise - influencerBalance.totalPaise - userBalance.totalPaise - liveRewardsPaise,
    },
    daily: days,
    influencers: influencerRows.map((x) => ({
      userId: x.user_id,
      name: x.name,
      phone: x.phone,
      addedPaise: toNum(x.added),
      campaignFeesPaise: toNum(x.fees),
      refundsPaise: toNum(x.refunds),
      balancePaise: toNum(x.balance),
    })),
    users: userRows.map((x) => ({
      userId: x.user_id,
      name: x.name,
      phone: x.phone,
      earnedPaise: toNum(x.earned),
      waitingPaise: toNum(x.waiting),
      withdrawnPaise: toNum(x.withdrawn),
      balancePaise: toNum(x.balance),
    })),
  };
}

/** Money into the bank (top-ups approved) and out of it (withdrawals paid) from `from` up to `to`. */
async function sinceStart(from: Date, to?: Date): Promise<{ inPaise: number; outPaise: number }> {
  const end = to ?? new Date('9999-12-31T00:00:00Z');
  const [row] = await prisma.$queryRaw<{ in_paise: bigint; out_paise: bigint }[]>`
    SELECT
      (SELECT COALESCE(sum(amount_paise), 0) FROM wallet_transactions
        WHERE source = 'TOPUP' AND type = 'CREDIT' AND status = 'COMPLETED' AND created_at >= ${from} AND created_at < ${end})::bigint AS in_paise,
      (SELECT COALESCE(sum(amount_paise), 0) FROM withdrawals
        WHERE status = 'PAID' AND updated_at >= ${from} AND updated_at < ${end})::bigint AS out_paise`;
  return { inPaise: toNum(row?.in_paise), outPaise: toNum(row?.out_paise) };
}

/** Per IST day: money in, money out, campaign prices, refunds, rewards given. */
async function dailyMoney(from: Date, to: Date) {
  return prisma.$queryRaw<{ date: string; in_paise: bigint; out_paise: bigint; fees: bigint; refunds: bigint; rewards: bigint }[]>`
    WITH t AS (
      SELECT to_char((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date,
        CASE WHEN source = 'TOPUP' AND type = 'CREDIT' THEN amount_paise ELSE 0 END AS in_paise,
        0::bigint AS out_paise,
        CASE WHEN source = 'CAMPAIGN_FUNDING' AND type = 'DEBIT' THEN amount_paise ELSE 0 END AS fees,
        CASE WHEN source = 'CAMPAIGN_REFUND' AND type = 'CREDIT' THEN amount_paise ELSE 0 END AS refunds,
        CASE WHEN source = 'REWARD' AND type = 'CREDIT' THEN amount_paise ELSE 0 END AS rewards
      FROM wallet_transactions
      WHERE status = 'COMPLETED' AND created_at >= ${from} AND created_at <= ${to}
      UNION ALL
      SELECT to_char((updated_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'), 0, amount_paise, 0, 0, 0
      FROM withdrawals WHERE status = 'PAID' AND updated_at >= ${from} AND updated_at <= ${to}
    )
    SELECT date, sum(in_paise)::bigint AS in_paise, sum(out_paise)::bigint AS out_paise, sum(fees)::bigint AS fees,
      sum(refunds)::bigint AS refunds, sum(rewards)::bigint AS rewards
    FROM t GROUP BY date ORDER BY date`;
}
