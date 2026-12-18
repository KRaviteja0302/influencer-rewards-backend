import { Router } from 'express';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminClicksQuery, dateRangeQuery } from './schema';

/** Mounted under /admin. */
export const analyticsAdminRouter = Router();
analyticsAdminRouter.get('/dashboard', requirePermission('REPORTS_VIEW'), asyncHandler(c.dashboard));
analyticsAdminRouter.get('/analytics/clicks', requirePermission('REPORTS_VIEW'), validate({ query: adminClicksQuery }), asyncHandler(c.clicks));
analyticsAdminRouter.get('/reports/money', requirePermission('REPORTS_VIEW'), validate({ query: dateRangeQuery }), asyncHandler(c.moneyAudit));
