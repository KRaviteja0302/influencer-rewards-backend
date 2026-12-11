import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { idempotency } from '../../middleware/idempotency';
import { uploadLimiter } from '../../middleware/rateLimit';
import { requirePermission } from '../../middleware/requirePermission';
import { requireRole } from '../../middleware/requireRole';
import { evidenceImages } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminSubmissionsQuery, approveBody, createSubmissionBody, idParam, mySubmissionsQuery, rejectBody } from './schema';

/** Mounted at /submissions. */
export const submissionsRouter = Router();
submissionsRouter.use(authenticate);
submissionsRouter.post(
  '/',
  requireRole('USER'),
  uploadLimiter,
  idempotency(),
  evidenceImages,
  validate({ body: createSubmissionBody }),
  asyncHandler(c.create),
);
submissionsRouter.get('/mine', requireRole('USER'), validate({ query: mySubmissionsQuery }), asyncHandler(c.mine));
submissionsRouter.get('/:id', validate({ params: idParam }), asyncHandler(c.getOne));

/** Mounted under /admin. */
export const submissionsAdminRouter = Router();
const perm = requirePermission('VERIFICATIONS_MANAGE');
submissionsAdminRouter.get('/submissions', perm, validate({ query: adminSubmissionsQuery }), asyncHandler(c.adminList));
submissionsAdminRouter.post('/submissions/:id/approve', perm, validate({ params: idParam, body: approveBody }), asyncHandler(c.approve));
submissionsAdminRouter.post('/submissions/:id/reject', perm, validate({ params: idParam, body: rejectBody }), asyncHandler(c.reject));
