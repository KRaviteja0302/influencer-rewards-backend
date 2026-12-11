import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { generateRefreshToken, hashToken, refreshTokenExpiry, signAccessToken, verifyAccessToken } from '../src/lib/jwt';
import { ApiError } from '../src/utils/ApiError';

const SECRET = process.env.JWT_ACCESS_SECRET!;
const USER = '11111111-1111-4111-8111-111111111111';

describe('JWT access tokens', () => {
  it('round-trips user id and role', () => {
    const t = signAccessToken(USER, 'INFLUENCER');
    expect(verifyAccessToken(t)).toEqual({ sub: USER, role: 'INFLUENCER', typ: 'access' });
  });

  it('expires after 15 minutes', () => {
    const t = signAccessToken(USER, 'USER');
    const decoded = jwt.decode(t) as jwt.JwtPayload;
    expect(decoded.exp! - decoded.iat!).toBe(15 * 60);
  });

  it('expired token → TOKEN_EXPIRED', () => {
    const t = jwt.sign({ sub: USER, role: 'USER', typ: 'access' }, SECRET, { expiresIn: -10, issuer: 'influencer-rewards-api' });
    try {
      verifyAccessToken(t);
      expect.fail('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).code).toBe('TOKEN_EXPIRED');
      expect((e as ApiError).status).toBe(401);
    }
  });

  it('rejects tampered, wrong-secret, wrong-type and alg=none tokens', () => {
    const good = signAccessToken(USER, 'USER');
    const tampered = good.slice(0, -2) + (good.endsWith('A') ? 'BB' : 'AA');
    const wrongSecret = jwt.sign({ sub: USER, role: 'ADMIN', typ: 'access' }, 'x'.repeat(40), { issuer: 'influencer-rewards-api' });
    const wrongType = jwt.sign({ sub: USER, role: 'USER', typ: 'refresh' }, SECRET, { issuer: 'influencer-rewards-api' });
    const none = jwt.sign({ sub: USER, role: 'ADMIN', typ: 'access' }, '', { algorithm: 'none', issuer: 'influencer-rewards-api' });
    for (const t of [tampered, wrongSecret, wrongType, none, 'garbage']) {
      expect(() => verifyAccessToken(t)).toThrowError(expect.objectContaining({ code: 'UNAUTHORIZED' }));
    }
  });
});

describe('refresh tokens', () => {
  it('are random opaque strings stored as sha256', () => {
    const a = generateRefreshToken();
    const b = generateRefreshToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(64);
    expect(hashToken(a)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).not.toBe(hashToken(b));
  });

  it('expire in 30 days', () => {
    const from = new Date('2026-01-01T00:00:00Z');
    expect(refreshTokenExpiry(from).toISOString()).toBe('2026-01-31T00:00:00.000Z');
  });
});
