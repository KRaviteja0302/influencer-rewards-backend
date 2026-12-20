import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { uploadLimiter } from '../../middleware/rateLimit';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminTicketsQuery, idParam, replyBody, ticketBody } from './schema';

export const supportRouter = Router();
supportRouter.post('/tickets', authenticate, uploadLimiter, validate({ body: ticketBody }), asyncHandler(c.createTicket));
supportRouter.get('/faq', asyncHandler(c.faq));
supportRouter.get('/contact', asyncHandler(c.contact));

/** Mounted under /admin. */
export const supportAdminRouter = Router();
const perm = requirePermission('USERS_MANAGE');
supportAdminRouter.get('/support', perm, validate({ query: adminTicketsQuery }), asyncHandler(c.adminList));
supportAdminRouter.post('/support/:id/reply', perm, validate({ params: idParam, body: replyBody }), asyncHandler(c.reply));
supportAdminRouter.post('/support/:id/done', perm, validate({ params: idParam }), asyncHandler(c.done));
