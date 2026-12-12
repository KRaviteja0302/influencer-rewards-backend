import { Prisma, type CampaignStatus } from '@prisma/client';
import { prisma, type Tx } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';

/**
 * Campaigns that use up a place in the package. PAUSED counts too, otherwise
 * pausing would be a way around the limit. A place is free again when the
 * campaign ends or is cancelled.
 */
export const OPEN_STATUSES: CampaignStatus[] = ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'PAUSED'];

/** Serialises one user's package and campaign changes. */
export async function lockUser(tx: Tx, userId: string) {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
}

export const liveCampaignsLabel = (max: number | null) =>
  max === null ? 'Unlimited live campaigns' : `${max} live ${max === 1 ? 'campaign' : 'campaigns'}`;

export interface CampaignUsage {
  packageName: string | null;
  /** Campaigns using a place now. */
  live: number;
  /** 0 without a running package, null = unlimited. */
  max: number | null;
  canCreate: boolean;
}

export function toUsage(active: { packageName: string; maxLiveCampaigns: number | null } | null, live: number): CampaignUsage {
  const max = active ? active.maxLiveCampaigns : 0;
  return { packageName: active?.packageName ?? null, live, max, canCreate: max === null || live < max };
}

export async function campaignUsage(userId: string, db: Tx | typeof prisma = prisma): Promise<CampaignUsage> {
  const now = new Date();
  const active = await db.packageRequest.findFirst({
    where: { userId, status: 'ACTIVE', endsAt: { gt: now } },
    orderBy: { startsAt: 'desc' },
    select: { packageName: true, maxLiveCampaigns: true },
  });
  const live = await db.campaign.count({ where: { influencer: { userId }, status: { in: OPEN_STATUSES }, endDate: { gt: now } } });
  return toUsage(active, live);
}

/** The details hold numbers only: app versions without this feature show `message` as it is. */
export function assertCanCreate(u: CampaignUsage) {
  if (u.canCreate) return;
  const details = { liveCampaigns: u.live, maxLiveCampaigns: u.max };
  if (u.packageName === null) throw ApiError.conflict('Choose a package first. You can create campaigns when your package is active.', details);
  throw ApiError.conflict(
    `Your ${u.packageName} package allows ${liveCampaignsLabel(u.max)}. Cancel one, wait until it ends, or choose a bigger package.`,
    details,
  );
}

/** Call inside the transaction that creates the campaign. */
export async function reserveCampaignPlace(tx: Tx, userId: string) {
  await lockUser(tx, userId);
  assertCanCreate(await campaignUsage(userId, tx));
}

/**
 * SQL condition on campaign `c` and its influencer `i`: the influencer has a running package
 * and the campaign is within its limit (oldest first, which matters after moving to a smaller package).
 */
export const coveredByPackage = Prisma.sql`EXISTS (
  SELECT 1 FROM package_requests pr
  WHERE pr.user_id = i.user_id AND pr.status = 'ACTIVE'::"PackageRequestStatus" AND pr.ends_at > (now() AT TIME ZONE 'UTC')
    AND (pr.max_live_campaigns IS NULL OR pr.max_live_campaigns > (
      SELECT count(*) FROM campaigns o
      WHERE o.influencer_id = c.influencer_id
        AND o.status IN (${Prisma.join(OPEN_STATUSES.map((s) => Prisma.sql`${s}::"CampaignStatus"`))})
        AND o.end_date > (now() AT TIME ZONE 'UTC')
        AND (o.created_at, o.id) < (c.created_at, c.id)
    ))
)`;

/** True when a running campaign is not shown to users because of the influencer's package. */
export async function isHiddenByPackage(c: { id: string; status: CampaignStatus }): Promise<boolean> {
  if (!OPEN_STATUSES.includes(c.status)) return false;
  const rows = await prisma.$queryRaw<{ covered: boolean }[]>`
    SELECT ${coveredByPackage} AS covered FROM campaigns c JOIN influencers i ON i.id = c.influencer_id WHERE c.id = ${c.id}::uuid`;
  return rows[0]?.covered === false;
}
