import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { auditContext, writeAudit } from '../audit/service';
import { ok } from '../../utils/response';
import type { BroadcastBody, ListNotificationsQuery } from './schema';
import * as service from './service';

export async function list(req: Request, res: Response) {
  const { data, meta } = await service.listForUser(requireUser(req).id, q<ListNotificationsQuery>(req));
  ok(res, data, meta);
}

export async function read(req: Request, res: Response) {
  await service.markRead(requireUser(req).id, req.params.id!);
  ok(res, {});
}

export async function readAll(req: Request, res: Response) {
  await service.markAllRead(requireUser(req).id);
  ok(res, {});
}

export async function broadcast(req: Request, res: Response) {
  const body = req.body as BroadcastBody;
  const sent = await service.broadcast(body);
  await writeAudit(auditContext(req), {
    action: 'NOTIFICATION_BROADCAST',
    entityType: 'NOTIFICATION',
    after: { title: body.title, audience: body.audience, userIds: body.userIds?.length ?? 0, sent },
  });
  ok(res, { sent });
}
