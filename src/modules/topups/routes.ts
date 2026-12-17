import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { uploadLimiter } from '../../middleware/rateLimit';
import { requirePermission } from '../../middleware/requirePermission';
import { requireRole } from '../../middleware/requireRole';
import { singleImage } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminTopupsQuery, createTopupBody, idParam, myTopupsQuery, rejectTopupBody } from './schema';

/** Mounted at /wallet (before the wallet router): add money to the wallet. */
export const topupsRouter = Router();
topupsRouter.get('/topup-info', authenticate, asyncHandler(c.info));
topupsRouter.post('/topups', authenticate, requireRole('INFLUENCER'), uploadLimiter, singleImage, validate({ body: createTopupBody }), asyncHandler(c.create));
topupsRouter.get('/topups/mine', authenticate, requireRole('INFLUENCER'), validate({ query: myTopupsQuery }), asyncHandler(c.mine));

/** Mounted under /admin. */
export const topupsAdminRouter = Router();
const perm = requirePermission('WALLETS_MANAGE');
topupsAdminRouter.get('/topups', perm, validate({ query: adminTopupsQuery }), asyncHandler(c.adminList));
topupsAdminRouter.post('/topups/:id/approve', perm, validate({ params: idParam }), asyncHandler(c.approve));
topupsAdminRouter.post('/topups/:id/reject', perm, validate({ params: idParam, body: rejectTopupBody }), asyncHandler(c.reject));
