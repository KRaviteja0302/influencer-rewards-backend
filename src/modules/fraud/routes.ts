import { Router } from 'express';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { idParam, listFraudQuery, updateFraudBody } from './schema';

/** Mounted under /admin. */
export const fraudAdminRouter = Router();
fraudAdminRouter.get('/fraud-flags', requirePermission('FRAUD_MANAGE'), validate({ query: listFraudQuery }), asyncHandler(c.list));
fraudAdminRouter.patch(
  '/fraud-flags/:id',
  requirePermission('FRAUD_MANAGE'),
  validate({ params: idParam, body: updateFraudBody }),
  asyncHandler(c.update),
);
