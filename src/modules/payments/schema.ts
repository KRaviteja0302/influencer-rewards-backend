import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const adminPaymentsQuery = paginationQuery
  .extend({
    status: z.enum(['INITIATED', 'SUCCESS', 'FAILED']).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: 'from must be before to', path: ['from'] });
export type AdminPaymentsQuery = z.infer<typeof adminPaymentsQuery>;
