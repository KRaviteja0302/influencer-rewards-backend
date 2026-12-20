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
    // Notifications of the previous test may still be saving and can deadlock with TRUNCATE: try again.
    for (let i = 0; ; i++) {
      try {
        await db.$executeRawUnsafe('TRUNCATE users, campaigns, system_configs CASCADE');
        return;
      } catch (err) {
        if (i >= 5 || !String(err).includes('40P01')) throw err;
      }
    }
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

  it('paused: a user who already started can finish, nobody new can start', async () => {
    const c = await makeCampaign(3);
    const [a, b, late] = await makeUsers(3);
    await queue.join(a!, c.id);
    await queue.join(late!, c.id);
    await db.campaign.update({ where: { id: c.id }, data: { status: 'PAUSED' } });
    await timeUp(c, late!);
    await expect(queue.join(b!, c.id)).rejects.toThrow(/not open/);
    await expect(submit(c, b!)).rejects.toThrow(/not accepting/);
    await expect(submit(c, late!)).rejects.toThrow(/not accepting/);
    await submit(c, a!);
    expect((await queue.myReservation(a!, c.id)).inReview).toBe(true);
    await check(c);
  });

  it('campaign list is fair: furthest from target first, taken lower, already done last', async () => {
    const { listPublic } = await import('../src/modules/campaigns/service');
    const order = async (userId: string) => (await listPublic({ page: 1, limit: 20, order: 'desc' } as never, userId)).data.map((x) => x.id);
    const half = await makeCampaign(4);
    const done = await makeCampaign(10);
    const full2 = await makeCampaign(1);
    const full = await makeCampaign(1);
    const empty = await makeCampaign(4);
    const [me, u1, u2, fresh] = await makeUsers(4);
    await queue.join(u1!, half.id);
    await queue.join(u2!, half.id);
    await queue.join(u1!, full.id);
    await queue.join(u2!, full2.id);
    await queue.join(me!, done.id);
    await submit(done, me!);
    expect(await order(me!)).toEqual([empty.id, half.id, full2.id, full.id, done.id]);
    // Someone who did nothing yet sees the 10% one before the 50% one.
    expect(await order(fresh!)).toEqual([empty.id, done.id, half.id, full2.id, full.id]);
    // u1 holds the only slot of "full", so for u1 it is not "taken": it comes before full2.
    expect(await order(u1!)).toEqual([empty.id, done.id, half.id, full.id, full2.id]);
    const p2 = await listPublic({ page: 2, limit: 2, order: 'desc' } as never, me!);
    expect(p2.data.map((x) => x.id)).toEqual([full2.id, full.id]);
  });

  it('campaign list: my status and people count; rejected can be tried again, accepted is hidden', async () => {
    const { listPublic } = await import('../src/modules/campaigns/service');
    const list = async (userId: string) => {
      const r = await listPublic({ page: 1, limit: 20, order: 'desc' } as never, userId);
      expect(r.meta.total).toBe(r.data.length);
      return r.data as { id: string; myProgress: { submissionStatus: string; count: number }[]; people: object }[];
    };
    const c = await makeCampaign(4);
    const [me, other] = await makeUsers(2);
    await queue.join(me!, c.id);
    const first = await submit(c, me!);
    expect((await list(me!))[0]).toMatchObject({ myProgress: [{ submissionStatus: 'PENDING', count: 1 }], people: { joined: 1, left: 3 } });
    expect((await list(other!))[0]).toMatchObject({ myProgress: [], people: { joined: 1, left: 3 } });

    await submissions.reject(first.id, 'Not clear', actor);
    expect((await list(me!))[0]).toMatchObject({ myProgress: [{ submissionStatus: 'REJECTED', count: 1 }], people: { joined: 0, left: 4 } });

    await queue.join(me!, c.id);
    const again = await submit(c, me!);
    await submissions.approve(again.id, undefined, actor);
    expect(await list(me!)).toEqual([]);
    expect((await list(other!)).map((x) => x.id)).toEqual([c.id]);

    // A link without a count: places come from the money that is left.
    await db.campaignReservation.deleteMany({ where: { campaignId: c.id } });
    await db.campaignSlots.delete({ where: { campaignId: c.id } });
    expect((await list(other!))[0]).toMatchObject({ people: { joined: 1, left: 3 } });
  });

  it('influencers start at once; only an admin can block and allow again', async () => {
    const influencers = await import('../src/modules/influencers/service');
    const [u] = await makeUsers(1);
    const inf = await influencers.register(u!, { displayName: 'Asha' }, actor);
    expect(inf.verificationStatus).toBe('VERIFIED');
    await influencers.updateSocial(u!, { instagramHandle: 'asha', instagramProfileUrl: 'https://www.instagram.com/asha/' }, actor);
    expect((await influencers.getMe(u!)).verificationStatus).toBe('VERIFIED');

    await influencers.verify(inf.id, { decision: 'REJECTED', reason: 'Fake links' }, actor);
    // Saving the profile again does not unblock.
    expect((await influencers.updateMe(u!, { displayName: 'Asha R' })).verificationStatus).toBe('REJECTED');
    await influencers.updateSocial(u!, { instagramHandle: 'asha2', instagramProfileUrl: 'https://www.instagram.com/asha2/' }, actor);
    expect((await influencers.getMe(u!)).verificationStatus).toBe('REJECTED');
    const { create } = await import('../src/modules/campaigns/service');
    await expect(create(u!, { title: 'T', reelUrl: 'https://www.instagram.com/reel/abc/' } as never, actor)).rejects.toThrow('blocked');

    await influencers.verify(inf.id, { decision: 'VERIFIED' }, actor);
    expect((await influencers.getMe(u!)).verificationStatus).toBe('VERIFIED');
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

  it('account deletion: waits for open work, then removes personal data and keeps money records', async () => {
    const { deleteUser } = await import('../src/modules/admin/service');
    const { requestOtp, requestDeletionByOtp } = await import('../src/modules/auth/service');
    const { hashOtp } = await import('../src/modules/auth/otp');
    const admin = { id: crypto.randomUUID(), role: 'ADMIN', admin: { isSuperAdmin: true, permissions: [] } } as never;
    const c = await makeCampaign(2);
    const [a] = await makeUsers(1);
    const { phone: aPhone } = await db.user.findUniqueOrThrow({ where: { id: a! } });
    await db.userProfile.create({ data: { userId: a!, fullName: 'Ravi', upiId: 'ravi@okaxis' } });
    await queue.join(a!, c.id);
    const s = await submit(c, a!);
    await db.activitySubmission.update({ where: { id: s.id }, data: { instagramUsername: 'ravi', note: 'hi' } });
    await db.evidenceFile.create({ data: { submissionId: s.id, storageKey: 'evidence/none', url: 'x', mimeType: 'image/png', sizeBytes: 1, sha256: 'x' } });

    // A suspended user can still ask on the website; a wrong code or an unknown number changes nothing.
    await db.user.update({ where: { id: a! }, data: { status: 'SUSPENDED' } });
    await expect(requestOtp(aPhone)).rejects.toThrow(/suspended/);
    const meta = { ip: null, userAgent: null };
    const code = async (phone: string) => {
      await db.otpCode.create({ data: { phone, codeHash: hashOtp(phone, '123456'), expiresAt: new Date(Date.now() + 60_000) } });
    };
    await code(aPhone);
    await expect(requestDeletionByOtp(aPhone, '000000', undefined, meta)).rejects.toThrow(/Incorrect/);
    expect((await requestDeletionByOtp(aPhone, '123456', 'bye', meta)).deletionRequestedAt).toBeTruthy();
    await code('+916999999999');
    await expect(requestDeletionByOtp('+916999999999', '123456', undefined, meta)).rejects.toThrow(/no account/);
    expect(await db.user.count({ where: { phone: '+916999999999' } })).toBe(0);

    await expect(deleteUser(a!, 'asked', admin, actor)).rejects.toThrow(/1 screenshot/);
    await submissions.approve(s.id, undefined, actor);
    await deleteUser(a!, 'asked', admin, actor);
    const u = await db.user.findUniqueOrThrow({ where: { id: a! }, include: { profile: true, wallet: { include: { transactions: true } } } });
    expect(u).toMatchObject({ status: 'DELETED', profile: { fullName: null, upiId: null } });
    expect(u.phone).toMatch(/^DEL/);
    expect(u.wallet!.transactions.length).toBeGreaterThan(0);
    expect(await db.evidenceFile.count()).toBe(0);
    expect(await db.activitySubmission.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ status: 'APPROVED', instagramUsername: null, note: null });
  });

  it('money: one price per app, admin decides rewards and budget, and the audit adds up', async () => {
    const campaigns = await import('../src/modules/campaigns/service');
    const { adminMoneyAudit } = await import('../src/modules/analytics/service');
    const { applyLedgerOp, lockWallet } = await import('../src/modules/wallet/ledger');
    const { invalidateConfigCache } = await import('../src/services/systemConfig');
    const { withTx } = await import('../src/lib/prisma');
    const set = async (key: string, value: object | number) => {
      await db.systemConfig.upsert({ where: { key }, create: { key, value }, update: { value } });
      invalidateConfigCache();
    };
    const fees = { INSTAGRAM: 3000, YOUTUBE: 10_000, FACEBOOK: 10_000, GOOGLE_REVIEW: 8000, X: 10_000 };
    const task = { enabled: false, size: 50, pricePaise: 2000, maxPacks: 20 };
    await set('campaign.feesPaise', fees);
    // The old price saved here (₹20) must not be used any more.
    await set('campaign.countTasks', { INSTAGRAM_LIKE: { ...task, enabled: true, size: 20 }, YOUTUBE_SHORT: task, YOUTUBE_LONG: { ...task, watchMinutes: 15 } });
    await set('campaign.rewardsPaise', { INSTAGRAM: 100, YOUTUBE: 1000, FACEBOOK: 1000, X: 1000, GOOGLE_VISIT: 0 });
    await set('campaign.defaultBudgetPaise', 100_000_000); // old setting, must not matter
    await set('campaign.platformFee', { type: 'FIXED', value: 1000 });
    await set('campaign.autoApprove', true as never);
    const owner = await db.user.create({ data: { phone: `+91${phone++}`, role: 'INFLUENCER', influencer: { create: { displayName: 'Payer', verificationStatus: 'VERIFIED' } }, wallet: { create: {} } } });
    const ref = crypto.randomUUID();
    await withTx(async (tx) => {
      await applyLedgerOp(tx, await lockWallet(tx, owner.id), { kind: 'TOPUP_CREDIT', amount: 50_000n }, { key: `topup:${ref}`, description: 'Top-up', referenceType: 'WALLET_TOPUP', referenceId: ref, createdById: null });
    });

    // Instagram price ₹30 → 20 likes ₹30, 40 likes ₹60.
    const shown = (await campaigns.fees({ id: owner.id, role: 'INFLUENCER' } as never)).countTasks[0]!;
    expect(shown.options.slice(0, 2)).toEqual([{ count: 20, pricePaise: 3000, platformFeePaise: 1000 }, { count: 40, pricePaise: 6000, platformFeePaise: 2000 }]);
    const likes = (await campaigns.create(owner.id, { title: 'Likes', reelUrl: 'https://www.instagram.com/reel/abc/', target: { task: 'INSTAGRAM_LIKE', count: 20 }, expectedTotalPaise: 3000 } as never, actor)) as { id: string };

    // An influencer who asks for a huge reward and budget gets the admin's values.
    const yt = (await campaigns.create(
      owner.id,
      { title: 'Video', reelUrl: 'https://youtu.be/dQw4w9WgXcQ', rewardPaise: 99_999, budgetPaise: 100_000_000, activities: [{ type: 'LIKE', title: 'Like it', rewardPaise: 99_999 }], expectedTotalPaise: 10_000 } as never,
      actor,
    )) as { id: string };
    const b = await db.campaignBudget.findUniqueOrThrow({ where: { campaignId: yt.id }, include: { campaign: { include: { activities: true } } } });
    expect(Number(b.totalPaise)).toBe(9000); // (₹100 − ₹10 fee) ÷ ₹10 = 9 users
    expect(b.campaign.activities.map((a) => Number(a.rewardPaise))).toEqual([1000]);

    // One like is approved, one more is waiting.
    const [u1, u2] = await makeUsers(2);
    const activityId = (await db.campaignActivity.findFirstOrThrow({ where: { campaignId: likes.id } })).id;
    await db.campaignActivity.update({ where: { id: activityId }, data: { requiresEvidence: false } });
    const c = { id: likes.id, activityId };
    const s1 = await submit(c, u1!);
    const s2 = await submit(c, u2!);
    await submissions.approve(s1.id, undefined, actor);

    // ₹30 − ₹10 platform fee = ₹20 for 20 users.
    expect(Number((await db.campaignActivity.findUniqueOrThrow({ where: { id: activityId } })).rewardPaise)).toBe(100);

    const audit = await adminMoneyAudit({});
    // Income ₹30 + ₹100 = ₹130, of which ₹20 platform fee. ₹1 reward → profit ₹129.
    expect(audit.period).toMatchObject({ topupsPaise: 50_000, incomePaise: 13_000, platformFeesPaise: 2000, rewardsPaidPaise: 100, rewardsWaitingPaise: 100, profitPaise: 12_900 });
    // Bank ₹500 − influencer wallet ₹370 − user wallets ₹2 − still to pay (18 likes ₹18 + video ₹90) = ₹20.
    expect(audit.now).toMatchObject({ bankShouldHavePaise: 50_000, liveRewardsPaise: 10_800, yoursPaise: 2000 });
    expect(audit.now.influencerBalance.totalPaise).toBe(37_000);

    // ── ended early: the refund waits for the open screenshot, then comes exactly once ──
    const { processMissingRefunds } = await import('../src/jobs/missingRefund');
    const walletOf = async () => Number((await db.wallet.findUniqueOrThrow({ where: { userId: owner.id } })).availablePaise);
    await processMissingRefunds();
    expect(await walletOf()).toBe(37_000); // still live
    await campaigns.cancel(owner.id, likes.id, actor);
    await processMissingRefunds();
    expect(await walletOf()).toBe(37_000); // one screenshot is not checked yet
    expect((await adminMoneyAudit({})).now.yoursPaise).toBe(2000);
    await submissions.approve(s2.id, undefined, actor);
    await Promise.all([processMissingRefunds(), processMissingRefunds(), processMissingRefunds()]);
    await processMissingRefunds();
    // 2 of 20 likes came: 18 × ₹1 back, the ₹10 fee stays.
    expect(await walletOf()).toBe(38_800);
    expect(await db.campaign.findUniqueOrThrow({ where: { id: likes.id } })).toMatchObject({ refundedPaise: 1800n, platformFeePaise: 1000n });
    const after = await adminMoneyAudit({});
    expect(after.period).toMatchObject({ refundsPaise: 1800, platformFeesPaise: 2000, incomePaise: 11_200 });
    expect(after.now).toMatchObject({ liveRewardsPaise: 9000, yoursPaise: 2000 });

    // ── the user's example: ₹30 for 50 likes = ₹0.40 each ──
    await set('campaign.countTasks', { INSTAGRAM_LIKE: { ...task, enabled: true, size: 50 }, YOUTUBE_SHORT: task, YOUTUBE_LONG: { ...task, watchMinutes: 15 } });
    await set('campaign.autoApprove', false as never);
    const body = { title: 'Fifty', reelUrl: 'https://www.instagram.com/reel/abc/', target: { task: 'INSTAGRAM_LIKE', count: 50 }, expectedTotalPaise: 3000 };
    const fifty = (await campaigns.create(owner.id, body as never, actor)) as { id: string };
    const rewardOf = async () => Number((await db.campaignActivity.findFirstOrThrow({ where: { campaignId: fifty.id } })).rewardPaise);
    expect(await rewardOf()).toBe(40);
    expect(await walletOf()).toBe(35_800);

    // Rejected: everything back. Sent again after a price change: today's price and share. Cancelled before approval: everything back.
    const { reject } = await import('../src/modules/approvals/service');
    await reject(fifty.id, 'Wrong link', actor);
    expect(await walletOf()).toBe(38_800);
    await set('campaign.feesPaise', { ...fees, INSTAGRAM: 6000 });
    await campaigns.update(owner.id, fifty.id, { title: 'Fifty again' } as never, actor);
    expect(await walletOf()).toBe(32_800);
    expect(await rewardOf()).toBe(100);
    await campaigns.cancel(owner.id, fifty.id, actor);
    await processMissingRefunds();
    expect(await walletOf()).toBe(38_800);

    // Nothing left for users: refused, and no money is taken.
    await set('campaign.feesPaise', { ...fees, INSTAGRAM: 1000 });
    await expect(campaigns.create(owner.id, { ...body, expectedTotalPaise: 1000 } as never, actor)).rejects.toThrow('price is set too low');
    expect(await walletOf()).toBe(38_800);

    // ── links without a count can never pay out more than the price after the fee ──
    const rewards = { INSTAGRAM: 100, YOUTUBE: 1000, FACEBOOK: 1000, X: 1000, GOOGLE_VISIT: 3000 };
    const google = { title: 'Cafe', reelUrl: 'https://maps.app.goo.gl/abcDEF123', expectedTotalPaise: 8000 };
    const potOf = async (id: string) => {
      const x = await db.campaign.findUniqueOrThrow({ where: { id }, include: { budget: true, activities: true } });
      return { total: Number(x.budget!.totalPaise), rewards: x.activities.map((a) => Number(a.rewardPaise)).sort((m, n) => m - n) };
    };
    await set('campaign.rewardsPaise', rewards);
    const visit = (await campaigns.create(owner.id, google as never, actor)) as { id: string };
    expect(await potOf(visit.id)).toEqual({ total: 6000, rewards: [0, 3000] }); // (₹80 − ₹10) → 2 visits of ₹30
    // Sent again after the price went down: fewer visits.
    await reject(visit.id, 'Wrong place', actor);
    await set('campaign.feesPaise', { ...fees, GOOGLE_REVIEW: 5000, FACEBOOK: 1500 });
    await campaigns.update(owner.id, visit.id, { title: 'Cafe again' } as never, actor);
    expect((await potOf(visit.id)).total).toBe(3000);
    // Too little for a paid visit: only the unpaid review is posted.
    await set('campaign.rewardsPaise', { ...rewards, GOOGLE_VISIT: 4500 });
    const review = (await campaigns.create(owner.id, { ...google, expectedTotalPaise: 5000 } as never, actor)) as { id: string };
    expect(await potOf(review.id)).toEqual({ total: 0, rewards: [0] });
    // ₹15 − ₹10 = ₹5 cannot pay one ₹10 reward: refused.
    await expect(campaigns.create(owner.id, { title: 'Post', reelUrl: 'https://www.facebook.com/page/posts/1', expectedTotalPaise: 1500 } as never, actor)).rejects.toThrow('price is set too low');
    invalidateConfigCache();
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

  it('support message: the admin sees it, replies, and the user gets the answer', async () => {
    const support = await import('../src/modules/support/service');
    const query = { page: 1, limit: 20, order: 'desc' as const };
    const [user] = await makeUsers(1);
    const { id } = await support.createTicket(user!, { subject: 'Reward not credited', message: 'I sent my screenshot yesterday' }, actor);
    const open = await support.adminList({ ...query, status: 'OPEN', q: 'SCREENSHOT' });
    expect(open.meta.total).toBe(1);
    expect(open.data[0]).toMatchObject({ id, subject: 'Reward not credited', status: 'OPEN', reply: null, user: { id: user } });

    await support.reply(id, 'Your reward is added now', actor);
    expect((await support.adminList({ ...query, status: 'OPEN' })).meta.total).toBe(0);
    expect((await support.adminList({ ...query, status: 'DONE' })).data[0]).toMatchObject({ id, reply: 'Your reward is added now' });
    await expect.poll(() => db.notification.findFirst({ where: { userId: user } })).toMatchObject({ title: 'Reply: Reward not credited', body: 'Your reward is added now' });

    const second = await support.createTicket(user!, { subject: 'Thanks', message: 'All good now, thank you' }, actor);
    expect(await support.markDone(second.id, actor)).toMatchObject({ status: 'DONE', reply: null });
    await expect(support.markDone(crypto.randomUUID(), actor)).rejects.toThrow('Message not found');
  });
});
