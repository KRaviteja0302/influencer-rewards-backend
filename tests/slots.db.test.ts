import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Slot allocation against a real PostgreSQL (locks cannot be tested with fakes).
 * Needs a throwaway database whose name contains "test":
 *   TEST_DATABASE_URL=postgresql://…/influencer_test npm test
 * Without it these tests are skipped.
 */
const url = process.env.TEST_DATABASE_URL;
const usable = !!url && /\/[^/?]*test[^/?]*(\?|$)/.test(url);

describe.skipIf(!usable)('slot allocation (PostgreSQL)', () => {
  let db: typeof import('../src/lib/prisma').prisma;
  let queue: typeof import('../src/modules/slots/queue');
  let submissions: typeof import('../src/modules/activities/service');
  let processReservations: typeof import('../src/jobs/reservationExpiry').processReservations;
  const actor = {} as never;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    db = (await import('../src/lib/prisma')).prisma;
    queue = await import('../src/modules/slots/queue');
    submissions = await import('../src/modules/activities/service');
    ({ processReservations } = await import('../src/jobs/reservationExpiry'));
  });
  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE users, campaigns, system_configs CASCADE');
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  let phone = 6_000_000_000;
  async function makeUsers(n: number): Promise<string[]> {
    const rows = Array.from({ length: n }, () => ({ id: crypto.randomUUID(), phone: `+91${phone++}`, role: 'USER' as const }));
    await db.user.createMany({ data: rows });
    return rows.map((r) => r.id);
  }
  async function makeCampaign(total: number, batchSize = 50) {
    const owner = await db.user.create({ data: { phone: `+91${phone++}`, role: 'INFLUENCER', influencer: { create: { displayName: 'Creator', verificationStatus: 'VERIFIED' } } }, include: { influencer: true } });
    const c = await db.campaign.create({
      data: {
        influencerId: owner.influencer!.id,
        title: 'Likes',
        description: '',
        reelUrl: 'https://www.instagram.com/reel/abc/',
        status: 'ACTIVE',
        startDate: new Date(Date.now() - 1000),
        endDate: new Date(Date.now() + 86_400_000),
        targetTask: 'INSTAGRAM_LIKE',
        targetCount: total,
        budget: { create: { totalPaise: BigInt(total * 100) } },
        slots: { create: { totalSlots: total, batchSize } },
        activities: { create: { type: 'CUSTOM', title: 'Like the post', rewardPaise: 100n, requiresEvidence: false } },
      },
      include: { activities: true },
    });
    return { id: c.id, activityId: c.activities[0]!.id };
  }
  type C = Awaited<ReturnType<typeof makeCampaign>>;

  const submit = (c: C, userId: string, key: string = crypto.randomUUID()) =>
    submissions.createSubmission(userId, { campaignId: c.id, activityId: c.activityId }, [], key, actor) as Promise<{ id: string }>;
  const timeUp = (c: C, userId?: string) =>
    db.campaignReservation.updateMany({ where: { campaignId: c.id, userId, status: 'RESERVED', submissionId: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const statusOf = async (c: C, userId: string) => (await queue.myReservation(userId, c.id)).status;

  /** Counters match the real rows, and capacity is never exceeded. */
  async function check(c: C) {
    const s = await db.campaignSlots.findUniqueOrThrow({ where: { campaignId: c.id } });
    const held = await db.campaignReservation.findMany({ where: { campaignId: c.id, status: { in: ['RESERVED', 'COMPLETED'] } } });
    const n = (st: string) => held.filter((r) => r.status === st).length;
    expect(s.completedSlots).toBe(n('COMPLETED'));
    expect(s.reservedSlots).toBe(n('RESERVED'));
    expect(held.length).toBeLessThanOrEqual(s.totalSlots);
    expect(new Set(held.map((r) => r.slotNo)).size).toBe(held.length);
    expect(held.every((r) => r.slotNo! >= 1 && r.slotNo! <= s.totalSlots)).toBe(true);
    return { completed: s.completedSlots, reserved: s.reservedSlots, available: s.totalSlots - s.completedSlots - s.reservedSlots };
  }

  it('example: 50 slots, expired turns go to user 51 and then user 52', async () => {
    const c = await makeCampaign(50);
    const u = await makeUsers(53);
    for (const id of u.slice(0, 50)) expect((await queue.join(id, c.id)).status).toBe('RESERVED');
    expect(await queue.join(u[50]!, c.id)).toMatchObject({ status: 'WAITING', position: 1 });
    expect(await queue.join(u[51]!, c.id)).toMatchObject({ status: 'WAITING', position: 2 });
    expect(await queue.join(u[52]!, c.id)).toMatchObject({ status: 'WAITING', position: 3 });
    expect(await check(c)).toEqual({ completed: 0, reserved: 50, available: 0 });

    await timeUp(c, u[0]);
    await processReservations();
    expect(await statusOf(c, u[0]!)).toBe('EXPIRED');
    expect(await queue.myReservation(u[50]!, c.id)).toMatchObject({ status: 'RESERVED', slotNo: 1, batchNo: 1 });
    expect(await queue.myReservation(u[51]!, c.id)).toMatchObject({ status: 'WAITING', position: 1 });

    await timeUp(c, u[50]);
    await processReservations();
    expect(await statusOf(c, u[50]!)).toBe('EXPIRED');
    expect(await queue.myReservation(u[51]!, c.id)).toMatchObject({ status: 'RESERVED', slotNo: 1 });

    const s = await submit(c, u[51]!);
    expect(await queue.myReservation(u[51]!, c.id)).toMatchObject({ status: 'RESERVED', inReview: true, secondsLeft: null });
    await submissions.approve(s.id, undefined, actor);
    expect(await statusOf(c, u[51]!)).toBe('COMPLETED');

    // Completed for good: later expiries never touch it. Proof in review does not expire either.
    const inReview = await submit(c, u[1]!);
    await processReservations(new Date(Date.now() + 3_600_000));
    expect(await statusOf(c, u[51]!)).toBe('COMPLETED');
    expect((await db.campaignReservation.findUniqueOrThrow({ where: { submissionId: inReview.id } })).status).toBe('RESERVED');
    await check(c);
  });

  it('stops at the limit: queue closes, campaign is COMPLETED, nobody else can join', async () => {
    const c = await makeCampaign(3);
    const u = await makeUsers(6);
    for (const id of u.slice(0, 5)) await queue.join(id, c.id);
    const subs = await Promise.all(u.slice(0, 3).map((id) => submit(c, id)));
    await Promise.all(subs.map((s) => submissions.approve(s.id, undefined, actor)));
    expect(await check(c)).toEqual({ completed: 3, reserved: 0, available: 0 });
    expect(await statusOf(c, u[3]!)).toBe('CANCELLED');
    expect((await db.campaign.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('COMPLETED');
    await expect(queue.join(u[5]!, c.id)).rejects.toThrow('full');
    const budget = await db.campaignBudget.findUniqueOrThrow({ where: { campaignId: c.id } });
    expect(budget).toMatchObject({ spentPaise: 300n, reservedPaise: 0n });
  });

  it('1,000 users at the same moment: exactly 50 get a slot, 950 wait in a clean queue', async () => {
    const c = await makeCampaign(50);
    const u = await makeUsers(1000);
    const r = await Promise.all(u.map((id) => queue.join(id, c.id)));
    expect(r.filter((x) => x.status === 'RESERVED')).toHaveLength(50);
    expect(r.filter((x) => x.status === 'WAITING')).toHaveLength(950);
    expect(await check(c)).toEqual({ completed: 0, reserved: 50, available: 0 });
    expect(await db.campaignReservation.count({ where: { campaignId: c.id } })).toBe(1000);
  }, 120_000);

  it('the same user tapping 20 times gets one place', async () => {
    const c = await makeCampaign(5);
    const [a] = await makeUsers(1);
    await Promise.all(Array.from({ length: 20 }, () => queue.join(a!, c.id)));
    expect(await db.campaignReservation.count({ where: { campaignId: c.id } })).toBe(1);
    expect(await check(c)).toEqual({ completed: 0, reserved: 1, available: 4 });

    const key = crypto.randomUUID();
    const s = await Promise.all(Array.from({ length: 5 }, () => submit(c, a!, key).catch((e: Error) => e)));
    expect(await db.activitySubmission.count({ where: { campaignId: c.id } })).toBe(1);
    expect(s.some((x) => !(x instanceof Error))).toBe(true);
  });

  it('expiry, new users, proof and several workers at once never break capacity or order', async () => {
    const c = await makeCampaign(20);
    const u = await makeUsers(120);
    for (const id of u.slice(0, 60)) await queue.join(id, c.id);
    await timeUp(c);
    await db.campaignReservation.updateMany({ where: { campaignId: c.id, userId: { in: u.slice(0, 5) } }, data: { expiresAt: new Date(Date.now() + 600_000) } });
    await Promise.allSettled([
      processReservations(),
      processReservations(),
      processReservations(),
      ...u.slice(60).map((id) => queue.join(id, c.id)),
      ...u.slice(0, 5).map((id) => submit(c, id)),
    ]);
    expect(await check(c)).toEqual({ completed: 0, reserved: 20, available: 0 });
    // 5 kept their slots, so the 15 released ones went to the first 15 in line.
    for (const id of u.slice(20, 35)) expect(await statusOf(c, id)).toBe('RESERVED');
    expect(await statusOf(c, u[35]!)).toBe('WAITING');
    expect(await db.activitySubmission.count({ where: { campaignId: c.id } })).toBe(5);
  }, 60_000);

  it('the worker can run again without changing anything', async () => {
    const c = await makeCampaign(2);
    const u = await makeUsers(5);
    for (const id of u) await queue.join(id, c.id);
    await timeUp(c);
    await processReservations();
    const first = await db.campaignReservation.findMany({ where: { campaignId: c.id }, orderBy: { seq: 'asc' } });
    await Promise.all([processReservations(), processReservations()]);
    expect(await db.campaignReservation.findMany({ where: { campaignId: c.id }, orderBy: { seq: 'asc' } })).toEqual(first);
  });

  it('a rejected screenshot is FAILED and the next user gets the slot; the user can join again at the end', async () => {
    const c = await makeCampaign(1);
    const [a, b] = await makeUsers(2);
    await queue.join(a!, c.id);
    await queue.join(b!, c.id);
    const s = await submit(c, a!);
    await submissions.reject(s.id, 'Not clear', actor);
    expect(await statusOf(c, a!)).toBe('FAILED');
    expect(await statusOf(c, b!)).toBe('RESERVED');
    expect(await queue.join(a!, c.id)).toMatchObject({ status: 'WAITING', position: 1 });
    await check(c);
  });

  it('skips a blocked waiting user, and leaving passes the slot on', async () => {
    const c = await makeCampaign(1);
    const [a, b, d] = await makeUsers(3);
    for (const id of [a!, b!, d!]) await queue.join(id, c.id);
    await db.user.update({ where: { id: b! }, data: { status: 'SUSPENDED' } });
    await queue.leave(a!, c.id);
    expect(await statusOf(c, a!)).toBe('CANCELLED');
    expect(await statusOf(c, b!)).toBe('CANCELLED');
    expect(await statusOf(c, d!)).toBe('RESERVED');
    await check(c);
  });

  it('proof needs a slot: waiting and late users are refused', async () => {
    const c = await makeCampaign(1);
    const [a, b, d] = await makeUsers(3);
    await queue.join(a!, c.id);
    await queue.join(b!, c.id);
    await expect(submit(c, b!)).rejects.toThrow('waiting list');
    await expect(submit(c, d!)).rejects.toThrow('do not have a place');
    await timeUp(c, a);
    await expect(submit(c, a!)).rejects.toThrow('do not have a place');
    expect(await db.activitySubmission.count({ where: { campaignId: c.id } })).toBe(0);
    await processReservations();
    expect(await statusOf(c, b!)).toBe('RESERVED');
  });

  it('paused keeps the queue, cancelled empties it', async () => {
    const c = await makeCampaign(1);
    const [a, b] = await makeUsers(2);
    await queue.join(a!, c.id);
    await queue.join(b!, c.id);
    await db.campaign.update({ where: { id: c.id }, data: { status: 'PAUSED' } });
    await timeUp(c);
    await processReservations();
    expect(await statusOf(c, b!)).toBe('WAITING');
    await db.campaign.update({ where: { id: c.id }, data: { status: 'CANCELLED' } });
    await processReservations();
    expect(await statusOf(c, b!)).toBe('CANCELLED');
  });

  it('batch-wise list: 120 people = batches of 50, 50 and 20', async () => {
    const c = await makeCampaign(120);
    const u = await makeUsers(52);
    for (const id of u) await queue.join(id, c.id);
    const s = await submit(c, u[50]!);
    await submissions.approve(s.id, undefined, actor);
    const r = await queue.batches(c.id, 2, { maskPhones: true });
    expect(r.batches).toEqual([
      { batchNo: 1, total: 50, completed: 0, reserved: 50, available: 0 },
      { batchNo: 2, total: 50, completed: 1, reserved: 1, available: 48 },
      { batchNo: 3, total: 20, completed: 0, reserved: 0, available: 20 },
    ]);
    expect(r.people.map((p) => [p.slotNo, p.status])).toEqual([[51, 'COMPLETED'], [52, 'RESERVED']]);
    expect(r.people[0]!.user.id).toBe(u[50]);
    expect(r.people[0]!.user.phone).toMatch(/[*xX•]/);
  });
});
