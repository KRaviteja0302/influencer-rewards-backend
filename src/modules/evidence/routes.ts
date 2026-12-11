import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { idParam } from './schema';

/** Mounted at /evidence (additive: metadata of a single evidence file for its owner or an admin). */
export const evidenceRouter = Router();
evidenceRouter.get('/:id', authenticate, validate({ params: idParam }), asyncHandler(c.get));
