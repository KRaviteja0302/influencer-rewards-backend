import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdminUsersQuery, CreateAdminBody, UpdateAdminBody } from './schema';
import * as service from './service';

export async function listUsers(req: Request, res: Response) {
  const { data, meta } = await service.listUsers(q<AdminUsersQuery>(req));
  ok(res, data, meta);
}

export async function getUser(req: Request, res: Response) {
  ok(res, await service.getUser(req.params.id!));
}

export async function setUserStatus(req: Request, res: Response) {
  const { status, reason } = req.body as { status: 'ACTIVE' | 'SUSPENDED'; reason: string };
  ok(res, await service.setUserStatus(req.params.id!, status, reason, requireUser(req), auditContext(req)));
}

export async function deleteUser(req: Request, res: Response) {
  ok(res, await service.deleteUser(req.params.id!, (req.body as { reason: string }).reason, requireUser(req), auditContext(req)));
}

export async function listAdmins(_req: Request, res: Response) {
  ok(res, await service.listAdmins());
}

export async function createAdmin(req: Request, res: Response) {
  created(res, await service.createAdmin(req.body as CreateAdminBody, requireUser(req), auditContext(req)));
}

export async function updateAdmin(req: Request, res: Response) {
  ok(res, await service.updateAdmin(req.params.userId!, req.body as UpdateAdminBody, requireUser(req), auditContext(req)));
}

export async function getConfig(_req: Request, res: Response) {
  ok(res, await service.getConfigs());
}

export async function putConfig(req: Request, res: Response) {
  ok(res, await service.putConfig(req.params.key!, (req.body as { value: unknown }).value, auditContext(req)));
}
