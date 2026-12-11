import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { uploadLimiter } from '../../middleware/rateLimit';
import { singleImage } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { deleteRequestBody, updateProfileBody } from './schema';

export const usersRouter = Router();
usersRouter.use(authenticate);
usersRouter.get('/me', asyncHandler(c.me));
usersRouter.patch('/me/profile', validate({ body: updateProfileBody }), asyncHandler(c.updateProfile));
usersRouter.post('/me/avatar', uploadLimiter, singleImage, asyncHandler(c.avatar));
usersRouter.post('/me/delete-request', validate({ body: deleteRequestBody }), asyncHandler(c.deleteRequest));
usersRouter.get('/me/data-export', asyncHandler(c.dataExport));
