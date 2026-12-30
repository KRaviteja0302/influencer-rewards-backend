import crypto from 'node:crypto';
import type { Prisma, WithdrawalStatus } from '@prisma/client';
import { formatINR, ledgerKeys } from '../../lib/money';
import { isUniqueViolation, prisma, withTx } from '../../lib/prisma';
import { scopedIdempotencyKey } from '../../middleware/idempotency';
import { getNumberConfig } from '../../services/systemConfig';
import { withdrawalDTO, type WithdrawalWithPayments } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, type AuditContext } from '../audit/service';
import { minutesText, WITHDRAW_HOLD_AFTER_PIN_CHANGE_MS } from '../auth/pin';
import { checkWithdrawalAfterApprovals } from '../fraud/service';
import { notifyAdmins, notifyUserAsync } from '../notifications/service';
import { applyLedgerOp, lockRow, lockWallet } from '../wallet/ledger';
import type { AdminWithdrawalsQuery, CreateWithdrawalBody, MyWithdrawalsQuery } from './schema';

const OPEN_STATUSES: WithdrawalStatus[] = ['REQUESTED', 'APPROVED', 'PROCESSING'];
const COUNTED_STATUSES: WithdrawalStatus[] = ['REQUESTED', 'APPROVED', 'PROCESSING', 'PAID'];

/** Start of the current calendar day in IST, as a UTC Date. */
export function startOfIstDay(now = new Date()): Date {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const midnightIstAsUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
  return new Date(midnightIstAsUtc - 330 * 60_000);
}

function adminDTO(w: WithdrawalWithPayments & { user: { id: string; phone: string; email: string | null; profile: { fullName: string | null } | null } }) {
  return {
    ...withdrawalDTO(w),
    // Full account number is visible only to withdrawal admins, who need it to make the payout.
    accountNumber: w.accountNumber,
    user: { id: w.user.id, phone: w.user.phone, email: w.user.email, fullName: w.user.profile?.fullName ?? null },
    payments: w.paymentTransactions.map((p) => ({ id: p.id, provider: p.provider, providerRef: p.providerRef, status: p.status, amountPaise: Number(p.amountPaise), failureReason: p.failureReason, createdAt: p.createdAt })),
  };
}

const adminInclude = {
  paymentTransactions: { orderBy: { createdAt: 'desc' } },
  user: { select: { id: true, phone: true, email: true, profile: { select: { fullName: true } } } },
} satisfies Prisma.WithdrawalInclude;

// ───────────────────────────── User (money flow step 4) ─────────────────────────────

export async function create(userId: string, body: CreateWithdrawalBody, clientKey: string, actor: AuditContext) {
  const idemKey = scopedIdempotencyKey(userId, clientKey, 80);
  const replay = await prisma.withdrawal.findUnique({ where: { idempotencyKey: idemKey }, include: { paymentTransactions: true } });
  if (replay) return withdrawalDTO(replay);

  const [minPaise, maxPerDay, maxOpen] = await Promise.all([
    getNumberConfig('withdrawal.minPaise'),
    getNumberConfig('withdrawal.maxPaisePerDay'),
    getNumberConfig('withdrawal.maxOpenRequests'),
  ]);
  if (body.amountPaise < minPaise) {
    throw ApiError.validation(`Minimum withdrawal is ${formatINR(minPaise)}`, [{ path: 'amountPaise', message: `Must be at least ${minPaise}` }]);
  }
  if (body.amountPaise > maxPerDay) {
    throw ApiError.validation(`Maximum withdrawal per day is ${formatINR(maxPerDay)}`, [{ path: 'amountPaise', message: `Must be at most ${maxPerDay}` }]);
  }

  // A PIN changed lately may mean someone else got in: money leaves only after a day.
  const pin = await prisma.user.findUnique({ where: { id: userId }, select: { pinChangedAt: true } });
  const waitMs = pin?.pinChangedAt ? pin.pinChangedAt.getTime() + WITHDRAW_HOLD_AFTER_PIN_CHANGE_MS - Date.now() : 0;
  if (waitMs > 0) {
    throw ApiError.conflict(`For your safety, withdrawals start 24 hours after a PIN change. Try again in ${minutesText(waitMs)}.`);
  }

  const amount = BigInt(body.amountPaise);
  const id = crypto.randomUUID();
  try {
    await withTx(async (tx) => {
      // Locking the wallet first serialises all withdrawal requests of this user.
      const wallet = await lockWallet(tx, userId);
      const [open, today] = await Promise.all([
        tx.withdrawal.count({ where: { userId, status: { in: OPEN_STATUSES } } }),
        tx.withdrawal.aggregate({ where: { userId, status: { in: COUNTED_STATUSES }, createdAt: { gte: startOfIstDay() } }, _sum: { amountPaise: true } }),
      ]);
      if (open >= maxOpen) throw ApiError.conflict(`You already have ${open} withdrawal(s) in progress`);
      if ((today._sum.amountPaise ?? 0n) + amount > BigInt(maxPerDay)) {
        throw ApiError.conflict(`Daily withdrawal limit of ${formatINR(maxPerDay)} exceeded`);
      }
      if (wallet.availablePaise < amount) {
        throw ApiError.conflict('Insufficient available balance', { availablePaise: Number(wallet.availablePaise), reason: 'INSUFFICIENT_FUNDS' });
      }
      await tx.withdrawal.create({
        data: {
          id,
          userId,
          amountPaise: amount,
          method: body.method,
          upiId: body.method === 'UPI' ? body.upiId : null,
          accountHolder: body.method === 'BANK_TRANSFER' ? body.accountHolder : null,
          accountNumber: body.method === 'BANK_TRANSFER' ? body.accountNumber : null,
          ifsc: body.method === 'BANK_TRANSFER' ? body.ifsc : null,
          status: 'REQUESTED',
          idempotencyKey: idemKey,
        },
      });
      const { wallet: after } = await applyLedgerOp(
        tx,
        wallet,
        { kind: 'WITHDRAW_LOCK', amount },
        { key: ledgerKeys.withdrawal(id), description: `Withdrawal via ${body.method === 'UPI' ? 'UPI' : 'bank transfer'}`, referenceType: 'WITHDRAWAL', referenceId: id, createdById: userId },
      );
      await writeAudit(
        actor,
        {
          action: 'WITHDRAWAL_REQUESTED',
          entityType: 'WITHDRAWAL',
          entityId: id,
          before: { availablePaise: wallet.availablePaise, lockedPaise: wallet.lockedPaise },
          after: { amountPaise: amount, method: body.method, availablePaise: after.availablePaise, lockedPaise: after.lockedPaise },
        },
        tx,
      );
    });
  } catch (err) {
    if (isUniqueViolation(err, 'idempotency_key') || isUniqueViolation(err, 'idempotencyKey')) {
      const existing = await prisma.withdrawal.findUnique({ where: { idempotencyKey: idemKey }, include: { paymentTransactions: true } });
      if (existing) return withdrawalDTO(existing);
    }
    throw err;
  }

  void checkWithdrawalAfterApprovals({ userId, withdrawalId: id, amountPaise: amount });
  void notifyAdmins('WITHDRAWALS_MANAGE', {
    type: 'WITHDRAWAL',
    title: 'New withdrawal request',
    body: `${formatINR(amount)} requested via ${body.method}.`,
    data: { withdrawalId: id },
  });
  const w = await prisma.withdrawal.findUniqueOrThrow({ where: { id }, include: { paymentTransactions: true } });
  return withdrawalDTO(w);
}

export async function listMine(userId: string, query: MyWithdrawalsQuery) {
  const where: Prisma.WithdrawalWhereInput = { userId, status: query.status };
  const [rows, total] = await Promise.all([
    prisma.withdrawal.findMany({ where, include: { paymentTransactions: true }, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.withdrawal.count({ where }),
  ]);
  return { data: rows.map(withdrawalDTO), meta: pageMeta(query, total) };
}

// ───────────────────────────── Admin (steps 5 & 6) ─────────────────────────────

export async function adminList(query: AdminWithdrawalsQuery) {
  const where: Prisma.WithdrawalWhereInput = {
    status: query.status,
    userId: query.userId,
    ...(query.q ? { OR: [{ user: { phone: { contains: query.q } } }, { upiId: { contains: query.q, mode: 'insensitive' } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.withdrawal.findMany({
      where,
      include: adminInclude,
      orderBy: { createdAt: query.status === 'REQUESTED' && !query.sort ? 'asc' : query.order },
      ...skipTake(query),
    }),
    prisma.withdrawal.count({ where }),
  ]);
  return { data: rows.map(adminDTO), meta: pageMeta(query, total) };
}

async function adminView(id: string) {
  return adminDTO(await prisma.withdrawal.findUniqueOrThrow({ where: { id }, include: adminInclude }));
}

/** REQUESTED → APPROVED → PROCESSING (payout initiated, payment_transaction INITIATED). */
export async function approve(id: string, actor: AuditContext) {
  const w = await withTx(async (tx) => {
    if (!(await lockRow(tx, 'withdrawals', id))) throw ApiError.notFound('Withdrawal not found');
    const w = await tx.withdrawal.findUniqueOrThrow({ where: { id } });
    if (w.status !== 'REQUESTED' && w.status !== 'APPROVED') throw ApiError.conflict(`Withdrawal is ${w.status}`);
    await tx.withdrawal.update({ where: { id }, data: { status: 'PROCESSING', reviewedById: actor.actorId ?? null, reviewedAt: new Date() } });
    await tx.paymentTransaction.create({
      data: { withdrawalId: id, amountPaise: w.amountPaise, provider: 'MANUAL', status: 'INITIATED', processedById: actor.actorId ?? null },
    });
    await writeAudit(actor, { action: 'WITHDRAWAL_APPROVED', entityType: 'WITHDRAWAL', entityId: id, before: { status: w.status }, after: { status: 'PROCESSING' } }, tx);
    return w;
  });
  notifyUserAsync(w.userId, {
    type: 'WITHDRAWAL',
    title: 'Withdrawal approved',
    body: `Your withdrawal of ${formatINR(w.amountPaise)} is being processed.`,
    data: { withdrawalId: id },
  });
  return adminView(id);
}

/** PROCESSING → PAID. Releases locked funds, completes the ledger debit, payment SUCCESS. */
export async function markPaid(id: string, providerRef: string, actor: AuditContext) {
  const w = await withTx(async (tx) => {
    if (!(await lockRow(tx, 'withdrawals', id))) throw ApiError.notFound('Withdrawal not found');
    const w = await tx.withdrawal.findUniqueOrThrow({ where: { id }, include: { paymentTransactions: { orderBy: { createdAt: 'desc' } } } });
    if (w.status !== 'PROCESSING' && w.status !== 'APPROVED') {
      throw ApiError.conflict(w.status === 'REQUESTED' ? 'Approve the withdrawal before marking it paid' : `Withdrawal is ${w.status}`);
    }
    const wallet = await lockWallet(tx, w.userId);
    const { wallet: after } = await applyLedgerOp(
      tx,
      wallet,
      { kind: 'WITHDRAW_PAID', amount: w.amountPaise },
      { key: ledgerKeys.withdrawal(id), description: `Withdrawal paid (UTR ${providerRef})`, referenceType: 'WITHDRAWAL', referenceId: id, createdById: actor.actorId ?? null },
    );
    const pending = w.paymentTransactions.find((p) => p.status === 'INITIATED');
    if (pending) {
      await tx.paymentTransaction.update({ where: { id: pending.id }, data: { status: 'SUCCESS', providerRef, processedById: actor.actorId ?? null } });
    } else {
      await tx.paymentTransaction.create({
        data: { withdrawalId: id, amountPaise: w.amountPaise, provider: 'MANUAL', providerRef, status: 'SUCCESS', processedById: actor.actorId ?? null },
      });
    }
    await tx.withdrawal.update({ where: { id }, data: { status: 'PAID', reviewedById: actor.actorId ?? null, reviewedAt: new Date() } });
    await writeAudit(
      actor,
      { action: 'WITHDRAWAL_PAID', entityType: 'WITHDRAWAL', entityId: id, before: { status: w.status, lockedPaise: wallet.lockedPaise }, after: { status: 'PAID', providerRef, lockedPaise: after.lockedPaise } },
      tx,
    );
    return w;
  });
  notifyUserAsync(w.userId, {
    type: 'WITHDRAWAL',
    title: 'Withdrawal paid',
    body: `${formatINR(w.amountPaise)} has been sent. Reference (UTR): ${providerRef}`,
    data: { withdrawalId: id },
  });
  return adminView(id);
}

/** REQUESTED/APPROVED/PROCESSING → REJECTED. Funds back to available + WITHDRAWAL_REVERSAL credit. */
export async function reject(id: string, reason: string, actor: AuditContext) {
  const w = await withTx(async (tx) => {
    if (!(await lockRow(tx, 'withdrawals', id))) throw ApiError.notFound('Withdrawal not found');
    const w = await tx.withdrawal.findUniqueOrThrow({ where: { id } });
    if (!OPEN_STATUSES.includes(w.status)) throw ApiError.conflict(`Withdrawal is ${w.status}`);
    const wallet = await lockWallet(tx, w.userId);
    const { wallet: after } = await applyLedgerOp(
      tx,
      wallet,
      { kind: 'WITHDRAW_REVERSE', amount: w.amountPaise },
      {
        key: ledgerKeys.withdrawal(id),
        reversalKey: ledgerKeys.withdrawalReversal(id),
        description: `Withdrawal rejected: ${reason}`.slice(0, 500),
        reversalDescription: `Withdrawal reversal: ${reason}`.slice(0, 500),
        referenceType: 'WITHDRAWAL',
        referenceId: id,
        createdById: actor.actorId ?? null,
      },
    );
    await tx.paymentTransaction.updateMany({ where: { withdrawalId: id, status: 'INITIATED' }, data: { status: 'FAILED', failureReason: reason } });
    await tx.withdrawal.update({ where: { id }, data: { status: 'REJECTED', rejectionReason: reason, reviewedById: actor.actorId ?? null, reviewedAt: new Date() } });
    await writeAudit(
      actor,
      {
        action: 'WITHDRAWAL_REJECTED',
        entityType: 'WITHDRAWAL',
        entityId: id,
        before: { status: w.status, availablePaise: wallet.availablePaise, lockedPaise: wallet.lockedPaise },
        after: { status: 'REJECTED', reason, availablePaise: after.availablePaise, lockedPaise: after.lockedPaise },
      },
      tx,
    );
    return w;
  });
  notifyUserAsync(w.userId, {
    type: 'WITHDRAWAL',
    title: 'Withdrawal rejected',
    body: `Your withdrawal of ${formatINR(w.amountPaise)} was rejected: ${reason}. The amount is back in your wallet.`,
    data: { withdrawalId: id },
  });
  return adminView(id);
}
