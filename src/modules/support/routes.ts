import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { uploadLimiter } from '../../middleware/rateLimit';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { ticketBody } from './schema';

export const supportRouter = Router();
supportRouter.post('/tickets', authenticate, uploadLimiter, validate({ body: ticketBody }), asyncHandler(c.createTicket));
supportRouter.get('/faq', asyncHandler(c.faq));
supportRouter.get('/contact', asyncHandler(c.contact));
