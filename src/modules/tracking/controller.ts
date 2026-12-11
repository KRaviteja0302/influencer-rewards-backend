import type { Request, Response } from 'express';
import { loadAuthUser, requireUser } from '../../middleware/auth';
import { created, ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { ClickBody } from './schema';
import * as service from './service';

export async function createLink(req: Request, res: Response) {
  created(res, await service.createLink(requireUser(req).id, req.params.id!, (req.body as { label?: string }).label, auditContext(req)));
}

export async function listLinks(req: Request, res: Response) {
  ok(res, await service.listLinks(requireUser(req).id, req.params.id!));
}

export async function resolve(req: Request, res: Response) {
  ok(res, await service.resolveLink(req.params.code!));
}

export async function click(req: Request, res: Response) {
  const body = req.body as ClickBody;
  const result = await service.recordClick(req.params.code!, {
    userId: req.user?.id ?? null,
    ip: req.ip,
    userAgent: req.get('user-agent') ?? null,
    referrer: req.get('referer') ?? null,
    deviceType: body.deviceType,
    platform: body.platform,
  });
  ok(res, result);
}

/** GET /c/:code — public redirect. Optional ?t=<accessToken> attributes the click to a user. */
export async function redirect(req: Request, res: Response) {
  let userId: string | null = null;
  const t = typeof req.query.t === 'string' ? req.query.t : undefined;
  if (t) {
    try {
      userId = (await loadAuthUser(t)).id;
    } catch {
      userId = null; // invalid/expired token → anonymous click
    }
  }
  const { redirectUrl } = await service.recordClick(req.params.code!, {
    userId,
    ip: req.ip,
    userAgent: req.get('user-agent') ?? null,
    referrer: req.get('referer') ?? null,
  });
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.redirect(302, redirectUrl);
}
