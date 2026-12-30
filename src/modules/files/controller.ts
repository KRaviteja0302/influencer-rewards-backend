import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { created, ok } from '../../utils/response';
import type { ListQuery } from './schema';
import * as service from './service';

export async function upload(req: Request, res: Response) {
  created(res, await service.upload(requireUser(req), req.file));
}

export async function list(req: Request, res: Response) {
  const { data, meta } = await service.list(requireUser(req), q<ListQuery>(req));
  ok(res, data, meta);
}

export async function url(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  ok(res, await service.signedUrl(req.params.id!, requireUser(req)));
}

export async function remove(req: Request, res: Response) {
  ok(res, await service.remove(req.params.id!, requireUser(req)));
}
