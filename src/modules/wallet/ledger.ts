import type { Prisma, WalletTransaction } from '@prisma/client';
import type { Tx } from '../../lib/prisma';
import { applyWalletOp, MoneyError, type BudgetState, type WalletOp, type WalletState } from '../../lib/money';

/**
 * Ledger primitives. Every function here MUST be called inside `withTx(...)`.
 * Rules (contract "Money flow"):
 *  - the wallet row is locked with SELECT … FOR UPDATE before any balance change;
 *  - every balance change creates or transitions a wallet_transactions row;
 *  - idempotency keys are unique in the DB, so a duplicate credit fails the whole transaction.
 */

export interface LockedWallet extends WalletState {
  id: string;
  userId: string;
  version: number;
}

interface RawWallet {
  id: string;
  user_id: string;
  available_paise: bigint;
  pending_paise: bigint;
  locked_paise: bigint;
  lifetime_earned_paise: bigint;
  version: number;
}

/** Creates the wallet if missing (race-safe) and locks it FOR UPDATE. */
export async function lockWallet(tx: Tx, userId: string): Promise<LockedWallet> {
  await tx.$executeRaw`
    INSERT INTO wallets (id, user_id, updated_at)
    VALUES (gen_random_uuid(), ${userId}::uuid, now())
    ON CONFLICT (user_id) DO NOTHING`;
  const rows = await tx.$queryRaw<RawWallet[]>`
    SELECT id, user_id, available_paise, pending_paise, locked_paise, lifetime_earned_paise, version
    FROM wallets WHERE user_id = ${userId}::uuid FOR UPDATE`;
  const w = rows[0];
  if (!w) throw new MoneyError('INVARIANT_VIOLATION', 'Wallet could not be locked');
  return {
    id: w.id,
    userId: w.user_id,
    availablePaise: BigInt(w.available_paise),
    pendingPaise: BigInt(w.pending_paise),
    lockedPaise: BigInt(w.locked_paise),
    lifetimeEarnedPaise: BigInt(w.lifetime_earned_paise),
    version: Number(w.version),
  };
}

export interface LedgerContext {
  /** idempotency key of the primary ledger row (e.g. sub:<id>, wd:<id>, adj:<user>:<key>) */
  key: string;
  /** key for the compensating row created by WITHDRAW_REVERSE (wdrev:<id>) */
  reversalKey?: string;
  description: string;
  reversalDescription?: string;
  referenceType: string;
  referenceId: string;
  createdById?: string | null;
}

export interface LedgerResult {
  wallet: LockedWallet;
  transactions: WalletTransaction[];
}

/**
 * Applies a wallet op to an already locked wallet: computes the next state with the pure
 * money module, persists the balances and writes/transitions the ledger rows atomically.
 */
export async function applyLedgerOp(tx: Tx, wallet: LockedWallet, op: WalletOp, ctx: LedgerContext): Promise<LedgerResult> {
  const { next, ledger, balanceAfterPaise } = applyWalletOp(wallet, op);
  const transactions: WalletTransaction[] = [];

  for (const effect of ledger) {
    if (effect.action === 'create') {
      const isReversalRow = effect.source === 'WITHDRAWAL_REVERSAL';
      const key = isReversalRow ? ctx.reversalKey : ctx.key;
      if (!key) throw new MoneyError('INVARIANT_VIOLATION', 'Missing ledger idempotency key');
      const data: Prisma.WalletTransactionUncheckedCreateInput = {
        walletId: wallet.id,
        type: effect.type,
        source: effect.source,
        status: effect.status,
        amountPaise: op.amount,
        balanceAfterPaise,
        description: (isReversalRow ? ctx.reversalDescription : ctx.description) ?? ctx.description,
        referenceType: ctx.referenceType,
        referenceId: ctx.referenceId,
        idempotencyKey: key,
        createdById: ctx.createdById ?? null,
      };
      transactions.push(await tx.walletTransaction.create({ data }));
    } else {
      // Transition an existing PENDING row. Guarding on status makes double-processing impossible.
      const res = await tx.walletTransaction.updateMany({
        where: { idempotencyKey: ctx.key, walletId: wallet.id, status: 'PENDING' },
        data: { status: effect.status, balanceAfterPaise },
      });
      if (res.count !== 1) {
        throw new MoneyError('INVARIANT_VIOLATION', `Ledger row ${ctx.key} is not PENDING (already processed?)`);
      }
      const row = await tx.walletTransaction.findUnique({ where: { idempotencyKey: ctx.key } });
      if (row) transactions.push(row);
    }
  }

  await tx.wallet.update({
    where: { id: wallet.id },
    data: {
      availablePaise: next.availablePaise,
      pendingPaise: next.pendingPaise,
      lockedPaise: next.lockedPaise,
      lifetimeEarnedPaise: next.lifetimeEarnedPaise,
      version: { increment: 1 },
    },
  });

  return { wallet: { ...wallet, ...next, version: wallet.version + 1 }, transactions };
}

// ───────────────────────────── Budget & row locks ─────────────────────────────

export interface LockedBudget extends BudgetState {
  id: string;
  campaignId: string;
}

export async function lockBudget(tx: Tx, campaignId: string): Promise<LockedBudget> {
  const rows = await tx.$queryRaw<{ id: string; campaign_id: string; total_paise: bigint; reserved_paise: bigint; spent_paise: bigint }[]>`
    SELECT id, campaign_id, total_paise, reserved_paise, spent_paise
    FROM campaign_budgets WHERE campaign_id = ${campaignId}::uuid FOR UPDATE`;
  const b = rows[0];
  if (!b) throw new MoneyError('INVARIANT_VIOLATION', 'Campaign budget missing');
  return {
    id: b.id,
    campaignId: b.campaign_id,
    totalPaise: BigInt(b.total_paise),
    reservedPaise: BigInt(b.reserved_paise),
    spentPaise: BigInt(b.spent_paise),
  };
}

export async function saveBudget(tx: Tx, b: LockedBudget, next: BudgetState) {
  await tx.campaignBudget.update({
    where: { id: b.id },
    data: { totalPaise: next.totalPaise, reservedPaise: next.reservedPaise, spentPaise: next.spentPaise },
  });
}

/** Locks a row by id in the given whitelisted table. Returns false if not found. */
export async function lockRow(tx: Tx, table: 'activity_submissions' | 'withdrawals' | 'campaigns' | 'wallet_topups', id: string): Promise<boolean> {
  let rows: { id: string }[];
  switch (table) {
    case 'activity_submissions':
      rows = await tx.$queryRaw`SELECT id FROM activity_submissions WHERE id = ${id}::uuid FOR UPDATE`;
      break;
    case 'withdrawals':
      rows = await tx.$queryRaw`SELECT id FROM withdrawals WHERE id = ${id}::uuid FOR UPDATE`;
      break;
    case 'campaigns':
      rows = await tx.$queryRaw`SELECT id FROM campaigns WHERE id = ${id}::uuid FOR UPDATE`;
      break;
    case 'wallet_topups':
      rows = await tx.$queryRaw`SELECT id FROM wallet_topups WHERE id = ${id}::uuid FOR UPDATE`;
      break;
  }
  return rows.length === 1;
}
