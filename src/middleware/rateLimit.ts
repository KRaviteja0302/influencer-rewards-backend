import type { Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit, type Options, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { env, isTest } from '../config/env';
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

/** General API limiter per IP. */
export const apiLimiter = make('api', { windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX });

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

/** OTP verify / password login: brute force protection. */
export const authAttemptLimiter = make('auth-attempt', { windowMs: 15 * 60 * 1000, limit: 30 });

/** Click tracking endpoints. */
export const clickLimiter = make('click', { windowMs: 60 * 1000, limit: 60 });

/** Uploads / submissions. */
export const uploadLimiter = make('upload', { windowMs: 60 * 60 * 1000, limit: 60 });
