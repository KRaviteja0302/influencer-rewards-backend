import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { ApiError } from '../../utils/ApiError';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdminWithdrawalsQuery, CreateWithdrawalBody, MyWithdrawalsQuery } from './schema';
import * as service from './service';

export async function create(req: Request, res: Response) {
  if (!req.idempotencyKey) throw ApiError.badRequest('Idempotency-Key header is required');
  created(res, await service.create(requireUser(req).id, req.body as CreateWithdrawalBody, req.idempotencyKey, auditContext(req)));
}

export async function mine(req: Request, res: Response) {
  const { data, meta } = await service.listMine(requireUser(req).id, q<MyWithdrawalsQuery>(req));
  ok(res, data, meta);
}

export async function adminList(req: Request, res: Response) {
  const { data, meta } = await service.adminList(q<AdminWithdrawalsQuery>(req));
  ok(res, data, meta);
}

export async function approve(req: Request, res: Response) {
  ok(res, await service.approve(req.params.id!, auditContext(req)));
}

export async function markPaid(req: Request, res: Response) {
  ok(res, await service.markPaid(req.params.id!, (req.body as { providerRef: string }).providerRef, auditContext(req)));
}

export async function reject(req: Request, res: Response) {
  ok(res, await service.reject(req.params.id!, (req.body as { reason: string }).reason, auditContext(req)));
}
