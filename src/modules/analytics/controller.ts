import type { Request, Response } from 'express';
import { q } from '../../middleware/validate';
import { ok } from '../../utils/response';
import type { AdminClicksQuery, DateRangeQuery } from './schema';
import * as service from './service';

export async function dashboard(_req: Request, res: Response) {
  ok(res, await service.adminDashboard());
}

export async function clicks(req: Request, res: Response) {
  ok(res, await service.adminClicks(q<AdminClicksQuery>(req)));
}

export async function moneyAudit(req: Request, res: Response) {
  ok(res, await service.adminMoneyAudit(q<DateRangeQuery>(req)));
}
