import crypto from 'node:crypto';
import { formatINR, ledgerKeys } from '../../lib/money';
import type { Tx } from '../../lib/prisma';
import { CONFIG_DEFAULTS, getConfig } from '../../services/systemConfig';
import { ApiError } from '../../utils/ApiError';
import { applyLedgerOp, lockBudget, lockRow, lockWallet } from '../wallet/ledger';
import { getCustomPlatforms, platformName, setCustomPlatforms, type CampaignPlatform } from './platform';

/**
 * Campaign price ("fee"): the admin sets a price per link for each app. It is taken from the
 * influencer's wallet when the campaign is created, before it reaches users.
 */

/** Reloads the apps the admin added (kept in memory for link checks). */
export async function refreshCustomPlatforms() {
  setCustomPlatforms(await getConfig('campaign.customPlatforms'));
  return getCustomPlatforms();
}

export async function getFees(): Promise<Record<string, number>> {
  const custom = await refreshCustomPlatforms();
  // Defaults first: a saved value from before an app was added has no price for it.
  return {
    ...CONFIG_DEFAULTS['campaign.feesPaise'],
    ...(await getConfig('campaign.feesPaise')),
    ...Object.fromEntries(custom.map((c) => [c.key, c.feePaise])),
  };
}

/** Which apps are switched on for new campaigns (admin setting). */
export async function getEnabled(): Promise<Record<string, boolean>> {
  const custom = await refreshCustomPlatforms();
  return {
    ...CONFIG_DEFAULTS['campaign.platformsEnabled'],
    ...(await getConfig('campaign.platformsEnabled')),
    ...Object.fromEntries(custom.map((c) => [c.key, c.enabled])),
  };
}

export async function feeFor(platform: CampaignPlatform): Promise<bigint> {
  return BigInt((await getFees())[platform] ?? 0);
}

/** Platform fee taken from inside the price (admin setting), never more than the price. */
export function platformFeeOn(price: bigint, f: { type: 'FIXED' | 'PERCENT'; value: number }): bigint {
  if (price <= 0n) return 0n;
  const fee = f.type === 'PERCENT' ? (price * BigInt(f.value) + 50n) / 100n : BigInt(f.value);
  return fee < price ? fee : price;
}

/** Links without a count: how many users the price can pay after the platform fee, so a link never costs us money. */
export async function paidPeopleFor(platform: CampaignPlatform, rewardPaise: number): Promise<number> {
  const price = await feeFor(platform);
  const left = price - platformFeeOn(price, await getConfig('campaign.platformFee'));
  return rewardPaise > 0 ? Number(left / BigInt(rewardPaise)) : 0;
}

export const priceTooLow = () =>
  ApiError.conflict('This cannot be posted right now because its price is set too low. Please contact support.', { reason: 'PRICE_TOO_LOW' });

/** Takes the price (the platform fee is inside it) from the wallet and returns it. Call inside withTx, after the campaign row exists. */
export async function chargeCampaignFee(
  tx: Tx,
  input: { userId: string; campaignId: string; title: string; platform: CampaignPlatform; amount?: bigint; platformFee?: bigint; what?: string; expectedTotalPaise?: number | null },
): Promise<bigint> {
  // Count-based campaigns pass their own amount (count × price per person).
  const fee = input.amount ?? (await feeFor(input.platform));
  const platformFee = input.platformFee ?? platformFeeOn(fee, await getConfig('campaign.platformFee'));
  // New campaigns say what total was on the screen, so nobody pays an amount they did not see.
  // Null = a re-send, which has no price screen.
  if (typeof input.expectedTotalPaise === 'number' && BigInt(input.expectedTotalPaise) !== fee) {
    throw ApiError.conflict(`The price changed to ${formatINR(fee)}. Please check it and send again.`, { reason: 'PRICE_CHANGED', feePaise: Number(fee) });
  }
  if (fee <= 0n) return 0n;
  const wallet = await lockWallet(tx, input.userId);
  if (wallet.availablePaise < fee) {
    const what = input.what ? `${input.what} on ${platformName(input.platform)}` : `This ${platformName(input.platform)} link`;
    throw ApiError.conflict(`Not enough money in your wallet. ${what} costs ${formatINR(fee)}. Add money first.`, {
      reason: 'INSUFFICIENT_FUNDS',
      platform: input.platform,
      feePaise: Number(fee),
      availablePaise: Number(wallet.availablePaise),
    });
  }
  await applyLedgerOp(
    tx,
    wallet,
    { kind: 'CAMPAIGN_FEE', amount: fee },
    {
      key: ledgerKeys.campaignFee(input.campaignId, crypto.randomUUID()),
      description: `Campaign "${input.title}" (${input.what ? `${input.what}, ` : ''}${platformName(input.platform)} link${platformFee > 0n ? `, with ${formatINR(platformFee)} platform fee` : ''})`,
      referenceType: 'CAMPAIGN',
      referenceId: input.campaignId,
      createdById: input.userId,
    },
  );
  await tx.campaign.update({ where: { id: input.campaignId }, data: { feePaise: fee, platformFeePaise: platformFee } });
  return fee;
}

/**
 * Gives the whole price back when the campaign never reached users: rejected by an admin, or cancelled
 * before it was approved or before its start date. Call inside withTx after the status change. Returns what was refunded.
 */
export async function refundCampaignFee(tx: Tx, campaignId: string, actorId: string | null) {
  if (!(await lockRow(tx, 'campaigns', campaignId))) return null;
  const c = await tx.campaign.findUniqueOrThrow({
    where: { id: campaignId },
    select: { feePaise: true, status: true, approvedAt: true, startDate: true, title: true, influencer: { select: { userId: true } } },
  });
  if (c.feePaise <= 0n) return null;
  if (c.status !== 'REJECTED' && !(c.status === 'CANCELLED' && (!c.approvedAt || c.startDate > new Date()))) return null;
  const charge = await tx.walletTransaction.findFirst({
    where: { referenceType: 'CAMPAIGN', referenceId: campaignId, source: 'CAMPAIGN_FUNDING', type: 'DEBIT' },
    orderBy: { createdAt: 'desc' },
  });
  if (!charge) return null;
  const wallet = await lockWallet(tx, c.influencer.userId);
  await applyLedgerOp(
    tx,
    wallet,
    { kind: 'CAMPAIGN_FEE_REFUND', amount: c.feePaise },
    {
      key: ledgerKeys.campaignRefund(campaignId, charge.id),
      description: `Refund for campaign "${c.title}"`,
      referenceType: 'CAMPAIGN',
      referenceId: campaignId,
      createdById: actorId,
    },
  );
  await tx.campaign.update({ where: { id: campaignId }, data: { feePaise: 0n, platformFeePaise: 0n, missingRefundPaise: 0n } });
  return { userId: c.influencer.userId, amountPaise: c.feePaise, title: c.title };
}

/**
 * Count-based campaign that ended with people missing: gives back their share of the price. The platform
 * fee is kept. Waits until every screenshot is checked. Safe to run many times or on several servers.
 *
 * The budget row is the lock (as for new proof), and the budget is closed in the same step, so no late
 * proof can be paid from money that was given back.
 */
export async function refundMissingPeople(tx: Tx, campaignId: string) {
  const budget = await lockBudget(tx, campaignId);
  const c = await tx.campaign.findUniqueOrThrow({
    where: { id: campaignId },
    select: { status: true, title: true, approvedAt: true, startDate: true, settledAt: true, targetTask: true, targetCount: true, missingRefundPaise: true, influencer: { select: { userId: true } } },
  });
  const ended = c.status === 'COMPLETED' || c.status === 'CANCELLED';
  if (!ended || !c.approvedAt || c.startDate > new Date() || c.settledAt || c.missingRefundPaise <= 0n) return null;
  if (await tx.activitySubmission.count({ where: { campaignId, status: 'PENDING' } })) return null;
  const done = await tx.activitySubmission.count({ where: { campaignId, status: 'APPROVED' } });
  const missing = Math.max(0, (c.targetCount ?? 0) - done);
  const amountPaise = BigInt(missing) * c.missingRefundPaise;
  await tx.campaignBudget.update({ where: { id: budget.id }, data: { totalPaise: budget.spentPaise + budget.reservedPaise } });
  await tx.campaign.update({ where: { id: campaignId }, data: { settledAt: new Date(), refundedPaise: amountPaise } });
  if (amountPaise <= 0n) return null;
  await applyLedgerOp(
    tx,
    await lockWallet(tx, c.influencer.userId),
    { kind: 'CAMPAIGN_FEE_REFUND', amount: amountPaise },
    {
      key: ledgerKeys.campaignRefund(campaignId, 'missing'),
      description: `Refund for ${missing} missing ${c.targetTask === 'INSTAGRAM_LIKE' ? 'likes' : 'people'}: "${c.title}"`.slice(0, 500),
      referenceType: 'CAMPAIGN',
      referenceId: campaignId,
      createdById: null,
    },
  );
  return { userId: c.influencer.userId, title: c.title, amountPaise, missing, done, unit: c.targetTask === 'INSTAGRAM_LIKE' ? 'likes' : 'people' };
}
