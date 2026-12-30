import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { uploadLimiter } from '../../middleware/rateLimit';
import { singleImage } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { idParam, listQuery } from './schema';

/** Images in Cloudflare R2 (or the database/local folder when R2 is not set). Login needed. */
export const filesRouter = Router();
filesRouter.use(authenticate);
filesRouter.post('/', uploadLimiter, singleImage, asyncHandler(c.upload));
filesRouter.get('/', validate({ query: listQuery }), asyncHandler(c.list));
filesRouter.get('/:id/url', validate({ params: idParam }), asyncHandler(c.url));
filesRouter.delete('/:id', validate({ params: idParam }), asyncHandler(c.remove));
