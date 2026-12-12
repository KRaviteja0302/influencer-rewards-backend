import type { Request, Response } from 'express';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { BannerBody } from './schema';
import * as service from './service';

export async function list(_req: Request, res: Response) {
  ok(res, await service.list({ onlyActive: true }));
}

export async function adminList(_req: Request, res: Response) {
  ok(res, await service.list({ onlyActive: false }));
}

export async function create(req: Request, res: Response) {
  created(res, await service.create(req.body as BannerBody, auditContext(req)));
}

export async function update(req: Request, res: Response) {
  ok(res, await service.update(req.params.id as string, req.body as BannerBody, auditContext(req)));
}

export async function remove(req: Request, res: Response) {
  ok(res, await service.remove(req.params.id as string, auditContext(req)));
}
