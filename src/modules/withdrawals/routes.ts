import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { idempotency } from '../../middleware/idempotency';
import { requirePermission } from '../../middleware/requirePermission';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import * as c from './controller';
import { adminWithdrawalsQuery, createWithdrawalBody, idParam, markPaidBody, myWithdrawalsQuery, rejectWithdrawalBody } from './schema';

/** Mounted at /withdrawals. */
export const withdrawalsRouter = Router();
withdrawalsRouter.use(authenticate);
withdrawalsRouter.post('/', validate({ body: createWithdrawalBody }), idempotency(), asyncHandler(c.create));
withdrawalsRouter.get('/mine', validate({ query: myWithdrawalsQuery }), asyncHandler(c.mine));

/** Mounted under /admin. */
export const withdrawalsAdminRouter = Router();
const perm = requirePermission('WITHDRAWALS_MANAGE');
withdrawalsAdminRouter.get('/withdrawals', perm, validate({ query: adminWithdrawalsQuery }), asyncHandler(c.adminList));
withdrawalsAdminRouter.post('/withdrawals/:id/approve', perm, validate({ params: idParam }), asyncHandler(c.approve));
withdrawalsAdminRouter.post('/withdrawals/:id/mark-paid', perm, validate({ params: idParam, body: markPaidBody }), asyncHandler(c.markPaid));
withdrawalsAdminRouter.post('/withdrawals/:id/reject', perm, validate({ params: idParam, body: rejectWithdrawalBody }), asyncHandler(c.reject));
