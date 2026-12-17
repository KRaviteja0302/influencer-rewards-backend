import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdminTopupsQuery, CreateTopupBody, MyTopupsQuery } from './schema';
import * as service from './service';

export async function info(_req: Request, res: Response) {
  ok(res, await service.topupInfo());
}

export async function create(req: Request, res: Response) {
  created(res, await service.create(requireUser(req).id, req.body as CreateTopupBody, req.file, auditContext(req)));
}

export async function mine(req: Request, res: Response) {
  const { data, meta } = await service.listMine(requireUser(req).id, q<MyTopupsQuery>(req));
  ok(res, data, meta);
}

export async function adminList(req: Request, res: Response) {
  const { data, meta } = await service.adminList(q<AdminTopupsQuery>(req));
  ok(res, data, meta);
}

export async function approve(req: Request, res: Response) {
  ok(res, await service.approve(req.params.id!, auditContext(req)));
}

export async function reject(req: Request, res: Response) {
  ok(res, await service.reject(req.params.id!, (req.body as { reason: string }).reason, auditContext(req)));
}
