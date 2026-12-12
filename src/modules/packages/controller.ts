import type { Request, Response } from 'express';
import { q } from '../../middleware/validate';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { PackageBody, PackageRequestsQuery } from './schema';
import * as service from './service';

export async function list(_req: Request, res: Response) {
  ok(res, await service.listActive());
}

export async function mine(req: Request, res: Response) {
  ok(res, await service.mine(req.user!.id));
}

export async function select(req: Request, res: Response) {
  created(res, await service.select(req.user!.id, req.params.id as string));
}

export async function adminList(_req: Request, res: Response) {
  ok(res, await service.adminList());
}

export async function create(req: Request, res: Response) {
  created(res, await service.create(req.body as PackageBody, auditContext(req)));
}

export async function update(req: Request, res: Response) {
  ok(res, await service.update(req.params.id as string, req.body as PackageBody, auditContext(req)));
}

export async function remove(req: Request, res: Response) {
  ok(res, await service.remove(req.params.id as string, auditContext(req)));
}

export async function listRequests(req: Request, res: Response) {
  const { data, meta } = await service.listRequests(q<PackageRequestsQuery>(req));
  ok(res, data, meta);
}

export async function approveRequest(req: Request, res: Response) {
  ok(res, await service.approveRequest(req.params.id as string, auditContext(req)));
}

export async function rejectRequest(req: Request, res: Response) {
  ok(res, await service.rejectRequest(req.params.id as string, (req.body as { reason: string }).reason, auditContext(req)));
}
