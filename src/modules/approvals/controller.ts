import type { Request, Response } from 'express';
import { q } from '../../middleware/validate';
import { ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdminCampaignsQuery } from './schema';
import * as service from './service';

export async function list(req: Request, res: Response) {
  const { data, meta } = await service.list(q<AdminCampaignsQuery>(req));
  ok(res, data, meta);
}

export async function get(req: Request, res: Response) {
  ok(res, await service.get(req.params.id!));
}

export async function approve(req: Request, res: Response) {
  ok(res, await service.approve(req.params.id!, auditContext(req)));
}

export async function reject(req: Request, res: Response) {
  ok(res, await service.reject(req.params.id!, (req.body as { reason: string }).reason, auditContext(req)));
}

export async function setStatus(req: Request, res: Response) {
  const { status } = req.body as { status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' };
  ok(res, await service.setStatus(req.params.id!, status, auditContext(req)));
}

export async function setBudget(req: Request, res: Response) {
  const { totalPaise, reason } = req.body as { totalPaise: number; reason: string };
  ok(res, await service.setBudget(req.params.id!, totalPaise, reason, auditContext(req)));
}
