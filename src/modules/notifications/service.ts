import type { AdminPermission, NotificationType, Prisma } from '@prisma/client';
import { getPushSender } from '../../lib/fcm';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import type { BroadcastBody, ListNotificationsQuery } from './schema';

export interface NotificationInput {
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, string>;
}

function toDTO(n: { id: string; type: NotificationType; title: string; body: string; data: Prisma.JsonValue; readAt: Date | null; createdAt: Date }) {
  return { id: n.id, type: n.type, title: n.title, body: n.body, data: n.data ?? null, readAt: n.readAt, createdAt: n.createdAt };
}

async function pushToUsers(userIds: string[], msg: NotificationInput): Promise<void> {
  const sender = await getPushSender();
  if (!sender.enabled || userIds.length === 0) return;
  const users = await prisma.user.findMany({
    where: { id: { in: userIds }, fcmToken: { not: null }, status: 'ACTIVE' },
    select: { fcmToken: true },
  });
  const tokens = users.map((u) => u.fcmToken!).filter(Boolean);
  if (tokens.length === 0) return;
  const res = await sender.send(tokens, { title: msg.title, body: msg.body, data: { type: msg.type, ...(msg.data ?? {}) } });
  if (res.invalidTokens.length) {
    await prisma.user.updateMany({ where: { fcmToken: { in: res.invalidTokens } }, data: { fcmToken: null } });
  }
}

/** Stores an in-app notification and sends a best-effort push. Never throws. */
export async function notifyUser(userId: string, input: NotificationInput): Promise<void> {
  try {
    await prisma.notification.create({
      data: { userId, type: input.type, title: input.title.slice(0, 150), body: input.body, data: input.data ?? undefined },
    });
    await pushToUsers([userId], input);
  } catch (err) {
    logger.warn({ err: (err as Error).message, userId }, 'notifyUser failed');
  }
}

export function notifyUserAsync(userId: string, input: NotificationInput): void {
  void notifyUser(userId, input);
}

/** Notifies all active admins holding the permission (and super admins). */
export async function notifyAdmins(permission: AdminPermission, input: NotificationInput): Promise<number> {
  try {
    const admins = await prisma.user.findMany({
      where: {
        role: 'ADMIN',
        status: 'ACTIVE',
        adminUser: { OR: [{ isSuperAdmin: true }, { permissions: { has: permission } }] },
      },
      select: { id: true },
    });
    if (admins.length === 0) return 0;
    await prisma.notification.createMany({
      data: admins.map((a) => ({ userId: a.id, type: input.type, title: input.title.slice(0, 150), body: input.body, data: input.data ?? undefined })),
    });
    await pushToUsers(admins.map((a) => a.id), input);
    return admins.length;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'notifyAdmins failed');
    return 0;
  }
}

export async function listForUser(userId: string, query: ListNotificationsQuery) {
  const where: Prisma.NotificationWhereInput = { userId, ...(query.unread ? { readAt: null } : {}) };
  const [rows, total, unreadCount] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(query) }),
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ]);
  return { data: rows.map(toDTO), meta: pageMeta(query, total, { unreadCount }) };
}

export async function markRead(userId: string, id: string) {
  const res = await prisma.notification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: new Date() } });
  if (res.count === 0) {
    const exists = await prisma.notification.findFirst({ where: { id, userId }, select: { id: true } });
    if (!exists) throw ApiError.notFound('Notification not found');
  }
}

export async function markAllRead(userId: string) {
  await prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
}

/** Admin broadcast. Returns the number of users notified. */
export async function broadcast(input: BroadcastBody): Promise<number> {
  const where: Prisma.UserWhereInput = { status: 'ACTIVE' };
  if (input.audience !== 'ALL') where.role = input.audience;
  if (input.userIds?.length) where.id = { in: input.userIds };

  let sent = 0;
  let cursor: string | undefined;
  const BATCH = 1000;
  for (;;) {
    const users = await prisma.user.findMany({
      where,
      select: { id: true },
      orderBy: { id: 'asc' },
      take: BATCH,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (users.length === 0) break;
    await prisma.notification.createMany({
      data: users.map((u) => ({ userId: u.id, type: 'SYSTEM' as const, title: input.title, body: input.body, data: { broadcast: true } })),
    });
    const ids = users.map((u) => u.id);
    pushToUsers(ids, { type: 'SYSTEM', title: input.title, body: input.body }).catch((err: Error) =>
      logger.warn({ err: err.message }, 'broadcast push batch failed'),
    );
    sent += users.length;
    cursor = users[users.length - 1]!.id;
    if (users.length < BATCH) break;
  }
  return sent;
}
