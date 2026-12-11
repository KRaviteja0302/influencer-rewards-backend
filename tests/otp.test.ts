import { describe, expect, it, vi } from 'vitest';
import { evaluateOtp, generateOtp, hashOtp, otpMatches } from '../src/modules/auth/otp';
import { ConsoleSmsProvider, Msg91SmsProvider, SmsDeliveryError } from '../src/lib/sms';

const PHONE = '+919876543210';

describe('OTP', () => {
  it('generates 6-digit numeric codes with leading zeros allowed', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const c = generateOtp();
      expect(c).toMatch(/^\d{6}$/);
      codes.add(c);
    }
    expect(codes.size).toBeGreaterThan(450); // random, not constant
  });

  it('stores only a hash bound to the phone number', () => {
    const h = hashOtp(PHONE, '123456');
    expect(h).toMatch(/^[a-f0-9]{64}$/);
    expect(h).not.toContain('123456');
    expect(otpMatches(PHONE, '123456', h)).toBe(true);
    expect(otpMatches(PHONE, '123457', h)).toBe(false);
    expect(otpMatches('+919999999999', '123456', h)).toBe(false);
  });

  const now = new Date('2026-01-01T10:00:00Z');
  const rec = (over: Partial<{ attempts: number; expiresAt: Date; consumedAt: Date | null; code: string }> = {}) => ({
    codeHash: hashOtp(PHONE, over.code ?? '111222'),
    attempts: over.attempts ?? 0,
    expiresAt: over.expiresAt ?? new Date(now.getTime() + 5 * 60_000),
    consumedAt: over.consumedAt ?? null,
  });

  it('evaluates attempts', () => {
    expect(evaluateOtp(null, PHONE, '111222', { now })).toBe('NOT_FOUND');
    expect(evaluateOtp(rec(), PHONE, '111222', { now })).toBe('OK');
    expect(evaluateOtp(rec(), PHONE, '000000', { now })).toBe('INVALID');
    expect(evaluateOtp(rec({ consumedAt: now }), PHONE, '111222', { now })).toBe('CONSUMED');
  });

  it('expires after 5 minutes', () => {
    const r = rec({ expiresAt: new Date(now.getTime() + 5 * 60_000) });
    expect(evaluateOtp(r, PHONE, '111222', { now: new Date(now.getTime() + 4 * 60_000 + 59_000) })).toBe('OK');
    expect(evaluateOtp(r, PHONE, '111222', { now: new Date(now.getTime() + 5 * 60_000) })).toBe('EXPIRED');
  });

  it('locks after max 5 attempts even with the right code', () => {
    expect(evaluateOtp(rec({ attempts: 4 }), PHONE, '111222', { now, maxAttempts: 5 })).toBe('OK');
    expect(evaluateOtp(rec({ attempts: 5 }), PHONE, '111222', { now, maxAttempts: 5 })).toBe('TOO_MANY_ATTEMPTS');
  });
});

describe('SMS providers', () => {
  it('console provider never throws', async () => {
    await expect(new ConsoleSmsProvider().sendOtp(PHONE, '123456', 300)).resolves.toBeUndefined();
  });

  it('MSG91 sends the OTP via the v5 API with authkey header', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ type: 'success', request_id: 'abc' }), { status: 200 }));
    const p = new Msg91SmsProvider('AUTHKEY', 'TPL123', 'https://control.msg91.com', fetchMock as unknown as typeof fetch);
    await p.sendOtp(PHONE, '654321', 300);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toContain('/api/v5/otp');
    expect(url.searchParams.get('mobile')).toBe('919876543210');
    expect(url.searchParams.get('otp')).toBe('654321');
    expect(url.searchParams.get('template_id')).toBe('TPL123');
    expect(url.searchParams.get('otp_expiry')).toBe('5');
    expect((init.headers as Record<string, string>).authkey).toBe('AUTHKEY');
    expect(init.method).toBe('POST');
  });

  it('MSG91 error responses raise SmsDeliveryError', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ type: 'error', message: 'Invalid template' }), { status: 200 }));
    const p = new Msg91SmsProvider('AUTHKEY', 'TPL', 'https://control.msg91.com', fetchMock as unknown as typeof fetch);
    await expect(p.sendOtp(PHONE, '1', 300)).rejects.toBeInstanceOf(SmsDeliveryError);

    const httpFail = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    const p2 = new Msg91SmsProvider('BAD', 'TPL', 'https://control.msg91.com', httpFail as unknown as typeof fetch);
    await expect(p2.sendOtp(PHONE, '1', 300)).rejects.toThrow(/401/);
  });
});
