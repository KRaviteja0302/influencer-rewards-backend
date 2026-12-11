import { Router } from 'express';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminPaymentsQuery } from './schema';

/** Mounted under /admin. */
export const paymentsAdminRouter = Router();
paymentsAdminRouter.get('/payments', requirePermission('REPORTS_VIEW'), validate({ query: adminPaymentsQuery }), asyncHandler(c.adminList));
