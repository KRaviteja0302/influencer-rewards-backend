import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';
import { UPI_RE } from '../users/schema';

export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

export const createWithdrawalBody = z
  .object({
    amountPaise: z.number().int().positive().max(1_000_000_000),
    method: z.enum(['UPI', 'BANK_TRANSFER']),
    upiId: z.string().trim().max(100).optional(),
    accountHolder: z.string().trim().max(120).optional(),
    accountNumber: z.string().trim().max(30).optional(),
    ifsc: z
      .string()
      .trim()
      .toUpperCase()
      .max(15)
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.method === 'UPI') {
      if (!v.upiId || !UPI_RE.test(v.upiId)) ctx.addIssue({ code: 'custom', path: ['upiId'], message: 'A valid UPI ID is required (e.g. name@okaxis)' });
    } else {
      if (!v.accountHolder || v.accountHolder.length < 2) ctx.addIssue({ code: 'custom', path: ['accountHolder'], message: 'accountHolder is required' });
      if (!v.accountNumber || !/^\d{9,18}$/.test(v.accountNumber)) ctx.addIssue({ code: 'custom', path: ['accountNumber'], message: 'accountNumber must be 9–18 digits' });
      if (!v.ifsc || !IFSC_RE.test(v.ifsc)) ctx.addIssue({ code: 'custom', path: ['ifsc'], message: 'A valid IFSC is required (e.g. HDFC0001234)' });
    }
  });
export type CreateWithdrawalBody = z.infer<typeof createWithdrawalBody>;

export const WITHDRAWAL_STATUSES = ['REQUESTED', 'APPROVED', 'PROCESSING', 'PAID', 'REJECTED', 'FAILED'] as const;

export const myWithdrawalsQuery = paginationQuery.extend({ status: z.enum(WITHDRAWAL_STATUSES).optional() });
export type MyWithdrawalsQuery = z.infer<typeof myWithdrawalsQuery>;

export const adminWithdrawalsQuery = paginationQuery.extend({
  status: z.enum(WITHDRAWAL_STATUSES).optional(),
  userId: z.string().uuid().optional(),
});
export type AdminWithdrawalsQuery = z.infer<typeof adminWithdrawalsQuery>;

export const idParam = z.object({ id: z.string().uuid() });
export const markPaidBody = z
  .object({ providerRef: z.string().trim().min(6).max(120).regex(/^[A-Za-z0-9_-]+$/, 'providerRef (UTR) must be alphanumeric') })
  .strict();
export const rejectWithdrawalBody = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();
