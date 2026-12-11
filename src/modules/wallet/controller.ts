import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { ApiError } from '../../utils/ApiError';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdjustBody, AdminWalletsQuery } from './schema';
import * as service from './service';

export async function getMine(req: Request, res: Response) {
  ok(res, await service.getMyWallet(requireUser(req).id));
}

export async function adminList(req: Request, res: Response) {
  const { data, meta } = await service.adminListWallets(q<AdminWalletsQuery>(req));
  ok(res, data, meta);
}

export async function adminAdjust(req: Request, res: Response) {
  if (!req.idempotencyKey) throw ApiError.badRequest('Idempotency-Key header is required');
  const txn = await service.adjustWallet(req.params.userId!, req.body as AdjustBody, req.idempotencyKey, auditContext(req));
  created(res, txn);
}
