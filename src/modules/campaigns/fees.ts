import crypto from 'node:crypto';
import { formatINR, ledgerKeys } from '../../lib/money';
import type { Tx } from '../../lib/prisma';
import { CONFIG_DEFAULTS, getConfig } from '../../services/systemConfig';
import { ApiError } from '../../utils/ApiError';
import { applyLedgerOp, lockRow, lockWallet } from '../wallet/ledger';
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

/** Takes the price from the wallet. Call inside withTx, after the campaign row exists. */
export async function chargeCampaignFee(
  tx: Tx,
  input: { userId: string; campaignId: string; title: string; platform: CampaignPlatform; amount?: bigint; what?: string },
): Promise<bigint> {
  // Count-based campaigns pass their own amount (count × price per person).
  const fee = input.amount ?? (await feeFor(input.platform));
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
      description: `Campaign "${input.title}" (${input.what ? `${input.what}, ` : ''}${platformName(input.platform)} link)`,
      referenceType: 'CAMPAIGN',
      referenceId: input.campaignId,
      createdById: input.userId,
    },
  );
  await tx.campaign.update({ where: { id: input.campaignId }, data: { feePaise: fee } });
  return fee;
}

/**
 * Gives the price back when the campaign never reached users: rejected by an admin, or cancelled
 * before it was ever approved. Call inside withTx after the status change. Returns what was refunded.
 */
export async function refundCampaignFee(tx: Tx, campaignId: string, actorId: string | null) {
  if (!(await lockRow(tx, 'campaigns', campaignId))) return null;
  const c = await tx.campaign.findUniqueOrThrow({
    where: { id: campaignId },
    select: { feePaise: true, status: true, approvedAt: true, title: true, influencer: { select: { userId: true } } },
  });
  if (c.feePaise <= 0n) return null;
  if (c.status !== 'REJECTED' && !(c.status === 'CANCELLED' && !c.approvedAt)) return null;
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
  await tx.campaign.update({ where: { id: campaignId }, data: { feePaise: 0n } });
  return { userId: c.influencer.userId, amountPaise: c.feePaise, title: c.title };
}
