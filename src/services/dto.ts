import type { Prisma } from '@prisma/client';
import { env } from '../config/env';
import { remainingBudget } from '../lib/money';
import { platformName, platformOf } from '../modules/campaigns/platform';
import { maskAccountNumber, maskPhone, toNum } from '../utils/response';

// ───────────────────────────── Users ─────────────────────────────

export const userInclude = {
  profile: true,
  influencer: { include: { socialAccounts: { orderBy: { createdAt: 'asc' } } } },
  adminUser: true,
} satisfies Prisma.UserInclude;

export type UserWithRelations = Prisma.UserGetPayload<{ include: typeof userInclude }>;

export function profileDTO(p: UserWithRelations['profile']) {
  if (!p) return null;
  return {
    fullName: p.fullName,
    avatarUrl: p.avatarUrl,
    dateOfBirth: p.dateOfBirth ? p.dateOfBirth.toISOString().slice(0, 10) : null,
    gender: p.gender,
    city: p.city,
    state: p.state,
    instagramHandle: p.instagramHandle,
    upiId: p.upiId,
  };
}

export type SocialAccountRow = Prisma.InfluencerSocialAccountGetPayload<object>;

export function socialAccountDTO(s: SocialAccountRow) {
  return {
    id: s.id,
    platform: s.platform as 'INSTAGRAM',
    handle: s.handle,
    profileUrl: s.profileUrl,
    followersCount: s.followersCount,
    isPrimary: s.isPrimary,
  };
}

export type InfluencerWithSocial = Prisma.InfluencerGetPayload<{ include: { socialAccounts: true } }>;

export function influencerDTO(i: InfluencerWithSocial) {
  return {
    id: i.id,
    userId: i.userId,
    displayName: i.displayName,
    bio: i.bio,
    category: i.category,
    verificationStatus: i.verificationStatus,
    rejectionReason: i.rejectionReason,
    verifiedAt: i.verifiedAt,
    socialAccounts: i.socialAccounts.map(socialAccountDTO),
    createdAt: i.createdAt,
  };
}

export function userDTO(u: UserWithRelations) {
  return {
    id: u.id,
    phone: u.phone,
    email: u.email,
    role: u.role,
    status: u.status,
    hasPassword: !!u.passwordHash, // whether web (email + password) login is set up
    hasPin: !!u.pinHash, // whether app login with a PIN is set up
    createdAt: u.createdAt,
    profile: profileDTO(u.profile),
    influencer: u.influencer ? influencerDTO(u.influencer) : null,
    admin: u.adminUser
      ? { fullName: u.adminUser.fullName, isSuperAdmin: u.adminUser.isSuperAdmin, permissions: u.adminUser.permissions }
      : null,
  };
}

// ───────────────────────────── Campaigns ─────────────────────────────

export const campaignInclude = {
  influencer: { select: { id: true, displayName: true, socialAccounts: { orderBy: { createdAt: 'asc' } } } },
  budget: true,
  slots: true,
  activities: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.CampaignInclude;

export const campaignIncludeWithLinks = {
  ...campaignInclude,
  links: { orderBy: { createdAt: 'desc' } },
} satisfies Prisma.CampaignInclude;

export type CampaignWithRelations = Prisma.CampaignGetPayload<{ include: typeof campaignInclude }>;
type CampaignMaybeLinks = CampaignWithRelations & { links?: Prisma.CampaignLinkGetPayload<object>[] };

export function linkUrl(code: string): string {
  return `${env.PUBLIC_LINK_BASE.replace(/\/$/, '')}/campaign/${code}`;
}

export function campaignLinkDTO(l: Prisma.CampaignLinkGetPayload<object>) {
  return { id: l.id, code: l.code, label: l.label, isActive: l.isActive, url: linkUrl(l.code), createdAt: l.createdAt };
}

export function activityDTO(a: Prisma.CampaignActivityGetPayload<object>) {
  return {
    id: a.id,
    type: a.type,
    title: a.title,
    instructions: a.instructions,
    rewardPaise: toNum(a.rewardPaise),
    requiresEvidence: a.requiresEvidence,
    maxPerUser: a.maxPerUser,
    isActive: a.isActive,
  };
}

export function budgetDTO(b: CampaignWithRelations['budget']) {
  const s = b ?? { totalPaise: 0n, reservedPaise: 0n, spentPaise: 0n };
  return {
    totalPaise: toNum(s.totalPaise),
    reservedPaise: toNum(s.reservedPaise),
    spentPaise: toNum(s.spentPaise),
    remainingPaise: toNum(remainingBudget(s)),
  };
}

export function campaignDTO(c: CampaignMaybeLinks, opts: { includeLinks?: boolean; publicView?: boolean } = {}) {
  const dto: Record<string, unknown> = {
    id: c.id,
    influencerId: c.influencerId,
    title: c.title,
    description: c.description,
    instructions: c.instructions,
    imageUrl: c.imageUrl,
    reelUrl: c.reelUrl,
    platform: platformOf(c.reelUrl),
    platformName: platformName(platformOf(c.reelUrl)),
    target: c.targetTask && c.targetCount ? { task: c.targetTask, count: c.targetCount } : null,
    slots: c.slots
      ? {
          totalSlots: c.slots.totalSlots,
          completedSlots: c.slots.completedSlots,
          reservedSlots: c.slots.reservedSlots,
          availableSlots: c.slots.totalSlots - c.slots.completedSlots - c.slots.reservedSlots,
          batchSize: c.slots.batchSize,
        }
      : null,
    status: c.status,
    rejectionReason: opts.publicView ? null : c.rejectionReason,
    startDate: c.startDate,
    endDate: c.endDate,
    createdAt: c.createdAt,
    influencer: {
      id: c.influencer.id,
      displayName: c.influencer.displayName,
      socialAccounts: c.influencer.socialAccounts.map(socialAccountDTO),
    },
    budget: budgetDTO(c.budget),
    activities: c.activities.filter((a) => !opts.publicView || a.isActive).map(activityDTO),
  };
  if (opts.includeLinks && c.links) dto.links = c.links.map(campaignLinkDTO);
  // Price taken from the influencer's wallet: only the owner and admins see it.
  if (opts.includeLinks) {
    dto.feePaise = toNum(c.feePaise);
    dto.platformFeePaise = toNum(c.platformFeePaise);
    // Given back for likes (or people) that did not come.
    dto.refundedPaise = toNum(c.refundedPaise);
  }
  if (c.links) {
    // Oldest active link = the campaign's main tracking code. Users' apps call
    // POST /links/:code/click with it so their reel opens are tracked.
    const main = [...c.links].filter((l) => l.isActive).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    dto.trackingCode = main?.code ?? null;
  }
  return dto;
}

// ───────────────────────────── Submissions ─────────────────────────────

export const submissionInclude = {
  evidenceFiles: { orderBy: { createdAt: 'asc' } },
  activity: { select: { id: true, type: true, title: true } },
  campaign: { select: { id: true, title: true, imageUrl: true, reelUrl: true } },
} satisfies Prisma.ActivitySubmissionInclude;

export type SubmissionWithRelations = Prisma.ActivitySubmissionGetPayload<{ include: typeof submissionInclude }>;

export function submissionDTO(s: SubmissionWithRelations) {
  return {
    id: s.id,
    campaignId: s.campaignId,
    activityId: s.activityId,
    userId: s.userId,
    status: s.status,
    note: s.note,
    instagramUsername: s.instagramUsername,
    rewardPaise: toNum(s.rewardPaise),
    rejectionReason: s.rejectionReason,
    reviewedAt: s.reviewedAt,
    createdAt: s.createdAt,
    evidenceFiles: s.evidenceFiles.map((e) => ({ id: e.id, url: e.url, mimeType: e.mimeType, sizeBytes: e.sizeBytes })),
    activity: { id: s.activity.id, type: s.activity.type, title: s.activity.title },
    campaign: { id: s.campaign.id, title: s.campaign.title, imageUrl: s.campaign.imageUrl, platform: platformOf(s.campaign.reelUrl), platformName: platformName(platformOf(s.campaign.reelUrl)) },
  };
}

// ───────────────────────────── Money ─────────────────────────────

export function walletDTO(w: Prisma.WalletGetPayload<object>) {
  return {
    id: w.id,
    availablePaise: toNum(w.availablePaise),
    pendingPaise: toNum(w.pendingPaise),
    lockedPaise: toNum(w.lockedPaise),
    lifetimeEarnedPaise: toNum(w.lifetimeEarnedPaise),
    currency: 'INR' as const,
  };
}

export function walletTxnDTO(t: Prisma.WalletTransactionGetPayload<object>) {
  return {
    id: t.id,
    type: t.type,
    source: t.source,
    status: t.status,
    amountPaise: toNum(t.amountPaise),
    balanceAfterPaise: toNum(t.balanceAfterPaise),
    description: t.description,
    referenceType: t.referenceType,
    referenceId: t.referenceId,
    createdAt: t.createdAt,
  };
}

export type WithdrawalWithPayments = Prisma.WithdrawalGetPayload<{ include: { paymentTransactions: true } }>;

export function withdrawalDTO(w: WithdrawalWithPayments) {
  const latest = [...w.paymentTransactions].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  return {
    id: w.id,
    amountPaise: toNum(w.amountPaise),
    method: w.method,
    upiId: w.upiId,
    accountHolder: w.accountHolder,
    accountNumberMasked: maskAccountNumber(w.accountNumber),
    ifsc: w.ifsc,
    status: w.status,
    rejectionReason: w.rejectionReason,
    createdAt: w.createdAt,
    reviewedAt: w.reviewedAt,
    ...(latest ? { payment: { providerRef: latest.providerRef, status: latest.status } } : {}),
  };
}

export function maskedUserSummary(u: { id: string; phone: string; profile?: { fullName: string | null } | null }) {
  return { id: u.id, phone: maskPhone(u.phone), fullName: u.profile?.fullName ?? null };
}
