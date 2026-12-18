import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';
import { instagramHandleSchema } from '../users/schema';

export const instagramUrlSchema = z
  .string()
  .trim()
  .url()
  .max(500)
  .refine((u) => /^https:\/\/(www\.)?instagram\.com\//i.test(u), 'Must be an https://instagram.com/ URL');

export const registerBody = z
  .object({
    displayName: z.string().trim().min(2).max(120),
    bio: z.string().trim().max(1000).optional(),
    category: z.string().trim().max(60).optional(),
    // Only the name is needed to start. Instagram can be added later from the profile.
    instagramHandle: instagramHandleSchema.optional(),
    instagramProfileUrl: instagramUrlSchema.optional(),
    followersCount: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .strict()
  .refine((v) => !v.instagramHandle === !v.instagramProfileUrl, {
    message: 'Send both the Instagram handle and the profile link, or neither',
    path: ['instagramProfileUrl'],
  });
export type RegisterBody = z.infer<typeof registerBody>;

export const updateInfluencerBody = z
  .object({
    displayName: z.string().trim().min(2).max(120).optional(),
    bio: z.string().trim().max(1000).nullable().optional(),
    category: z.string().trim().max(60).nullable().optional(),
  })
  .strict();
export type UpdateInfluencerBody = z.infer<typeof updateInfluencerBody>;

export const socialBody = z
  .object({
    instagramHandle: instagramHandleSchema,
    instagramProfileUrl: instagramUrlSchema,
    followersCount: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .strict();
export type SocialBody = z.infer<typeof socialBody>;

export const adminInfluencersQuery = paginationQuery.extend({
  verificationStatus: z.enum(['PENDING', 'VERIFIED', 'REJECTED']).optional(),
});
export type AdminInfluencersQuery = z.infer<typeof adminInfluencersQuery>;

export const verifyBody = z
  .object({
    decision: z.enum(['VERIFIED', 'REJECTED']),
    reason: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => v.decision === 'VERIFIED' || (v.reason && v.reason.length >= 3), {
    message: 'reason is required when rejecting',
    path: ['reason'],
  });
export type VerifyBody = z.infer<typeof verifyBody>;

export const idParam = z.object({ id: z.string().uuid() });
