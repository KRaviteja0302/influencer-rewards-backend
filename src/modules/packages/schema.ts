import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const PACKAGE_THEMES = ['VIOLET', 'SUNSET', 'OCEAN', 'EMERALD', 'NIGHT', 'GOLD'] as const;
export const PACKAGE_REQUEST_STATUSES = ['PENDING', 'ACTIVE', 'REJECTED', 'CANCELLED'] as const;

/** Used for both create and update (update replaces the whole package). */
export const packageBody = z
  .object({
    name: z.string().trim().min(2).max(60),
    tagline: z.string().trim().max(140).nullable().optional(),
    pricePaise: z.number().int().min(0).max(100_000_000),
    durationDays: z.number().int().min(1).max(3650),
    /** Campaigns that may be live at one time, null = unlimited. Always sent, so it is never changed by accident. */
    maxLiveCampaigns: z.number().int().min(1).max(1000).nullable(),
    /** Extra lines. The app shows the campaign limit as the first line by itself. */
    features: z.array(z.string().trim().min(1).max(120)).max(10),
    badge: z.string().trim().max(24).nullable().optional(),
    theme: z.enum(PACKAGE_THEMES).default('VIOLET'),
    sortOrder: z.number().int().min(0).max(1000).default(0),
    isActive: z.boolean().default(true),
  })
  .strict();
export type PackageBody = z.infer<typeof packageBody>;

export const idParam = z.object({ id: z.string().uuid() });

export const packageRequestsQuery = paginationQuery.extend({ status: z.enum(PACKAGE_REQUEST_STATUSES).optional() });
export type PackageRequestsQuery = z.infer<typeof packageRequestsQuery>;

export const rejectPackageRequestBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
