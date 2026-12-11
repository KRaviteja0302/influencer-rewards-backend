import { z } from 'zod';

export const codeParam = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9]{4,16}$/, 'Invalid link code') });
export const idParam = z.object({ id: z.string().uuid() });

export const createLinkBody = z.object({ label: z.string().trim().min(1).max(80).optional() }).strict();

export const clickBody = z
  .object({
    deviceType: z.enum(['mobile', 'tablet', 'desktop', 'bot', 'unknown']).optional(),
    platform: z.string().trim().max(30).optional(),
  })
  .strict();
export type ClickBody = z.infer<typeof clickBody>;

export const redirectQuery = z.object({ t: z.string().max(2048).optional() }).passthrough();
