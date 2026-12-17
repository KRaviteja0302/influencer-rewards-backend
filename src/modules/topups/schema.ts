import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const TOPUP_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;

/** Sent as multipart (optional screenshot in `file`), so numbers arrive as text. */
export const createTopupBody = z
  .object({
    amountPaise: z.coerce.number().int().positive().max(10_000_000),
    // UTR / UPI reference from the payment app: 6–40 letters or digits.
    utr: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{6,40}$/, 'Enter the UTR / reference number from your payment app (letters and numbers only)'),
  })
  .strict();
export type CreateTopupBody = z.infer<typeof createTopupBody>;

export const myTopupsQuery = paginationQuery.extend({ status: z.enum(TOPUP_STATUSES).optional() });
export type MyTopupsQuery = z.infer<typeof myTopupsQuery>;

export const adminTopupsQuery = paginationQuery.extend({
  status: z.enum(TOPUP_STATUSES).optional(),
  userId: z.string().uuid().optional(),
});
export type AdminTopupsQuery = z.infer<typeof adminTopupsQuery>;

export const idParam = z.object({ id: z.string().uuid() });
export const rejectTopupBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
