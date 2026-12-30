import { Router } from 'express';
import { enquiryLimiter, uploadLimiter } from '../../middleware/rateLimit';
import { requirePermission } from '../../middleware/requirePermission';
import { singleImage } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminEnquiriesQuery, enquiryBody, idParam } from './schema';

/** Public: read by the website, no login. */
export const websiteRouter = Router();
websiteRouter.get('/', asyncHandler(c.content));
websiteRouter.post('/enquiries', enquiryLimiter, validate({ body: enquiryBody }), asyncHandler(c.enquire));

/** Mounted under /admin. */
export const websiteAdminRouter = Router();
const enquiries = requirePermission('USERS_MANAGE');
websiteAdminRouter.get('/website/enquiries', enquiries, validate({ query: adminEnquiriesQuery }), asyncHandler(c.adminList));
websiteAdminRouter.post('/website/enquiries/:id/done', enquiries, validate({ params: idParam }), asyncHandler(c.done));
websiteAdminRouter.post('/website/image', requirePermission('CONFIG_MANAGE'), uploadLimiter, singleImage, asyncHandler(c.uploadImage));
