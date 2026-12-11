import type { Request, Response } from 'express';
import { q } from '../../middleware/validate';
import { ok } from '../../utils/response';
import type { AdminPaymentsQuery } from './schema';
import * as service from './service';

export async function adminList(req: Request, res: Response) {
  const { data, meta } = await service.adminList(q<AdminPaymentsQuery>(req));
  ok(res, data, meta);
}
