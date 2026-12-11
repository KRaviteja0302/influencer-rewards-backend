import { z } from 'zod';

export const UPI_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/;
export const IG_HANDLE_RE = /^[A-Za-z0-9._]{1,30}$/;

export const instagramHandleSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/^@/, ''))
  .pipe(z.string().regex(IG_HANDLE_RE, 'Invalid Instagram handle'));

export const updateProfileBody = z
  .object({
    fullName: z.string().trim().min(1).max(120).nullable().optional(),
    avatarUrl: z.string().trim().url().max(1000).nullable().optional(),
    dateOfBirth: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be YYYY-MM-DD')
      .refine((v) => {
        const d = new Date(`${v}T00:00:00Z`);
        if (Number.isNaN(d.getTime())) return false;
        const age = (Date.now() - d.getTime()) / (365.25 * 24 * 3600 * 1000);
        return age >= 13 && age <= 120;
      }, 'You must be at least 13 years old')
      .nullable()
      .optional(),
    gender: z.enum(['MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_TO_SAY']).nullable().optional(),
    city: z.string().trim().min(1).max(80).nullable().optional(),
    state: z.string().trim().min(1).max(80).nullable().optional(),
    instagramHandle: instagramHandleSchema.nullable().optional(),
    upiId: z.string().trim().regex(UPI_RE, 'Invalid UPI ID (e.g. name@okaxis)').max(100).nullable().optional(),
    email: z.string().trim().toLowerCase().email().max(255).nullable().optional(),
  })
  .strict();
export type UpdateProfileBody = z.infer<typeof updateProfileBody>;

export const deleteRequestBody = z.object({ reason: z.string().trim().max(1000).optional() }).strict();
