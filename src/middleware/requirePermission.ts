import type { AdminPermission } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../utils/ApiError';

export function hasPermission(user: Express.AuthUser | undefined, permission: AdminPermission): boolean {
  if (!user || user.role !== 'ADMIN' || !user.admin) return false;
  return user.admin.isSuperAdmin || user.admin.permissions.includes(permission);
}

/** ADMIN role + the given permission. Super admins bypass the permission check. */
export function requirePermission(permission: AdminPermission) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(ApiError.unauthorized());
    if (req.user.role !== 'ADMIN' || !req.user.admin) return next(ApiError.forbidden('Admin access required'));
    if (!hasPermission(req.user, permission)) return next(ApiError.forbidden(`Missing permission ${permission}`));
    next();
  };
}

export function requireSuperAdmin(req: Request, _res: Response, next: NextFunction) {
  if (!req.user?.admin?.isSuperAdmin) return next(ApiError.forbidden('Super admin access required'));
  next();
}
