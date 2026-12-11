import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const adminWalletsQuery = paginationQuery;
export type AdminWalletsQuery = z.infer<typeof adminWalletsQuery>;

export const userIdParam = z.object({ userId: z.string().uuid() });

export const adjustBody = z
  .object({
    type: z.enum(['CREDIT', 'DEBIT']),
    amountPaise: z.number().int().positive().max(1_000_000_000),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
export type AdjustBody = z.infer<typeof adjustBody>;
