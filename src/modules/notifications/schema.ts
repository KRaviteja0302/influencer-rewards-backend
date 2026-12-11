import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const listNotificationsQuery = paginationQuery.extend({
  unread: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuery>;

export const idParam = z.object({ id: z.string().uuid() });

export const broadcastBody = z
  .object({
    title: z.string().trim().min(1).max(150),
    body: z.string().trim().min(1).max(2000),
    audience: z.enum(['ALL', 'USER', 'INFLUENCER']),
    userIds: z.array(z.string().uuid()).max(10_000).optional(),
  })
  .strict();
export type BroadcastBody = z.infer<typeof broadcastBody>;
