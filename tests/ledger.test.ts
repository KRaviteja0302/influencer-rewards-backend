import { describe, expect, it } from 'vitest';
import type { Tx } from '../src/lib/prisma';
import { ledgerKeys, MoneyError } from '../src/lib/money';
import { applyLedgerOp, lockWallet } from '../src/modules/wallet/ledger';
import { createFakeTx, UniqueViolation } from './helpers/fakeTx';

const USER = '11111111-1111-4111-8111-111111111111';
const SUB = '22222222-2222-4222-8222-222222222222';
const WD = '33333333-3333-4333-8333-333333333333';

function ctx(key: string, extra: Record<string, unknown> = {}) {
  return { key, description: 'test', referenceType: 'TEST', referenceId: SUB, ...extra };
}

describe('ledger service', () => {
  it('locks the wallet row with SELECT … FOR UPDATE (creating it if missing)', async () => {
    const f = createFakeTx();
    const w = await lockWallet(f.tx as unknown as Tx, USER);
    expect(w.userId).toBe(USER);
    expect(w.availablePaise).toBe(0n);
    expect(f.sql.some((s) => s.includes('INSERT INTO wallets') && s.includes('ON CONFLICT (user_id) DO NOTHING'))).toBe(true);
    expect(f.sql.some((s) => /SELECT[\s\S]+FROM wallets[\s\S]+FOR UPDATE/.test(s))).toBe(true);
  });

  it('every balance change writes/transitions a ledger row (reward lifecycle)', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    let w = await lockWallet(tx, USER);

    const pending = await applyLedgerOp(tx, w, { kind: 'REWARD_PENDING', amount: 500n }, ctx(ledgerKeys.submission(SUB)));
    expect(f.txns).toHaveLength(1);
    expect(f.txns[0]).toMatchObject({ type: 'CREDIT', source: 'REWARD', status: 'PENDING', amountPaise: 500n, idempotencyKey: `sub:${SUB}` });
    expect(f.wallets[0]!.pending_paise).toBe(500n);

    w = await lockWallet(tx, USER);
    const approved = await applyLedgerOp(tx, w, { kind: 'REWARD_APPROVE', amount: 500n }, ctx(ledgerKeys.submission(SUB)));
    expect(f.txns).toHaveLength(1); // same row transitioned, not a second credit
    expect(f.txns[0]).toMatchObject({ status: 'COMPLETED', balanceAfterPaise: 500n });
    expect(f.wallets[0]).toMatchObject({ available_paise: 500n, pending_paise: 0n, lifetime_earned_paise: 500n, version: 2 });
    expect(pending.transactions).toHaveLength(1);
    expect(approved.transactions[0]!.status).toBe('COMPLETED');
  });

  it('a second approval of the same submission cannot credit twice', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'REWARD_PENDING', amount: 500n }, ctx(ledgerKeys.submission(SUB)));
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'REWARD_PENDING', amount: 500n }, ctx('sub:other')).catch(() => undefined);
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'REWARD_APPROVE', amount: 500n }, ctx(ledgerKeys.submission(SUB)));
    const before = { ...f.wallets[0]! };
    await expect(applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'REWARD_APPROVE', amount: 500n }, ctx(ledgerKeys.submission(SUB)))).rejects.toBeInstanceOf(
      MoneyError,
    );
    // The real transaction would roll back; the guard fires before any balance update is issued.
    expect(f.wallets[0]!.available_paise).toBe(before.available_paise);
  });

  it('duplicate idempotency key on create is rejected by the unique constraint', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'ADJUST_CREDIT', amount: 100n }, ctx('adj:u:k'));
    await expect(applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'ADJUST_CREDIT', amount: 100n }, ctx('adj:u:k'))).rejects.toBeInstanceOf(UniqueViolation);
    expect(f.txns).toHaveLength(1);
  });

  it('withdrawal reject writes REVERSED + WITHDRAWAL_REVERSAL credit (wdrev:<id>)', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'ADJUST_CREDIT', amount: 20_000n }, ctx('adj:seed'));
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'WITHDRAW_LOCK', amount: 15_000n }, ctx(ledgerKeys.withdrawal(WD)));
    expect(f.wallets[0]).toMatchObject({ available_paise: 5_000n, locked_paise: 15_000n });
    expect(f.txns.find((t) => t.idempotencyKey === `wd:${WD}`)).toMatchObject({ type: 'DEBIT', source: 'WITHDRAWAL', status: 'PENDING' });

    await applyLedgerOp(
      tx,
      await lockWallet(tx, USER),
      { kind: 'WITHDRAW_REVERSE', amount: 15_000n },
      ctx(ledgerKeys.withdrawal(WD), { reversalKey: ledgerKeys.withdrawalReversal(WD) }),
    );
    expect(f.wallets[0]).toMatchObject({ available_paise: 20_000n, locked_paise: 0n });
    expect(f.txns.find((t) => t.idempotencyKey === `wd:${WD}`)!.status).toBe('REVERSED');
    expect(f.txns.find((t) => t.idempotencyKey === `wdrev:${WD}`)).toMatchObject({ type: 'CREDIT', source: 'WITHDRAWAL_REVERSAL', status: 'COMPLETED', amountPaise: 15_000n });
  });

  it('withdrawal paid completes the debit and releases locked funds', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'ADJUST_CREDIT', amount: 10_000n }, ctx('adj:seed'));
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'WITHDRAW_LOCK', amount: 10_000n }, ctx(ledgerKeys.withdrawal(WD)));
    await applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'WITHDRAW_PAID', amount: 10_000n }, ctx(ledgerKeys.withdrawal(WD)));
    expect(f.wallets[0]).toMatchObject({ available_paise: 0n, locked_paise: 0n });
    expect(f.txns.find((t) => t.idempotencyKey === `wd:${WD}`)!.status).toBe('COMPLETED');
  });

  it('insufficient funds aborts before touching the ledger', async () => {
    const f = createFakeTx();
    const tx = f.tx as unknown as Tx;
    await expect(applyLedgerOp(tx, await lockWallet(tx, USER), { kind: 'WITHDRAW_LOCK', amount: 1n }, ctx('wd:x'))).rejects.toMatchObject({ reason: 'INSUFFICIENT_FUNDS' });
    expect(f.txns).toHaveLength(0);
    expect(f.wallets[0]!.version).toBe(0);
  });
});
