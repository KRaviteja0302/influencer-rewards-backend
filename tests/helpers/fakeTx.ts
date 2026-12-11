/**
 * Minimal in-memory stand-in for a Prisma transaction client, covering exactly the calls made by
 * the ledger and click-tracking code. It enforces the same unique constraint on
 * wallet_transactions.idempotency_key that the real database does.
 */
import { randomUUID } from 'node:crypto';

export interface FakeWalletRow {
  id: string;
  user_id: string;
  available_paise: bigint;
  pending_paise: bigint;
  locked_paise: bigint;
  lifetime_earned_paise: bigint;
  version: number;
}

export interface FakeTxnRow {
  id: string;
  walletId: string;
  type: string;
  source: string;
  status: string;
  amountPaise: bigint;
  balanceAfterPaise: bigint;
  idempotencyKey: string;
  description?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
}

export interface FakeClickRow {
  id: string;
  campaignId: string;
  fingerprint: string;
  isUnique: boolean;
  userId: string | null;
  deviceType: string | null;
}

export class UniqueViolation extends Error {
  code = 'P2002';
}

export function createFakeTx() {
  const wallets: FakeWalletRow[] = [];
  const txns: FakeTxnRow[] = [];
  const clicks: FakeClickRow[] = [];
  const sql: string[] = [];

  const tx = {
    $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const text = strings.join('?');
      sql.push(text);
      if (text.includes('INSERT INTO wallets')) {
        const userId = values[0] as string;
        if (!wallets.some((w) => w.user_id === userId)) {
          wallets.push({ id: randomUUID(), user_id: userId, available_paise: 0n, pending_paise: 0n, locked_paise: 0n, lifetime_earned_paise: 0n, version: 0 });
        }
      }
      return Promise.resolve(1);
    },
    $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const text = strings.join('?');
      sql.push(text);
      if (text.includes('FROM wallets')) return Promise.resolve(wallets.filter((w) => w.user_id === values[0]).map((w) => ({ ...w })));
      return Promise.resolve([]);
    },
    wallet: {
      update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
        const w = wallets.find((x) => x.id === where.id)!;
        w.available_paise = data.availablePaise as bigint;
        w.pending_paise = data.pendingPaise as bigint;
        w.locked_paise = data.lockedPaise as bigint;
        w.lifetime_earned_paise = data.lifetimeEarnedPaise as bigint;
        w.version += 1;
        return Promise.resolve(w);
      },
    },
    walletTransaction: {
      create({ data }: { data: Omit<FakeTxnRow, 'id'> }) {
        if (txns.some((t) => t.idempotencyKey === data.idempotencyKey)) return Promise.reject(new UniqueViolation('duplicate idempotency key'));
        const row = { id: randomUUID(), ...data };
        txns.push(row);
        return Promise.resolve(row);
      },
      updateMany({ where, data }: { where: { idempotencyKey: string; walletId: string; status: string }; data: { status: string; balanceAfterPaise: bigint } }) {
        const rows = txns.filter((t) => t.idempotencyKey === where.idempotencyKey && t.walletId === where.walletId && t.status === where.status);
        rows.forEach((r) => Object.assign(r, data));
        return Promise.resolve({ count: rows.length });
      },
      findUnique({ where }: { where: { idempotencyKey: string } }) {
        return Promise.resolve(txns.find((t) => t.idempotencyKey === where.idempotencyKey) ?? null);
      },
    },
    clickEvent: {
      findFirst({ where }: { where: { campaignId: string; fingerprint: string } }) {
        const hit = clicks.find((c) => c.campaignId === where.campaignId && c.fingerprint === where.fingerprint);
        return Promise.resolve(hit ? { id: hit.id } : null);
      },
      create({ data }: { data: Omit<FakeClickRow, 'id'> }) {
        const row = { id: randomUUID(), ...data, userId: data.userId ?? null, deviceType: data.deviceType ?? null };
        clicks.push(row);
        return Promise.resolve({ id: row.id });
      },
    },
  };

  return { tx, wallets, txns, clicks, sql };
}
