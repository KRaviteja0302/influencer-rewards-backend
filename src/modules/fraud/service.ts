import type { FraudFlag, FraudSeverity, Prisma } from '@prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { getNumberConfig } from '../../services/systemConfig';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { notifyAdmins } from '../notifications/service';
import { FRAUD_REASONS, type ListFraudQuery, type UpdateFraudBody } from './schema';

export interface RaiseFlagInput {
  userId?: string | null;
  entityType: 'CLICK' | 'SUBMISSION' | 'WITHDRAWAL' | 'USER';
  entityId?: string | null;
  reason: string;
  severity: FraudSeverity;
  details?: Record<string, unknown>;
  /** A key inside details used to avoid duplicate OPEN flags (e.g. fingerprint). */
  dedupeKey?: { path: string; value: string };
  dedupeWindowMinutes?: number;
}

/** Pure helper: severity escalates with how far the observed count exceeds the threshold. */
export function severityFor(count: number, threshold: number): FraudSeverity {
  if (count >= threshold * 5) return 'CRITICAL';
  if (count >= threshold * 3) return 'HIGH';
  if (count > threshold) return 'MEDIUM';
  return 'LOW';
}

export function exceeds(count: number, threshold: number): boolean {
  return count > threshold;
}

/** Creates a fraud flag unless an equivalent OPEN one was raised recently. */
export async function raiseFlag(input: RaiseFlagInput): Promise<FraudFlag | null> {
  const windowMin = input.dedupeWindowMinutes ?? 60;
  const since = new Date(Date.now() - windowMin * 60_000);
  const dupWhere: Prisma.FraudFlagWhereInput = {
    reason: input.reason,
    status: 'OPEN',
    createdAt: { gte: since },
    ...(input.dedupeKey
      ? { details: { path: [input.dedupeKey.path], equals: input.dedupeKey.value } }
      : { entityId: input.entityId ?? null, userId: input.userId ?? null }),
  };
  const existing = await prisma.fraudFlag.findFirst({ where: dupWhere, select: { id: true } });
  if (existing) return null;
  const flag = await prisma.fraudFlag.create({
    data: {
      userId: input.userId ?? null,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      reason: input.reason,
      severity: input.severity,
      details: (input.details ?? {}) as Prisma.InputJsonValue,
    },
  });
  logger.warn({ flagId: flag.id, reason: flag.reason, severity: flag.severity }, 'fraud flag raised');
  if (flag.severity === 'HIGH' || flag.severity === 'CRITICAL') {
    void notifyAdmins('FRAUD_MANAGE', {
      type: 'SYSTEM',
      title: `Fraud alert: ${flag.reason}`,
      body: `A ${flag.severity} severity ${flag.reason} flag was raised.`,
      data: { fraudFlagId: flag.id },
    });
  }
  return flag;
}

function safe(name: string, fn: () => Promise<unknown>): Promise<void> {
  return fn().then(
    () => undefined,
    (err: Error) => logger.error({ err: err.message, check: name }, 'fraud check failed'),
  );
}

/** >N clicks per fingerprint or per IP within the window → CLICK_VELOCITY. */
export function checkClickVelocity(input: { fingerprint: string; ip?: string | null; userId?: string | null; clickId: string; campaignId: string }) {
  return safe('clickVelocity', async () => {
    const [max, windowMin] = await Promise.all([
      getNumberConfig('fraud.clickVelocity.maxClicks'),
      getNumberConfig('fraud.clickVelocity.windowMinutes'),
    ]);
    const since = new Date(Date.now() - windowMin * 60_000);
    const [byFp, byIp] = await Promise.all([
      prisma.clickEvent.count({ where: { fingerprint: input.fingerprint, createdAt: { gte: since } } }),
      input.ip ? prisma.clickEvent.count({ where: { ip: input.ip, createdAt: { gte: since } } }) : Promise.resolve(0),
    ]);
    if (exceeds(byFp, max)) {
      await raiseFlag({
        userId: input.userId,
        entityType: 'CLICK',
        entityId: input.clickId,
        reason: FRAUD_REASONS.CLICK_VELOCITY,
        severity: severityFor(byFp, max),
        details: { scope: 'fingerprint', fingerprint: input.fingerprint, count: byFp, windowMinutes: windowMin, threshold: max, campaignId: input.campaignId },
        dedupeKey: { path: 'fingerprint', value: input.fingerprint },
        dedupeWindowMinutes: windowMin,
      });
    }
    // IPs are shared (NAT / mobile carriers) so the per-IP threshold is 3x looser.
    if (input.ip && exceeds(byIp, max * 3)) {
      await raiseFlag({
        userId: input.userId,
        entityType: 'CLICK',
        entityId: input.clickId,
        reason: FRAUD_REASONS.CLICK_VELOCITY,
        severity: severityFor(byIp, max * 3),
        details: { scope: 'ip', ip: input.ip, count: byIp, windowMinutes: windowMin, threshold: max * 3, campaignId: input.campaignId },
        dedupeKey: { path: 'ip', value: input.ip },
        dedupeWindowMinutes: windowMin,
      });
    }
  });
}

/** Evidence sha256 already used by another submission → DUPLICATE_EVIDENCE. Returns whether duplicates were found. */
export async function checkDuplicateEvidence(input: { submissionId: string; userId: string; sha256s: string[] }): Promise<boolean> {
  if (input.sha256s.length === 0) return false;
  try {
    const dups = await prisma.evidenceFile.findMany({
      where: { sha256: { in: input.sha256s }, submissionId: { not: input.submissionId } },
      select: { submissionId: true, sha256: true, submission: { select: { userId: true } } },
      take: 50,
    });
    if (dups.length === 0) return false;
    const otherUsers = new Set(dups.map((d) => d.submission.userId).filter((u) => u !== input.userId));
    await raiseFlag({
      userId: input.userId,
      entityType: 'SUBMISSION',
      entityId: input.submissionId,
      reason: FRAUD_REASONS.DUPLICATE_EVIDENCE,
      severity: otherUsers.size > 0 ? 'HIGH' : 'MEDIUM',
      details: {
        sha256s: [...new Set(dups.map((d) => d.sha256))],
        matchingSubmissionIds: [...new Set(dups.map((d) => d.submissionId))],
        crossUser: otherUsers.size > 0,
      },
    });
    return true;
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'duplicate evidence check failed');
    return false;
  }
}

/** Many distinct accounts authenticating from one IP within the window → MULTI_ACCOUNT_IP. */
export function checkAccountsPerIp(input: { ip?: string | null; userId: string }) {
  return safe('accountsPerIp', async () => {
    if (!input.ip) return;
    const [max, windowH] = await Promise.all([
      getNumberConfig('fraud.accountsPerIp.maxAccounts'),
      getNumberConfig('fraud.accountsPerIp.windowHours'),
    ]);
    const since = new Date(Date.now() - windowH * 3_600_000);
    const rows = await prisma.refreshToken.findMany({
      where: { ip: input.ip, createdAt: { gte: since } },
      distinct: ['userId'],
      select: { userId: true },
      take: max * 10,
    });
    if (exceeds(rows.length, max)) {
      await raiseFlag({
        userId: input.userId,
        entityType: 'USER',
        entityId: input.userId,
        reason: FRAUD_REASONS.MULTI_ACCOUNT_IP,
        severity: severityFor(rows.length, max),
        details: { ip: input.ip, distinctAccounts: rows.length, windowHours: windowH, threshold: max, userIds: rows.map((r) => r.userId).slice(0, 50) },
        dedupeKey: { path: 'ip', value: input.ip },
        dedupeWindowMinutes: windowH * 60,
      });
    }
  });
}

/** Withdrawal requested shortly after many approvals → RAPID_WITHDRAWAL. */
export function checkWithdrawalAfterApprovals(input: { userId: string; withdrawalId: string; amountPaise: bigint }) {
  return safe('withdrawalAfterApprovals', async () => {
    const [min, windowH] = await Promise.all([
      getNumberConfig('fraud.withdrawalAfterApprovals.minApprovals'),
      getNumberConfig('fraud.withdrawalAfterApprovals.windowHours'),
    ]);
    const since = new Date(Date.now() - windowH * 3_600_000);
    const approvals = await prisma.activitySubmission.count({
      where: { userId: input.userId, status: 'APPROVED', reviewedAt: { gte: since } },
    });
    if (approvals >= min) {
      await raiseFlag({
        userId: input.userId,
        entityType: 'WITHDRAWAL',
        entityId: input.withdrawalId,
        reason: FRAUD_REASONS.RAPID_WITHDRAWAL,
        severity: severityFor(approvals, min),
        details: { approvalsInWindow: approvals, windowHours: windowH, threshold: min, amountPaise: Number(input.amountPaise) },
      });
    }
  });
}

// ───────────────────────────── Admin ─────────────────────────────

function toDTO(f: FraudFlag & { user?: { id: string; phone: string; role: string } | null }) {
  return {
    id: f.id,
    userId: f.userId,
    entityType: f.entityType,
    entityId: f.entityId,
    reason: f.reason,
    details: f.details,
    severity: f.severity,
    status: f.status,
    reviewedById: f.reviewedById,
    reviewedAt: f.reviewedAt,
    createdAt: f.createdAt,
    user: f.user ? { id: f.user.id, phone: f.user.phone, role: f.user.role } : null,
  };
}

export async function listFlags(query: ListFraudQuery) {
  const where: Prisma.FraudFlagWhereInput = {
    status: query.status,
    severity: query.severity,
    reason: query.reason,
    userId: query.userId,
  };
  const [rows, total] = await Promise.all([
    prisma.fraudFlag.findMany({
      where,
      orderBy: [{ createdAt: query.order }],
      ...skipTake(query),
      include: { user: { select: { id: true, phone: true, role: true } } },
    }),
    prisma.fraudFlag.count({ where }),
  ]);
  return { data: rows.map(toDTO), meta: pageMeta(query, total) };
}

export async function updateFlag(id: string, body: UpdateFraudBody, reviewerId: string) {
  const before = await prisma.fraudFlag.findUnique({ where: { id } });
  if (!before) throw ApiError.notFound('Fraud flag not found');
  const details = { ...((before.details as Record<string, unknown> | null) ?? {}) };
  if (body.note) {
    const notes = Array.isArray(details.reviewNotes) ? (details.reviewNotes as unknown[]) : [];
    details.reviewNotes = [...notes, { note: body.note, by: reviewerId, at: new Date().toISOString(), status: body.status }];
  }
  const after = await prisma.fraudFlag.update({
    where: { id },
    data: {
      status: body.status,
      details: details as Prisma.InputJsonValue,
      reviewedById: body.status === 'OPEN' ? null : reviewerId,
      reviewedAt: body.status === 'OPEN' ? null : new Date(),
    },
    include: { user: { select: { id: true, phone: true, role: true } } },
  });
  return { before, after: toDTO(after) };
}
