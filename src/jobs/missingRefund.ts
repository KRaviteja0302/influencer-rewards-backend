import { logger } from '../lib/logger';
import { formatINR } from '../lib/money';
import { prisma, withTx } from '../lib/prisma';
import { refundMissingPeople } from '../modules/campaigns/fees';
import { notifyUserAsync } from '../modules/notifications/service';

/** Ended count-based campaigns: gives back the money for likes (or people) that did not come. */
export async function processMissingRefunds(): Promise<{ refunded: number }> {
  const due = await prisma.campaign.findMany({
    where: {
      status: { in: ['COMPLETED', 'CANCELLED'] },
      missingRefundPaise: { gt: 0 },
      settledAt: null,
      approvedAt: { not: null },
      activitySubmissions: { none: { status: 'PENDING' } },
    },
    select: { id: true },
    orderBy: { updatedAt: 'asc' },
    take: 500,
  });
  let refunded = 0;
  for (const { id } of due) {
    try {
      const r = await withTx((tx) => refundMissingPeople(tx, id));
      if (!r) continue;
      refunded++;
      notifyUserAsync(r.userId, {
        type: 'WALLET',
        title: `${formatINR(r.amountPaise)} back in your wallet`,
        body: `"${r.title}" ended with ${r.done} of ${r.done + r.missing} ${r.unit}. The money for the ${r.missing} missing ${r.unit} is back.`,
        data: { campaignId: id },
      });
    } catch (err) {
      // One broken campaign must not stop the others; the next run tries again.
      logger.error({ err: (err as Error).message, campaignId: id }, 'missing refund failed');
    }
  }
  return { refunded };
}
