import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { idempotency } from '../../middleware/idempotency';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adjustBody, adminWalletsQuery, userIdParam } from './schema';

export const walletRouter = Router();
walletRouter.get('/', authenticate, asyncHandler(c.getMine));

/** Mounted under /admin. */
export const walletAdminRouter = Router();
walletAdminRouter.get('/wallets', requirePermission('WALLETS_MANAGE'), validate({ query: adminWalletsQuery }), asyncHandler(c.adminList));
walletAdminRouter.post(
  '/wallets/:userId/adjust',
  requirePermission('WALLETS_MANAGE'),
  validate({ params: userIdParam, body: adjustBody }),
  idempotency(),
  asyncHandler(c.adminAdjust),
);
