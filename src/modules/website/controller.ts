import type { Request, Response } from 'express';
import { q } from '../../middleware/validate';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdminEnquiriesQuery, EnquiryBody } from './schema';
import * as service from './service';

export async function content(_req: Request, res: Response) {
  res.setHeader('Cache-Control', 'public, max-age=60');
  ok(res, await service.publicContent());
}

export async function enquire(req: Request, res: Response) {
  created(res, await service.createEnquiry(req.body as EnquiryBody, auditContext(req)));
}

export async function adminList(req: Request, res: Response) {
  const { data, meta } = await service.adminList(q<AdminEnquiriesQuery>(req));
  ok(res, data, meta);
}

export async function done(req: Request, res: Response) {
  ok(res, await service.markDone(req.params.id!, auditContext(req)));
}

export async function uploadImage(req: Request, res: Response) {
  ok(res, await service.uploadImage(req.file));
}
