import type { CampaignStatus, Prisma } from '@prisma/client';
import { assertBudgetTotalValid } from '../../lib/money';
import { prisma, withTx } from '../../lib/prisma';
import { campaignDTO, campaignIncludeWithLinks } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { campaignStatsDetailed, statsForCampaigns } from '../analytics/service';
import { writeAudit, type AuditContext } from '../audit/service';
import { canTransition, computeAutoStatus, syncCampaignStatuses, syncOne } from '../campaigns/status';
import { notifyUserAsync } from '../notifications/service';
import { lockBudget, lockRow } from '../wallet/ledger';
import { refundCampaignFee } from '../campaigns/fees';
import { formatINR } from '../../lib/money';
import type { AdminCampaignsQuery } from './schema';

async function load(id: string) {
  const c = await prisma.campaign.findUnique({ where: { id }, include: { ...campaignIncludeWithLinks, influencer: { select: { id: true, displayName: true, userId: true, socialAccounts: true } } } });
  if (!c) throw ApiError.notFound('Campaign not found');
  c.status = await syncOne(c);
  return c;
}

export async function list(query: AdminCampaignsQuery) {
  await syncCampaignStatuses();
  const where: Prisma.CampaignWhereInput = {
    status: query.status,
    influencerId: query.influencerId,
    ...(query.q
      ? {
          OR: [
            { title: { contains: query.q, mode: 'insensitive' } },
            { influencer: { displayName: { contains: query.q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };
  const sortable = ['createdAt', 'startDate', 'endDate', 'title', 'status'];
  const field = query.sort && sortable.includes(query.sort) ? query.sort : 'createdAt';
  const [rows, total] = await Promise.all([
    prisma.campaign.findMany({ where, include: campaignIncludeWithLinks, orderBy: { [field]: query.order }, ...skipTake(query) }),
    prisma.campaign.count({ where }),
  ]);
  const stats = await statsForCampaigns(rows);
  return { data: rows.map((c) => ({ ...campaignDTO(c, { includeLinks: true }), stats: stats.get(c.id) })), meta: pageMeta(query, total) };
}

export async function get(id: string) {
  const c = await load(id);
  const stats = await campaignStatsDetailed(c, {});
  return { ...campaignDTO(c, { includeLinks: true }), stats };
}

async function transition(id: string, to: CampaignStatus, actor: AuditContext, extra: Prisma.CampaignUpdateManyMutationInput = {}, action: string) {
  const c = await load(id);
  if (!canTransition(c.status, to, 'ADMIN')) throw ApiError.conflict(`Cannot change campaign from ${c.status} to ${to}`);
  if (to === 'ACTIVE' && c.endDate.getTime() <= Date.now()) throw ApiError.conflict('Campaign end date has passed');
  const r = await prisma.campaign.updateMany({ where: { id, status: c.status }, data: { status: to, ...extra } });
  if (r.count !== 1) throw ApiError.conflict('Campaign status changed concurrently, please retry');
  let effective = to;
  if (to === 'APPROVED') {
    // Becomes ACTIVE immediately when startDate ≤ now.
    effective = await syncOne({ id, status: 'APPROVED', startDate: c.startDate, endDate: c.endDate });
  }
  await writeAudit(actor, { action, entityType: 'CAMPAIGN', entityId: id, before: { status: c.status }, after: { status: effective, ...extra } });
  return { campaign: c, status: effective };
}

export async function approve(id: string, actor: AuditContext) {
  const pre = await load(id);
  if (pre.endDate.getTime() <= Date.now()) throw ApiError.conflict('Campaign end date has passed; ask the influencer to update dates');
  const { campaign, status } = await transition(id, 'APPROVED', actor, { approvedAt: new Date(), approvedById: actor.actorId ?? null, rejectionReason: null }, 'CAMPAIGN_APPROVED');
  notifyUserAsync(campaign.influencer.userId, {
    type: 'CAMPAIGN',
    title: 'Campaign approved',
    body: status === 'ACTIVE' ? `"${campaign.title}" is approved and live.` : `"${campaign.title}" is approved and will go live on its start date.`,
    data: { campaignId: id },
  });
  return get(id);
}

export async function reject(id: string, reason: string, actor: AuditContext) {
  const { campaign } = await transition(id, 'REJECTED', actor, { rejectionReason: reason }, 'CAMPAIGN_REJECTED');
  // The campaign never reached users, so the price goes back to the wallet.
  const refund = await withTx((tx) => refundCampaignFee(tx, id, actor.actorId ?? null));
  notifyUserAsync(campaign.influencer.userId, {
    type: 'CAMPAIGN',
    title: 'Campaign rejected',
    body: `"${campaign.title}" was rejected: ${reason}.${refund ? ` ${formatINR(refund.amountPaise)} is back in your wallet.` : ''} You can edit and re-submit it.`,
    data: { campaignId: id },
  });
  return get(id);
}

export async function setStatus(id: string, status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED', actor: AuditContext) {
  const { campaign } = await transition(id, status, actor, {}, `CAMPAIGN_STATUS_${status}`);
  // Cancelled before it was ever approved: the price goes back to the wallet.
  const refund = status === 'CANCELLED' ? await withTx((tx) => refundCampaignFee(tx, id, actor.actorId ?? null)) : null;
  if (refund) {
    notifyUserAsync(refund.userId, {
      type: 'WALLET',
      title: `${formatINR(refund.amountPaise)} back in your wallet`,
      body: `"${refund.title}" was cancelled before it went live, so the money was returned.`,
      data: { campaignId: id },
    });
  }
  notifyUserAsync(campaign.influencer.userId, {
    type: 'CAMPAIGN',
    title: 'Campaign status changed',
    body: `An admin changed "${campaign.title}" to ${status}.`,
    data: { campaignId: id, status },
  });
  // A forced ACTIVE before the end date is fine; re-check auto rules (e.g. ended campaigns).
  const fresh = await load(id);
  if (computeAutoStatus(fresh)) await syncOne(fresh);
  return get(id);
}

export async function setBudget(id: string, totalPaise: number, reason: string, actor: AuditContext) {
  await load(id);
  const newTotal = BigInt(totalPaise);
  await withTx(async (tx) => {
    await lockRow(tx, 'campaigns', id);
    const b = await lockBudget(tx, id);
    assertBudgetTotalValid(b, newTotal);
    await tx.campaignBudget.update({ where: { id: b.id }, data: { totalPaise: newTotal } });
    await writeAudit(
      actor,
      {
        action: 'CAMPAIGN_BUDGET_CHANGED',
        entityType: 'CAMPAIGN',
        entityId: id,
        before: { totalPaise: b.totalPaise, reservedPaise: b.reservedPaise, spentPaise: b.spentPaise },
        after: { totalPaise: newTotal, reason },
      },
      tx,
    );
  });
  return get(id);
}
