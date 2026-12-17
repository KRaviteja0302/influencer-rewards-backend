/**
 * Pure money logic. All amounts are integer paise held as BigInt.
 * Nothing in this file touches the database: the ledger service locks rows,
 * calls these functions to compute the next state, then persists the result
 * together with a wallet_transactions row.
 */

export const PAISE_PER_RUPEE = 100n;

export class MoneyError extends Error {
  constructor(
    public readonly reason: 'INVALID_AMOUNT' | 'INSUFFICIENT_FUNDS' | 'INVARIANT_VIOLATION' | 'INSUFFICIENT_BUDGET',
    message: string,
  ) {
    super(message);
    this.name = 'MoneyError';
  }
}

export function toBigIntPaise(value: number | bigint | string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new MoneyError('INVALID_AMOUNT', 'Amount must be an integer number of paise');
    return BigInt(value);
  }
  if (!/^-?\d+$/.test(value)) throw new MoneyError('INVALID_AMOUNT', 'Amount must be an integer number of paise');
  return BigInt(value);
}

export function assertPositive(amount: bigint, label = 'amount'): void {
  if (amount <= 0n) throw new MoneyError('INVALID_AMOUNT', `${label} must be greater than zero`);
}

/** ₹1,23,456.78 style (Indian digit grouping). */
export function formatINR(paise: bigint | number): string {
  const p = typeof paise === 'bigint' ? paise : BigInt(Math.trunc(paise));
  const negative = p < 0n;
  const abs = negative ? -p : p;
  const rupees = abs / PAISE_PER_RUPEE;
  const fraction = (abs % PAISE_PER_RUPEE).toString().padStart(2, '0');
  const r = rupees.toString();
  let grouped: string;
  if (r.length <= 3) grouped = r;
  else {
    const last3 = r.slice(-3);
    const rest = r.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    grouped = `${rest},${last3}`;
  }
  return `${negative ? '-' : ''}₹${grouped}.${fraction}`;
}

// ───────────────────────────── Campaign budget ─────────────────────────────

export interface BudgetState {
  totalPaise: bigint;
  reservedPaise: bigint;
  spentPaise: bigint;
}

export function remainingBudget(b: BudgetState): bigint {
  const r = b.totalPaise - b.reservedPaise - b.spentPaise;
  return r < 0n ? 0n : r;
}

export function utilizationPct(b: BudgetState): number {
  if (b.totalPaise <= 0n) return 0;
  // spent share of total, 2 decimals
  return Math.round((Number(b.spentPaise) / Number(b.totalPaise)) * 10000) / 100;
}

export function reserveBudget(b: BudgetState, amount: bigint): BudgetState {
  assertPositive(amount, 'reward');
  if (remainingBudget(b) < amount) {
    throw new MoneyError('INSUFFICIENT_BUDGET', 'Campaign budget is insufficient for this reward');
  }
  return { ...b, reservedPaise: b.reservedPaise + amount };
}

export function commitReservedBudget(b: BudgetState, amount: bigint): BudgetState {
  assertPositive(amount, 'reward');
  if (b.reservedPaise < amount) throw new MoneyError('INVARIANT_VIOLATION', 'Reserved budget lower than reward being committed');
  return { ...b, reservedPaise: b.reservedPaise - amount, spentPaise: b.spentPaise + amount };
}

export function releaseReservedBudget(b: BudgetState, amount: bigint): BudgetState {
  assertPositive(amount, 'reward');
  if (b.reservedPaise < amount) throw new MoneyError('INVARIANT_VIOLATION', 'Reserved budget lower than reward being released');
  return { ...b, reservedPaise: b.reservedPaise - amount };
}

export function assertBudgetTotalValid(b: BudgetState, newTotal: bigint): void {
  if (newTotal < b.reservedPaise + b.spentPaise) {
    throw new MoneyError('INSUFFICIENT_BUDGET', 'Budget total cannot be lower than reserved + spent');
  }
}

// ───────────────────────────── Wallet ─────────────────────────────

export interface WalletState {
  availablePaise: bigint;
  pendingPaise: bigint;
  lockedPaise: bigint;
  lifetimeEarnedPaise: bigint;
}

export type WalletOp =
  | { kind: 'REWARD_PENDING'; amount: bigint }
  | { kind: 'REWARD_APPROVE'; amount: bigint }
  | { kind: 'REWARD_REJECT'; amount: bigint }
  | { kind: 'WITHDRAW_LOCK'; amount: bigint }
  | { kind: 'WITHDRAW_PAID'; amount: bigint }
  | { kind: 'WITHDRAW_REVERSE'; amount: bigint }
  | { kind: 'ADJUST_CREDIT'; amount: bigint }
  | { kind: 'ADJUST_DEBIT'; amount: bigint }
  | { kind: 'TOPUP_CREDIT'; amount: bigint }
  | { kind: 'CAMPAIGN_FEE'; amount: bigint }
  | { kind: 'CAMPAIGN_FEE_REFUND'; amount: bigint };

export type LedgerType = 'CREDIT' | 'DEBIT';
export type LedgerSource = 'REWARD' | 'WITHDRAWAL' | 'WITHDRAWAL_REVERSAL' | 'ADJUSTMENT' | 'TOPUP' | 'CAMPAIGN_FUNDING' | 'CAMPAIGN_REFUND';
export type LedgerStatus = 'PENDING' | 'COMPLETED' | 'REVERSED';

/**
 * Describes what must happen in wallet_transactions for an op:
 *  - `create`: insert a new ledger row with the given type/source/status
 *  - `update`: transition the existing row (found by idempotency key) to `status`
 */
export type LedgerEffect =
  | { action: 'create'; type: LedgerType; source: LedgerSource; status: LedgerStatus }
  | { action: 'update'; status: LedgerStatus };

export interface WalletOpResult {
  next: WalletState;
  ledger: LedgerEffect[];
  /** balanceAfterPaise recorded on the ledger row(s) = available balance after the op */
  balanceAfterPaise: bigint;
}

function nonNegative(s: WalletState): WalletState {
  for (const [k, v] of Object.entries(s)) {
    if ((v as bigint) < 0n) throw new MoneyError('INVARIANT_VIOLATION', `Wallet ${k} would become negative`);
  }
  return s;
}

export function applyWalletOp(w: WalletState, op: WalletOp): WalletOpResult {
  assertPositive(op.amount);
  const a = op.amount;
  let next: WalletState;
  let ledger: LedgerEffect[];

  switch (op.kind) {
    case 'REWARD_PENDING':
      next = { ...w, pendingPaise: w.pendingPaise + a };
      ledger = [{ action: 'create', type: 'CREDIT', source: 'REWARD', status: 'PENDING' }];
      break;
    case 'REWARD_APPROVE':
      if (w.pendingPaise < a) throw new MoneyError('INVARIANT_VIOLATION', 'Pending balance lower than reward being approved');
      next = { ...w, pendingPaise: w.pendingPaise - a, availablePaise: w.availablePaise + a, lifetimeEarnedPaise: w.lifetimeEarnedPaise + a };
      ledger = [{ action: 'update', status: 'COMPLETED' }];
      break;
    case 'REWARD_REJECT':
      if (w.pendingPaise < a) throw new MoneyError('INVARIANT_VIOLATION', 'Pending balance lower than reward being rejected');
      next = { ...w, pendingPaise: w.pendingPaise - a };
      ledger = [{ action: 'update', status: 'REVERSED' }];
      break;
    case 'WITHDRAW_LOCK':
      if (w.availablePaise < a) throw new MoneyError('INSUFFICIENT_FUNDS', 'Insufficient available balance');
      next = { ...w, availablePaise: w.availablePaise - a, lockedPaise: w.lockedPaise + a };
      ledger = [{ action: 'create', type: 'DEBIT', source: 'WITHDRAWAL', status: 'PENDING' }];
      break;
    case 'WITHDRAW_PAID':
      if (w.lockedPaise < a) throw new MoneyError('INVARIANT_VIOLATION', 'Locked balance lower than withdrawal amount');
      next = { ...w, lockedPaise: w.lockedPaise - a };
      ledger = [{ action: 'update', status: 'COMPLETED' }];
      break;
    case 'WITHDRAW_REVERSE':
      if (w.lockedPaise < a) throw new MoneyError('INVARIANT_VIOLATION', 'Locked balance lower than withdrawal amount');
      next = { ...w, lockedPaise: w.lockedPaise - a, availablePaise: w.availablePaise + a };
      ledger = [
        { action: 'update', status: 'REVERSED' },
        { action: 'create', type: 'CREDIT', source: 'WITHDRAWAL_REVERSAL', status: 'COMPLETED' },
      ];
      break;
    case 'ADJUST_CREDIT':
      next = { ...w, availablePaise: w.availablePaise + a };
      ledger = [{ action: 'create', type: 'CREDIT', source: 'ADJUSTMENT', status: 'COMPLETED' }];
      break;
    case 'ADJUST_DEBIT':
      if (w.availablePaise < a) throw new MoneyError('INSUFFICIENT_FUNDS', 'Insufficient available balance for debit');
      next = { ...w, availablePaise: w.availablePaise - a };
      ledger = [{ action: 'create', type: 'DEBIT', source: 'ADJUSTMENT', status: 'COMPLETED' }];
      break;
    // Money the influencer added: spendable at once, never counted as earnings.
    case 'TOPUP_CREDIT':
      next = { ...w, availablePaise: w.availablePaise + a };
      ledger = [{ action: 'create', type: 'CREDIT', source: 'TOPUP', status: 'COMPLETED' }];
      break;
    case 'CAMPAIGN_FEE':
      if (w.availablePaise < a) throw new MoneyError('INSUFFICIENT_FUNDS', 'Not enough money in the wallet for this campaign');
      next = { ...w, availablePaise: w.availablePaise - a };
      ledger = [{ action: 'create', type: 'DEBIT', source: 'CAMPAIGN_FUNDING', status: 'COMPLETED' }];
      break;
    case 'CAMPAIGN_FEE_REFUND':
      next = { ...w, availablePaise: w.availablePaise + a };
      ledger = [{ action: 'create', type: 'CREDIT', source: 'CAMPAIGN_REFUND', status: 'COMPLETED' }];
      break;
    default: {
      const never: never = op;
      throw new MoneyError('INVARIANT_VIOLATION', `Unknown wallet op ${(never as WalletOp).kind}`);
    }
  }
  nonNegative(next);
  return { next, ledger, balanceAfterPaise: next.availablePaise };
}

// ───────────────────────────── Idempotency keys (contract money-flow section) ─────────────────────────────

export const ledgerKeys = {
  submission: (submissionId: string) => `sub:${submissionId}`,
  withdrawal: (withdrawalId: string) => `wd:${withdrawalId}`,
  withdrawalReversal: (withdrawalId: string) => `wdrev:${withdrawalId}`,
  adjustment: (userId: string, clientKey: string) => `adj:${userId}:${clientKey}`,
  topup: (topupId: string) => `topup:${topupId}`,
  /** A rejected campaign can be re-sent and charged again, so each charge has its own key. */
  campaignFee: (campaignId: string, chargeId: string) => `cfee:${campaignId}:${chargeId}`,
  campaignRefund: (campaignId: string, chargeId: string) => `cref:${campaignId}:${chargeId}`,
};
