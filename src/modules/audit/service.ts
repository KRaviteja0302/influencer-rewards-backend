import type { Prisma, Role } from '@prisma/client';
import type { Request } from 'express';
import { logger } from '../../lib/logger';
import { prisma, type Db } from '../../lib/prisma';
import { serialize } from '../../utils/response';
import { pageMeta, skipTake } from '../../utils/pagination';
import type { AuditListQuery } from './schema';

export interface AuditContext {
  actorId?: string | null;
  actorRole?: Role | null;
  ip?: string | null;
  userAgent?: string | null;
}

export function auditContext(req: Request): AuditContext {
  return {
    actorId: req.user?.id ?? null,
    actorRole: req.user?.role ?? null,
    ip: req.ip ?? null,
    userAgent: req.get('user-agent')?.slice(0, 500) ?? null,
  };
}

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
}

function json(v: unknown): Prisma.InputJsonValue | undefined {
  if (v === undefined || v === null) return undefined;
  return serialize(v) as Prisma.InputJsonValue;
}

/**
 * Writes an audit_logs row. Pass a transaction client to make the audit entry atomic
 * with the action it records (money actions always do).
 */
export async function writeAudit(ctx: AuditContext, entry: AuditEntry, db: Db = prisma) {
  return db.auditLog.create({
    data: {
      actorId: ctx.actorId ?? null,
      actorRole: ctx.actorRole ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      before: json(entry.before),
      after: json(entry.after),
      ip: ctx.ip?.slice(0, 64) ?? null,
      userAgent: ctx.userAgent ?? null,
    },
  });
}

/** Fire-and-forget variant for non-critical logging outside transactions. */
export function writeAuditAsync(ctx: AuditContext, entry: AuditEntry): void {
  writeAudit(ctx, entry).catch((err: Error) => logger.error({ err: err.message, action: entry.action }, 'audit write failed'));
}

export async function listAuditLogs(query: AuditListQuery) {
  const where: Prisma.AuditLogWhereInput = {
    actorId: query.actorId,
    action: query.action,
    entityType: query.entityType,
    createdAt: query.from || query.to ? { gte: query.from, lte: query.to } : undefined,
  };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: query.order },
      ...skipTake(query),
      include: { actor: { select: { id: true, phone: true, email: true, role: true } } },
    }),
    prisma.auditLog.count({ where }),
  ]);
  const data = rows.map((r) => ({
    id: r.id,
    actorId: r.actorId,
    actorRole: r.actorRole,
    action: r.action,
    entityType: r.entityType,
    entityId: r.entityId,
    before: r.before,
    after: r.after,
    ip: r.ip,
    userAgent: r.userAgent,
    createdAt: r.createdAt,
    actor: r.actor ? { id: r.actor.id, phone: r.actor.phone, email: r.actor.email, role: r.actor.role } : null,
  }));
  return { data, meta: pageMeta(query, total) };
}
