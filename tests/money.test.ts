import { describe, expect, it } from 'vitest';
import {
  applyWalletOp,
  assertBudgetTotalValid,
  commitReservedBudget,
  formatINR,
  ledgerKeys,
  MoneyError,
  releaseReservedBudget,
  remainingBudget,
  reserveBudget,
  toBigIntPaise,
  utilizationPct,
  type WalletState,
} from '../src/lib/money';

const empty: WalletState = { availablePaise: 0n, pendingPaise: 0n, lockedPaise: 0n, lifetimeEarnedPaise: 0n };
const total = (w: WalletState) => w.availablePaise + w.pendingPaise + w.lockedPaise;

describe('wallet ops (contract money flow)', () => {
  it('1. submission → pending += reward, ledger CREDIT PENDING', () => {
    const r = applyWalletOp(empty, { kind: 'REWARD_PENDING', amount: 500n });
    expect(r.next).toEqual({ ...empty, pendingPaise: 500n });
    expect(r.ledger).toEqual([{ action: 'create', type: 'CREDIT', source: 'REWARD', status: 'PENDING' }]);
    expect(r.balanceAfterPaise).toBe(0n);
  });

  it('2. approve → pending → available, lifetime += reward, PENDING txn → COMPLETED', () => {
    const w = { ...empty, pendingPaise: 500n };
    const r = applyWalletOp(w, { kind: 'REWARD_APPROVE', amount: 500n });
    expect(r.next).toEqual({ availablePaise: 500n, pendingPaise: 0n, lockedPaise: 0n, lifetimeEarnedPaise: 500n });
    expect(r.ledger).toEqual([{ action: 'update', status: 'COMPLETED' }]);
    expect(r.balanceAfterPaise).toBe(500n);
  });

  it('3. reject → pending −= reward, txn → REVERSED', () => {
    const r = applyWalletOp({ ...empty, pendingPaise: 700n }, { kind: 'REWARD_REJECT', amount: 300n });
    expect(r.next.pendingPaise).toBe(400n);
    expect(r.next.availablePaise).toBe(0n);
    expect(r.ledger).toEqual([{ action: 'update', status: 'REVERSED' }]);
  });

  it('4. withdrawal requested → available → locked, DEBIT PENDING', () => {
    const r = applyWalletOp({ ...empty, availablePaise: 20_000n }, { kind: 'WITHDRAW_LOCK', amount: 15_000n });
    expect(r.next).toMatchObject({ availablePaise: 5_000n, lockedPaise: 15_000n });
    expect(r.ledger).toEqual([{ action: 'create', type: 'DEBIT', source: 'WITHDRAWAL', status: 'PENDING' }]);
  });

  it('4b. withdrawal larger than available is rejected', () => {
    expect(() => applyWalletOp({ ...empty, availablePaise: 100n, pendingPaise: 10_000n }, { kind: 'WITHDRAW_LOCK', amount: 101n })).toThrowError(
      expect.objectContaining({ reason: 'INSUFFICIENT_FUNDS' }),
    );
  });

  it('5. paid → locked −= amount, txn COMPLETED', () => {
    const r = applyWalletOp({ ...empty, lockedPaise: 15_000n, availablePaise: 5n }, { kind: 'WITHDRAW_PAID', amount: 15_000n });
    expect(r.next).toMatchObject({ lockedPaise: 0n, availablePaise: 5n });
    expect(r.ledger).toEqual([{ action: 'update', status: 'COMPLETED' }]);
  });

  it('6. rejected withdrawal → locked → available, txn REVERSED + CREDIT WITHDRAWAL_REVERSAL', () => {
    const r = applyWalletOp({ ...empty, lockedPaise: 15_000n, availablePaise: 5_000n }, { kind: 'WITHDRAW_REVERSE', amount: 15_000n });
    expect(r.next).toMatchObject({ lockedPaise: 0n, availablePaise: 20_000n });
    expect(r.ledger).toEqual([
      { action: 'update', status: 'REVERSED' },
      { action: 'create', type: 'CREDIT', source: 'WITHDRAWAL_REVERSAL', status: 'COMPLETED' },
    ]);
  });

  it('admin adjustments credit/debit available only', () => {
    const c = applyWalletOp(empty, { kind: 'ADJUST_CREDIT', amount: 1_000n });
    expect(c.next.availablePaise).toBe(1_000n);
    expect(c.next.lifetimeEarnedPaise).toBe(0n);
    const d = applyWalletOp(c.next, { kind: 'ADJUST_DEBIT', amount: 400n });
    expect(d.next.availablePaise).toBe(600n);
    expect(() => applyWalletOp(d.next, { kind: 'ADJUST_DEBIT', amount: 601n })).toThrow(MoneyError);
  });

  it('rejects zero / negative amounts', () => {
    expect(() => applyWalletOp(empty, { kind: 'REWARD_PENDING', amount: 0n })).toThrowError(expect.objectContaining({ reason: 'INVALID_AMOUNT' }));
    expect(() => applyWalletOp(empty, { kind: 'ADJUST_CREDIT', amount: -5n })).toThrowError(expect.objectContaining({ reason: 'INVALID_AMOUNT' }));
  });

  it('never lets balances go negative (approve/paid more than held)', () => {
    expect(() => applyWalletOp({ ...empty, pendingPaise: 10n }, { kind: 'REWARD_APPROVE', amount: 11n })).toThrowError(
      expect.objectContaining({ reason: 'INVARIANT_VIOLATION' }),
    );
    expect(() => applyWalletOp({ ...empty, lockedPaise: 10n }, { kind: 'WITHDRAW_PAID', amount: 11n })).toThrow(MoneyError);
    expect(() => applyWalletOp({ ...empty, lockedPaise: 10n }, { kind: 'WITHDRAW_REVERSE', amount: 11n })).toThrow(MoneyError);
  });

  it('full lifecycle conserves money: earned = paid out + balances', () => {
    let w = empty;
    w = applyWalletOp(w, { kind: 'REWARD_PENDING', amount: 30_000n }).next;
    w = applyWalletOp(w, { kind: 'REWARD_PENDING', amount: 5_000n }).next;
    w = applyWalletOp(w, { kind: 'REWARD_APPROVE', amount: 30_000n }).next;
    w = applyWalletOp(w, { kind: 'REWARD_REJECT', amount: 5_000n }).next;
    w = applyWalletOp(w, { kind: 'WITHDRAW_LOCK', amount: 12_000n }).next;
    w = applyWalletOp(w, { kind: 'WITHDRAW_PAID', amount: 12_000n }).next;
    w = applyWalletOp(w, { kind: 'WITHDRAW_LOCK', amount: 8_000n }).next;
    w = applyWalletOp(w, { kind: 'WITHDRAW_REVERSE', amount: 8_000n }).next;
    expect(w).toEqual({ availablePaise: 18_000n, pendingPaise: 0n, lockedPaise: 0n, lifetimeEarnedPaise: 30_000n });
    expect(w.lifetimeEarnedPaise - 12_000n).toBe(total(w));
  });
});

describe('campaign budget', () => {
  const b = { totalPaise: 10_000n, reservedPaise: 0n, spentPaise: 0n };

  it('reserves until exhausted, then INSUFFICIENT_BUDGET', () => {
    let s = reserveBudget(b, 6_000n);
    expect(remainingBudget(s)).toBe(4_000n);
    s = reserveBudget(s, 4_000n);
    expect(remainingBudget(s)).toBe(0n);
    expect(() => reserveBudget(s, 1n)).toThrowError(expect.objectContaining({ reason: 'INSUFFICIENT_BUDGET' }));
  });

  it('commit moves reserved → spent; release frees reserve', () => {
    const s = reserveBudget(reserveBudget(b, 3_000n), 2_000n);
    const c = commitReservedBudget(s, 3_000n);
    expect(c).toMatchObject({ reservedPaise: 2_000n, spentPaise: 3_000n });
    const r = releaseReservedBudget(c, 2_000n);
    expect(r).toMatchObject({ reservedPaise: 0n, spentPaise: 3_000n });
    expect(remainingBudget(r)).toBe(7_000n);
    expect(utilizationPct(r)).toBe(30);
    expect(() => commitReservedBudget(r, 1n)).toThrow(MoneyError);
  });

  it('budget total cannot drop below reserved + spent', () => {
    const s = { totalPaise: 10_000n, reservedPaise: 2_000n, spentPaise: 3_000n };
    expect(() => assertBudgetTotalValid(s, 4_999n)).toThrow(MoneyError);
    expect(() => assertBudgetTotalValid(s, 5_000n)).not.toThrow();
  });
});

describe('helpers', () => {
  it('formats INR with Indian grouping', () => {
    expect(formatINR(10_000n)).toBe('₹100.00');
    expect(formatINR(12_345_678_90n)).toBe('₹1,23,45,678.90');
    expect(formatINR(5)).toBe('₹0.05');
    expect(formatINR(-150n)).toBe('-₹1.50');
  });

  it('parses paise strictly', () => {
    expect(toBigIntPaise(100)).toBe(100n);
    expect(toBigIntPaise('2500')).toBe(2500n);
    expect(() => toBigIntPaise(1.5)).toThrow(MoneyError);
    expect(() => toBigIntPaise('1e3')).toThrow(MoneyError);
  });

  it('ledger idempotency keys follow the contract', () => {
    expect(ledgerKeys.submission('abc')).toBe('sub:abc');
    expect(ledgerKeys.withdrawal('w1')).toBe('wd:w1');
    expect(ledgerKeys.withdrawalReversal('w1')).toBe('wdrev:w1');
    expect(ledgerKeys.adjustment('u1', 'k1')).toBe('adj:u1:k1');
  });
});
