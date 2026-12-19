import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { finishIfFull, lockSlots, sendNotices, settle, withSlotTx } from '../modules/slots/allocation';

export const EXPIRY_INTERVAL_MS = 30_000;

/**
 * Every 30 seconds: ends reservations older than 15 minutes, gives the slots to waiting users and
 * closes queues of full or ended campaigns. Running it twice (or on two servers) changes nothing
 * extra, because each campaign is handled under its own row lock.
 */
export async function processReservations(now = new Date()): Promise<{ campaigns: number }> {
  const due = await prisma.$queryRaw<{ id: string; title: string }[]>`
    SELECT c.id, c.title FROM campaigns c JOIN campaign_slots s ON s.campaign_id = c.id
    WHERE EXISTS (SELECT 1 FROM campaign_reservations r WHERE r.campaign_id = c.id AND r.status = 'RESERVED'
                    AND r.submission_id IS NULL AND r.expires_at <= (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'))
       OR (c.status IN ('COMPLETED', 'CANCELLED', 'REJECTED')
           AND EXISTS (SELECT 1 FROM campaign_reservations r WHERE r.campaign_id = c.id AND r.status IN ('WAITING', 'RESERVED') AND r.submission_id IS NULL))
       OR (c.status = 'ACTIVE' AND s.total_slots > s.completed_slots + s.reserved_slots
           AND EXISTS (SELECT 1 FROM campaign_reservations r WHERE r.campaign_id = c.id AND r.status = 'WAITING'))
       OR (c.status IN ('ACTIVE', 'APPROVED', 'PAUSED') AND s.completed_slots >= s.total_slots)
    ORDER BY c.created_at LIMIT 500`;
  let campaigns = 0;
  for (const c of due) {
    try {
      const notices = await withSlotTx(c.id, async (tx) => {
        const locked = await lockSlots(tx, c.id);
        return locked ? (await settle(tx, c.id, locked, { now })).notices : [];
      });
      sendNotices(c, notices);
      await finishIfFull(c.id);
      campaigns++;
    } catch (err) {
      // One broken campaign must not stop the others; the next run tries again.
      logger.error({ err: (err as Error).message, campaignId: c.id }, 'reservation expiry failed');
    }
  }
  return { campaigns };
}
