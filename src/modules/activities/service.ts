import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { commitReservedBudget, formatINR, ledgerKeys, MoneyError, releaseReservedBudget, reserveBudget } from '../../lib/money';
import { isUniqueViolation, prisma, withTx } from '../../lib/prisma';
import { deleteQuietly, type UploadedImage } from '../../lib/storage';
import { scopedIdempotencyKey } from '../../middleware/idempotency';
import { submissionDTO, submissionInclude } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, type AuditContext } from '../audit/service';
import { syncOne } from '../campaigns/status';
import { duplicateEvidenceMap, storeEvidenceFiles } from '../evidence/service';
import { checkDuplicateEvidence } from '../fraud/service';
import { notifyUserAsync } from '../notifications/service';
import { attachProof, claimSlotForProof, finishIfFull, finishSlot, sendNotices, type SlotNotice } from '../slots/allocation';
import { applyLedgerOp, lockBudget, lockRow, lockWallet, saveBudget } from '../wallet/ledger';
import type { AdminSubmissionsQuery, CreateSubmissionBody, MySubmissionsQuery } from './schema';

const adminInclude = {
  ...submissionInclude,
  user: { select: { id: true, phone: true, email: true, status: true, profile: { select: { fullName: true, instagramHandle: true } } } },
} satisfies Prisma.ActivitySubmissionInclude;

/** Scopes the client Idempotency-Key per user so keys can never collide across accounts. */
export function scopedSubmissionKey(userId: string, clientKey: string): string {
  return scopedIdempotencyKey(userId, clientKey, 80);
}

async function loadSubmission(id: string) {
  const s = await prisma.activitySubmission.findUnique({ where: { id }, include: submissionInclude });
  if (!s) throw ApiError.notFound('Submission not found');
  return s;
}

// ───────────────────────────── Create (money flow step 1) ─────────────────────────────

export async function createSubmission(
  userId: string,
  body: CreateSubmissionBody,
  files: Express.Multer.File[],
  clientKey: string,
  actor: AuditContext,
) {
  const receivedAt = new Date();
  const idemKey = scopedSubmissionKey(userId, clientKey);
  const replay = await prisma.activitySubmission.findUnique({ where: { idempotencyKey: idemKey }, include: submissionInclude });
  if (replay) return submissionDTO(replay);

  const campaign = await prisma.campaign.findUnique({
    where: { id: body.campaignId },
    select: { id: true, status: true, startDate: true, endDate: true, title: true, influencer: { select: { userId: true } } },
  });
  if (!campaign) throw ApiError.notFound('Campaign not found');
  const status = await syncOne(campaign);
  const now = Date.now();
  // Paused: only a user who already holds a slot, and is in time, can still finish.
  const finishing =
    status === 'PAUSED' &&
    (await prisma.campaignReservation.count({
      where: { campaignId: campaign.id, userId, status: 'RESERVED', submissionId: null, expiresAt: { gt: receivedAt } },
    })) > 0;
  if ((status !== 'ACTIVE' && !finishing) || campaign.startDate.getTime() > now || campaign.endDate.getTime() <= now) {
    throw ApiError.conflict('This campaign is not accepting submissions right now');
  }
  if (campaign.influencer.userId === userId) throw ApiError.forbidden('You cannot participate in your own campaign');

  const activity = await prisma.campaignActivity.findUnique({ where: { id: body.activityId } });
  if (!activity || activity.campaignId !== campaign.id) throw ApiError.notFound('Activity not found for this campaign');
  if (!activity.isActive) throw ApiError.conflict('This activity is no longer available');
  if (activity.requiresEvidence && files.length === 0) {
    throw ApiError.validation('Evidence screenshot is required for this activity', [{ path: 'files', message: 'At least one image is required' }]);
  }

  // Cheap pre-check (authoritative re-check happens under the budget lock).
  const existingCount = await prisma.activitySubmission.count({
    where: { userId, activityId: activity.id, status: { in: ['PENDING', 'APPROVED'] } },
  });
  if (existingCount >= activity.maxPerUser) throw ApiError.conflict('You have already completed this activity the maximum number of times');

  const stored: UploadedImage[] = await storeEvidenceFiles(files);
  const submissionId = crypto.randomUUID();
  const reward = activity.rewardPaise;
  let slotNotices: SlotNotice[] = [];

  try {
    await withTx(async (tx) => {
      // Count-based campaign: only someone holding a slot may send proof.
      const slot = await claimSlotForProof(tx, campaign.id, userId, receivedAt);
      slotNotices = slot?.notices ?? [];
      const budget = await lockBudget(tx, campaign.id);
      const count = await tx.activitySubmission.count({
        where: { userId, activityId: activity.id, status: { in: ['PENDING', 'APPROVED'] } },
      });
      if (count >= activity.maxPerUser) throw ApiError.conflict('You have already completed this activity the maximum number of times');

      let nextBudget = budget;
      // Reward-free activities (Google reviews) never touch the budget or the wallet.
      if (reward > 0n) {
        try {
          nextBudget = { ...budget, ...reserveBudget(budget, reward) };
        } catch (err) {
          if (err instanceof MoneyError && err.reason === 'INSUFFICIENT_BUDGET') {
            throw ApiError.conflict('Campaign budget exhausted for this reward', { reason: 'INSUFFICIENT_BUDGET' });
          }
          throw err;
        }
        await saveBudget(tx, budget, nextBudget);
      }

      await tx.activitySubmission.create({
        data: {
          id: submissionId,
          campaignId: campaign.id,
          activityId: activity.id,
          userId,
          status: 'PENDING',
          note: body.note,
          instagramUsername: body.instagramUsername,
          rewardPaise: reward,
          idempotencyKey: idemKey,
        },
      });
      if (slot) await attachProof(tx, slot.reservationId, submissionId);
      if (stored.length) {
        await tx.evidenceFile.createMany({
          data: stored.map((f) => ({ submissionId, storageKey: f.key, url: f.url, mimeType: f.mimeType, sizeBytes: f.sizeBytes, sha256: f.sha256 })),
        });
      }
      await tx.verificationLog.create({ data: { submissionId, actorId: userId, fromStatus: null, toStatus: 'PENDING', note: 'Submitted' } });

      if (reward > 0n) {
        const wallet = await lockWallet(tx, userId);
        await applyLedgerOp(
          tx,
          wallet,
          { kind: 'REWARD_PENDING', amount: reward },
          {
            key: ledgerKeys.submission(submissionId),
            description: `Pending reward: ${activity.title} — ${campaign.title}`.slice(0, 500),
            referenceType: 'SUBMISSION',
            referenceId: submissionId,
            createdById: userId,
          },
        );
      }
      await writeAudit(
        actor,
        {
          action: 'SUBMISSION_CREATED',
          entityType: 'SUBMISSION',
          entityId: submissionId,
          after: { campaignId: campaign.id, activityId: activity.id, rewardPaise: reward, reservedPaise: nextBudget.reservedPaise },
        },
        tx,
      );
    });
  } catch (err) {
    await deleteQuietly(stored.map((s) => s.key));
    if (isUniqueViolation(err, 'idempotency_key') || isUniqueViolation(err, 'idempotencyKey')) {
      const existing = await prisma.activitySubmission.findUnique({ where: { idempotencyKey: idemKey }, include: submissionInclude });
      if (existing) return submissionDTO(existing);
    }
    throw err;
  }

  sendNotices(campaign, slotNotices);
  await checkDuplicateEvidence({ submissionId, userId, sha256s: stored.map((s) => s.sha256) });
  return submissionDTO(await loadSubmission(submissionId));
}

// ───────────────────────────── Read ─────────────────────────────

export async function listMine(userId: string, query: MySubmissionsQuery) {
  const where: Prisma.ActivitySubmissionWhereInput = { userId, status: query.status };
  const [rows, total] = await Promise.all([
    prisma.activitySubmission.findMany({ where, include: submissionInclude, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.activitySubmission.count({ where }),
  ]);
  return { data: rows.map(submissionDTO), meta: pageMeta(query, total) };
}

export async function getOne(id: string, user: Express.AuthUser) {
  const s = await prisma.activitySubmission.findUnique({
    where: { id },
    include: { ...adminInclude, verificationLogs: { orderBy: { createdAt: 'asc' } } },
  });
  if (!s) throw ApiError.notFound('Submission not found');
  const isAdmin = user.role === 'ADMIN';
  if (!isAdmin && s.userId !== user.id) throw ApiError.notFound('Submission not found');
  const logs = s.verificationLogs.map((l) => ({
    id: l.id,
    actorId: l.actorId,
    fromStatus: l.fromStatus,
    toStatus: l.toStatus,
    note: l.note,
    createdAt: l.createdAt,
  }));
  const dto: Record<string, unknown> = { ...submissionDTO(s), logs };
  if (isAdmin) {
    dto.duplicateEvidence = (await duplicateEvidenceMap([s.id])).get(s.id) ?? false;
    dto.user = { id: s.user.id, phone: s.user.phone, email: s.user.email, status: s.user.status, fullName: s.user.profile?.fullName ?? null, instagramHandle: s.user.profile?.instagramHandle ?? null };
  }
  return dto;
}

export async function adminList(query: AdminSubmissionsQuery) {
  const where: Prisma.ActivitySubmissionWhereInput = {
    status: query.status,
    campaignId: query.campaignId,
    userId: query.userId,
    ...(query.q
      ? {
          OR: [
            { instagramUsername: { contains: query.q.replace(/^@/, ''), mode: 'insensitive' } },
            { user: { phone: { contains: query.q } } },
            { campaign: { title: { contains: query.q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.activitySubmission.findMany({
      where,
      include: adminInclude,
      // Oldest pending first is the natural review queue.
      orderBy: { createdAt: query.status === 'PENDING' && !query.sort ? 'asc' : query.order },
      ...skipTake(query),
    }),
    prisma.activitySubmission.count({ where }),
  ]);
  const dups = await duplicateEvidenceMap(rows.map((r) => r.id));
  return {
    data: rows.map((s) => ({
      ...submissionDTO(s),
      user: { id: s.user.id, phone: s.user.phone, email: s.user.email, status: s.user.status, fullName: s.user.profile?.fullName ?? null, instagramHandle: s.user.profile?.instagramHandle ?? null },
      duplicateEvidence: dups.get(s.id) ?? false,
    })),
    meta: pageMeta(query, total),
  };
}

// ───────────────────────────── Review (money flow steps 2 & 3) ─────────────────────────────

export async function approve(id: string, note: string | undefined, actor: AuditContext) {
  const reviewerId = actor.actorId ?? null;
  const result = await withTx(async (tx) => {
    if (!(await lockRow(tx, 'activity_submissions', id))) throw ApiError.notFound('Submission not found');
    const s = await tx.activitySubmission.findUniqueOrThrow({ where: { id }, include: { activity: { select: { title: true } }, campaign: { select: { title: true } } } });
    if (s.status !== 'PENDING') throw ApiError.conflict(`Submission already ${s.status}`);

    const slotNotices = await finishSlot(tx, s.campaignId, id, 'COMPLETED');
    let walletAvailablePaise: bigint | null = null;
    if (s.rewardPaise > 0n) {
      const budget = await lockBudget(tx, s.campaignId);
      await saveBudget(tx, budget, commitReservedBudget(budget, s.rewardPaise));

      const wallet = await lockWallet(tx, s.userId);
      const { wallet: after } = await applyLedgerOp(
        tx,
        wallet,
        { kind: 'REWARD_APPROVE', amount: s.rewardPaise },
        { key: ledgerKeys.submission(id), description: `Reward: ${s.activity.title} — ${s.campaign.title}`.slice(0, 500), referenceType: 'SUBMISSION', referenceId: id, createdById: reviewerId },
      );
      walletAvailablePaise = after.availablePaise;
    }
    // Unique conversions.submission_id is a second guard against double credit.
    await tx.conversion.create({
      data: { campaignId: s.campaignId, activityId: s.activityId, userId: s.userId, submissionId: id, rewardPaise: s.rewardPaise },
    });
    await tx.activitySubmission.update({ where: { id }, data: { status: 'APPROVED', reviewedById: reviewerId, reviewedAt: new Date(), rejectionReason: null } });
    await tx.verificationLog.create({ data: { submissionId: id, actorId: reviewerId, fromStatus: 'PENDING', toStatus: 'APPROVED', note: note ?? null } });
    await writeAudit(
      actor,
      {
        action: 'SUBMISSION_APPROVED',
        entityType: 'SUBMISSION',
        entityId: id,
        before: { status: 'PENDING' },
        after: { status: 'APPROVED', rewardPaise: s.rewardPaise, userId: s.userId, walletAvailablePaise, note: note ?? null },
      },
      tx,
    );
    return { ...s, slotNotices };
  });
  sendNotices({ id: result.campaignId, title: result.campaign.title }, result.slotNotices);
  await finishIfFull(result.campaignId);
  const paid = result.rewardPaise > 0n;
  notifyUserAsync(result.userId, {
    type: paid ? 'REWARD' : 'CAMPAIGN',
    title: paid ? 'Reward approved' : 'Screenshot approved',
    body: paid
      ? `${formatINR(result.rewardPaise)} for "${result.activity.title}" has been added to your wallet.`
      : `Your screenshot for "${result.activity.title}" was approved. Thank you!`,
    data: { submissionId: id },
  });
  return adminView(id);
}

export async function reject(id: string, reason: string, actor: AuditContext) {
  const reviewerId = actor.actorId ?? null;
  const result = await withTx(async (tx) => {
    if (!(await lockRow(tx, 'activity_submissions', id))) throw ApiError.notFound('Submission not found');
    const s = await tx.activitySubmission.findUniqueOrThrow({ where: { id }, include: { activity: { select: { title: true } }, campaign: { select: { title: true } } } });
    if (s.status !== 'PENDING') throw ApiError.conflict(`Submission already ${s.status}`);
    // The slot goes back and the next waiting person gets it.
    const slotNotices = await finishSlot(tx, s.campaignId, id, 'FAILED');

    if (s.rewardPaise > 0n) {
      const budget = await lockBudget(tx, s.campaignId);
      await saveBudget(tx, budget, releaseReservedBudget(budget, s.rewardPaise));

      const wallet = await lockWallet(tx, s.userId);
      await applyLedgerOp(
        tx,
        wallet,
        { kind: 'REWARD_REJECT', amount: s.rewardPaise },
        { key: ledgerKeys.submission(id), description: `Reward rejected: ${reason}`.slice(0, 500), referenceType: 'SUBMISSION', referenceId: id, createdById: reviewerId },
      );
    }
    await tx.activitySubmission.update({ where: { id }, data: { status: 'REJECTED', rejectionReason: reason, reviewedById: reviewerId, reviewedAt: new Date() } });
    await tx.verificationLog.create({ data: { submissionId: id, actorId: reviewerId, fromStatus: 'PENDING', toStatus: 'REJECTED', note: reason } });
    await writeAudit(
      actor,
      { action: 'SUBMISSION_REJECTED', entityType: 'SUBMISSION', entityId: id, before: { status: 'PENDING' }, after: { status: 'REJECTED', reason, rewardPaise: s.rewardPaise } },
      tx,
    );
    return { ...s, slotNotices };
  });
  sendNotices({ id: result.campaignId, title: result.campaign.title }, result.slotNotices);
  notifyUserAsync(result.userId, {
    type: result.rewardPaise > 0n ? 'REWARD' : 'CAMPAIGN',
    title: 'Submission rejected',
    body: `Your submission for "${result.activity.title}" was rejected: ${reason}`,
    // With the campaign id, a tap on the message opens the campaign to send proof again.
    data: { submissionId: id, campaignId: result.campaignId },
  });
  return adminView(id);
}

async function adminView(id: string) {
  const s = await prisma.activitySubmission.findUniqueOrThrow({ where: { id }, include: adminInclude });
  const dups = await duplicateEvidenceMap([id]);
  return {
    ...submissionDTO(s),
    user: { id: s.user.id, phone: s.user.phone, email: s.user.email, status: s.user.status, fullName: s.user.profile?.fullName ?? null, instagramHandle: s.user.profile?.instagramHandle ?? null },
    duplicateEvidence: dups.get(id) ?? false,
  };
}
