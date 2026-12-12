import type { Banner, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';
import { writeAudit, type AuditContext } from '../audit/service';
import type { BannerBody } from './schema';

export function bannerDTO(b: Banner) {
  return {
    id: b.id,
    platform: b.platform,
    title: b.title,
    subtitle: b.subtitle,
    imageUrl: b.imageUrl,
    linkUrl: b.linkUrl,
    sortOrder: b.sortOrder,
    isActive: b.isActive,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

const ORDER: Prisma.BannerOrderByWithRelationInput[] = [{ sortOrder: 'asc' }, { createdAt: 'asc' }];

export async function list(opts: { onlyActive: boolean }) {
  const rows = await prisma.banner.findMany({ where: opts.onlyActive ? { isActive: true } : {}, orderBy: ORDER });
  return rows.map(bannerDTO);
}

function toData(body: BannerBody) {
  return { ...body, subtitle: body.subtitle || null, imageUrl: body.imageUrl ?? null, linkUrl: body.linkUrl ?? null };
}

export async function create(body: BannerBody, actor: AuditContext) {
  const after = bannerDTO(await prisma.banner.create({ data: toData(body) }));
  await writeAudit(actor, { action: 'BANNER_CREATED', entityType: 'BANNER', entityId: after.id, before: null, after });
  return after;
}

export async function update(id: string, body: BannerBody, actor: AuditContext) {
  const before = await prisma.banner.findUnique({ where: { id } });
  if (!before) throw ApiError.notFound('Banner not found');
  const after = bannerDTO(await prisma.banner.update({ where: { id }, data: toData(body) }));
  await writeAudit(actor, { action: 'BANNER_UPDATED', entityType: 'BANNER', entityId: id, before: bannerDTO(before), after });
  return after;
}

export async function remove(id: string, actor: AuditContext) {
  const before = await prisma.banner.findUnique({ where: { id } });
  if (!before) throw ApiError.notFound('Banner not found');
  await prisma.banner.delete({ where: { id } });
  await writeAudit(actor, { action: 'BANNER_DELETED', entityType: 'BANNER', entityId: id, before: bannerDTO(before), after: null });
  return { deleted: true };
}
