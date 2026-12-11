import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requirePermission } from '../../middleware/requirePermission';
import { requireRole } from '../../middleware/requireRole';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminInfluencersQuery, idParam, registerBody, socialBody, updateInfluencerBody, verifyBody } from './schema';

export const influencersRouter = Router();
influencersRouter.use(authenticate);
influencersRouter.post('/register', requireRole('USER', 'INFLUENCER'), validate({ body: registerBody }), asyncHandler(c.register));
influencersRouter.get('/me', requireRole('INFLUENCER'), asyncHandler(c.getMe));
influencersRouter.patch('/me', requireRole('INFLUENCER'), validate({ body: updateInfluencerBody }), asyncHandler(c.updateMe));
influencersRouter.put('/me/social', requireRole('INFLUENCER'), validate({ body: socialBody }), asyncHandler(c.updateSocial));
influencersRouter.get('/me/dashboard', requireRole('INFLUENCER'), asyncHandler(c.dashboard));

/** Mounted under /admin. */
export const influencersAdminRouter = Router();
influencersAdminRouter.get('/influencers', requirePermission('INFLUENCERS_MANAGE'), validate({ query: adminInfluencersQuery }), asyncHandler(c.adminList));
influencersAdminRouter.post(
  '/influencers/:id/verify',
  requirePermission('INFLUENCERS_MANAGE'),
  validate({ params: idParam, body: verifyBody }),
  asyncHandler(c.adminVerify),
);
