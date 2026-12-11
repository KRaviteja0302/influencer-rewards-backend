import { z } from 'zod';

export const ticketBody = z
  .object({
    subject: z.string().trim().min(3).max(150),
    message: z.string().trim().min(10).max(5000),
  })
  .strict();
export type TicketBody = z.infer<typeof ticketBody>;
