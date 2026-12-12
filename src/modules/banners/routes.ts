import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { bannerBody, idParam } from './schema';

export const bannersRouter = Router();
bannersRouter.get('/', authenticate, asyncHandler(c.list));

/** Mounted under /admin. */
export const bannersAdminRouter = Router();
const manage = requirePermission('CONFIG_MANAGE');
bannersAdminRouter.get('/banners', manage, asyncHandler(c.adminList));
bannersAdminRouter.post('/banners', manage, validate({ body: bannerBody }), asyncHandler(c.create));
bannersAdminRouter.put('/banners/:id', manage, validate({ params: idParam, body: bannerBody }), asyncHandler(c.update));
bannersAdminRouter.delete('/banners/:id', manage, validate({ params: idParam }), asyncHandler(c.remove));
