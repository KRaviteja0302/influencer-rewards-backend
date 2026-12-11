import crypto from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';

export type TokenRole = 'USER' | 'INFLUENCER' | 'ADMIN';

export interface AccessTokenPayload {
  sub: string;
  role: TokenRole;
  typ: 'access';
}

export function signAccessToken(userId: string, role: TokenRole): string {
  const payload: AccessTokenPayload = { sub: userId, role, typ: 'access' };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    expiresIn: env.JWT_ACCESS_TTL as SignOptions['expiresIn'],
    issuer: env.JWT_ISSUER,
    jwtid: crypto.randomUUID(),
  });
}

/** Verifies an access token. Throws ApiError(TOKEN_EXPIRED | UNAUTHORIZED). */
export function verifyAccessToken(token: string): AccessTokenPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      issuer: env.JWT_ISSUER,
    });
    if (typeof decoded !== 'object' || decoded === null) throw ApiError.unauthorized('Invalid token');
    const p = decoded as jwt.JwtPayload;
    if (p.typ !== 'access' || typeof p.sub !== 'string') throw ApiError.unauthorized('Invalid token');
    return { sub: p.sub, role: p.role as TokenRole, typ: 'access' };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof jwt.TokenExpiredError) throw ApiError.tokenExpired();
    throw ApiError.unauthorized('Invalid token');
  }
}

/** Opaque refresh token (random, 384 bits). Only its SHA-256 is stored. */
export function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function refreshTokenExpiry(from = new Date()): Date {
  return new Date(from.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
}
