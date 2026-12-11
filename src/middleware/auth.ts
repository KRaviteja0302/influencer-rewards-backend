import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { verifyAccessToken } from '../lib/jwt';
import { ApiError } from '../utils/ApiError';

function extractBearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const [scheme, token] = h.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) return null;
  return token.trim();
}

export async function loadAuthUser(token: string): Promise<Express.AuthUser> {
  const payload = verifyAccessToken(token);
  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: { id: true, role: true, status: true, adminUser: { select: { isSuperAdmin: true, permissions: true } } },
  });
  if (!user) throw ApiError.unauthorized('User no longer exists');
  if (user.status === 'SUSPENDED') throw ApiError.forbidden('Your account is suspended. Contact support.');
  if (user.status === 'DELETED') throw ApiError.unauthorized('Account deleted');
  return {
    id: user.id,
    role: user.role,
    status: user.status,
    admin: user.role === 'ADMIN' && user.adminUser ? { isSuperAdmin: user.adminUser.isSuperAdmin, permissions: user.adminUser.permissions } : null,
  };
}

/** Requires a valid access token. */
export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const token = extractBearer(req);
    if (!token) throw ApiError.unauthorized();
    req.user = await loadAuthUser(token);
    next();
  } catch (err) {
    next(err);
  }
}

/** Attaches req.user when a valid token is present; never fails on missing/invalid tokens. */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = extractBearer(req);
  if (!token) return next();
  try {
    req.user = await loadAuthUser(token);
  } catch {
    // anonymous
  }
  next();
}

export function requireUser(req: Request): Express.AuthUser {
  if (!req.user) throw ApiError.unauthorized();
  return req.user;
}
