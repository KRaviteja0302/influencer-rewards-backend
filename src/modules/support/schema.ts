import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const TICKET_STATUSES = ['OPEN', 'DONE'] as const;

export const ticketBody = z
  .object({
    subject: z.string().trim().min(3).max(150),
    message: z.string().trim().min(10).max(5000),
  })
  .strict();
export type TicketBody = z.infer<typeof ticketBody>;

export const adminTicketsQuery = paginationQuery.extend({ status: z.enum(TICKET_STATUSES).optional() });
export type AdminTicketsQuery = z.infer<typeof adminTicketsQuery>;

export const idParam = z.object({ id: z.string().uuid() });
export const replyBody = z.object({ message: z.string().trim().min(2).max(1000) }).strict();
export type ReplyBody = z.infer<typeof replyBody>;
