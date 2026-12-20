import type { Prisma } from '@prisma/client';
import { isUniqueViolation, prisma } from '../../lib/prisma';
import { deleteQuietly, storeImage } from '../../lib/storage';
import { userDTO, userInclude, walletDTO, walletTxnDTO, withdrawalDTO } from '../../services/dto';
import { ApiError } from '../../utils/ApiError';
import { toNum } from '../../utils/response';
import { writeAudit, type AuditContext } from '../audit/service';
import { notifyAdmins } from '../notifications/service';
import type { UpdateProfileBody } from './schema';

export async function getUser(userId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, include: userInclude });
  if (!u) throw ApiError.notFound('User not found');
  return userDTO(u);
}

export async function updateProfile(userId: string, body: UpdateProfileBody) {
  const { email, dateOfBirth, ...rest } = body;
  const profileData: Prisma.UserProfileUpdateInput = { ...rest };
  if (dateOfBirth !== undefined) profileData.dateOfBirth = dateOfBirth ? new Date(`${dateOfBirth}T00:00:00Z`) : null;
  try {
    const u = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(email !== undefined ? { email } : {}),
        profile: {
          upsert: {
            create: profileData as Prisma.UserProfileCreateWithoutUserInput,
            update: profileData,
          },
        },
      },
      include: userInclude,
    });
    return userDTO(u);
  } catch (err) {
    if (isUniqueViolation(err, 'email')) throw ApiError.conflict('This email is already in use');
    throw err;
  }
}

export async function uploadAvatar(userId: string, file: Express.Multer.File | undefined) {
  if (!file) throw ApiError.validation('file is required');
  const stored = await storeImage('avatars', file);
  try {
    await prisma.userProfile.upsert({
      where: { userId },
      create: { userId, avatarUrl: stored.url },
      update: { avatarUrl: stored.url },
    });
  } catch (err) {
    await deleteQuietly([stored.key]);
    throw err;
  }
  return { avatarUrl: stored.url };
}

export async function requestDeletion(userId: string, reason: string | undefined, actor: AuditContext) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletionRequestedAt: true, phone: true } });
  if (!user) throw ApiError.notFound('User not found');
  const deletionRequestedAt = user.deletionRequestedAt ?? new Date();
  if (!user.deletionRequestedAt) {
    await prisma.user.update({ where: { id: userId }, data: { deletionRequestedAt } });
    await writeAudit(actor, { action: 'USER_DELETION_REQUESTED', entityType: 'USER', entityId: userId, after: { reason: reason ?? null } });
    void notifyAdmins('USERS_MANAGE', {
      type: 'SYSTEM',
      title: 'Account deletion requested',
      body: `A user requested account deletion${reason ? `: ${reason.slice(0, 200)}` : '.'}`,
      data: { userId },
    });
  }
  return { deletionRequestedAt };
}

/** DPDP-style data export of everything we hold about the user. */
export async function exportData(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, include: userInclude });
  if (!user) throw ApiError.notFound('User not found');
  const [wallet, submissions, withdrawals, notifications, clicksCount, conversions, supportTickets] = await Promise.all([
    prisma.wallet.findUnique({ where: { userId }, include: { transactions: { orderBy: { createdAt: 'desc' } } } }),
    prisma.activitySubmission.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { evidenceFiles: { select: { id: true, url: true, mimeType: true, sizeBytes: true, createdAt: true } }, activity: { select: { type: true, title: true } }, campaign: { select: { id: true, title: true } } },
    }),
    prisma.withdrawal.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, include: { paymentTransactions: true } }),
    prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 1000 }),
    prisma.clickEvent.count({ where: { userId } }),
    prisma.conversion.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } }),
    prisma.supportTicket.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, select: { id: true, subject: true, message: true, status: true, reply: true, repliedAt: true, createdAt: true } }),
  ]);
  return {
    exportedAt: new Date().toISOString(),
    user: { ...userDTO(user), lastLoginAt: user.lastLoginAt, deletionRequestedAt: user.deletionRequestedAt },
    wallet: wallet ? { ...walletDTO(wallet), transactions: wallet.transactions.map(walletTxnDTO) } : null,
    submissions: submissions.map((s) => ({
      id: s.id,
      campaign: s.campaign,
      activity: s.activity,
      status: s.status,
      note: s.note,
      instagramUsername: s.instagramUsername,
      rewardPaise: toNum(s.rewardPaise),
      rejectionReason: s.rejectionReason,
      createdAt: s.createdAt,
      reviewedAt: s.reviewedAt,
      evidenceFiles: s.evidenceFiles,
    })),
    conversions: conversions.map((c) => ({ id: c.id, campaignId: c.campaignId, activityId: c.activityId, rewardPaise: toNum(c.rewardPaise), createdAt: c.createdAt })),
    withdrawals: withdrawals.map(withdrawalDTO),
    notifications: notifications.map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, readAt: n.readAt, createdAt: n.createdAt })),
    supportTickets,
    clicksCount,
  };
}
