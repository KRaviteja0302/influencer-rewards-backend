import { describe, expect, it } from 'vitest';
import { applyWalletOp, ledgerKeys, MoneyError, type WalletState } from '../src/lib/money';
import { createTopupBody } from '../src/modules/topups/schema';
import { validateConfigValue } from '../src/services/systemConfig';

const w = (available: bigint): WalletState => ({ availablePaise: available, pendingPaise: 0n, lockedPaise: 0n, lifetimeEarnedPaise: 700n });

describe('add money and campaign price (wallet ops)', () => {
  it('top-up adds spendable money without counting as earnings', () => {
    const r = applyWalletOp(w(0n), { kind: 'TOPUP_CREDIT', amount: 50_000n });
    expect(r.next).toEqual({ ...w(50_000n) });
    expect(r.next.lifetimeEarnedPaise).toBe(700n);
    expect(r.ledger).toEqual([{ action: 'create', type: 'CREDIT', source: 'TOPUP', status: 'COMPLETED' }]);
  });

  it('campaign price is taken from available money', () => {
    const r = applyWalletOp(w(15_000n), { kind: 'CAMPAIGN_FEE', amount: 10_000n });
    expect(r.next.availablePaise).toBe(5_000n);
    expect(r.ledger).toEqual([{ action: 'create', type: 'DEBIT', source: 'CAMPAIGN_FUNDING', status: 'COMPLETED' }]);
  });

  it('campaign price never makes the wallet negative', () => {
    expect(() => applyWalletOp(w(9_999n), { kind: 'CAMPAIGN_FEE', amount: 10_000n })).toThrow(MoneyError);
  });

  it('refund gives the price back', () => {
    const r = applyWalletOp(w(5_000n), { kind: 'CAMPAIGN_FEE_REFUND', amount: 10_000n });
    expect(r.next.availablePaise).toBe(15_000n);
    expect(r.ledger[0]).toMatchObject({ type: 'CREDIT', source: 'CAMPAIGN_REFUND' });
  });

  it('ledger keys are unique per top-up and per charge', () => {
    expect(ledgerKeys.topup('t1')).toBe('topup:t1');
    expect(ledgerKeys.campaignFee('c1', 'x')).not.toBe(ledgerKeys.campaignFee('c1', 'y'));
    expect(ledgerKeys.campaignRefund('c1', 'x')).toBe('cref:c1:x');
  });
});

describe('add money request body', () => {
  it('accepts multipart text numbers and normalises the UTR', () => {
    expect(createTopupBody.parse({ amountPaise: '50000', utr: ' 412345abcd99 ' })).toEqual({ amountPaise: 50_000, utr: '412345ABCD99' });
  });
  it.each([
    [{ amountPaise: '0', utr: '412345678901' }],
    [{ amountPaise: '100.5', utr: '412345678901' }],
    [{ amountPaise: '50000', utr: '123' }],
    [{ amountPaise: '50000', utr: '4123-456' }],
    [{ amountPaise: '50000', utr: '412345678901', extra: 'x' }],
  ])('refuses %o', (body) => {
    expect(createTopupBody.safeParse(body).success).toBe(false);
  });
});

describe('admin settings', () => {
  it('price per app must cover all four apps', () => {
    expect(validateConfigValue('campaign.feesPaise', { INSTAGRAM: 10_000, YOUTUBE: 5_000, FACEBOOK: 0, GOOGLE_REVIEW: 20_000 })).toBeTruthy();
    expect(() => validateConfigValue('campaign.feesPaise', { INSTAGRAM: 10_000 })).toThrow();
    expect(() => validateConfigValue('campaign.feesPaise', { INSTAGRAM: -1, YOUTUBE: 0, FACEBOOK: 0, GOOGLE_REVIEW: 0 })).toThrow();
  });
  it('payment receiver needs a real UPI ID (or empty)', () => {
    expect(validateConfigValue('payment.receiver', { upiId: 'shop@okaxis', payeeName: 'My Shop', bankDetails: '' })).toBeTruthy();
    expect(validateConfigValue('payment.receiver', { upiId: '', payeeName: '', bankDetails: 'HDFC 1234' })).toBeTruthy();
    expect(() => validateConfigValue('payment.receiver', { upiId: 'not-upi', payeeName: '', bankDetails: '' })).toThrow();
  });
});
