import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { walletTxnDTO } from '../../services/dto';
import { pageMeta, skipTake } from '../../utils/pagination';
import type { ListTransactionsQuery } from './schema';

export async function listForUser(userId: string, query: ListTransactionsQuery) {
  const wallet = await prisma.wallet.findUnique({ where: { userId }, select: { id: true } });
  if (!wallet) return { data: [], meta: pageMeta(query, 0) };
  const where: Prisma.WalletTransactionWhereInput = {
    walletId: wallet.id,
    type: query.type,
    source: query.source,
    status: query.status,
  };
  const [rows, total] = await Promise.all([
    prisma.walletTransaction.findMany({ where, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.walletTransaction.count({ where }),
  ]);
  return { data: rows.map(walletTxnDTO), meta: pageMeta(query, total) };
}

export async function recentForUser(userId: string, take = 10) {
  const rows = await prisma.walletTransaction.findMany({
    where: { wallet: { userId } },
    orderBy: { createdAt: 'desc' },
    take,
  });
  return rows.map(walletTxnDTO);
}
