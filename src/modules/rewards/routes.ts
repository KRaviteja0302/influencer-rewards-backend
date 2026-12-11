import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { activityTypeParam, updateRewardRuleBody } from './schema';

/** Read-only rules for influencers building campaigns (additive endpoint: GET /rewards/rules). */
export const rewardsRouter = Router();
rewardsRouter.get('/rules', authenticate, asyncHandler(c.list));

/** Mounted under /admin. */
export const rewardsAdminRouter = Router();
rewardsAdminRouter.get('/reward-rules', requirePermission('CONFIG_MANAGE'), asyncHandler(c.list));
rewardsAdminRouter.put(
  '/reward-rules/:activityType',
  requirePermission('CONFIG_MANAGE'),
  validate({ params: activityTypeParam, body: updateRewardRuleBody }),
  asyncHandler(c.update),
);
