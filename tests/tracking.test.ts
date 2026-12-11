import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Tx } from '../src/lib/prisma';
import { computeFingerprint, detectDeviceType, generateLinkCode, recordClickInTx } from '../src/modules/tracking/service';
import { createFakeTx } from './helpers/fakeTx';

const CAMPAIGN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CAMPAIGN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const base = { campaignId: CAMPAIGN, influencerId: 'inf', linkId: 'link' };
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

describe('click fingerprint (contract)', () => {
  it('= sha256(userId) when authenticated', () => {
    expect(computeFingerprint({ userId: 'user-1', ip: '1.2.3.4', userAgent: 'UA' })).toBe(sha('user-1'));
  });
  it('= sha256(ip + userAgent) when anonymous', () => {
    expect(computeFingerprint({ ip: '1.2.3.4', userAgent: 'Mozilla/5.0' })).toBe(sha('1.2.3.4Mozilla/5.0'));
  });
});

describe('click uniqueness', () => {
  it('first click per (campaign, fingerprint) is unique, repeats are not', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    const a = await recordClickInTx(tx, { ...base, userId: 'u1', ip: '1.1.1.1', userAgent: 'UA' });
    const b = await recordClickInTx(tx, { ...base, userId: 'u1', ip: '9.9.9.9', userAgent: 'Other' });
    const c = await recordClickInTx(tx, { ...base, userId: 'u2', ip: '1.1.1.1', userAgent: 'UA' });
    const d = await recordClickInTx(tx, { ...base, campaignId: OTHER_CAMPAIGN, userId: 'u1' });
    expect([a.isUnique, b.isUnique, c.isUnique, d.isUnique]).toEqual([true, false, true, true]);
    expect(f.clicks).toHaveLength(4);
  });

  it('anonymous clicks use ip+UA, so a different UA on the same IP is a new unique visitor', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    const a = await recordClickInTx(tx, { ...base, ip: '5.5.5.5', userAgent: 'Android' });
    const b = await recordClickInTx(tx, { ...base, ip: '5.5.5.5', userAgent: 'Android' });
    const c = await recordClickInTx(tx, { ...base, ip: '5.5.5.5', userAgent: 'iPhone' });
    expect([a.isUnique, b.isUnique, c.isUnique]).toEqual([true, false, true]);
  });

  it('serialises concurrent first clicks with a transaction-scoped advisory lock', async () => {
    const f = createFakeTx();
    await recordClickInTx(f.tx as unknown as Tx, { ...base, userId: 'u1' });
    expect(f.sql.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true);
  });

  it('a click is only analytics: it never touches wallets or the ledger', async () => {
    const f = createFakeTx();
    await recordClickInTx(f.tx as unknown as Tx, { ...base, userId: 'u1' });
    expect(f.wallets).toHaveLength(0);
    expect(f.txns).toHaveLength(0);
  });

  it('detects device type from UA', () => {
    expect(detectDeviceType('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Instagram 300.0')).toBe('mobile');
    expect(detectDeviceType('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36')).toBe('mobile');
    expect(detectDeviceType('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe('tablet');
    expect(detectDeviceType('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120')).toBe('desktop');
    expect(detectDeviceType('curl/8.4.0')).toBe('bot');
    expect(detectDeviceType(undefined)).toBe('unknown');
  });

  it('generates base62 link codes', () => {
    const codes = new Set(Array.from({ length: 1000 }, () => generateLinkCode()));
    expect(codes.size).toBe(1000);
    for (const c of codes) expect(c).toMatch(/^[A-Za-z0-9]{8}$/);
  });
});
