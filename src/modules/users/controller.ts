import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { UpdateProfileBody } from './schema';
import * as service from './service';

export async function me(req: Request, res: Response) {
  ok(res, await service.getUser(requireUser(req).id));
}

export async function updateProfile(req: Request, res: Response) {
  ok(res, await service.updateProfile(requireUser(req).id, req.body as UpdateProfileBody));
}

export async function avatar(req: Request, res: Response) {
  ok(res, await service.uploadAvatar(requireUser(req).id, req.file));
}

export async function deleteRequest(req: Request, res: Response) {
  ok(res, await service.requestDeletion(requireUser(req).id, (req.body as { reason?: string }).reason, auditContext(req)));
}

export async function dataExport(req: Request, res: Response) {
  const data = await service.exportData(requireUser(req).id);
  res.setHeader('Content-Disposition', `attachment; filename="my-data-${new Date().toISOString().slice(0, 10)}.json"`);
  ok(res, data);
}
