import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requirePermission } from '../../middleware/requirePermission';
import { requireRole } from '../../middleware/requireRole';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { idParam, packageBody, packageRequestsQuery, rejectPackageRequestBody } from './schema';

/** A new creator picks a package before registering, so plain USER accounts may select too. */
export const packagesRouter = Router();
packagesRouter.use(authenticate);
packagesRouter.get('/', asyncHandler(c.list));
packagesRouter.get('/me', requireRole('USER', 'INFLUENCER'), asyncHandler(c.mine));
packagesRouter.post('/:id/select', requireRole('USER', 'INFLUENCER'), validate({ params: idParam }), asyncHandler(c.select));

/** Mounted under /admin. */
export const packagesAdminRouter = Router();
const manage = requirePermission('CONFIG_MANAGE');
packagesAdminRouter.get('/packages', manage, asyncHandler(c.adminList));
packagesAdminRouter.post('/packages', manage, validate({ body: packageBody }), asyncHandler(c.create));
packagesAdminRouter.put('/packages/:id', manage, validate({ params: idParam, body: packageBody }), asyncHandler(c.update));
packagesAdminRouter.delete('/packages/:id', manage, validate({ params: idParam }), asyncHandler(c.remove));
packagesAdminRouter.get('/package-requests', manage, validate({ query: packageRequestsQuery }), asyncHandler(c.listRequests));
packagesAdminRouter.post('/package-requests/:id/approve', manage, validate({ params: idParam }), asyncHandler(c.approveRequest));
packagesAdminRouter.post(
  '/package-requests/:id/reject',
  manage,
  validate({ params: idParam, body: rejectPackageRequestBody }),
  asyncHandler(c.rejectRequest),
);
