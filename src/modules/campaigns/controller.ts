import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import * as queue from '../slots/queue';
import type { BatchesQuery, CampaignSubmissionsQuery, CreateCampaignBody, ListCampaignsQuery, MineQuery, StatsQuery, UpdateCampaignBody } from './schema';
import * as service from './service';

export async function list(req: Request, res: Response) {
  const { data, meta } = await service.listPublic(q<ListCampaignsQuery>(req), requireUser(req).id);
  ok(res, data, meta);
}

export async function mine(req: Request, res: Response) {
  const { data, meta } = await service.listMine(requireUser(req).id, q<MineQuery>(req));
  ok(res, data, meta);
}

export async function getById(req: Request, res: Response) {
  ok(res, await service.getById(req.params.id!, requireUser(req)));
}

export async function create(req: Request, res: Response) {
  created(res, await service.create(requireUser(req).id, req.body as CreateCampaignBody, auditContext(req)));
}

export async function update(req: Request, res: Response) {
  ok(res, await service.update(requireUser(req).id, req.params.id!, req.body as UpdateCampaignBody, auditContext(req)));
}

export async function pause(req: Request, res: Response) {
  ok(res, await service.pause(requireUser(req).id, req.params.id!, auditContext(req)));
}

export async function resume(req: Request, res: Response) {
  ok(res, await service.resume(requireUser(req).id, req.params.id!, auditContext(req)));
}

export async function cancel(req: Request, res: Response) {
  ok(res, await service.cancel(requireUser(req).id, req.params.id!, auditContext(req)));
}

export async function uploadImage(req: Request, res: Response) {
  ok(res, await service.uploadImage(req.file));
}

export async function stats(req: Request, res: Response) {
  ok(res, await service.stats(req.params.id!, requireUser(req), q<StatsQuery>(req)));
}

export async function submissions(req: Request, res: Response) {
  const { data, meta } = await service.ownerSubmissions(requireUser(req).id, req.params.id!, q<CampaignSubmissionsQuery>(req));
  ok(res, data, meta);
}

export async function batches(req: Request, res: Response) {
  ok(res, await service.campaignBatches(req.params.id!, requireUser(req), q<BatchesQuery>(req)));
}

export async function reservation(req: Request, res: Response) {
  ok(res, await queue.myReservation(requireUser(req).id, req.params.id!));
}

export async function join(req: Request, res: Response) {
  ok(res, await queue.join(requireUser(req).id, req.params.id!));
}

export async function leave(req: Request, res: Response) {
  ok(res, await queue.leave(requireUser(req).id, req.params.id!));
}

export async function fees(req: Request, res: Response) {
  ok(res, await service.fees(requireUser(req)));
}
