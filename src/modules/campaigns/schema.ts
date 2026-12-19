import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';
import { ACTIVITY_TYPES } from '../rewards/schema';
import { detectPlatform } from './platform';

export const CAMPAIGN_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'PAUSED', 'REJECTED', 'COMPLETED', 'CANCELLED'] as const;

/**
 * Campaign link (field name kept from the Instagram-only version). It is the redirect target of
 * /c/:code, so only Instagram, YouTube, Facebook and Google Maps / review links pass (no open redirect).
 */
export const reelUrlSchema = z
  .string()
  .trim()
  .url()
  .max(1000)
  .refine((u) => detectPlatform(u) !== null, 'Use an https link from an app we support (Instagram, YouTube, Facebook, X, Google Maps …)');

export const activityInput = z
  .object({
    type: z.enum(ACTIVITY_TYPES),
    title: z.string().trim().min(2).max(150),
    instructions: z.string().trim().max(2000).optional(),
    rewardPaise: z.number().int().positive().max(100_000_000),
    requiresEvidence: z.boolean().optional(),
    maxPerUser: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type ActivityInput = z.infer<typeof activityInput>;

const campaignFields = {
  title: z.string().trim().min(3).max(150),
  description: z.string().trim().max(5000),
  instructions: z.string().trim().max(5000).optional(),
  reelUrl: reelUrlSchema,
  imageUrl: z.string().trim().url().max(1000).optional(),
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  budgetPaise: z.number().int().min(100).max(100_000_000_000),
  activities: z.array(activityInput).min(1).max(10),
};

/** Default campaign length when no endDate is given (simple form). */
export const DEFAULT_CAMPAIGN_DAYS = 30;

/**
 * Create accepts either the full form (activities + dates) or the simple form:
 * `{ title, reelUrl, description?, rewardPaise, budgetPaise }` — dates default to
 * now → +30 days and a single activity matching the link's platform is created.
 * Google review links take no reward, budget or activities (see platform.ts).
 */
export const createCampaignBody = z
  .object({
    ...campaignFields,
    description: campaignFields.description.optional(),
    startDate: campaignFields.startDate.optional(),
    endDate: campaignFields.endDate.optional(),
    activities: campaignFields.activities.optional(),
    /** Simple form: reward per user (paise). Defaults to SystemConfig `campaign.defaultRewardPaise`. */
    rewardPaise: z.number().int().positive().max(100_000_000).optional(),
    /** Defaults to SystemConfig `campaign.defaultBudgetPaise`. */
    budgetPaise: campaignFields.budgetPaise.optional(),
    /** Count-based campaign, e.g. { task: 'INSTAGRAM_LIKE', count: 100 }: price = count × price per person. */
    target: z
      .object({ task: z.enum(['INSTAGRAM_LIKE', 'YOUTUBE_SHORT', 'YOUTUBE_LONG']), count: z.number().int().min(1).max(100_000) })
      .strict()
      .optional(),
    /** Price + platform fee the influencer saw. Refused if it is not today's amount. */
    expectedTotalPaise: z.number().int().min(0).max(1_000_000_000_000).optional(),
  })
  .strict()
  .refine((v) => !v.startDate || !v.endDate || v.endDate > v.startDate, { message: 'endDate must be after startDate', path: ['endDate'] })
  .refine((v) => !v.endDate || v.endDate.getTime() > Date.now(), { message: 'endDate must be in the future', path: ['endDate'] });
export type CreateCampaignBody = z.infer<typeof createCampaignBody>;

export const updateCampaignBody = z
  .object({
    ...campaignFields,
    instructions: campaignFields.instructions.nullable(),
    imageUrl: campaignFields.imageUrl.nullable(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });
export type UpdateCampaignBody = z.infer<typeof updateCampaignBody>;

export const listCampaignsQuery = paginationQuery;
export type ListCampaignsQuery = z.infer<typeof listCampaignsQuery>;

export const mineQuery = paginationQuery.extend({ status: z.enum(CAMPAIGN_STATUSES).optional() });
export type MineQuery = z.infer<typeof mineQuery>;

export const adminCampaignsQuery = paginationQuery.extend({
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  influencerId: z.string().uuid().optional(),
});
export type AdminCampaignsQuery = z.infer<typeof adminCampaignsQuery>;

export const statsQuery = z
  .object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: 'from must be before to', path: ['from'] });
export type StatsQuery = z.infer<typeof statsQuery>;

export const campaignSubmissionsQuery = paginationQuery.extend({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional() });
export type CampaignSubmissionsQuery = z.infer<typeof campaignSubmissionsQuery>;

export const batchesQuery = z.object({ batch: z.coerce.number().int().min(1).max(100_000).default(1) });
export type BatchesQuery = z.infer<typeof batchesQuery>;

export const idParam = z.object({ id: z.string().uuid() });

// Admin (approvals module)
export const rejectBody = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();
export const adminStatusBody = z.object({ status: z.enum(['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED']) }).strict();
export const adminBudgetBody = z
  .object({ totalPaise: z.number().int().min(0).max(100_000_000_000), reason: z.string().trim().min(3).max(500) })
  .strict();
