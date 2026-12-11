import { z } from 'zod';

export const dateRangeQuery = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: 'from must be before to', path: ['from'] });

export const adminClicksQuery = z
  .object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    campaignId: z.string().uuid().optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: 'from must be before to', path: ['from'] });

export type DateRangeQuery = z.infer<typeof dateRangeQuery>;
export type AdminClicksQuery = z.infer<typeof adminClicksQuery>;
