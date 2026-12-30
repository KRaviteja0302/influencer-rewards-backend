import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** PIN login against a real PostgreSQL. Needs TEST_DATABASE_URL (a database named …test…), else skipped. */
const url = process.env.TEST_DATABASE_URL;
const usable = !!url && /\/[^/?]*test[^/?]*(\?|$)/.test(url);

describe.skipIf(!usable)('PIN login (PostgreSQL)', () => {
  let db: typeof import('../src/lib/prisma').prisma;
  let pins: typeof import('../src/modules/auth/pinService');
  let withdrawals: typeof import('../src/modules/withdrawals/service');
  const meta = { ip: '10.0.0.1', userAgent: 'test' };
  const phoneA = '+919800000001';
  const myPhone = 'device-aaaaaaaaaaaaaaaa';
  const otherPhone = 'device-bbbbbbbbbbbbbbbb';

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    db = (await import('../src/lib/prisma')).prisma;
    pins = await import('../src/modules/auth/pinService');
    withdrawals = await import('../src/modules/withdrawals/service');
  });
  beforeEach(async () => {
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

  const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);

  it('new number: PIN makes the account and signs in; the PIN is not stored as is', async () => {
    expect(await pins.pinStatus(phoneA)).toEqual({ hasAccount: false, hasPin: false });
    expect(await code(pins.setupPin(phoneA, '1234', myPhone, undefined, meta))).toMatch(/^VALIDATION_ERROR: This PIN is too easy/);
    const r = await pins.setupPin(phoneA, '2580', myPhone, 'INFLUENCER', meta);
    expect(r).toMatchObject({ status: 'LOGGED_IN', isNewUser: true, user: { phone: phoneA, role: 'INFLUENCER', hasPin: true } });
    if (r.status !== 'LOGGED_IN') throw new Error('not logged in');
    expect(r.accessToken).toBeTruthy();
    const row = await db.user.findUniqueOrThrow({ where: { phone: phoneA } });
    expect(row.pinHash).not.toContain('2580');
    expect(row.pinChangedAt).toBeNull();
    expect(await pins.pinStatus(phoneA)).toEqual({ hasAccount: true, hasPin: true });
    expect(await code(pins.setupPin(phoneA, '1357', otherPhone, undefined, meta))).toMatch(/^CONFLICT: This number already has a PIN/);
  });

  it('wrong PINs count down, the 5th locks, even the right PIN waits, and a good login clears it', async () => {
    await pins.setupPin(phoneA, '2580', myPhone, undefined, meta);
    expect(await code(pins.loginWithPin(phoneA, '1111', myPhone, meta))).toBe('BAD_REQUEST: Wrong PIN. 4 tries left.');
    expect(await code(pins.loginWithPin(phoneA, '2580', myPhone, meta))).toBe('OK');
    for (const left of [4, 3, 2, 1]) {
      expect(await code(pins.loginWithPin(phoneA, '0000', myPhone, meta))).toBe(`BAD_REQUEST: Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
    }
    expect(await code(pins.loginWithPin(phoneA, '0000', myPhone, meta))).toMatch(/^RATE_LIMITED: Too many wrong PINs. Try again in 15 minutes/);
    expect(await code(pins.loginWithPin(phoneA, '2580', myPhone, meta))).toMatch(/^RATE_LIMITED/);
    await db.user.update({ where: { phone: phoneA }, data: { pinLockedUntil: new Date(Date.now() - 1000) } });
    expect(await code(pins.loginWithPin(phoneA, '2580', myPhone, meta))).toBe('OK');
    expect((await db.user.findUniqueOrThrow({ where: { phone: phoneA } })).pinFailedAttempts).toBe(0);
  });

  it('tries sent at the same time cannot get past the lock', async () => {
    await pins.setupPin(phoneA, '2580', myPhone, undefined, meta);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => code(pins.loginWithPin(phoneA, String(1000 + i * 7).padStart(4, '0'), myPhone, meta))));
    expect(results.filter((r) => r.startsWith('BAD_REQUEST')).length).toBe(4);
    expect(results.filter((r) => r.startsWith('RATE_LIMITED')).length).toBe(8);
  });

  it('Forgot PIN on the same phone: new PIN at once, old sessions end, withdrawals wait a day', async () => {
    const first = await pins.setupPin(phoneA, '2580', myPhone, undefined, meta);
    if (first.status !== 'LOGGED_IN') throw new Error('not logged in');
    const r = await pins.forgotPin(phoneA, '1357', myPhone, meta);
    expect(r.status).toBe('LOGGED_IN');
    const user = await db.user.findUniqueOrThrow({ where: { phone: phoneA } });
    expect(user.pinChangedAt).not.toBeNull();
    expect(await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
    expect(await code(pins.loginWithPin(phoneA, '2580', myPhone, meta))).toMatch(/^BAD_REQUEST: Wrong PIN/);
    expect(await code(pins.loginWithPin(phoneA, '1357', myPhone, meta))).toBe('OK');

    await db.wallet.update({ where: { userId: user.id }, data: { availablePaise: 100_000n } });
    const actor = { actorId: user.id, actorRole: 'USER' as const };
    const body = { amountPaise: 10_000, method: 'UPI', upiId: 'me@upi' } as never;
    expect(await code(withdrawals.create(user.id, body, crypto.randomUUID(), actor))).toMatch(/^CONFLICT: For your safety, withdrawals start 24 hours after a PIN change. Try again in 24 hours/);
    await db.user.update({ where: { id: user.id }, data: { pinChangedAt: new Date(Date.now() - 25 * 3_600_000) } });
    expect(await code(withdrawals.create(user.id, body, crypto.randomUUID(), actor))).not.toMatch(/PIN change/);
  });

  it('Forgot PIN on another phone goes to the admin; allowed, that phone can set the PIN', async () => {
    await pins.setupPin(phoneA, '2580', myPhone, undefined, meta);
    expect(await pins.forgotPin(phoneA, '1357', otherPhone, meta)).toEqual({ status: 'SENT_TO_ADMIN' });
    expect(await pins.forgotPin(phoneA, '1357', otherPhone, meta)).toEqual({ status: 'SENT_TO_ADMIN' });
    expect(await code(pins.loginWithPin(phoneA, '1357', otherPhone, meta))).toMatch(/^BAD_REQUEST/);

    const list = await pins.adminListPinRequests({ page: 1, limit: 20, order: 'desc', status: 'PENDING' } as never);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]!.user.phone).toBe(phoneA);

    const admin = await db.user.create({ data: { phone: '+919800000099', role: 'ADMIN' } });
    const actor = { actorId: admin.id, actorRole: 'ADMIN' as const };
    await pins.handlePinRequest(list.data[0]!.id, true, actor);
    expect(await code(pins.handlePinRequest(list.data[0]!.id, false, actor))).toMatch(/^CONFLICT: This request was already handled/);

    expect(await pins.forgotPin(phoneA, '1357', otherPhone, meta)).toMatchObject({ status: 'LOGGED_IN' });
    expect(await code(pins.loginWithPin(phoneA, '1357', otherPhone, meta))).toBe('OK');
    // The old phone is no longer the account's phone.
    expect(await pins.forgotPin(phoneA, '9071', myPhone, meta)).toEqual({ status: 'SENT_TO_ADMIN' });
  });

  it('accounts made with OTP set their first PIN: signed in, or through the admin', async () => {
    const old = await db.user.create({ data: { phone: phoneA, role: 'USER', profile: { create: {} }, wallet: { create: {} } } });
    expect(await pins.pinStatus(phoneA)).toEqual({ hasAccount: true, hasPin: false });
    expect(await code(pins.loginWithPin(phoneA, '2580', myPhone, meta))).toMatch(/^CONFLICT: This account has no PIN yet/);
    expect(await pins.setupPin(phoneA, '2580', myPhone, undefined, meta)).toEqual({ status: 'SENT_TO_ADMIN' });

    await pins.changePin(old.id, undefined, '2580', myPhone, { actorId: old.id });
    let row = await db.user.findUniqueOrThrow({ where: { id: old.id } });
    expect(row.pinHash).toBeTruthy();
    expect(row.pinChangedAt).toBeNull();
    expect(await code(pins.changePin(old.id, undefined, '1357', myPhone, { actorId: old.id }))).toMatch(/^VALIDATION_ERROR: Enter your current PIN/);
    expect(await code(pins.changePin(old.id, '1111', '1357', myPhone, { actorId: old.id }))).toMatch(/^BAD_REQUEST: Wrong PIN/);
    await pins.changePin(old.id, '2580', '1357', myPhone, { actorId: old.id });
    row = await db.user.findUniqueOrThrow({ where: { id: old.id } });
    expect(row.pinChangedAt).not.toBeNull();
  });

  it('suspended accounts and admins cannot use PIN login', async () => {
    await pins.setupPin(phoneA, '2580', myPhone, undefined, meta);
    await db.user.update({ where: { phone: phoneA }, data: { status: 'SUSPENDED' } });
    expect(await code(pins.loginWithPin(phoneA, '2580', myPhone, meta))).toMatch(/^FORBIDDEN: Your account is suspended/);
    await db.user.create({ data: { phone: '+919800000098', role: 'ADMIN', pinHash: 'x' } });
    expect(await code(pins.loginWithPin('+919800000098', '2580', myPhone, meta))).toMatch(/^FORBIDDEN: Admins sign in on the website/);
  });
});
