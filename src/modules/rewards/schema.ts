import { z } from 'zod';

export const ACTIVITY_TYPES = ['LINK_CLICK', 'WATCH_REEL', 'LIKE', 'COMMENT', 'SHARE', 'FOLLOW', 'SAVE', 'CUSTOM'] as const;

export const activityTypeParam = z.object({ activityType: z.enum(ACTIVITY_TYPES) });

export const updateRewardRuleBody = z
  .object({
    defaultRewardPaise: z.number().int().positive().max(100_000_000),
    minRewardPaise: z.number().int().positive().max(100_000_000),
    maxRewardPaise: z.number().int().positive().max(100_000_000),
    requiresEvidence: z.boolean(),
    isEnabled: z.boolean(),
  })
  .strict()
  .refine((v) => v.minRewardPaise <= v.defaultRewardPaise && v.defaultRewardPaise <= v.maxRewardPaise, {
    message: 'Must satisfy minRewardPaise ≤ defaultRewardPaise ≤ maxRewardPaise',
    path: ['defaultRewardPaise'],
  });
export type UpdateRewardRuleBody = z.infer<typeof updateRewardRuleBody>;
