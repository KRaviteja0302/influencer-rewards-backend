import type { ActivityType } from '@prisma/client';
import type { Request, Response } from 'express';
import { ok } from '../../utils/response';
import { auditContext } from '../audit/service';
import type { UpdateRewardRuleBody } from './schema';
import * as service from './service';

export async function list(_req: Request, res: Response) {
  ok(res, await service.listRules());
}

export async function update(req: Request, res: Response) {
  ok(res, await service.updateRule(req.params.activityType as ActivityType, req.body as UpdateRewardRuleBody, auditContext(req)));
}
