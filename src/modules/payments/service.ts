import type { PaymentTransaction, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { pageMeta, skipTake } from '../../utils/pagination';
import { maskAccountNumber, toNum } from '../../utils/response';
import type { AdminPaymentsQuery } from './schema';

type PaymentWithWithdrawal = PaymentTransaction & {
  withdrawal: {
    id: string;
    method: string;
    upiId: string | null;
    accountNumber: string | null;
    ifsc: string | null;
    status: string;
    user: { id: string; phone: string; profile: { fullName: string | null } | null };
  };
};

export function paymentDTO(p: PaymentWithWithdrawal) {
  return {
    id: p.id,
    withdrawalId: p.withdrawalId,
    amountPaise: toNum(p.amountPaise),
    provider: p.provider,
    providerRef: p.providerRef,
    status: p.status,
    failureReason: p.failureReason,
    processedById: p.processedById,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    withdrawal: {
      id: p.withdrawal.id,
      method: p.withdrawal.method,
      upiId: p.withdrawal.upiId,
      accountNumberMasked: maskAccountNumber(p.withdrawal.accountNumber),
      ifsc: p.withdrawal.ifsc,
      status: p.withdrawal.status,
      user: { id: p.withdrawal.user.id, phone: p.withdrawal.user.phone, fullName: p.withdrawal.user.profile?.fullName ?? null },
    },
  };
}

export async function adminList(query: AdminPaymentsQuery) {
  const where: Prisma.PaymentTransactionWhereInput = {
    status: query.status,
    createdAt: query.from || query.to ? { gte: query.from, lte: query.to } : undefined,
    ...(query.q ? { OR: [{ providerRef: { contains: query.q } }, { withdrawal: { user: { phone: { contains: query.q } } } }] } : {}),
  };
  const [rows, total, sum] = await Promise.all([
    prisma.paymentTransaction.findMany({
      where,
      orderBy: { createdAt: query.order },
      ...skipTake(query),
      include: {
        withdrawal: {
          select: {
            id: true,
            method: true,
            upiId: true,
            accountNumber: true,
            ifsc: true,
            status: true,
            user: { select: { id: true, phone: true, profile: { select: { fullName: true } } } },
          },
        },
      },
    }),
    prisma.paymentTransaction.count({ where }),
    prisma.paymentTransaction.aggregate({ where, _sum: { amountPaise: true } }),
  ]);
  return { data: rows.map(paymentDTO), meta: pageMeta(query, total, { totalPaise: toNum(sum._sum.amountPaise) }) };
}
