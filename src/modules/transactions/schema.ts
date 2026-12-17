import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const listTransactionsQuery = paginationQuery.extend({
  type: z.enum(['CREDIT', 'DEBIT']).optional(),
  source: z.enum(['REWARD', 'WITHDRAWAL', 'WITHDRAWAL_REVERSAL', 'ADJUSTMENT', 'CAMPAIGN_FUNDING', 'CAMPAIGN_REFUND', 'TOPUP']).optional(),
  status: z.enum(['PENDING', 'COMPLETED', 'REVERSED']).optional(),
});
export type ListTransactionsQuery = z.infer<typeof listTransactionsQuery>;

export const userIdParam = z.object({ userId: z.string().uuid() });
