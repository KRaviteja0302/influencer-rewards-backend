import { Router } from 'express';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { batches } from '../campaigns/controller';
import { batchesQuery } from '../campaigns/schema';
import * as c from './controller';
import { adminBudgetBody, adminCampaignsQuery, adminStatusBody, idParam, rejectBody } from './schema';

/** Mounted under /admin. */
export const approvalsAdminRouter = Router();
const perm = requirePermission('CAMPAIGNS_MANAGE');

approvalsAdminRouter.get('/campaigns', perm, validate({ query: adminCampaignsQuery }), asyncHandler(c.list));
approvalsAdminRouter.get('/campaigns/:id', perm, validate({ params: idParam }), asyncHandler(c.get));
approvalsAdminRouter.get('/campaigns/:id/batches', perm, validate({ params: idParam, query: batchesQuery }), asyncHandler(batches));
approvalsAdminRouter.post('/campaigns/:id/approve', perm, validate({ params: idParam }), asyncHandler(c.approve));
approvalsAdminRouter.post('/campaigns/:id/reject', perm, validate({ params: idParam, body: rejectBody }), asyncHandler(c.reject));
approvalsAdminRouter.patch('/campaigns/:id/status', perm, validate({ params: idParam, body: adminStatusBody }), asyncHandler(c.setStatus));
approvalsAdminRouter.patch('/campaigns/:id/budget', perm, validate({ params: idParam, body: adminBudgetBody }), asyncHandler(c.setBudget));
