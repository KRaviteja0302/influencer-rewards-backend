import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const auditListQuery = paginationQuery.extend({
  actorId: z.string().uuid().optional(),
  action: z.string().trim().max(80).optional(),
  entityType: z.string().trim().max(40).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export type AuditListQuery = z.infer<typeof auditListQuery>;
