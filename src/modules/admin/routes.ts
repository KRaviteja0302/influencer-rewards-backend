import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requirePermission } from '../../middleware/requirePermission';
import { requireRole } from '../../middleware/requireRole';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { submissionsAdminRouter } from '../activities/routes';
import { analyticsAdminRouter } from '../analytics/routes';
import { approvalsAdminRouter } from '../approvals/routes';
import { auditAdminRouter } from '../audit/routes';
import { bannersAdminRouter } from '../banners/routes';
import { fraudAdminRouter } from '../fraud/routes';
import { influencersAdminRouter } from '../influencers/routes';
import { notificationsAdminRouter } from '../notifications/routes';
import { paymentsAdminRouter } from '../payments/routes';
import { rewardsAdminRouter } from '../rewards/routes';
import { supportAdminRouter } from '../support/routes';
import { pinAdminRouter } from '../auth/routes';
import { websiteAdminRouter } from '../website/routes';
import { topupsAdminRouter } from '../topups/routes';
import { transactionsAdminRouter } from '../transactions/routes';
import { walletAdminRouter } from '../wallet/routes';
import { withdrawalsAdminRouter } from '../withdrawals/routes';
import * as c from './controller';
import {
  adminUsersQuery,
  configKeyParam,
  configValueBody,
  createAdminBody,
  deleteUserBody,
  idParam,
  updateAdminBody,
  userIdParam,
  userStatusBody,
} from './schema';

/** /admin — every route requires an authenticated ADMIN; each route then checks its permission. */
export const adminRouter = Router();
adminRouter.use(authenticate, requireRole('ADMIN'));

// Users
adminRouter.get('/users', requirePermission('USERS_MANAGE'), validate({ query: adminUsersQuery }), asyncHandler(c.listUsers));
adminRouter.get('/users/:id', requirePermission('USERS_MANAGE'), validate({ params: idParam }), asyncHandler(c.getUser));
adminRouter.patch('/users/:id/status', requirePermission('USERS_MANAGE'), validate({ params: idParam, body: userStatusBody }), asyncHandler(c.setUserStatus));
adminRouter.post('/users/:id/delete', requirePermission('USERS_MANAGE'), validate({ params: idParam, body: deleteUserBody }), asyncHandler(c.deleteUser));

// Admins
adminRouter.get('/admins', requirePermission('ADMINS_MANAGE'), asyncHandler(c.listAdmins));
adminRouter.post('/admins', requirePermission('ADMINS_MANAGE'), validate({ body: createAdminBody }), asyncHandler(c.createAdmin));
adminRouter.patch('/admins/:userId', requirePermission('ADMINS_MANAGE'), validate({ params: userIdParam, body: updateAdminBody }), asyncHandler(c.updateAdmin));

// System config
adminRouter.get('/config', requirePermission('CONFIG_MANAGE'), asyncHandler(c.getConfig));
adminRouter.put('/config/:key', requirePermission('CONFIG_MANAGE'), validate({ params: configKeyParam, body: configValueBody }), asyncHandler(c.putConfig));

// Feature modules' admin routes
adminRouter.use(analyticsAdminRouter);
adminRouter.use(influencersAdminRouter);
adminRouter.use(approvalsAdminRouter);
adminRouter.use(submissionsAdminRouter);
adminRouter.use(withdrawalsAdminRouter);
adminRouter.use(paymentsAdminRouter);
adminRouter.use(walletAdminRouter);
adminRouter.use(transactionsAdminRouter);
adminRouter.use(fraudAdminRouter);
adminRouter.use(rewardsAdminRouter);
adminRouter.use(topupsAdminRouter);
adminRouter.use(supportAdminRouter);
adminRouter.use(pinAdminRouter);
adminRouter.use(websiteAdminRouter);
adminRouter.use(bannersAdminRouter);
adminRouter.use(notificationsAdminRouter);
adminRouter.use(auditAdminRouter);
