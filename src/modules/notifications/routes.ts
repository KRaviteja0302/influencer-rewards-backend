import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { broadcastBody, idParam, listNotificationsQuery } from './schema';

export const notificationsRouter = Router();
notificationsRouter.use(authenticate);
notificationsRouter.get('/', validate({ query: listNotificationsQuery }), asyncHandler(c.list));
notificationsRouter.post('/read-all', asyncHandler(c.readAll));
notificationsRouter.post('/:id/read', validate({ params: idParam }), asyncHandler(c.read));

/** Mounted under /admin. */
export const notificationsAdminRouter = Router();
notificationsAdminRouter.post(
  '/notifications/broadcast',
  requirePermission('NOTIFICATIONS_MANAGE'),
  validate({ body: broadcastBody }),
  asyncHandler(c.broadcast),
);
