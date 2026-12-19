import { isUniqueViolation, prisma } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';
import { maskPhone } from '../../utils/response';
import { syncOne } from '../campaigns/status';
import { availableSlots, batchOf, lockSlots, reserveNow, sendNotices, settle, withSlotTx, type SlotNotice } from './allocation';

const OPEN: ('WAITING' | 'RESERVED' | 'COMPLETED')[] = ['WAITING', 'RESERVED', 'COMPLETED'];

async function loadCampaign(campaignId: string) {
  const c = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true, title: true, status: true, startDate: true, endDate: true, slots: true, influencer: { select: { userId: true } } },
  });
  if (!c) throw ApiError.notFound('Campaign not found');
  if (!c.slots) throw ApiError.conflict('This campaign does not need a place. You can do the task directly');
  return { ...c, slots: c.slots };
}

/** My turn in this campaign: RESERVED with the time left, or WAITING with my position. */
export async function myReservation(userId: string, campaignId: string) {
  const { slots: s } = await loadCampaign(campaignId);
  const r =
    (await prisma.campaignReservation.findFirst({ where: { campaignId, userId, status: { in: OPEN } } })) ??
    (await prisma.campaignReservation.findFirst({ where: { campaignId, userId }, orderBy: { seq: 'desc' } }));
  const slots = { totalSlots: s.totalSlots, completedSlots: s.completedSlots, reservedSlots: s.reservedSlots, availableSlots: availableSlots(s) };
  const now = Date.now();
  // The worker may not have run yet: time over is time over.
  const timeOver = r?.status === 'RESERVED' && !!r.expiresAt && r.expiresAt.getTime() <= now;
  const status = timeOver ? ('EXPIRED' as const) : (r?.status ?? null);
  const holds = status === 'RESERVED' || status === 'COMPLETED';
  const ahead = r && status === 'WAITING' ? await prisma.campaignReservation.count({ where: { campaignId, status: 'WAITING', seq: { lt: r.seq } } }) : null;
  return {
    status,
    slotNo: holds ? r!.slotNo : null,
    batchNo: holds && r!.slotNo ? batchOf(r!.slotNo, s.batchSize) : null,
    /** Proof is sent and the admin is checking it. */
    inReview: status === 'RESERVED' && !!r!.submissionId,
    expiresAt: status === 'RESERVED' ? r!.expiresAt : null,
    secondsLeft: status === 'RESERVED' && r!.expiresAt ? Math.ceil((r!.expiresAt.getTime() - now) / 1000) : null,
    position: ahead === null ? null : ahead + 1,
    slots,
  };
}

/** "Start task": takes a free slot for 15 minutes, or joins the end of the waiting list. Repeating it changes nothing. */
export async function join(userId: string, campaignId: string) {
  const campaign = await loadCampaign(campaignId);
  if (campaign.influencer.userId === userId) throw ApiError.forbidden('You cannot participate in your own campaign');
  const status = await syncOne(campaign);
  if (campaign.slots.completedSlots >= campaign.slots.totalSlots) throw ApiError.conflict('This campaign is full', { reason: 'CAMPAIGN_FULL' });
  if (status !== 'ACTIVE') throw ApiError.conflict('This campaign is not open right now');

  let notices: SlotNotice[] = [];
  try {
    await withSlotTx(campaignId, async (tx) => {
      const locked = (await lockSlots(tx, campaignId))!;
      const now = await settle(tx, campaignId, locked);
      notices = now.notices;
      const open = await tx.campaignReservation.findFirst({ where: { campaignId, userId, status: { in: OPEN } }, select: { id: true } });
      if (open || now.slots.completedSlots >= now.slots.totalSlots) return;
      // settle() already gave free slots to the queue, so a slot that is still free has nobody waiting for it.
      if (availableSlots(now.slots) > 0) await reserveNow(tx, campaignId, userId, now.slots);
      else await tx.campaignReservation.create({ data: { campaignId, userId, status: 'WAITING' } });
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  sendNotices(campaign, notices);
  return myReservation(userId, campaignId);
}

/** The user gives up the slot or leaves the waiting list. Proof already sent cannot be taken back. */
export async function leave(userId: string, campaignId: string) {
  const campaign = await loadCampaign(campaignId);
  const notices = await withSlotTx(campaignId, async (tx) => {
    const locked = (await lockSlots(tx, campaignId))!;
    const r = await tx.campaignReservation.updateMany({
      where: { campaignId, userId, submissionId: null, status: { in: ['WAITING', 'RESERVED'] } },
      data: { status: 'CANCELLED', endedAt: new Date() },
    });
    return (await settle(tx, campaignId, locked, { changed: r.count > 0 })).notices;
  });
  sendNotices(campaign, notices);
  return myReservation(userId, campaignId);
}

/** Batch-wise report: every batch with its counts, and who is in the chosen batch. */
export async function batches(campaignId: string, batch: number, opts: { maskPhones: boolean }) {
  const { slots: s } = await loadCampaign(campaignId);
  const count = Math.ceil(s.totalSlots / s.batchSize);
  const batchNo = Math.min(batch, count);
  const from = (batchNo - 1) * s.batchSize + 1;
  const to = Math.min(s.totalSlots, batchNo * s.batchSize);
  const [perBatch, waiting, people] = await Promise.all([
    prisma.$queryRaw<{ batch: number; completed: number; reserved: number }[]>`
      SELECT x.batch, (count(*) FILTER (WHERE x.status = 'COMPLETED'))::int AS completed,
             (count(*) FILTER (WHERE x.status = 'RESERVED'))::int AS reserved
      FROM (SELECT ((slot_no - 1) / ${s.batchSize}::int + 1)::int AS batch, status FROM campaign_reservations
            WHERE campaign_id = ${campaignId}::uuid AND status IN ('RESERVED', 'COMPLETED')) x
      GROUP BY x.batch`,
    prisma.campaignReservation.count({ where: { campaignId, status: 'WAITING' } }),
    prisma.campaignReservation.findMany({
      where: { campaignId, status: { in: ['RESERVED', 'COMPLETED'] }, slotNo: { gte: from, lte: to } },
      orderBy: { slotNo: 'asc' },
      include: { user: { select: { id: true, phone: true, profile: { select: { fullName: true } } } } },
    }),
  ]);
  const counts = new Map(perBatch.map((b) => [b.batch, b]));
  return {
    totalSlots: s.totalSlots,
    completedSlots: s.completedSlots,
    reservedSlots: s.reservedSlots,
    availableSlots: availableSlots(s),
    waiting,
    batchSize: s.batchSize,
    batches: Array.from({ length: count }, (_, i) => {
      const total = Math.min(s.batchSize, s.totalSlots - i * s.batchSize);
      const { completed, reserved } = counts.get(i + 1) ?? { completed: 0, reserved: 0 };
      return { batchNo: i + 1, total, completed, reserved, available: total - completed - reserved };
    }),
    batchNo,
    people: people.map((p) => ({
      id: p.id,
      slotNo: p.slotNo,
      status: p.status,
      inReview: p.status === 'RESERVED' && !!p.submissionId,
      reservedAt: p.reservedAt,
      expiresAt: p.expiresAt,
      completedAt: p.status === 'COMPLETED' ? p.endedAt : null,
      user: { id: p.user.id, fullName: p.user.profile?.fullName ?? null, phone: opts.maskPhones ? maskPhone(p.user.phone) : p.user.phone },
    })),
  };
}
