import type { Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit, type Options, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { env, isTest } from '../config/env';
import { verifyAccessToken } from '../lib/jwt';
import { getRedis } from '../lib/redis';
import { normalizeIndianPhone } from '../utils/phone';

function redisStore(prefix: string): Store | undefined {
  const redis = getRedis();
  if (!redis) return undefined; // express-rate-limit falls back to its MemoryStore
  return new RedisStore({
    prefix: `rl:${prefix}:`,
    sendCommand: (command: string, ...args: string[]) => redis.call(command, ...args) as Promise<RedisReply>,
  });
}

function handler(_req: Request, res: Response) {
  res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests, please try again later' } });
}

function ipKey(req: Request): string {
  return ipKeyGenerator(req.ip ?? '0.0.0.0');
}

function make(prefix: string, opts: Partial<Options>): RequestHandler {
  return rateLimit({
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler,
    store: redisStore(prefix),
    keyGenerator: ipKey,
    skip: () => isTest && process.env.RATE_LIMIT_IN_TESTS !== 'true',
    ...opts,
  });
}

/**
 * Logged-in users are counted one by one: many phones on a mobile network share one IP, and the
 * apps refresh by themselves. Only a valid token counts, so made-up tokens cannot get around the limit.
 */
export function apiKey(req: Request): string {
  const token = /^bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  if (token) {
    try {
      return `user:${verifyAccessToken(token).sub}`;
    } catch {
      // Not valid (or expired): count by IP.
    }
  }
  return ipKey(req);
}

/** General API limiter per logged-in user, or per IP. */
export const apiLimiter = make('api', { windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX, keyGenerator: apiKey });

/** OTP request: 5 per 15 minutes per phone (contract). */
export const otpPhoneLimiter = make('otp-phone', {
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => {
    const phone = normalizeIndianPhone(String((req.body as { phone?: unknown })?.phone ?? ''));
    return phone ? `phone:${phone}` : `ip:${ipKey(req)}`;
  },
});

/** OTP request: 20 per 15 minutes per IP (stops phone-number spraying). */
export const otpIpLimiter = make('otp-ip', { windowMs: 15 * 60 * 1000, limit: 20 });

/** PIN screen check (which screen to show): many phones can share one mobile-network IP. */
export const pinStatusLimiter = make('pin-status', { windowMs: 15 * 60 * 1000, limit: 60 });

/** OTP verify / password login: brute force protection. */
export const authAttemptLimiter = make('auth-attempt', { windowMs: 15 * 60 * 1000, limit: 30 });

/** Click tracking endpoints. */
export const clickLimiter = make('click', { windowMs: 60 * 1000, limit: 60 });

/** Uploads / submissions. */
export const uploadLimiter = make('upload', { windowMs: 60 * 60 * 1000, limit: 60 });

/** Contact form on the public website: a few messages per hour from one IP. */
export const enquiryLimiter = make('enquiry', { windowMs: 60 * 60 * 1000, limit: 5 });
