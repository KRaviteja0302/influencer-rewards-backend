import type { Prisma } from '@prisma/client';
import { prisma, withTx } from '../../lib/prisma';
import { storeImage } from '../../lib/storage';
import { getConfig } from '../../services/systemConfig';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins } from '../notifications/service';
import { contact } from '../support/service';
import type { AdminEnquiriesQuery, EnquiryBody } from './schema';

/** Everything the public website shows that the admin can change. */
export async function publicContent() {
  const [details, content] = await Promise.all([contact(), getConfig('website.content')]);
  return { ...details, ...content };
}

/** Saves a Contact form message and tells the admins. Bots that fill the hidden field are dropped quietly. */
export async function createEnquiry(body: EnquiryBody, actor: AuditContext) {
  if (body.website) return { received: true };
  const row = await withTx(async (tx) => {
    const created = await tx.websiteEnquiry.create({
      data: {
        name: body.name,
        email: body.email,
        phone: body.phone.replace(/[\s-]/g, ''),
        company: body.company || null,
        service: body.service,
        message: body.message,
      },
    });
    await writeAudit(actor, { action: 'WEBSITE_ENQUIRY_CREATED', entityType: 'WEBSITE_ENQUIRY', entityId: created.id, after: { service: body.service } }, tx);
    return created;
  });
  await notifyAdmins('USERS_MANAGE', {
    type: 'SYSTEM',
    title: `Website enquiry: ${body.name}`.slice(0, 150),
    body: `${body.service}\n${body.message.slice(0, 800)}\n\n${row.phone} / ${body.email}`,
    data: { enquiryId: row.id },
  });
  return { received: true };
}

export async function adminList(query: AdminEnquiriesQuery) {
  const contains = { contains: query.q, mode: 'insensitive' as const };
  const where: Prisma.WebsiteEnquiryWhereInput = {
    status: query.status,
    ...(query.q
      ? { OR: [{ name: contains }, { email: contains }, { phone: contains }, { company: contains }, { message: contains }] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.websiteEnquiry.findMany({ where, orderBy: { createdAt: query.order }, ...skipTake(query) }),
    prisma.websiteEnquiry.count({ where }),
  ]);
  return { data: rows, meta: pageMeta(query, total) };
}

export async function markDone(id: string, actor: AuditContext) {
  return withTx(async (tx) => {
    const before = await tx.websiteEnquiry.findUnique({ where: { id }, select: { status: true } });
    if (!before) throw ApiError.notFound('Enquiry not found');
    const row = await tx.websiteEnquiry.update({ where: { id }, data: { status: 'DONE', handledById: actor.actorId ?? null, handledAt: new Date() } });
    await writeAudit(actor, { action: 'WEBSITE_ENQUIRY_DONE', entityType: 'WEBSITE_ENQUIRY', entityId: id, before, after: { status: 'DONE' } }, tx);
    return row;
  });
}

/** A picture for the website (hero, about). The link is then saved in website.content. */
export async function uploadImage(file: Express.Multer.File | undefined) {
  if (!file) throw ApiError.validation('file is required');
  const stored = await storeImage('website', file);
  return { url: stored.url };
}
