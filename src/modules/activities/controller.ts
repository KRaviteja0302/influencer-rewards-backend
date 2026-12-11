import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { collectEvidenceFiles } from '../../middleware/upload';
import { q } from '../../middleware/validate';
import { ApiError } from '../../utils/ApiError';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdminSubmissionsQuery, CreateSubmissionBody, MySubmissionsQuery } from './schema';
import * as service from './service';

export async function create(req: Request, res: Response) {
  if (!req.idempotencyKey) throw ApiError.badRequest('Idempotency-Key header is required');
  const files = collectEvidenceFiles(req.files);
  const result = await service.createSubmission(requireUser(req).id, req.body as CreateSubmissionBody, files, req.idempotencyKey, auditContext(req));
  created(res, result);
}

export async function mine(req: Request, res: Response) {
  const { data, meta } = await service.listMine(requireUser(req).id, q<MySubmissionsQuery>(req));
  ok(res, data, meta);
}

export async function getOne(req: Request, res: Response) {
  ok(res, await service.getOne(req.params.id!, requireUser(req)));
}

export async function adminList(req: Request, res: Response) {
  const { data, meta } = await service.adminList(q<AdminSubmissionsQuery>(req));
  ok(res, data, meta);
}

export async function approve(req: Request, res: Response) {
  ok(res, await service.approve(req.params.id!, (req.body as { note?: string }).note, auditContext(req)));
}

export async function reject(req: Request, res: Response) {
  ok(res, await service.reject(req.params.id!, (req.body as { reason: string }).reason, auditContext(req)));
}
