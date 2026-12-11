import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const FRAUD_REASONS = {
  CLICK_VELOCITY: 'CLICK_VELOCITY',
  DUPLICATE_EVIDENCE: 'DUPLICATE_EVIDENCE',
  MULTI_ACCOUNT_IP: 'MULTI_ACCOUNT_IP',
  RAPID_WITHDRAWAL: 'RAPID_WITHDRAWAL',
} as const;

export const listFraudQuery = paginationQuery.extend({
  status: z.enum(['OPEN', 'REVIEWED', 'DISMISSED', 'ACTION_TAKEN']).optional(),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
  reason: z.string().trim().max(80).optional(),
  userId: z.string().uuid().optional(),
});
export type ListFraudQuery = z.infer<typeof listFraudQuery>;

export const updateFraudBody = z
  .object({
    status: z.enum(['OPEN', 'REVIEWED', 'DISMISSED', 'ACTION_TAKEN']),
    note: z.string().trim().max(1000).optional(),
  })
  .strict();
export type UpdateFraudBody = z.infer<typeof updateFraudBody>;

export const idParam = z.object({ id: z.string().uuid() });
