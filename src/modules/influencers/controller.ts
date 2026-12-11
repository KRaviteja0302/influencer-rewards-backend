import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { AdminInfluencersQuery, RegisterBody, SocialBody, UpdateInfluencerBody, VerifyBody } from './schema';
import * as service from './service';

export async function register(req: Request, res: Response) {
  created(res, await service.register(requireUser(req).id, req.body as RegisterBody, auditContext(req)));
}

export async function getMe(req: Request, res: Response) {
  ok(res, await service.getMe(requireUser(req).id));
}

export async function updateMe(req: Request, res: Response) {
  ok(res, await service.updateMe(requireUser(req).id, req.body as UpdateInfluencerBody));
}

export async function updateSocial(req: Request, res: Response) {
  ok(res, await service.updateSocial(requireUser(req).id, req.body as SocialBody, auditContext(req)));
}

export async function dashboard(req: Request, res: Response) {
  ok(res, await service.dashboard(requireUser(req).id));
}

export async function adminList(req: Request, res: Response) {
  const { data, meta } = await service.adminList(q<AdminInfluencersQuery>(req));
  ok(res, data, meta);
}

export async function adminVerify(req: Request, res: Response) {
  ok(res, await service.verify(req.params.id!, req.body as VerifyBody, auditContext(req)));
}
