import crypto from 'node:crypto';
import type { Prisma, WalletTopup } from '@prisma/client';
import { formatINR, ledgerKeys } from '../../lib/money';
import { prisma, withTx } from '../../lib/prisma';
import { deleteQuietly, storeImage, type UploadedImage } from '../../lib/storage';
import { getConfig } from '../../services/systemConfig';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins, notifyUserAsync } from '../notifications/service';
import { applyLedgerOp, lockRow, lockWallet } from '../wallet/ledger';
import type { AdminTopupsQuery, CreateTopupBody, MyTopupsQuery } from './schema';

/**
 * Add money: the influencer pays the admin's UPI / bank account outside the app, then sends the
 * amount and UTR here. Nothing is credited until an admin checks the payment and approves it.
 */

const MAX_PENDING = 3;

export interface PaymentReceiver {
  upiId: string;
  payeeName: string;
  bankDetails: string;
}

export async function topupInfo() {
  const [receiver, minPaise] = await Promise.all([getConfig('payment.receiver'), getConfig('topup.minPaise')]);
  const r = receiver as PaymentReceiver;
  return {
    upiId: r.upiId || null,
    payeeName: r.payeeName || null,
    bankDetails: r.bankDetails || null,
    minPaise: Number(minPaise),
    // The app only lets people add money once the admin has entered where to pay.
    ready: Boolean(r.upiId || r.bankDetails),
  };
}

export function topupDTO(t: WalletTopup) {
  return {
    id: t.id,
    amountPaise: Number(t.amountPaise),
    utr: t.utr,
    screenshotUrl: t.screenshotUrl,
    status: t.status,
    rejectionReason: t.rejectionReason,
    reviewedAt: t.reviewedAt,
    createdAt: t.createdAt,
  };
}

type AdminRow = WalletTopup & { user: { id: string; phone: string; email: string | null; profile: { fullName: string | null } | null } };
const adminInclude = { user: { select: { id: true, phone: true, email: true, profile: { select: { fullName: true } } } } } satisfies Prisma.WalletTopupInclude;

function adminDTO(t: AdminRow) {
  return { ...topupDTO(t), user: { id: t.user.id, phone: t.user.phone, email: t.user.email, fullName: t.user.profile?.fullName ?? null } };
}

export async function create(userId: string, body: CreateTopupBody, file: Express.Multer.File | undefined, actor: AuditContext) {
  const info = await topupInfo();
  if (!info.ready) throw ApiError.conflict('Adding money is not open yet. Please try again later.');
  if (body.amountPaise < info.minPaise) {
    throw ApiError.validation(`Minimum is ${formatINR(info.minPaise)}`, [{ path: 'amountPaise', message: `Must be at least ${info.minPaise}` }]);
  }

  let image: UploadedImage | null = null;
  if (file) image = await storeImage('topups', file);
  const id = crypto.randomUUID();
  try {
    await withTx(async (tx) => {
      // One UTR can be used only once (except when it was rejected). The lock makes the check race-free.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'topup-utr:' + body.utr}))`;
      const used = await tx.walletTopup.findFirst({ where: { utr: body.utr, status: { in: ['PENDING', 'APPROVED'] } }, select: { id: true } });
      if (used) throw ApiError.conflict('This UTR was already sent. Check your requests below.');
      const pending = await tx.walletTopup.count({ where: { userId, status: 'PENDING' } });
      if (pending >= MAX_PENDING) throw ApiError.conflict(`You already have ${pending} requests waiting. Please wait for them to be checked.`);
      await tx.walletTopup.create({
        data: { id, userId, amountPaise: BigInt(body.amountPaise), utr: body.utr, screenshotUrl: image?.url ?? null },
      });
      await writeAudit(actor, { action: 'TOPUP_REQUESTED', entityType: 'WALLET_TOPUP', entityId: id, after: { amountPaise: body.amountPaise, utr: body.utr } }, tx);
    });
  } catch (err) {
    if (image) await deleteQuietly([image.key]);
    throw err;
  }
  void notifyAdmins('WALLETS_MANAGE', {
    type: 'WALLET',
    title: 'New add-money request',
    body: `${formatINR(body.amountPaise)} with UTR ${body.utr}. Check your bank and approve it.`,
    data: { topupId: id },
  });
  return topupDTO(await prisma.walletTopup.findUniqueOrThrow({ where: { id } }));
}

export async function listMine(userId: string, query: MyTopupsQuery) {
  const where: Prisma.WalletTopupWhereInput = { userId, status: query.status };
  const [rows, total] = await Promise.all([
    prisma.walletTopup.findMany({ where, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.walletTopup.count({ where }),
  ]);
  return { data: rows.map(topupDTO), meta: pageMeta(query, total) };
}

export async function adminList(query: AdminTopupsQuery) {
  const where: Prisma.WalletTopupWhereInput = {
    status: query.status,
    userId: query.userId,
    ...(query.q ? { OR: [{ utr: { contains: query.q.toUpperCase() } }, { user: { phone: { contains: query.q } } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.walletTopup.findMany({
      where,
      include: adminInclude,
      orderBy: { createdAt: query.status === 'PENDING' && !query.sort ? 'asc' : query.order },
      ...skipTake(query),
    }),
    prisma.walletTopup.count({ where }),
  ]);
  return { data: rows.map(adminDTO), meta: pageMeta(query, total) };
}

async function adminView(id: string) {
  return adminDTO(await prisma.walletTopup.findUniqueOrThrow({ where: { id }, include: adminInclude }));
}

/** PENDING → APPROVED: the money is added to the wallet. */
export async function approve(id: string, actor: AuditContext) {
  const t = await withTx(async (tx) => {
    if (!(await lockRow(tx, 'wallet_topups', id))) throw ApiError.notFound('Request not found');
    const t = await tx.walletTopup.findUniqueOrThrow({ where: { id } });
    if (t.status !== 'PENDING') throw ApiError.conflict(`Request is already ${t.status}`);
    const wallet = await lockWallet(tx, t.userId);
    const { wallet: after } = await applyLedgerOp(
      tx,
      wallet,
      { kind: 'TOPUP_CREDIT', amount: t.amountPaise },
      { key: ledgerKeys.topup(id), description: `Money added (UTR ${t.utr})`, referenceType: 'WALLET_TOPUP', referenceId: id, createdById: actor.actorId ?? null },
    );
    await tx.walletTopup.update({ where: { id }, data: { status: 'APPROVED', reviewedById: actor.actorId ?? null, reviewedAt: new Date() } });
    await writeAudit(
      actor,
      {
        action: 'TOPUP_APPROVED',
        entityType: 'WALLET_TOPUP',
        entityId: id,
        before: { status: t.status, availablePaise: wallet.availablePaise },
        after: { status: 'APPROVED', availablePaise: after.availablePaise },
      },
      tx,
    );
    return t;
  });
  notifyUserAsync(t.userId, {
    type: 'WALLET',
    title: `${formatINR(t.amountPaise)} added to your wallet`,
    body: 'Your payment was checked. You can use it for your campaigns now.',
    data: { topupId: id },
  });
  return adminView(id);
}

/** PENDING → REJECTED: nothing is added. */
export async function reject(id: string, reason: string, actor: AuditContext) {
  const t = await withTx(async (tx) => {
    if (!(await lockRow(tx, 'wallet_topups', id))) throw ApiError.notFound('Request not found');
    const t = await tx.walletTopup.findUniqueOrThrow({ where: { id } });
    if (t.status !== 'PENDING') throw ApiError.conflict(`Request is already ${t.status}`);
    await tx.walletTopup.update({
      where: { id },
      data: { status: 'REJECTED', rejectionReason: reason, reviewedById: actor.actorId ?? null, reviewedAt: new Date() },
    });
    await writeAudit(actor, { action: 'TOPUP_REJECTED', entityType: 'WALLET_TOPUP', entityId: id, before: { status: t.status }, after: { status: 'REJECTED', reason } }, tx);
    return t;
  });
  notifyUserAsync(t.userId, {
    type: 'WALLET',
    title: 'Add money request not accepted',
    body: `${formatINR(t.amountPaise)} (UTR ${t.utr}): ${reason}`,
    data: { topupId: id },
  });
  return adminView(id);
}
