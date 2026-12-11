import type { Prisma } from '@prisma/client';
import { ledgerKeys } from '../../lib/money';
import { prisma, withTx } from '../../lib/prisma';
import { walletDTO, walletTxnDTO } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyUserAsync } from '../notifications/service';
import { formatINR } from '../../lib/money';
import { applyLedgerOp, lockWallet } from './ledger';
import type { AdjustBody, AdminWalletsQuery } from './schema';

export async function getOrCreateWallet(userId: string) {
  return prisma.wallet.upsert({ where: { userId }, create: { userId }, update: {} });
}

export async function getMyWallet(userId: string) {
  return walletDTO(await getOrCreateWallet(userId));
}

export async function adminListWallets(query: AdminWalletsQuery) {
  const where: Prisma.WalletWhereInput = query.q
    ? {
        user: {
          OR: [
            { phone: { contains: query.q } },
            { email: { contains: query.q, mode: 'insensitive' } },
            { profile: { fullName: { contains: query.q, mode: 'insensitive' } } },
          ],
        },
      }
    : {};
  const sortable = ['availablePaise', 'pendingPaise', 'lockedPaise', 'lifetimeEarnedPaise', 'createdAt', 'updatedAt'];
  const sortField = query.sort && sortable.includes(query.sort) ? query.sort : 'updatedAt';
  const [rows, total] = await Promise.all([
    prisma.wallet.findMany({
      where,
      orderBy: { [sortField]: query.order },
      ...skipTake(query),
      include: { user: { select: { id: true, phone: true, email: true, role: true, status: true, profile: { select: { fullName: true } } } } },
    }),
    prisma.wallet.count({ where }),
  ]);
  return {
    data: rows.map((w) => ({
      ...walletDTO(w),
      user: { id: w.user.id, phone: w.user.phone, email: w.user.email, role: w.user.role, status: w.user.status, fullName: w.user.profile?.fullName ?? null },
    })),
    meta: pageMeta(query, total),
  };
}

/** Admin manual CREDIT/DEBIT on available balance. Idempotent per (user, Idempotency-Key). */
export async function adjustWallet(userId: string, body: AdjustBody, clientKey: string, actor: AuditContext) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, status: true } });
  if (!user) throw ApiError.notFound('User not found');
  if (user.status === 'DELETED') throw ApiError.badRequest('Cannot adjust a deleted account');

  const key = ledgerKeys.adjustment(userId, clientKey);
  const existing = await prisma.walletTransaction.findUnique({ where: { idempotencyKey: key } });
  if (existing) return walletTxnDTO(existing);

  const amount = BigInt(body.amountPaise);
  const txn = await withTx(async (tx) => {
    const wallet = await lockWallet(tx, userId);
    const before = { availablePaise: wallet.availablePaise, pendingPaise: wallet.pendingPaise, lockedPaise: wallet.lockedPaise };
    const { wallet: after, transactions } = await applyLedgerOp(
      tx,
      wallet,
      { kind: body.type === 'CREDIT' ? 'ADJUST_CREDIT' : 'ADJUST_DEBIT', amount },
      {
        key,
        description: `Admin adjustment: ${body.reason}`,
        referenceType: 'ADJUSTMENT',
        referenceId: userId,
        createdById: actor.actorId ?? null,
      },
    );
    await writeAudit(
      actor,
      {
        action: 'WALLET_ADJUSTED',
        entityType: 'WALLET',
        entityId: wallet.id,
        before,
        after: { availablePaise: after.availablePaise, type: body.type, amountPaise: body.amountPaise, reason: body.reason },
      },
      tx,
    );
    return transactions[0]!;
  });

  notifyUserAsync(userId, {
    type: 'WALLET',
    title: body.type === 'CREDIT' ? 'Wallet credited' : 'Wallet debited',
    body: `${formatINR(amount)} was ${body.type === 'CREDIT' ? 'credited to' : 'debited from'} your wallet. Reason: ${body.reason}`,
    data: { walletTransactionId: txn.id },
  });
  return walletTxnDTO(txn);
}
