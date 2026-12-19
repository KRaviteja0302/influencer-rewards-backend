import { prisma } from '../../lib/prisma';
import { getConfig } from '../../services/systemConfig';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins } from '../notifications/service';
import type { TicketBody } from './schema';

export async function createTicket(userId: string, body: TicketBody, actor: AuditContext) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true, email: true, role: true } });
  const entry = await writeAudit(actor, {
    action: 'SUPPORT_TICKET_CREATED',
    entityType: 'SUPPORT_TICKET',
    entityId: userId,
    after: { subject: body.subject, message: body.message, phone: user?.phone, email: user?.email, role: user?.role },
  });
  await notifyAdmins('USERS_MANAGE', {
    type: 'SYSTEM',
    title: `Support: ${body.subject}`.slice(0, 150),
    body: `${body.message.slice(0, 1000)}\n\nFrom: ${user?.phone ?? userId}${user?.email ? ` / ${user.email}` : ''}`,
    data: { ticketId: entry.id, userId },
  });
  return { id: entry.id };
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
