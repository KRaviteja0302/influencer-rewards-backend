import { Router } from 'express';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { auditListQuery } from './schema';

/** Mounted under /admin (auth + ADMIN applied by the admin router). */
export const auditAdminRouter = Router();

auditAdminRouter.get('/audit-logs', requirePermission('AUDIT_VIEW'), validate({ query: auditListQuery }), asyncHandler(c.list));
