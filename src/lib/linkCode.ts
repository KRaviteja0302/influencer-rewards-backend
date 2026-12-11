import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Unbiased random base62 code used for campaign tracking links. */
export function generateLinkCode(length = 8): string {
  let out = '';
  while (out.length < length) {
    const bytes = crypto.randomBytes(length * 2);
    for (const b of bytes) {
      if (b < 248) out += ALPHABET[b % 62]; // 248 = 62*4 → no modulo bias
      if (out.length === length) break;
    }
  }
  return out;
}
