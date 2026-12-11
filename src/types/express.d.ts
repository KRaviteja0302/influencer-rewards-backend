import type { AccountStatus, AdminPermission, Role } from '@prisma/client';

declare global {
  namespace Express {
    interface AuthUser {
      id: string;
      role: Role;
      status: AccountStatus;
      admin: { isSuperAdmin: boolean; permissions: AdminPermission[] } | null;
    }
    interface Request {
      user?: AuthUser;
      idempotencyKey?: string;
      requestId?: string;
    }
  }
}

export {};
