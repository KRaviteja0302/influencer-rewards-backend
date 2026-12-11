import { Router } from 'express';
import { authenticate, optionalAuth } from '../../middleware/auth';
import { clickLimiter } from '../../middleware/rateLimit';
import { requireRole } from '../../middleware/requireRole';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { clickBody, codeParam, createLinkBody, idParam, redirectQuery } from './schema';

/** Mounted at /campaigns (owner link management). */
export const campaignLinksRouter = Router();
campaignLinksRouter.post(
  '/:id/links',
  authenticate,
  requireRole('INFLUENCER'),
  validate({ params: idParam, body: createLinkBody }),
  asyncHandler(c.createLink),
);
campaignLinksRouter.get('/:id/links', authenticate, requireRole('INFLUENCER'), validate({ params: idParam }), asyncHandler(c.listLinks));

/** Mounted at /links. */
export const linksRouter = Router();
linksRouter.get('/:code', optionalAuth, validate({ params: codeParam }), asyncHandler(c.resolve));
linksRouter.post('/:code/click', clickLimiter, optionalAuth, validate({ params: codeParam, body: clickBody }), asyncHandler(c.click));

/** Mounted at root: GET /c/:code (not under /api/v1). */
export const redirectRouter = Router();
redirectRouter.get('/c/:code', clickLimiter, validate({ params: codeParam, query: redirectQuery }), asyncHandler(c.redirect));
