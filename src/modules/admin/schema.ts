import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';
import { passwordSchema, phoneSchema } from '../auth/schema';

export const ADMIN_PERMISSIONS = [
  'USERS_MANAGE',
  'INFLUENCERS_MANAGE',
  'CAMPAIGNS_MANAGE',
  'VERIFICATIONS_MANAGE',
  'WALLETS_MANAGE',
  'WITHDRAWALS_MANAGE',
  'FRAUD_MANAGE',
  'NOTIFICATIONS_MANAGE',
  'CONFIG_MANAGE',
  'ADMINS_MANAGE',
  'AUDIT_VIEW',
  'REPORTS_VIEW',
] as const;

export const adminUsersQuery = paginationQuery.extend({
  role: z.enum(['USER', 'INFLUENCER', 'ADMIN']).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']).optional(),
});
export type AdminUsersQuery = z.infer<typeof adminUsersQuery>;

export const idParam = z.object({ id: z.string().uuid() });
export const userIdParam = z.object({ userId: z.string().uuid() });
export const configKeyParam = z.object({ key: z.string().trim().regex(/^[A-Za-z0-9._-]{2,80}$/, 'Invalid config key') });

export const userStatusBody = z
  .object({ status: z.enum(['ACTIVE', 'SUSPENDED']), reason: z.string().trim().min(3).max(500) })
  .strict();
export const deleteUserBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

export const createAdminBody = z
  .object({
    email: z.string().trim().toLowerCase().email().max(255),
    phone: phoneSchema,
    fullName: z.string().trim().min(2).max(120),
    password: passwordSchema,
    permissions: z.array(z.enum(ADMIN_PERMISSIONS)).max(ADMIN_PERMISSIONS.length).default([]),
    isSuperAdmin: z.boolean().optional(),
  })
  .strict();
export type CreateAdminBody = z.infer<typeof createAdminBody>;

export const updateAdminBody = z
  .object({
    permissions: z.array(z.enum(ADMIN_PERMISSIONS)).max(ADMIN_PERMISSIONS.length).optional(),
    isSuperAdmin: z.boolean().optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });
export type UpdateAdminBody = z.infer<typeof updateAdminBody>;

export const configValueBody = z.object({ value: z.unknown() }).strict();
