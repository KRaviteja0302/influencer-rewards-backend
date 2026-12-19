import type { CampaignStatus, Prisma } from '@prisma/client';
import { prisma, withTx, type Tx } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';
import { notifyUserAsync } from '../notifications/service';

/**
 * Slot allocation for count-based campaigns (e.g. 50 likes = 50 slots).
 *
 * Rules:
 *  - every change runs inside withTx with the campaign_slots row locked FOR UPDATE, so two requests
 *    can never take the same slot;
 *  - counters are recounted from the reservations after a change, so they cannot drift;
 *  - the database also refuses more holders than slots (CHECK) and two holders of one slot (unique index).
 *
 * Lock order everywhere: submission → campaign_slots → budget → wallet.
 */

export const RESERVATION_MINUTES = 15;
/** Waiting users moved into slots per round. */
const ALLOCATE_CHUNK = 200;
/** Campaign is over: nobody can wait or hold a slot without proof. PAUSED keeps the queue. */
const ENDED: CampaignStatus[] = ['COMPLETED', 'CANCELLED', 'REJECTED'];

export interface SlotCounters {
  totalSlots: number;
  completedSlots: number;
  reservedSlots: number;
  batchSize: number;
}

export function availableSlots(s: Pick<SlotCounters, 'totalSlots' | 'completedSlots' | 'reservedSlots'>): number {
  return s.totalSlots - s.completedSlots - s.reservedSlots;
}

/** Slot 1–50 = batch 1, 51–100 = batch 2 … (for a batch size of 50). */
export function batchOf(slotNo: number, batchSize: number): number {
  return Math.ceil(slotNo / batchSize);
}

/** Messages to send after the transaction is committed. */
export interface SlotNotice {
  userId: string;
  kind: 'YOUR_TURN' | 'EXPIRED' | 'FULL' | 'ENDED';
}

export function sendNotices(campaign: { id: string; title: string }, notices: SlotNotice[]) {
  const text: Record<SlotNotice['kind'], { title: string; body: string }> = {
    YOUR_TURN: { title: 'It is your turn!', body: `A place is open in "${campaign.title}". Finish the task in ${RESERVATION_MINUTES} minutes.` },
    EXPIRED: { title: 'Time is over', body: `Your ${RESERVATION_MINUTES} minutes for "${campaign.title}" ended. You can join again.` },
    FULL: { title: 'Campaign is full', body: `"${campaign.title}" got everyone it needed. Please try another campaign.` },
    ENDED: { title: 'Campaign ended', body: `"${campaign.title}" has ended. Please try another campaign.` },
  };
  for (const n of notices) notifyUserAsync(n.userId, { type: 'CAMPAIGN', ...text[n.kind], data: { campaignId: campaign.id } });
}

/** Last slot change of each campaign on this server; the next one starts after it. */
const lastTurn = new Map<string, Promise<unknown>>();

/**
 * Transaction that changes the slots of one campaign. Requests for the same campaign take turns here,
 * in order, so a crowd waits in memory and does not use up every database connection waiting for the
 * row lock. The row lock still protects against other servers.
 */
export function withSlotTx<T>(campaignId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const run = () => withTx(fn, { maxWait: 45_000 });
  const turn = (lastTurn.get(campaignId) ?? Promise.resolve()).then(run, run);
  lastTurn.set(campaignId, turn);
  const clear = () => {
    if (lastTurn.get(campaignId) === turn) lastTurn.delete(campaignId);
  };
  turn.then(clear, clear);
  return turn;
}

interface RawCounters {
  total: number;
  completed: number;
  reserved: number;
  batch: number;
}
const counters = (r: RawCounters): SlotCounters => ({ totalSlots: r.total, completedSlots: r.completed, reservedSlots: r.reserved, batchSize: r.batch });

/** Locks the campaign's counters. Null = not a count-based campaign. */
export async function lockSlots(tx: Tx, campaignId: string): Promise<SlotCounters | null> {
  const rows = await tx.$queryRaw<RawCounters[]>`
    SELECT total_slots AS total, completed_slots AS completed, reserved_slots AS reserved, batch_size AS batch
    FROM campaign_slots WHERE campaign_id = ${campaignId}::uuid FOR UPDATE`;
  return rows[0] ? counters(rows[0]) : null;
}

/** Saves the counters from the real reservations. Call with the row locked. */
export async function recount(tx: Tx, campaignId: string): Promise<SlotCounters> {
  const rows = await tx.$queryRaw<RawCounters[]>`
    UPDATE campaign_slots SET
      completed_slots = (SELECT count(*) FROM campaign_reservations WHERE campaign_id = ${campaignId}::uuid AND status = 'COMPLETED'),
      reserved_slots = (SELECT count(*) FROM campaign_reservations WHERE campaign_id = ${campaignId}::uuid AND status = 'RESERVED'),
      updated_at = (now() AT TIME ZONE 'UTC')
    WHERE campaign_id = ${campaignId}::uuid
    RETURNING total_slots AS total, completed_slots AS completed, reserved_slots AS reserved, batch_size AS batch`;
  return counters(rows[0]!);
}

/** The lowest free slot numbers, so an expired user's number goes to the next person. */
async function freeSlotNumbers(tx: Tx, campaignId: string, s: SlotCounters, n: number): Promise<number[]> {
  const upTo = Math.min(s.totalSlots, s.completedSlots + s.reservedSlots + n);
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT g.n::int AS n FROM generate_series(1, ${upTo}::int) AS g(n)
    WHERE NOT EXISTS (
      SELECT 1 FROM campaign_reservations r
      WHERE r.campaign_id = ${campaignId}::uuid AND r.slot_no = g.n AND r.status IN ('RESERVED', 'COMPLETED'))
    ORDER BY g.n LIMIT ${n}::int`;
  return rows.map((r) => r.n);
}

function reservedData(slotNo: number, now: Date) {
  return { status: 'RESERVED' as const, slotNo, reservedAt: now, expiresAt: new Date(now.getTime() + RESERVATION_MINUTES * 60_000) };
}

/** Gives the next free slot to a user who has no open turn. Call with the row locked and a slot free. */
export async function reserveNow(tx: Tx, campaignId: string, userId: string, s: SlotCounters): Promise<string> {
  const [slotNo] = await freeSlotNumbers(tx, campaignId, s, 1);
  if (!slotNo) throw ApiError.conflict('All places are taken right now');
  const r = await tx.campaignReservation.create({ data: { campaignId, userId, ...reservedData(slotNo, new Date()) } });
  await recount(tx, campaignId);
  return r.id;
}

/** Gives free slots to the earliest waiting users. Users who may not take part any more are skipped. */
async function allocateToQueue(tx: Tx, campaignId: string, start: SlotCounters, now: Date, notices: SlotNotice[]): Promise<SlotCounters> {
  let s = start;
  while (availableSlots(s) > 0) {
    const waiting = await tx.campaignReservation.findMany({
      where: { campaignId, status: 'WAITING' },
      orderBy: { seq: 'asc' },
      take: Math.min(availableSlots(s), ALLOCATE_CHUNK),
      select: { id: true, userId: true, user: { select: { status: true, role: true } } },
    });
    if (waiting.length === 0) break;
    const submitted = await tx.activitySubmission.findMany({
      where: { campaignId, userId: { in: waiting.map((w) => w.userId) }, status: { in: ['PENDING', 'APPROVED'] } },
      select: { userId: true },
    });
    const done = new Set(submitted.map((x) => x.userId));
    const isEligible = (w: (typeof waiting)[number]) => w.user.status === 'ACTIVE' && w.user.role === 'USER' && !done.has(w.userId);
    const skipped = waiting.filter((w) => !isEligible(w));
    if (skipped.length) {
      await tx.campaignReservation.updateMany({ where: { id: { in: skipped.map((w) => w.id) } }, data: { status: 'CANCELLED', endedAt: now } });
    }
    const eligible = waiting.filter(isEligible);
    if (eligible.length === 0) continue;
    const numbers = await freeSlotNumbers(tx, campaignId, s, eligible.length);
    for (const [i, w] of eligible.entries()) {
      await tx.campaignReservation.update({ where: { id: w.id }, data: reservedData(numbers[i]!, now) });
      notices.push({ userId: w.userId, kind: 'YOUR_TURN' });
    }
    s = await recount(tx, campaignId);
  }
  return s;
}

/** Ends matching open reservations and returns who they belonged to. */
async function endOpen(tx: Tx, where: Prisma.CampaignReservationWhereInput, status: 'EXPIRED' | 'CANCELLED', now: Date): Promise<string[]> {
  const rows = await tx.campaignReservation.updateManyAndReturn({ where, data: { status, endedAt: now }, select: { userId: true } });
  return rows.map((r) => r.userId);
}

/**
 * Brings a locked campaign up to date: ends reservations older than 15 minutes, gives their slots to
 * the queue, and closes the queue when the campaign is full or over. Safe to run any number of times.
 */
export async function settle(
  tx: Tx,
  campaignId: string,
  locked: SlotCounters,
  opts: { now?: Date; keepUserId?: string; changed?: boolean } = {},
): Promise<{ slots: SlotCounters; notices: SlotNotice[] }> {
  const now = opts.now ?? new Date();
  const notices: SlotNotice[] = [];

  const expired = await endOpen(
    tx,
    {
      campaignId,
      status: 'RESERVED',
      submissionId: null,
      expiresAt: { lte: now },
      ...(opts.keepUserId ? { userId: { not: opts.keepUserId } } : {}),
    },
    'EXPIRED',
    now,
  );
  for (const userId of expired) notices.push({ userId, kind: 'EXPIRED' });
  let changed = opts.changed === true || expired.length > 0;

  const { status } = await tx.campaign.findUniqueOrThrow({ where: { id: campaignId }, select: { status: true } });
  if (ENDED.includes(status)) {
    const ended = await endOpen(tx, { campaignId, submissionId: null, status: { in: ['WAITING', 'RESERVED'] } }, 'CANCELLED', now);
    for (const userId of ended) notices.push({ userId, kind: 'ENDED' });
    changed ||= ended.length > 0;
  }

  let slots = changed ? await recount(tx, campaignId) : locked;
  if (slots.completedSlots >= slots.totalSlots) {
    const left = await endOpen(tx, { campaignId, status: 'WAITING' }, 'CANCELLED', now);
    for (const userId of left) notices.push({ userId, kind: 'FULL' });
  } else if (status === 'ACTIVE') {
    slots = await allocateToQueue(tx, campaignId, slots, now, notices);
  }
  return { slots, notices };
}

/** A full campaign (every slot COMPLETED) is finished. Runs after the commit; safe to repeat. */
export async function finishIfFull(campaignId: string): Promise<boolean> {
  const c = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { title: true, slots: true, influencer: { select: { userId: true } } },
  });
  if (!c?.slots || c.slots.completedSlots < c.slots.totalSlots) return false;
  const r = await prisma.campaign.updateMany({
    where: { id: campaignId, status: { in: ['ACTIVE', 'APPROVED', 'PAUSED'] } },
    data: { status: 'COMPLETED' },
  });
  if (r.count !== 1) return false;
  notifyUserAsync(c.influencer.userId, {
    type: 'CAMPAIGN',
    title: 'Campaign completed',
    body: `"${c.title}" got all ${c.slots.totalSlots} people.`,
    data: { campaignId },
  });
  return true;
}

// ───────────────────────────── Used by the submission flow ─────────────────────────────

/**
 * Before proof is saved: the user must hold a slot. `receivedAt` is when the request arrived, so proof
 * sent in time still counts if saving is slow. Someone without a turn gets one when a slot is free and
 * nobody is waiting (older app versions send proof without joining). Null = not a count-based campaign.
 */
export async function claimSlotForProof(tx: Tx, campaignId: string, userId: string, receivedAt: Date) {
  const locked = await lockSlots(tx, campaignId);
  if (!locked) return null;
  const inTime = await tx.campaignReservation.findFirst({
    where: { campaignId, userId, status: 'RESERVED', submissionId: null, expiresAt: { gt: receivedAt } },
    select: { id: true },
  });
  const { slots, notices } = await settle(tx, campaignId, locked, { keepUserId: inTime ? userId : undefined });
  const mine = await tx.campaignReservation.findFirst({
    where: { campaignId, userId, status: { in: ['WAITING', 'RESERVED', 'COMPLETED'] } },
    select: { id: true, status: true, submissionId: true },
  });
  if (mine?.status === 'RESERVED' && !mine.submissionId) return { reservationId: mine.id, notices };
  if (mine?.status === 'WAITING') {
    throw ApiError.conflict('All places are taken right now. You are in the waiting list and we will tell you when it is your turn.', { reason: 'SLOT_WAITING' });
  }
  if (mine) throw ApiError.conflict('You have already done this task');
  if (availableSlots(slots) <= 0) {
    throw ApiError.conflict('You do not have a place now. Open the campaign and tap "Start task" to join.', { reason: 'SLOT_REQUIRED' });
  }
  return { reservationId: await reserveNow(tx, campaignId, userId, slots), notices };
}

/** Proof is saved: the 15-minute timer stops and the slot is held until an admin checks it. */
export async function attachProof(tx: Tx, reservationId: string, submissionId: string) {
  await tx.campaignReservation.update({ where: { id: reservationId }, data: { submissionId, expiresAt: null } });
}

/** Admin approved: COMPLETED for good. Admin rejected: FAILED, and the slot goes to the next person. */
export async function finishSlot(tx: Tx, campaignId: string, submissionId: string, result: 'COMPLETED' | 'FAILED'): Promise<SlotNotice[]> {
  const locked = await lockSlots(tx, campaignId);
  if (!locked) return [];
  const now = new Date();
  const r = await tx.campaignReservation.updateMany({ where: { submissionId, status: 'RESERVED' }, data: { status: result, endedAt: now } });
  return (await settle(tx, campaignId, locked, { now, changed: r.count > 0 })).notices;
}
