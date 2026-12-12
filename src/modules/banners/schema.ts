import { z } from 'zod';

export const BANNER_PLATFORMS = ['GOOGLE_REVIEW', 'YOUTUBE', 'FACEBOOK', 'INSTAGRAM_REELS', 'GENERAL'] as const;

/** Phones open and load these directly, so only https is accepted. */
const httpsUrl = z
  .string()
  .trim()
  .url()
  .max(1000)
  .refine((v) => v.startsWith('https://'), 'Must start with https://');

/** Used for both create and update (update replaces the whole banner). */
export const bannerBody = z
  .object({
    platform: z.enum(BANNER_PLATFORMS),
    title: z.string().trim().min(2).max(80),
    subtitle: z.string().trim().max(160).nullable().optional(),
    imageUrl: httpsUrl.nullable().optional(),
    linkUrl: httpsUrl.nullable().optional(),
    sortOrder: z.number().int().min(0).max(1000).default(0),
    isActive: z.boolean().default(true),
  })
  .strict();
export type BannerBody = z.infer<typeof bannerBody>;

export const idParam = z.object({ id: z.string().uuid() });
