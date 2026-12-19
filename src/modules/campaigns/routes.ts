import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { uploadLimiter } from '../../middleware/rateLimit';
import { requireRole } from '../../middleware/requireRole';
import { singleImage } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import {
  batchesQuery,
  campaignSubmissionsQuery,
  createCampaignBody,
  idParam,
  listCampaignsQuery,
  mineQuery,
  statsQuery,
  updateCampaignBody,
} from './schema';

export const campaignsRouter = Router();
campaignsRouter.use(authenticate);

// Static paths first so they are not captured by /:id
campaignsRouter.get('/', validate({ query: listCampaignsQuery }), asyncHandler(c.list));
campaignsRouter.get('/fees', asyncHandler(c.fees));
campaignsRouter.get('/mine', requireRole('INFLUENCER'), validate({ query: mineQuery }), asyncHandler(c.mine));
campaignsRouter.post('/upload-image', requireRole('INFLUENCER'), uploadLimiter, singleImage, asyncHandler(c.uploadImage));
campaignsRouter.post('/', requireRole('INFLUENCER'), validate({ body: createCampaignBody }), asyncHandler(c.create));

campaignsRouter.get('/:id', validate({ params: idParam }), asyncHandler(c.getById));
campaignsRouter.patch('/:id', requireRole('INFLUENCER'), validate({ params: idParam, body: updateCampaignBody }), asyncHandler(c.update));
campaignsRouter.post('/:id/pause', requireRole('INFLUENCER'), validate({ params: idParam }), asyncHandler(c.pause));
campaignsRouter.post('/:id/resume', requireRole('INFLUENCER'), validate({ params: idParam }), asyncHandler(c.resume));
campaignsRouter.post('/:id/cancel', requireRole('INFLUENCER'), validate({ params: idParam }), asyncHandler(c.cancel));
campaignsRouter.get('/:id/stats', requireRole('INFLUENCER', 'ADMIN'), validate({ params: idParam, query: statsQuery }), asyncHandler(c.stats));
// Count-based campaigns: take a slot for 15 minutes, or wait in line.
campaignsRouter.get('/:id/reservation', requireRole('USER'), validate({ params: idParam }), asyncHandler(c.reservation));
campaignsRouter.post('/:id/reservation', requireRole('USER'), validate({ params: idParam }), asyncHandler(c.join));
campaignsRouter.delete('/:id/reservation', requireRole('USER'), validate({ params: idParam }), asyncHandler(c.leave));
campaignsRouter.get('/:id/batches', requireRole('INFLUENCER'), validate({ params: idParam, query: batchesQuery }), asyncHandler(c.batches));
campaignsRouter.get(
  '/:id/submissions',
  requireRole('INFLUENCER'),
  validate({ params: idParam, query: campaignSubmissionsQuery }),
  asyncHandler(c.submissions),
);
