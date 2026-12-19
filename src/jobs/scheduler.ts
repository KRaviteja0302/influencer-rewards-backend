import { env } from '../config/env';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { getRedis } from '../lib/redis';
import { syncCampaignStatuses } from '../modules/campaigns/status';
import { processMissingRefunds } from './missingRefund';
import { EXPIRY_INTERVAL_MS, processReservations } from './reservationExpiry';

const timers: NodeJS.Timeout[] = [];

/**
 * When several API instances run against one Redis, only one executes each tick.
 * Without Redis every instance runs the (idempotent) jobs.
 */
async function acquireLock(name: string, ttlMs: number): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return true;
  try {
    return (await redis.set(`lock:job:${name}`, String(process.pid), 'PX', ttlMs, 'NX')) === 'OK';
  } catch {
    return true;
  }
}

function every(name: string, intervalMs: number, fn: () => Promise<unknown>) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (await acquireLock(name, Math.max(1000, intervalMs - 1000))) await fn();
    } catch (err) {
      logger.error({ err: (err as Error).message, job: name }, 'scheduled job failed');
    } finally {
      running = false;
    }
  };
  const t = setInterval(() => void tick(), intervalMs);
  t.unref();
  timers.push(t);
  void tick();
}

async function cleanupAuthArtifacts() {
  const now = Date.now();
  const [otps, tokens] = await Promise.all([
    prisma.otpCode.deleteMany({ where: { createdAt: { lt: new Date(now - 24 * 3600_000) } } }),
    prisma.refreshToken.deleteMany({
      where: { OR: [{ expiresAt: { lt: new Date(now) } }, { revokedAt: { lt: new Date(now - 7 * 24 * 3600_000) } }] },
    }),
  ]);
  if (otps.count || tokens.count) logger.info({ otps: otps.count, refreshTokens: tokens.count }, 'auth cleanup done');
}

export function startScheduler(): void {
  if (!env.ENABLE_SCHEDULER) {
    logger.info('scheduler disabled (ENABLE_SCHEDULER=false)');
    return;
  }
  every('campaign-status', env.SCHEDULER_INTERVAL_MS, () => syncCampaignStatuses(true));
  every('reservation-expiry', EXPIRY_INTERVAL_MS, () => processReservations());
  every('missing-refund', env.SCHEDULER_INTERVAL_MS, () => processMissingRefunds());
  every('auth-cleanup', 6 * 3600_000, cleanupAuthArtifacts);
  logger.info({ intervalMs: env.SCHEDULER_INTERVAL_MS }, 'scheduler started');
}

export function stopScheduler(): void {
  while (timers.length) clearInterval(timers.pop());
}
