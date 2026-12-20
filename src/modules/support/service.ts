import type { Prisma } from '@prisma/client';
import { prisma, withTx } from '../../lib/prisma';
import { getConfig } from '../../services/systemConfig';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins, notifyUserAsync } from '../notifications/service';
import type { AdminTicketsQuery, TicketBody } from './schema';

const adminInclude = {
  user: { select: { id: true, phone: true, email: true, role: true, status: true, profile: { select: { fullName: true, avatarUrl: true } } } },
} satisfies Prisma.SupportTicketInclude;
type AdminRow = Prisma.SupportTicketGetPayload<{ include: typeof adminInclude }>;

function adminDTO(t: AdminRow) {
  return { id: t.id, subject: t.subject, message: t.message, status: t.status, reply: t.reply, repliedAt: t.repliedAt, createdAt: t.createdAt, user: t.user };
}

export async function createTicket(userId: string, body: TicketBody, actor: AuditContext) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true, email: true } });
  const ticket = await withTx(async (tx) => {
    const created = await tx.supportTicket.create({ data: { userId, subject: body.subject, message: body.message } });
    await writeAudit(actor, { action: 'SUPPORT_TICKET_CREATED', entityType: 'SUPPORT_TICKET', entityId: created.id, after: { subject: body.subject } }, tx);
    return created;
  });
  await notifyAdmins('USERS_MANAGE', {
    type: 'SYSTEM',
    title: `Support: ${body.subject}`.slice(0, 150),
    body: `${body.message.slice(0, 1000)}\n\nFrom: ${user?.phone ?? userId}${user?.email ? ` / ${user.email}` : ''}`,
    data: { ticketId: ticket.id, userId },
  });
  return { id: ticket.id };
}

export async function adminList(query: AdminTicketsQuery) {
  const contains = { contains: query.q, mode: 'insensitive' as const };
  const where: Prisma.SupportTicketWhereInput = {
    status: query.status,
    ...(query.q ? { OR: [{ subject: contains }, { message: contains }, { user: { phone: contains } }, { user: { email: contains } }, { user: { profile: { fullName: contains } } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.supportTicket.findMany({ where, include: adminInclude, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.supportTicket.count({ where }),
  ]);
  return { data: rows.map(adminDTO), meta: pageMeta(query, total) };
}

async function handle(id: string, action: string, data: Prisma.SupportTicketUncheckedUpdateInput, actor: AuditContext) {
  return withTx(async (tx) => {
    const before = await tx.supportTicket.findUnique({ where: { id }, select: { status: true } });
    if (!before) throw ApiError.notFound('Message not found');
    const row = await tx.supportTicket.update({ where: { id }, data: { ...data, status: 'DONE', handledById: actor.actorId ?? null }, include: adminInclude });
    await writeAudit(actor, { action, entityType: 'SUPPORT_TICKET', entityId: id, before, after: { status: 'DONE', ...(row.reply ? { reply: row.reply } : {}) } }, tx);
    return row;
  });
}

/** Sends the answer to the user's notifications in the app and closes the message. */
export async function reply(id: string, message: string, actor: AuditContext) {
  const row = await handle(id, 'SUPPORT_TICKET_REPLIED', { reply: message, repliedAt: new Date() }, actor);
  notifyUserAsync(row.userId, { type: 'SYSTEM', title: `Reply: ${row.subject}`.slice(0, 150), body: message, data: { ticketId: id } });
  return adminDTO(row);
}

/** Closes the message without an answer. */
export async function markDone(id: string, actor: AuditContext) {
  return adminDTO(await handle(id, 'SUPPORT_TICKET_DONE', {}, actor));
}

/** Public contact details for the app and the legal pages. The sample address is never shown. */
export async function contact() {
  const c = (await getConfig('support.contact')) as Record<string, string | undefined>;
  const email = c.email ?? '';
  return {
    businessName: c.businessName ?? '',
    address: c.address ?? '',
    email: /@example\.com$/i.test(email) ? '' : email,
    hours: c.hours ?? '',
    grievanceOfficer: c.grievanceOfficer ?? '',
  };
}

export async function faq() {
  const entries = await getConfig('support.faq');
  return Array.isArray(entries) ? entries.map((e) => ({ question: e.question, answer: e.answer })) : [];
}
