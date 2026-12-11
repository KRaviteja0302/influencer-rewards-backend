import type { Request, Response } from 'express';
import { q } from '../../middleware/validate';
import { ok } from '../../utils/response';
import type { AuditListQuery } from './schema';
import * as service from './service';

export async function list(req: Request, res: Response) {
  const { data, meta } = await service.listAuditLogs(q<AuditListQuery>(req));
  ok(res, data, meta);
}
