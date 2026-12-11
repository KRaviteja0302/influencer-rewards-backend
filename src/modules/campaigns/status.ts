import type { CampaignStatus } from '@prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { notifyUserAsync } from '../notifications/service';

export type TransitionActor = 'OWNER' | 'ADMIN' | 'SYSTEM';

/** Status the campaign should automatically be in at `now`, or null if no automatic change applies. */
export function computeAutoStatus(
  c: { status: CampaignStatus; startDate: Date; endDate: Date },
  now: Date = new Date(),
): CampaignStatus | null {
  const t = now.getTime();
  if ((c.status === 'APPROVED' || c.status === 'ACTIVE' || c.status === 'PAUSED') && c.endDate.getTime() <= t) return 'COMPLETED';
  if (c.status === 'APPROVED' && c.startDate.getTime() <= t) return 'ACTIVE';
  return null;
}

const TRANSITIONS: Record<TransitionActor, Partial<Record<CampaignStatus, CampaignStatus[]>>> = {
  OWNER: {
    DRAFT: ['PENDING_APPROVAL', 'CANCELLED'],
    PENDING_APPROVAL: ['PENDING_APPROVAL', 'CANCELLED'],
    REJECTED: ['PENDING_APPROVAL', 'CANCELLED'],
    APPROVED: ['PAUSED', 'CANCELLED'],
    ACTIVE: ['PAUSED', 'CANCELLED'],
    PAUSED: ['ACTIVE', 'APPROVED', 'CANCELLED'],
  },
  ADMIN: {
    PENDING_APPROVAL: ['APPROVED', 'REJECTED', 'CANCELLED'],
    APPROVED: ['ACTIVE', 'PAUSED', 'REJECTED', 'COMPLETED', 'CANCELLED'],
    ACTIVE: ['PAUSED', 'COMPLETED', 'CANCELLED'],
    PAUSED: ['ACTIVE', 'COMPLETED', 'CANCELLED'],
    DRAFT: ['CANCELLED'],
    REJECTED: ['CANCELLED'],
  },
  SYSTEM: {
    APPROVED: ['ACTIVE', 'COMPLETED'],
    ACTIVE: ['COMPLETED'],
    PAUSED: ['COMPLETED'],
  },
};

export function canTransition(from: CampaignStatus, to: CampaignStatus, actor: TransitionActor): boolean {
  return TRANSITIONS[actor][from]?.includes(to) ?? false;
}

/** Statuses regular users may view. */
export const PUBLIC_VISIBLE_STATUSES: CampaignStatus[] = ['APPROVED', 'ACTIVE', 'PAUSED', 'COMPLETED'];

let lastSync = 0;
const SYNC_THROTTLE_MS = 15_000;
let running: Promise<{ activated: number; completed: number }> | null = null;

/**
 * Applies APPROVED → ACTIVE (startDate reached) and APPROVED/ACTIVE/PAUSED → COMPLETED (endDate passed).
 * Called by the scheduler and lazily (throttled) on reads.
 */
export async function syncCampaignStatuses(force = false): Promise<{ activated: number; completed: number }> {
  if (!force && Date.now() - lastSync < SYNC_THROTTLE_MS) return { activated: 0, completed: 0 };
  if (running) return running;
  running = (async () => {
    const now = new Date();
    try {
      const toComplete = await prisma.campaign.findMany({
        where: { status: { in: ['APPROVED', 'ACTIVE', 'PAUSED'] }, endDate: { lte: now } },
        select: { id: true, title: true, influencer: { select: { userId: true } } },
        take: 1000,
      });
      let completed = 0;
      if (toComplete.length) {
        const r = await prisma.campaign.updateMany({
          where: { id: { in: toComplete.map((c) => c.id) }, status: { in: ['APPROVED', 'ACTIVE', 'PAUSED'] }, endDate: { lte: now } },
          data: { status: 'COMPLETED' },
        });
        completed = r.count;
        for (const c of toComplete) {
          notifyUserAsync(c.influencer.userId, { type: 'CAMPAIGN', title: 'Campaign completed', body: `"${c.title}" has reached its end date.`, data: { campaignId: c.id } });
        }
      }
      const toActivate = await prisma.campaign.findMany({
        where: { status: 'APPROVED', startDate: { lte: now }, endDate: { gt: now } },
        select: { id: true, title: true, influencer: { select: { userId: true } } },
        take: 1000,
      });
      let activated = 0;
      if (toActivate.length) {
        const r = await prisma.campaign.updateMany({
          where: { id: { in: toActivate.map((c) => c.id) }, status: 'APPROVED', startDate: { lte: now }, endDate: { gt: now } },
          data: { status: 'ACTIVE' },
        });
        activated = r.count;
        for (const c of toActivate) {
          notifyUserAsync(c.influencer.userId, { type: 'CAMPAIGN', title: 'Campaign is live', body: `"${c.title}" is now active.`, data: { campaignId: c.id } });
        }
      }
      lastSync = Date.now();
      if (activated || completed) logger.info({ activated, completed }, 'campaign statuses synced');
      return { activated, completed };
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Brings a single campaign up to date (check-on-read). Returns the effective status. */
export async function syncOne(c: { id: string; status: CampaignStatus; startDate: Date; endDate: Date }): Promise<CampaignStatus> {
  const next = computeAutoStatus(c);
  if (!next) return c.status;
  const r = await prisma.campaign.updateMany({ where: { id: c.id, status: c.status }, data: { status: next } });
  if (r.count === 1) return next;
  const fresh = await prisma.campaign.findUnique({ where: { id: c.id }, select: { status: true } });
  return fresh?.status ?? c.status;
}
