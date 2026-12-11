import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { ok } from '../../utils/response';
import { auditContext, writeAudit } from '../audit/service';
import type { ListFraudQuery, UpdateFraudBody } from './schema';
import * as service from './service';

export async function list(req: Request, res: Response) {
  const { data, meta } = await service.listFlags(q<ListFraudQuery>(req));
  ok(res, data, meta);
}

export async function update(req: Request, res: Response) {
  const admin = requireUser(req);
  const { before, after } = await service.updateFlag(req.params.id!, req.body as UpdateFraudBody, admin.id);
  await writeAudit(auditContext(req), {
    action: 'FRAUD_FLAG_UPDATED',
    entityType: 'FRAUD_FLAG',
    entityId: after.id,
    before: { status: before.status },
    after: { status: after.status, note: (req.body as UpdateFraudBody).note },
  });
  ok(res, after);
}
