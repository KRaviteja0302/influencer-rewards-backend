import crypto from 'node:crypto';
import type { CampaignStatus } from '@prisma/client';
import { generateLinkCode } from '../../lib/linkCode';
import { isUniqueViolation, prisma, type Tx } from '../../lib/prisma';
import { campaignDTO, campaignInclude, campaignLinkDTO } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { writeAudit, type AuditContext } from '../audit/service';
import { getOwnedCampaign } from '../campaigns/service';
import { syncOne } from '../campaigns/status';
import { checkClickVelocity } from '../fraud/service';
import { isHiddenByPackage } from '../packages/limits';

export { generateLinkCode };

/** Contract: sha256(userId) if authenticated else sha256(ip + userAgent). */
export function computeFingerprint(input: { userId?: string | null; ip?: string | null; userAgent?: string | null }): string {
  const material = input.userId ? input.userId : `${input.ip ?? ''}${input.userAgent ?? ''}`;
  return crypto.createHash('sha256').update(material).digest('hex');
}

export function detectDeviceType(ua: string | null | undefined): 'mobile' | 'tablet' | 'desktop' | 'bot' | 'unknown' {
  if (!ua) return 'unknown';
  const s = ua.toLowerCase();
  if (/bot|crawler|spider|crawling|facebookexternalhit|preview|curl|wget|python-requests|headless/.test(s)) return 'bot';
  if (/ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/.test(s)) return 'tablet';
  if (/mobi|iphone|ipod|android|blackberry|opera mini|iemobile|wpdesktop/.test(s)) return 'mobile';
  if (/windows|macintosh|linux|x11|cros/.test(s)) return 'desktop';
  return 'unknown';
}

export function detectPlatform(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const s = ua.toLowerCase();
  if (s.includes('instagram')) return 'instagram';
  if (s.includes('fban') || s.includes('fbav')) return 'facebook';
  if (/android/.test(s)) return 'android';
  if (/iphone|ipad|ipod/.test(s)) return 'ios';
  if (/windows/.test(s)) return 'windows';
  if (/macintosh/.test(s)) return 'macos';
  if (/linux/.test(s)) return 'linux';
  return null;
}

/** Clicks are recorded for campaigns in these statuses (analytics only; never rewards). */
const TRACKABLE: CampaignStatus[] = ['APPROVED', 'ACTIVE', 'PAUSED', 'COMPLETED'];

// ───────────────────────────── Links ─────────────────────────────

export async function createLink(userId: string, campaignId: string, label: string | undefined, actor: AuditContext) {
  const { campaign } = await getOwnedCampaign(userId, campaignId);
  if (campaign.status === 'CANCELLED' || campaign.status === 'REJECTED') {
    throw ApiError.conflict(`Cannot create links for a ${campaign.status} campaign`);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const link = await prisma.campaignLink.create({ data: { campaignId, code: generateLinkCode(), label } });
      await writeAudit(actor, { action: 'CAMPAIGN_LINK_CREATED', entityType: 'CAMPAIGN_LINK', entityId: link.id, after: { campaignId, code: link.code } });
      return campaignLinkDTO(link);
    } catch (err) {
      if (!isUniqueViolation(err, 'code')) throw err;
    }
  }
  throw ApiError.internal('Could not allocate a unique link code');
}

export async function listLinks(userId: string, campaignId: string) {
  await getOwnedCampaign(userId, campaignId);
  const links = await prisma.campaignLink.findMany({ where: { campaignId }, orderBy: { createdAt: 'desc' } });
  return links.map(campaignLinkDTO);
}

async function loadActiveLink(code: string) {
  const link = await prisma.campaignLink.findUnique({ where: { code }, include: { campaign: { include: campaignInclude } } });
  if (!link || !link.isActive) throw ApiError.notFound('Link not found');
  link.campaign.status = await syncOne(link.campaign);
  if (!TRACKABLE.includes(link.campaign.status) || (await isHiddenByPackage(link.campaign))) throw ApiError.notFound('Link not found');
  return link;
}

export async function resolveLink(code: string) {
  const link = await loadActiveLink(code);
  return { campaign: campaignDTO(link.campaign, { publicView: true }), link: campaignLinkDTO(link) };
}

// ───────────────────────────── Clicks ─────────────────────────────

export interface ClickInput {
  campaignId: string;
  influencerId: string;
  linkId: string;
  userId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  deviceType?: string | null;
  platform?: string | null;
  referrer?: string | null;
}

/**
 * Records a click inside a transaction. A per-(campaign, fingerprint) advisory lock serialises
 * concurrent first clicks so exactly one of them is marked unique.
 */
export async function recordClickInTx(tx: Tx, input: ClickInput) {
  const fingerprint = computeFingerprint(input);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${input.campaignId}:${fingerprint}`}))`;
  const previous = await tx.clickEvent.findFirst({
    where: { campaignId: input.campaignId, fingerprint },
    select: { id: true },
  });
  const isUnique = !previous;
  const click = await tx.clickEvent.create({
    data: {
      campaignId: input.campaignId,
      influencerId: input.influencerId,
      linkId: input.linkId,
      userId: input.userId ?? null,
      isUnique,
      fingerprint,
      ip: input.ip?.slice(0, 64) ?? null,
      userAgent: input.userAgent?.slice(0, 1000) ?? null,
      deviceType: (input.deviceType ?? detectDeviceType(input.userAgent)).slice(0, 30),
      platform: (input.platform ?? detectPlatform(input.userAgent))?.slice(0, 30) ?? null,
      referrer: input.referrer?.slice(0, 1000) ?? null,
    },
    select: { id: true },
  });
  return { clickId: click.id, isUnique, fingerprint };
}

export async function recordClick(
  code: string,
  meta: { userId?: string | null; ip?: string | null; userAgent?: string | null; referrer?: string | null; deviceType?: string; platform?: string },
) {
  const link = await loadActiveLink(code);
  const result = await prisma.$transaction((tx) =>
    recordClickInTx(tx, {
      campaignId: link.campaignId,
      influencerId: link.campaign.influencerId,
      linkId: link.id,
      userId: meta.userId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      deviceType: meta.deviceType,
      platform: meta.platform,
      referrer: meta.referrer,
    }),
  );
  void checkClickVelocity({ fingerprint: result.fingerprint, ip: meta.ip, userId: meta.userId, clickId: result.clickId, campaignId: link.campaignId });
  return { clickId: result.clickId, isUnique: result.isUnique, redirectUrl: link.campaign.reelUrl };
}
