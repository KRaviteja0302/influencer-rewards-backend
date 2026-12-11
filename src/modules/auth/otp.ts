import crypto from 'node:crypto';
import { env } from '../../config/env';

export const OTP_LENGTH = 6;

/** Cryptographically random 6-digit code (leading zeros allowed). */
export function generateOtp(): string {
  return crypto.randomInt(0, 10 ** OTP_LENGTH).toString().padStart(OTP_LENGTH, '0');
}

/** HMAC-SHA256 bound to the phone number, so a hash cannot be replayed for another number. */
export function hashOtp(phone: string, code: string, secret: string = env.OTP_HASH_SECRET): string {
  return crypto.createHmac('sha256', secret).update(`${phone}:${code}`).digest('hex');
}

export function otpMatches(phone: string, code: string, storedHash: string, secret: string = env.OTP_HASH_SECRET): boolean {
  const a = Buffer.from(hashOtp(phone, code, secret), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export type OtpCheck = 'OK' | 'NOT_FOUND' | 'EXPIRED' | 'CONSUMED' | 'TOO_MANY_ATTEMPTS' | 'INVALID';

export interface OtpRecordLike {
  codeHash: string;
  attempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
}

/**
 * Pure evaluation of an OTP attempt. `attempts` is the count BEFORE this attempt.
 * The service increments attempts atomically for every evaluated attempt.
 */
export function evaluateOtp(
  record: OtpRecordLike | null,
  phone: string,
  code: string,
  opts: { now?: Date; maxAttempts?: number; secret?: string } = {},
): OtpCheck {
  const now = opts.now ?? new Date();
  const max = opts.maxAttempts ?? env.OTP_MAX_ATTEMPTS;
  if (!record) return 'NOT_FOUND';
  if (record.consumedAt) return 'CONSUMED';
  if (record.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  if (record.attempts >= max) return 'TOO_MANY_ATTEMPTS';
  return otpMatches(phone, code, record.codeHash, opts.secret) ? 'OK' : 'INVALID';
}
