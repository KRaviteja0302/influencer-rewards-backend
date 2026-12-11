import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { listTransactionsQuery, userIdParam } from './schema';

/** Mounted at /wallet/transactions. */
export const transactionsRouter = Router();
transactionsRouter.get('/', authenticate, validate({ query: listTransactionsQuery }), asyncHandler(c.listMine));

/** Mounted under /admin. */
export const transactionsAdminRouter = Router();
transactionsAdminRouter.get(
  '/wallets/:userId/transactions',
  requirePermission('WALLETS_MANAGE'),
  validate({ params: userIdParam, query: listTransactionsQuery }),
  asyncHandler(c.adminListForUser),
);
