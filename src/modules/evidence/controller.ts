import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { ok } from '../../utils/response';
import * as service from './service';

export async function get(req: Request, res: Response) {
  ok(res, await service.getEvidenceFile(req.params.id!, requireUser(req)));
}
