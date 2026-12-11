import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getRedis } from '../lib/redis';
import { logger } from '../lib/logger';
import { ApiError } from '../utils/ApiError';
import { jsonReplacer } from '../utils/response';

const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TTL_SECONDS = 24 * 60 * 60;
const IN_FLIGHT_TTL_SECONDS = 60;

interface CachedResponse {
  state: 'done' | 'in-flight';
  status?: number;
  body?: unknown;
  fingerprint: string;
}

/** Minimal in-memory TTL store used when Redis is not configured. */
class MemoryStore {
  private map = new Map<string, { value: string; expiresAt: number }>();
  async get(key: string): Promise<string | null> {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (hit.expiresAt < Date.now()) {
      this.map.delete(key);
      return null;
    }
    return hit.value;
  }
  /** returns true when set, false when NX and key exists */
  async set(key: string, value: string, ttlSec: number, nx = false): Promise<boolean> {
    if (nx && (await this.get(key)) !== null) return false;
    this.map.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
    if (this.map.size > 50_000) this.sweep();
    return true;
  }
  async del(key: string): Promise<void> {
    this.map.delete(key);
  }
  private sweep() {
    const now = Date.now();
    for (const [k, v] of this.map) if (v.expiresAt < now) this.map.delete(k);
  }
}

const memory = new MemoryStore();

const store = {
  async get(key: string) {
    const r = getRedis();
    return r ? r.get(key) : memory.get(key);
  },
  async set(key: string, value: string, ttl: number, nx = false) {
    const r = getRedis();
    if (!r) return memory.set(key, value, ttl, nx);
    const res = nx ? await r.set(key, value, 'EX', ttl, 'NX') : await r.set(key, value, 'EX', ttl);
    return res === 'OK';
  },
  async del(key: string) {
    const r = getRedis();
    if (r) await r.del(key);
    else await memory.del(key);
  },
};

export function isValidIdempotencyKey(key: string | undefined): key is string {
  return typeof key === 'string' && KEY_RE.test(key);
}

/**
 * Per-user DB idempotency key `<userId>:<clientKey>` that fits a VarChar(maxLen) column.
 * Long client keys are replaced by a hash prefix instead of being truncated (truncation could collide).
 */
export function scopedIdempotencyKey(userId: string, clientKey: string, maxLen = 80): string {
  const plain = `${userId}:${clientKey}`;
  if (plain.length <= maxLen) return plain;
  const room = maxLen - userId.length - 2;
  return `${userId}:h${crypto.createHash('sha256').update(clientKey).digest('hex').slice(0, room)}`;
}

/**
 * Requires an `Idempotency-Key` header on money-mutating endpoints.
 * - First request: marks the key in-flight, runs the handler, caches the final response for 24h.
 * - Replay with same key: returns the cached response (header `Idempotent-Replayed: true`).
 * - Concurrent duplicate while the first is still running: 409 CONFLICT.
 * Database-level unique constraints (submission/withdrawal/ledger idempotency keys) remain the
 * source of truth; this layer just gives clients a stable response on retries.
 */
export function idempotency(opts: { required?: boolean } = { required: true }) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const header = req.header('Idempotency-Key') ?? undefined;
      if (!header) {
        if (opts.required !== false) throw ApiError.badRequest('Idempotency-Key header is required');
        return next();
      }
      if (!isValidIdempotencyKey(header)) {
        throw ApiError.validation('Idempotency-Key must be 8-64 characters [A-Za-z0-9_-] (a UUID is recommended)');
      }
      req.idempotencyKey = header;
      const scope = req.user?.id ?? 'anon';
      const cacheKey = `idem:${scope}:${req.method}:${req.baseUrl}${req.path}:${header}`;
      const fingerprint = `${req.method} ${req.baseUrl}${req.path}`;

      const existing = await store.get(cacheKey);
      if (existing) {
        const cached = JSON.parse(existing) as CachedResponse;
        if (cached.state === 'in-flight') throw ApiError.conflict('A request with this Idempotency-Key is already in progress');
        res.setHeader('Idempotent-Replayed', 'true');
        return res.status(cached.status ?? 200).json(cached.body);
      }

      const acquired = await store.set(cacheKey, JSON.stringify({ state: 'in-flight', fingerprint }), IN_FLIGHT_TTL_SECONDS, true);
      if (!acquired) throw ApiError.conflict('A request with this Idempotency-Key is already in progress');

      const originalJson = res.json.bind(res);
      res.json = (body: unknown) => {
        const status = res.statusCode;
        // Only successful results are replayed; after an error the client may fix the request and retry
        // with the same key (DB unique constraints still prevent any double execution).
        const cacheable = status >= 200 && status < 300;
        const p = cacheable
          ? store.set(cacheKey, JSON.stringify({ state: 'done', status, body, fingerprint }, jsonReplacer), TTL_SECONDS)
          : store.del(cacheKey);
        p.catch((err: Error) => logger.warn({ err: err.message }, 'idempotency cache write failed'));
        return originalJson(body);
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}
