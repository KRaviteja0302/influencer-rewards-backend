import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** Multipart text fields (all strings). */
export const createSubmissionBody = z.object({
  campaignId: z.string().uuid(),
  activityId: z.string().uuid(),
  note: z.preprocess(emptyToUndefined, z.string().trim().max(1000).optional()),
  instagramUsername: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .transform((v) => v.replace(/^@/, ''))
      .pipe(z.string().regex(/^[A-Za-z0-9._]{1,30}$/, 'Invalid Instagram username'))
      .optional(),
  ),
});
export type CreateSubmissionBody = z.infer<typeof createSubmissionBody>;

export const SUBMISSION_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;

export const mySubmissionsQuery = paginationQuery.extend({ status: z.enum(SUBMISSION_STATUSES).optional() });
export type MySubmissionsQuery = z.infer<typeof mySubmissionsQuery>;

export const adminSubmissionsQuery = paginationQuery.extend({
  status: z.enum(SUBMISSION_STATUSES).optional(),
  campaignId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
});
export type AdminSubmissionsQuery = z.infer<typeof adminSubmissionsQuery>;

export const idParam = z.object({ id: z.string().uuid() });
export const approveBody = z.object({ note: z.string().trim().max(1000).optional() }).strict();
export const rejectBody = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();
