import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { TicketBody } from './schema';
import * as service from './service';

export async function createTicket(req: Request, res: Response) {
  created(res, await service.createTicket(requireUser(req).id, req.body as TicketBody, auditContext(req)));
}

export async function contact(_req: Request, res: Response) {
  ok(res, await service.contact());
}

export async function faq(_req: Request, res: Response) {
  res.setHeader('Cache-Control', 'public, max-age=300');
  ok(res, await service.faq());
}
