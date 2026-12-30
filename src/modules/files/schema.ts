import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const idParam = z.object({ id: z.string().uuid() });

export const listQuery = paginationQuery.pick({ page: true, limit: true }).strict();
export type ListQuery = z.infer<typeof listQuery>;
