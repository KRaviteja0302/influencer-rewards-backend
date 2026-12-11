import type { Request, Response } from 'express';
import { requireUser } from '../../middleware/auth';
import { q } from '../../middleware/validate';
import { prisma } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';
import { ok } from '../../utils/response';
import type { ListTransactionsQuery } from './schema';
import * as service from './service';

export async function listMine(req: Request, res: Response) {
  const { data, meta } = await service.listForUser(requireUser(req).id, q<ListTransactionsQuery>(req));
  ok(res, data, meta);
}

export async function adminListForUser(req: Request, res: Response) {
  const userId = req.params.userId!;
  const exists = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!exists) throw ApiError.notFound('User not found');
  const { data, meta } = await service.listForUser(userId, q<ListTransactionsQuery>(req));
  ok(res, data, meta);
}
