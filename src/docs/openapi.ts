import type { ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { env } from '../config/env';
import * as act from '../modules/activities/schema';
import * as adm from '../modules/admin/schema';
import * as ana from '../modules/analytics/schema';
import * as aud from '../modules/audit/schema';
import * as auth from '../modules/auth/schema';
import * as ban from '../modules/banners/schema';
import { CAMPAIGN_PLATFORMS } from '../modules/campaigns/platform';
import * as camp from '../modules/campaigns/schema';
import * as fraud from '../modules/fraud/schema';
import * as inf from '../modules/influencers/schema';
import * as notif from '../modules/notifications/schema';
import * as pay from '../modules/payments/schema';
import * as rew from '../modules/rewards/schema';
import * as sup from '../modules/support/schema';
import * as top from '../modules/topups/schema';
import * as trk from '../modules/tracking/schema';
import * as txn from '../modules/transactions/schema';
import * as usr from '../modules/users/schema';
import * as wal from '../modules/wallet/schema';
import * as wd from '../modules/withdrawals/schema';
import * as fil from '../modules/files/schema';
import * as web from '../modules/website/schema';

type JsonSchema = Record<string, unknown>;
type Access = 'public' | 'optional' | 'auth' | 'USER' | 'INFLUENCER' | 'INFLUENCER_OR_ADMIN' | 'ADMIN';

interface Endpoint {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  tag: string;
  summary: string;
  access: Access;
  permission?: string;
  body?: ZodTypeAny;
  multipart?: JsonSchema;
  query?: ZodTypeAny;
  idempotent?: boolean;
  response?: JsonSchema;
  paginated?: boolean;
  status?: number;
  serverRoot?: boolean;
}

const ref = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` });
const arr = (s: JsonSchema): JsonSchema => ({ type: 'array', items: s });
const obj = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema => ({ type: 'object', properties, ...(required ? { required } : {}) });
const int: JsonSchema = { type: 'integer' };
const str: JsonSchema = { type: 'string' };
const nstr: JsonSchema = { type: 'string', nullable: true };
const dt: JsonSchema = { type: 'string', format: 'date-time' };
const ndt: JsonSchema = { type: 'string', format: 'date-time', nullable: true };
const uuid: JsonSchema = { type: 'string', format: 'uuid' };
const bool: JsonSchema = { type: 'boolean' };
const empty: JsonSchema = { type: 'object', properties: {} };

// Loosely typed wrapper: the library's generics explode TS instantiation depth on large schemas.
const convert = zodToJsonSchema as unknown as (schema: unknown, opts: Record<string, unknown>) => JsonSchema;

function toSchema(s: ZodTypeAny): JsonSchema {
  const out = convert(s, { target: 'openApi3', $refStrategy: 'none' });
  delete out.$schema;
  return out;
}

function queryParams(s: ZodTypeAny): JsonSchema[] {
  const json = toSchema(s);
  const props = (json.properties ?? (json.allOf as JsonSchema[] | undefined)?.[0]?.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((json.required as string[] | undefined) ?? []);
  return Object.entries(props).map(([name, schema]) => ({ name, in: 'query', required: required.has(name) && schema.default === undefined, schema }));
}

function pathParams(path: string): JsonSchema[] {
  return [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({
    name: m[1],
    in: 'path',
    required: true,
    schema: m[1] === 'code' ? { type: 'string', pattern: '^[A-Za-z0-9]{4,16}$' } : m[1] === 'activityType' ? { type: 'string', enum: [...rew.ACTIVITY_TYPES] } : m[1] === 'key' ? str : uuid,
  }));
}

const schemas: Record<string, JsonSchema> = {
  Error: obj(
    {
      success: { type: 'boolean', enum: [false] },
      error: obj(
        {
          code: { type: 'string', enum: ['VALIDATION_ERROR', 'UNAUTHORIZED', 'TOKEN_EXPIRED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'RATE_LIMITED', 'BAD_REQUEST', 'INTERNAL_ERROR'] },
          message: str,
          details: {},
        },
        ['code', 'message'],
      ),
    },
    ['success', 'error'],
  ),
  PageMeta: obj({ page: int, limit: int, total: int, totalPages: int }),
  UserProfile: obj({ fullName: nstr, avatarUrl: nstr, dateOfBirth: { type: 'string', format: 'date', nullable: true }, gender: nstr, city: nstr, state: nstr, instagramHandle: nstr, upiId: nstr }),
  SocialAccount: obj({ id: uuid, platform: { type: 'string', enum: ['INSTAGRAM'] }, handle: str, profileUrl: str, followersCount: { type: 'integer', nullable: true }, isPrimary: bool }),
  Influencer: obj({
    id: uuid, userId: uuid, displayName: str, bio: nstr, category: nstr,
    verificationStatus: { type: 'string', enum: ['PENDING', 'VERIFIED', 'REJECTED'] },
    rejectionReason: nstr, verifiedAt: ndt, socialAccounts: arr(ref('SocialAccount')), createdAt: dt,
  }),
  User: obj({
    id: uuid, phone: str, email: nstr, role: { type: 'string', enum: ['USER', 'INFLUENCER', 'ADMIN'] },
    status: { type: 'string', enum: ['ACTIVE', 'SUSPENDED', 'DELETED'] }, hasPassword: bool, hasPin: bool, createdAt: dt,
    profile: { ...ref('UserProfile'), nullable: true }, influencer: { ...ref('Influencer'), nullable: true },
    admin: { type: 'object', nullable: true, properties: { fullName: str, isSuperAdmin: bool, permissions: arr({ type: 'string', enum: [...adm.ADMIN_PERMISSIONS] }) } },
  }),
  Activity: obj({ id: uuid, type: { type: 'string', enum: [...rew.ACTIVITY_TYPES] }, title: str, instructions: nstr, rewardPaise: int, requiresEvidence: bool, maxPerUser: int, isActive: bool }),
  CampaignLink: obj({ id: uuid, code: str, label: nstr, isActive: bool, url: { type: 'string', description: `${env.PUBLIC_LINK_BASE}/campaign/{code}` }, createdAt: dt }),
  Budget: obj({ totalPaise: int, reservedPaise: int, spentPaise: int, remainingPaise: int }),
  CampaignStats: obj({
    totalClicks: int, uniqueClicks: int, repeatClicks: int, verifiedConversions: int, pendingActivities: int, rejectedActivities: int,
    budgetTotalPaise: int, budgetSpentPaise: int, budgetReservedPaise: int, budgetRemainingPaise: int, utilizationPct: { type: 'number' },
  }),
  CampaignSlots: obj({ totalSlots: int, completedSlots: int, reservedSlots: int, availableSlots: int, batchSize: int }),
  Reservation: obj({
    status: { type: 'string', nullable: true, enum: ['WAITING', 'RESERVED', 'COMPLETED', 'EXPIRED', 'FAILED', 'CANCELLED'] },
    slotNo: { type: 'integer', nullable: true }, batchNo: { type: 'integer', nullable: true }, inReview: bool, expiresAt: ndt,
    secondsLeft: { type: 'integer', nullable: true }, position: { type: 'integer', nullable: true, description: 'Place in the waiting list' },
    slots: obj({ totalSlots: int, completedSlots: int, reservedSlots: int, availableSlots: int }),
  }),
  CampaignBatches: obj({
    totalSlots: int, completedSlots: int, reservedSlots: int, availableSlots: int, waiting: int, batchSize: int,
    batches: arr(obj({ batchNo: int, total: int, completed: int, reserved: int, available: int })), batchNo: int,
    people: arr(obj({ id: uuid, slotNo: int, status: str, inReview: bool, reservedAt: ndt, expiresAt: ndt, completedAt: ndt, user: obj({ id: uuid, fullName: nstr, phone: str }) })),
  }),
  Campaign: obj({
    id: uuid, influencerId: uuid, title: str, description: str, instructions: nstr, imageUrl: nstr, reelUrl: str,
    platform: { type: 'string', description: `Recognised from reelUrl: ${CAMPAIGN_PLATFORMS.join(', ')}, the key of an app the admin added, or OTHER. GOOGLE_REVIEW campaigns never carry a reward` },
    platformName: str,
    target: { type: 'object', nullable: true, properties: { task: str, count: int }, description: 'Count-based campaign (e.g. 100 Instagram likes); null = price per link' },
    slots: { ...ref('CampaignSlots'), nullable: true, description: 'Count-based campaigns only' },
    status: { type: 'string', enum: [...camp.CAMPAIGN_STATUSES] }, rejectionReason: nstr, startDate: dt, endDate: dt, createdAt: dt,
    influencer: obj({ id: uuid, displayName: str, socialAccounts: arr(ref('SocialAccount')) }),
    budget: ref('Budget'), activities: arr(ref('Activity')), links: arr(ref('CampaignLink')),
    stats: ref('CampaignStats'), feePaise: { type: 'integer', description: 'owner / admin only: price + platform fee taken from the influencer wallet (0 after a refund)' },
    platformFeePaise: { type: 'integer', description: 'owner / admin only: platform fee inside feePaise' },
    refundedPaise: { type: 'integer', description: 'owner / admin only: given back for likes (or people) that did not come' },
    myProgress: arr(obj({ activityId: uuid, submissionStatus: { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED'] }, count: int })),
    people: { type: 'object', properties: { joined: int, left: { type: 'integer', nullable: true } }, description: 'List for users only: how many users joined and how many more can (null = no limit)' },
  }),
  EvidenceFile: obj({ id: uuid, url: str, mimeType: str, sizeBytes: int }),
  Submission: obj({
    id: uuid, campaignId: uuid, activityId: uuid, userId: uuid, status: { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED'] },
    note: nstr, instagramUsername: nstr, rewardPaise: int, rejectionReason: nstr, reviewedAt: ndt, createdAt: dt,
    evidenceFiles: arr(ref('EvidenceFile')), activity: obj({ id: uuid, type: str, title: str }), campaign: obj({ id: uuid, title: str, imageUrl: nstr, platform: str, platformName: str }),
    duplicateEvidence: { type: 'boolean', description: 'admin views only' },
    user: { type: 'object', description: 'admin / influencer-owner views (phone masked for influencers)' },
    logs: arr(obj({ id: uuid, actorId: { ...uuid, nullable: true }, fromStatus: nstr, toStatus: str, note: nstr, createdAt: dt })),
  }),
  Wallet: obj({ id: uuid, availablePaise: int, pendingPaise: int, lockedPaise: int, lifetimeEarnedPaise: int, currency: { type: 'string', enum: ['INR'] } }),
  WalletTxn: obj({
    id: uuid, type: { type: 'string', enum: ['CREDIT', 'DEBIT'] },
    source: { type: 'string', enum: ['REWARD', 'WITHDRAWAL', 'WITHDRAWAL_REVERSAL', 'ADJUSTMENT', 'CAMPAIGN_FUNDING', 'CAMPAIGN_REFUND', 'TOPUP'] },
    status: { type: 'string', enum: ['PENDING', 'COMPLETED', 'REVERSED'] }, amountPaise: int, balanceAfterPaise: int,
    description: nstr, referenceType: nstr, referenceId: { ...uuid, nullable: true }, createdAt: dt,
  }),
  Withdrawal: obj({
    id: uuid, amountPaise: int, method: { type: 'string', enum: ['UPI', 'BANK_TRANSFER'] }, upiId: nstr, accountHolder: nstr, accountNumberMasked: nstr, ifsc: nstr,
    status: { type: 'string', enum: [...wd.WITHDRAWAL_STATUSES] }, rejectionReason: nstr, createdAt: dt, reviewedAt: ndt,
    payment: obj({ providerRef: nstr, status: { type: 'string', enum: ['INITIATED', 'SUCCESS', 'FAILED'] } }),
  }),
  PaymentTransaction: obj({ id: uuid, withdrawalId: uuid, amountPaise: int, provider: str, providerRef: nstr, status: str, failureReason: nstr, createdAt: dt, updatedAt: dt, withdrawal: { type: 'object' } }),
  Notification: obj({ id: uuid, type: { type: 'string', enum: ['SYSTEM', 'CAMPAIGN', 'REWARD', 'WALLET', 'VERIFICATION', 'WITHDRAWAL'] }, title: str, body: str, data: { type: 'object', nullable: true }, readAt: ndt, createdAt: dt }),
  FraudFlag: obj({ id: uuid, userId: { ...uuid, nullable: true }, entityType: str, entityId: nstr, reason: str, details: { type: 'object' }, severity: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] }, status: { type: 'string', enum: ['OPEN', 'REVIEWED', 'DISMISSED', 'ACTION_TAKEN'] }, reviewedById: nstr, reviewedAt: ndt, createdAt: dt }),
  RewardRule: obj({ id: uuid, activityType: { type: 'string', enum: [...rew.ACTIVITY_TYPES] }, defaultRewardPaise: int, minRewardPaise: int, maxRewardPaise: int, requiresEvidence: bool, isEnabled: bool }),
  WebsiteEnquiry: obj({ id: uuid, name: str, email: str, phone: str, company: nstr, service: str, message: str, status: { type: 'string', enum: [...web.ENQUIRY_STATUSES] }, handledAt: ndt, createdAt: dt }),
  PinRequest: obj({ id: uuid, status: { type: 'string', enum: [...auth.PIN_REQUEST_STATUSES] }, createdAt: dt, handledAt: ndt, user: { type: 'object' } }),
  SupportTicket: obj({ id: uuid, subject: str, message: str, status: { type: 'string', enum: [...sup.TICKET_STATUSES] }, reply: nstr, repliedAt: ndt, createdAt: dt, user: { type: 'object' } }),
  Topup: obj({ id: uuid, amountPaise: int, utr: str, screenshotUrl: nstr, status: { type: 'string', enum: [...top.TOPUP_STATUSES] }, rejectionReason: nstr, reviewedAt: ndt, createdAt: dt, user: { type: 'object', description: 'admin views only' } }),
  Banner: obj({ id: uuid, platform: { type: 'string', enum: [...ban.BANNER_PLATFORMS] }, title: str, subtitle: nstr, imageUrl: nstr, linkUrl: nstr, sortOrder: int, isActive: bool, createdAt: dt, updatedAt: dt }),
  AuditLog: obj({ id: uuid, actorId: nstr, actorRole: nstr, action: str, entityType: str, entityId: nstr, before: {}, after: {}, ip: nstr, userAgent: nstr, createdAt: dt, actor: { type: 'object', nullable: true } }),
  ConfigEntry: obj({ key: str, value: {}, description: nstr }),
  Tokens: obj({ accessToken: str, refreshToken: str }),
  DailyClicks: obj({ date: { type: 'string', format: 'date' }, total: int, unique: int, repeat: int }),
};

const file: JsonSchema = { type: 'string', format: 'binary' };
const imageUpload: JsonSchema = obj({ file: { ...file, description: 'jpg/png/webp ≤ 5MB' } }, ['file']);

const E: Endpoint[] = [
  // System
  { method: 'get', path: '/health', tag: 'System', summary: 'Liveness probe', access: 'public', serverRoot: true, response: obj({ status: str, uptime: { type: 'number' }, timestamp: dt }) },
  { method: 'get', path: '/health/ready', tag: 'System', summary: 'Readiness probe (DB + Redis)', access: 'public', serverRoot: true, response: obj({ status: str, db: str, redis: str }) },
  { method: 'get', path: '/c/{code}', tag: 'Tracking', summary: 'Record click and 302 redirect to the reel URL (optional ?t=<accessToken>)', access: 'public', serverRoot: true, query: trk.redirectQuery, status: 302 },
  // Auth
  { method: 'post', path: '/auth/otp/request', tag: 'Auth', summary: 'Request login OTP (5 per 15 min per phone)', access: 'public', body: auth.otpRequestBody, response: obj({ expiresInSec: int, devCode: { type: 'string', description: 'only when NODE_ENV!=production and OTP_DEV_MODE=true' } }) },
  { method: 'post', path: '/auth/otp/verify', tag: 'Auth', summary: 'Verify OTP, sign in / sign up', access: 'public', body: auth.otpVerifyBody, response: obj({ accessToken: str, refreshToken: str, user: ref('User'), isNewUser: bool }) },
  { method: 'post', path: '/auth/login', tag: 'Auth', summary: 'Email + password login (web)', access: 'public', body: auth.loginBody, response: obj({ accessToken: str, refreshToken: str, user: ref('User') }) },
  { method: 'post', path: '/auth/refresh', tag: 'Auth', summary: 'Rotate refresh token', access: 'public', body: auth.refreshBody, response: ref('Tokens') },
  { method: 'post', path: '/auth/logout', tag: 'Auth', summary: 'Revoke a refresh token', access: 'auth', body: auth.logoutBody, response: empty },
  { method: 'get', path: '/auth/me', tag: 'Auth', summary: 'Current user', access: 'auth', response: ref('User') },
  { method: 'put', path: '/auth/password', tag: 'Auth', summary: 'Set or change password', access: 'auth', body: auth.passwordBody, response: empty },
  { method: 'put', path: '/auth/fcm-token', tag: 'Auth', summary: 'Register FCM device token', access: 'auth', body: auth.fcmTokenBody, response: empty },
  { method: 'post', path: '/auth/pin/status', tag: 'Auth', summary: 'Whether the number has an account and a PIN (app picks the screen)', access: 'public', body: auth.pinStatusBody, response: obj({ hasAccount: bool, hasPin: bool }) },
  { method: 'post', path: '/auth/pin/login', tag: 'Auth', summary: 'App login with mobile number + 4-digit PIN (locks after 5 wrong in a row)', access: 'public', body: auth.pinLoginBody, response: obj({ status: str, accessToken: str, refreshToken: str, user: ref('User'), isNewUser: bool }) },
  { method: 'post', path: '/auth/pin/setup', tag: 'Auth', summary: 'New number: create the account with a PIN and sign in', access: 'public', body: auth.pinSetupBody, response: obj({ status: { type: 'string', enum: ['LOGGED_IN', 'SENT_TO_ADMIN'] }, accessToken: str, refreshToken: str, user: ref('User'), isNewUser: bool }) },
  { method: 'post', path: '/auth/pin/forgot', tag: 'Auth', summary: 'Forgot PIN: set at once on the same phone, otherwise an admin must allow it', access: 'public', body: auth.pinForgotBody, response: obj({ status: { type: 'string', enum: ['LOGGED_IN', 'SENT_TO_ADMIN'] }, accessToken: str, refreshToken: str, user: ref('User') }) },
  { method: 'put', path: '/auth/pin', tag: 'Auth', summary: 'Set the first PIN or change it (withdrawals wait 24 h after a change)', access: 'auth', body: auth.pinChangeBody, response: empty },
  // Users
  { method: 'get', path: '/users/me', tag: 'Users', summary: 'Current user', access: 'auth', response: ref('User') },
  { method: 'patch', path: '/users/me/profile', tag: 'Users', summary: 'Update profile (+ email)', access: 'auth', body: usr.updateProfileBody, response: ref('User') },
  { method: 'post', path: '/users/me/avatar', tag: 'Users', summary: 'Upload avatar', access: 'auth', multipart: imageUpload, response: obj({ avatarUrl: str }) },
  { method: 'post', path: '/users/me/delete-request', tag: 'Users', summary: 'Request account deletion', access: 'auth', body: usr.deleteRequestBody, response: obj({ deletionRequestedAt: dt }) },
  { method: 'get', path: '/users/me/data-export', tag: 'Users', summary: 'Export my data (JSON)', access: 'auth', response: { type: 'object' } },
  // Influencers
  { method: 'post', path: '/influencers/register', tag: 'Influencers', summary: 'Register as influencer. Can create campaigns at once', access: 'auth', body: inf.registerBody, response: ref('Influencer'), status: 201 },
  { method: 'get', path: '/influencers/me', tag: 'Influencers', summary: 'My influencer profile', access: 'INFLUENCER', response: ref('Influencer') },
  { method: 'patch', path: '/influencers/me', tag: 'Influencers', summary: 'Update influencer profile', access: 'INFLUENCER', body: inf.updateInfluencerBody, response: ref('Influencer') },
  { method: 'put', path: '/influencers/me/social', tag: 'Influencers', summary: 'Replace Instagram account', access: 'INFLUENCER', body: inf.socialBody, response: ref('Influencer') },
  { method: 'get', path: '/influencers/me/dashboard', tag: 'Influencers', summary: 'Influencer dashboard', access: 'INFLUENCER', response: obj({ totals: ref('CampaignStats'), campaignsByStatus: { type: 'object', additionalProperties: int }, recentCampaigns: arr(ref('Campaign')), clicksLast30Days: arr(obj({ date: str, total: int, unique: int })) }) },
  // Campaigns
  { method: 'get', path: '/campaigns', tag: 'Campaigns', summary: 'Browse live campaigns. Campaigns where all my work is accepted are left out. Order: not done by me, free slot, furthest from its target, oldest', access: 'auth', query: camp.listCampaignsQuery, response: arr(ref('Campaign')), paginated: true },
  { method: 'get', path: '/campaigns/fees', tag: 'Campaigns', summary: 'Price per link for each app (taken from the influencer wallet on create) + my spendable balance', access: 'auth', response: obj({ feesPaise: obj({ INSTAGRAM: int, YOUTUBE: int, FACEBOOK: int, GOOGLE_REVIEW: int, X: int }), enabled: obj({ INSTAGRAM: bool, YOUTUBE: bool, FACEBOOK: bool, GOOGLE_REVIEW: bool, X: bool }), custom: arr(obj({ key: str, name: str, domains: arr(str) })), countTasks: arr(obj({ task: str, platform: str, name: str, unit: str, options: arr(obj({ count: int, pricePaise: int })), pricePaise: int, min: int, max: int, watchMinutes: { type: 'integer', nullable: true } })), availablePaise: { type: 'integer', nullable: true }, platformFee: { ...obj({ type: { type: 'string', enum: ['FIXED', 'PERCENT'] }, value: int }), description: 'Influencers and admins only' } }) },
  { method: 'get', path: '/campaigns/mine', tag: 'Campaigns', summary: 'My campaigns with stats', access: 'INFLUENCER', query: camp.mineQuery, response: arr(ref('Campaign')), paginated: true },
  { method: 'post', path: '/campaigns', tag: 'Campaigns', summary: 'Create campaign (influencers who are not blocked). Takes the link price from the wallet (409 INSUFFICIENT_FUNDS if too low)', access: 'INFLUENCER', body: camp.createCampaignBody, response: ref('Campaign'), status: 201 },
  { method: 'post', path: '/campaigns/upload-image', tag: 'Campaigns', summary: 'Upload campaign image', access: 'INFLUENCER', multipart: imageUpload, response: obj({ url: str }) },
  { method: 'get', path: '/campaigns/{id}', tag: 'Campaigns', summary: 'Campaign detail (+ myProgress for users)', access: 'auth', response: ref('Campaign') },
  { method: 'patch', path: '/campaigns/{id}', tag: 'Campaigns', summary: 'Edit & re-submit (DRAFT/PENDING_APPROVAL/REJECTED)', access: 'INFLUENCER', body: camp.updateCampaignBody, response: ref('Campaign') },
  { method: 'post', path: '/campaigns/{id}/pause', tag: 'Campaigns', summary: 'Pause', access: 'INFLUENCER', response: ref('Campaign') },
  { method: 'post', path: '/campaigns/{id}/resume', tag: 'Campaigns', summary: 'Resume', access: 'INFLUENCER', response: ref('Campaign') },
  { method: 'post', path: '/campaigns/{id}/cancel', tag: 'Campaigns', summary: 'Cancel', access: 'INFLUENCER', response: ref('Campaign') },
  { method: 'get', path: '/campaigns/{id}/stats', tag: 'Campaigns', summary: 'Campaign stats', access: 'INFLUENCER_OR_ADMIN', query: camp.statsQuery, response: { allOf: [ref('CampaignStats'), obj({ daily: arr(ref('DailyClicks')), devices: arr(obj({ deviceType: str, count: int })) })] } },
  { method: 'get', path: '/campaigns/{id}/reservation', tag: 'Campaigns', summary: 'My place in a count-based campaign', access: 'USER', response: ref('Reservation') },
  { method: 'post', path: '/campaigns/{id}/reservation', tag: 'Campaigns', summary: 'Take a slot for 15 minutes, or join the waiting list (first come, first served)', access: 'USER', response: ref('Reservation') },
  { method: 'delete', path: '/campaigns/{id}/reservation', tag: 'Campaigns', summary: 'Give up my slot or leave the waiting list', access: 'USER', response: ref('Reservation') },
  { method: 'get', path: '/campaigns/{id}/batches', tag: 'Campaigns', summary: 'Batch-wise slots and who completed them (phones masked)', access: 'INFLUENCER', query: camp.batchesQuery, response: ref('CampaignBatches') },
  { method: 'get', path: '/campaigns/{id}/submissions', tag: 'Campaigns', summary: 'Submissions on my campaign (read-only, phones masked)', access: 'INFLUENCER', query: camp.campaignSubmissionsQuery, response: arr(ref('Submission')), paginated: true },
  // Tracking
  { method: 'post', path: '/campaigns/{id}/links', tag: 'Tracking', summary: 'Create tracking link', access: 'INFLUENCER', body: trk.createLinkBody, response: ref('CampaignLink'), status: 201 },
  { method: 'get', path: '/campaigns/{id}/links', tag: 'Tracking', summary: 'List tracking links', access: 'INFLUENCER', response: arr(ref('CampaignLink')) },
  { method: 'get', path: '/links/{code}', tag: 'Tracking', summary: 'Resolve a public link', access: 'optional', response: obj({ campaign: ref('Campaign'), link: ref('CampaignLink') }) },
  { method: 'post', path: '/links/{code}/click', tag: 'Tracking', summary: 'Record a click ("Open Reel")', access: 'optional', body: trk.clickBody, response: obj({ clickId: uuid, isUnique: bool, redirectUrl: str }) },
  // Submissions
  {
    method: 'post', path: '/submissions', tag: 'Submissions', summary: 'Submit activity proof (reserves reward)', access: 'USER', idempotent: true, status: 201,
    multipart: obj({ campaignId: uuid, activityId: uuid, note: str, instagramUsername: str, files: arr({ ...file, description: '0–3 images jpg/png/webp ≤ 5MB' }) }, ['campaignId', 'activityId']),
    response: ref('Submission'),
  },
  { method: 'get', path: '/submissions/mine', tag: 'Submissions', summary: 'My submissions', access: 'USER', query: act.mySubmissionsQuery, response: arr(ref('Submission')), paginated: true },
  { method: 'get', path: '/submissions/{id}', tag: 'Submissions', summary: 'Submission detail with logs (owner/admin)', access: 'auth', response: ref('Submission') },
  { method: 'get', path: '/evidence/{id}', tag: 'Submissions', summary: 'Evidence file metadata (owner/admin)', access: 'auth', response: obj({ id: uuid, submissionId: uuid, url: str, mimeType: str, sizeBytes: int, sha256: str, duplicateEvidence: bool, createdAt: dt }) },
  // Wallet
  { method: 'get', path: '/wallet', tag: 'Wallet', summary: 'My wallet', access: 'auth', response: ref('Wallet') },
  { method: 'get', path: '/wallet/transactions', tag: 'Wallet', summary: 'My ledger', access: 'auth', query: txn.listTransactionsQuery, response: arr(ref('WalletTxn')), paginated: true },
  { method: 'get', path: '/rewards/rules', tag: 'Wallet', summary: 'Reward rules (limits for campaign activities)', access: 'auth', response: arr(ref('RewardRule')) },
  // Add money & banners
  { method: 'get', path: '/wallet/topup-info', tag: 'Wallet', summary: 'Where to pay to add money (UPI / bank set by the admin)', access: 'auth', response: obj({ upiId: nstr, payeeName: nstr, bankDetails: nstr, minPaise: int, ready: bool }) },
  {
    method: 'post', path: '/wallet/topups', tag: 'Wallet', summary: 'Add money: send amount + UTR after paying (admin checks, then credits)', access: 'INFLUENCER', status: 201,
    multipart: obj({ amountPaise: int, utr: str, file: { ...file, description: 'optional payment screenshot jpg/png/webp ≤ 5MB' } }, ['amountPaise', 'utr']), response: ref('Topup'),
  },
  { method: 'get', path: '/wallet/topups/mine', tag: 'Wallet', summary: 'My add-money requests', access: 'INFLUENCER', query: top.myTopupsQuery, response: arr(ref('Topup')), paginated: true },
  { method: 'get', path: '/banners', tag: 'Banners', summary: 'Banners for the influencer home screen', access: 'auth', response: arr(ref('Banner')) },
  // Withdrawals
  { method: 'post', path: '/withdrawals', tag: 'Withdrawals', summary: 'Request withdrawal (available → locked)', access: 'auth', idempotent: true, body: wd.createWithdrawalBody, response: ref('Withdrawal'), status: 201 },
  { method: 'get', path: '/withdrawals/mine', tag: 'Withdrawals', summary: 'My withdrawals', access: 'auth', query: wd.myWithdrawalsQuery, response: arr(ref('Withdrawal')), paginated: true },
  // Notifications
  { method: 'get', path: '/notifications', tag: 'Notifications', summary: 'My notifications (meta.unreadCount)', access: 'auth', query: notif.listNotificationsQuery, response: arr(ref('Notification')), paginated: true },
  { method: 'post', path: '/notifications/{id}/read', tag: 'Notifications', summary: 'Mark read', access: 'auth', response: empty },
  { method: 'post', path: '/notifications/read-all', tag: 'Notifications', summary: 'Mark all read', access: 'auth', response: empty },
  // Support
  { method: 'post', path: '/support/tickets', tag: 'Support', summary: 'Create support ticket', access: 'auth', body: sup.ticketBody, response: obj({ id: uuid }), status: 201 },
  { method: 'get', path: '/website', tag: 'Website', summary: 'Contact details, social links and pictures for the public website', access: 'public', response: { type: 'object' } },
  { method: 'post', path: '/website/enquiries', tag: 'Website', summary: 'Contact form on the public website (5 per hour per IP)', access: 'public', body: web.enquiryBody, response: obj({ received: { type: 'boolean' } }), status: 201 },
  { method: 'post', path: '/files', tag: 'Files', summary: 'Upload an image (compressed, saved in Cloudflare R2)', access: 'auth', multipart: imageUpload, response: obj({ id: uuid, key: str, mimeType: str, sizeBytes: { type: 'integer' }, createdAt: str }), status: 201 },
  { method: 'get', path: '/files', tag: 'Files', summary: 'My uploaded images', access: 'auth', query: fil.listQuery, response: arr(obj({ id: uuid, key: str, mimeType: str, sizeBytes: { type: 'integer' }, createdAt: str })), paginated: true },
  { method: 'get', path: '/files/{id}/url', tag: 'Files', summary: 'A temporary link (10 min) to view my image', access: 'auth', response: obj({ url: str, expiresAt: str }) },
  { method: 'delete', path: '/files/{id}', tag: 'Files', summary: 'Delete my image', access: 'auth', response: obj({ id: uuid, deleted: bool }) },
  { method: 'get', path: '/support/contact', tag: 'Support', summary: 'Business and support contact details', access: 'public', response: obj({ businessName: str, address: str, email: str, hours: str, grievanceOfficer: str }) },
  { method: 'post', path: '/auth/delete-request', tag: 'Auth', summary: 'Ask for account deletion from the website, with a phone code', access: 'public', body: auth.webDeleteRequestBody, response: obj({ deletionRequestedAt: dt }) },
  { method: 'get', path: '/support/faq', tag: 'Support', summary: 'FAQ', access: 'public', response: arr(obj({ question: str, answer: str })) },
  // Admin
  { method: 'get', path: '/admin/dashboard', tag: 'Admin', summary: 'Admin dashboard', access: 'ADMIN', permission: 'REPORTS_VIEW', response: { type: 'object' } },
  { method: 'get', path: '/admin/reports/money', tag: 'Admin', summary: 'Money audit: money in, rewards, withdrawals, income and balances', access: 'ADMIN', permission: 'REPORTS_VIEW', query: ana.dateRangeQuery, response: { type: 'object' } },
  { method: 'get', path: '/admin/users', tag: 'Admin: Users', summary: 'List users (+ wallet)', access: 'ADMIN', permission: 'USERS_MANAGE', query: adm.adminUsersQuery, response: arr(ref('User')), paginated: true },
  { method: 'get', path: '/admin/users/{id}', tag: 'Admin: Users', summary: 'User detail + wallet + recent txns + earningsByApp [{ platform, earnedPaise, pendingPaise, approvedCount }]', access: 'ADMIN', permission: 'USERS_MANAGE', response: ref('User') },
  { method: 'patch', path: '/admin/users/{id}/status', tag: 'Admin: Users', summary: 'Suspend / reactivate', access: 'ADMIN', permission: 'USERS_MANAGE', body: adm.userStatusBody, response: ref('User') },
  { method: 'post', path: '/admin/users/{id}/delete', tag: 'Admin: Users', summary: 'Anonymise & delete', access: 'ADMIN', permission: 'USERS_MANAGE', body: adm.deleteUserBody, response: empty },
  { method: 'get', path: '/admin/influencers', tag: 'Admin: Influencers', summary: 'List influencers', access: 'ADMIN', permission: 'INFLUENCERS_MANAGE', query: inf.adminInfluencersQuery, response: arr(ref('Influencer')), paginated: true },
  { method: 'post', path: '/admin/influencers/{id}/verify', tag: 'Admin: Influencers', summary: 'Block (REJECTED) or allow again (VERIFIED) an influencer', access: 'ADMIN', permission: 'INFLUENCERS_MANAGE', body: inf.verifyBody, response: ref('Influencer') },
  { method: 'get', path: '/admin/campaigns', tag: 'Admin: Campaigns', summary: 'List campaigns (+ stats)', access: 'ADMIN', permission: 'CAMPAIGNS_MANAGE', query: camp.adminCampaignsQuery, response: arr(ref('Campaign')), paginated: true },
  { method: 'get', path: '/admin/campaigns/{id}', tag: 'Admin: Campaigns', summary: 'Campaign + stats + links', access: 'ADMIN', permission: 'CAMPAIGNS_MANAGE', response: ref('Campaign') },
  { method: 'get', path: '/admin/campaigns/{id}/batches', tag: 'Admin: Campaigns', summary: 'Batch-wise slots and who completed them', access: 'ADMIN', permission: 'CAMPAIGNS_MANAGE', query: camp.batchesQuery, response: ref('CampaignBatches') },
  { method: 'post', path: '/admin/campaigns/{id}/approve', tag: 'Admin: Campaigns', summary: 'Approve', access: 'ADMIN', permission: 'CAMPAIGNS_MANAGE', response: ref('Campaign') },
  { method: 'post', path: '/admin/campaigns/{id}/reject', tag: 'Admin: Campaigns', summary: 'Reject', access: 'ADMIN', permission: 'CAMPAIGNS_MANAGE', body: camp.rejectBody, response: ref('Campaign') },
  { method: 'patch', path: '/admin/campaigns/{id}/status', tag: 'Admin: Campaigns', summary: 'Force status', access: 'ADMIN', permission: 'CAMPAIGNS_MANAGE', body: camp.adminStatusBody, response: ref('Campaign') },
  { method: 'patch', path: '/admin/campaigns/{id}/budget', tag: 'Admin: Campaigns', summary: 'Change budget (≥ reserved + spent)', access: 'ADMIN', permission: 'CAMPAIGNS_MANAGE', body: camp.adminBudgetBody, response: ref('Campaign') },
  { method: 'get', path: '/admin/submissions', tag: 'Admin: Submissions', summary: 'Review queue', access: 'ADMIN', permission: 'VERIFICATIONS_MANAGE', query: act.adminSubmissionsQuery, response: arr(ref('Submission')), paginated: true },
  { method: 'post', path: '/admin/submissions/{id}/approve', tag: 'Admin: Submissions', summary: 'Approve (credits wallet atomically)', access: 'ADMIN', permission: 'VERIFICATIONS_MANAGE', body: act.approveBody, response: ref('Submission') },
  { method: 'post', path: '/admin/submissions/{id}/reject', tag: 'Admin: Submissions', summary: 'Reject (releases reserve)', access: 'ADMIN', permission: 'VERIFICATIONS_MANAGE', body: act.rejectBody, response: ref('Submission') },
  { method: 'get', path: '/admin/withdrawals', tag: 'Admin: Withdrawals', summary: 'List withdrawals (+ user)', access: 'ADMIN', permission: 'WITHDRAWALS_MANAGE', query: wd.adminWithdrawalsQuery, response: arr(ref('Withdrawal')), paginated: true },
  { method: 'post', path: '/admin/withdrawals/{id}/approve', tag: 'Admin: Withdrawals', summary: 'Approve → PROCESSING', access: 'ADMIN', permission: 'WITHDRAWALS_MANAGE', response: ref('Withdrawal') },
  { method: 'post', path: '/admin/withdrawals/{id}/mark-paid', tag: 'Admin: Withdrawals', summary: 'Mark paid with UTR', access: 'ADMIN', permission: 'WITHDRAWALS_MANAGE', body: wd.markPaidBody, response: ref('Withdrawal') },
  { method: 'post', path: '/admin/withdrawals/{id}/reject', tag: 'Admin: Withdrawals', summary: 'Reject (funds returned)', access: 'ADMIN', permission: 'WITHDRAWALS_MANAGE', body: wd.rejectWithdrawalBody, response: ref('Withdrawal') },
  { method: 'get', path: '/admin/payments', tag: 'Admin: Payments', summary: 'Payment transactions (meta.totalPaise)', access: 'ADMIN', permission: 'REPORTS_VIEW', query: pay.adminPaymentsQuery, response: arr(ref('PaymentTransaction')), paginated: true },
  { method: 'get', path: '/admin/support', tag: 'Admin: Support', summary: 'Messages from Help & support', access: 'ADMIN', permission: 'USERS_MANAGE', query: sup.adminTicketsQuery, response: arr(ref('SupportTicket')), paginated: true },
  { method: 'post', path: '/admin/support/{id}/reply', tag: 'Admin: Support', summary: 'Answer the user (in-app notification) and close the message', access: 'ADMIN', permission: 'USERS_MANAGE', body: sup.replyBody, response: ref('SupportTicket') },
  { method: 'post', path: '/admin/support/{id}/done', tag: 'Admin: Support', summary: 'Close the message without an answer', access: 'ADMIN', permission: 'USERS_MANAGE', response: ref('SupportTicket') },
  { method: 'get', path: '/admin/website/enquiries', tag: 'Admin: Website', summary: 'Messages from the website Contact form', access: 'ADMIN', permission: 'USERS_MANAGE', query: web.adminEnquiriesQuery, response: arr(ref('WebsiteEnquiry')), paginated: true },
  { method: 'post', path: '/admin/website/enquiries/{id}/done', tag: 'Admin: Website', summary: 'Mark the enquiry as done', access: 'ADMIN', permission: 'USERS_MANAGE', response: ref('WebsiteEnquiry') },
  { method: 'post', path: '/admin/website/image', tag: 'Admin: Website', summary: 'Upload a website picture (then save its link in website.content)', access: 'ADMIN', permission: 'CONFIG_MANAGE', multipart: imageUpload, response: obj({ url: str }) },
  { method: 'get', path: '/admin/pin-requests', tag: 'Admin: Users', summary: 'Forgot PIN requests from a new phone', access: 'ADMIN', permission: 'USERS_MANAGE', query: auth.adminPinRequestsQuery, response: arr(ref('PinRequest')), paginated: true },
  { method: 'post', path: '/admin/pin-requests/{id}/allow', tag: 'Admin: Users', summary: 'Allow: that phone may now set a new PIN with Forgot PIN', access: 'ADMIN', permission: 'USERS_MANAGE', response: ref('PinRequest') },
  { method: 'post', path: '/admin/pin-requests/{id}/reject', tag: 'Admin: Users', summary: 'Reject the Forgot PIN request', access: 'ADMIN', permission: 'USERS_MANAGE', response: ref('PinRequest') },
  { method: 'get', path: '/admin/topups', tag: 'Admin: Wallets', summary: 'Add-money requests', access: 'ADMIN', permission: 'WALLETS_MANAGE', query: top.adminTopupsQuery, response: arr(ref('Topup')), paginated: true },
  { method: 'post', path: '/admin/topups/{id}/approve', tag: 'Admin: Wallets', summary: 'Payment received: add the money to the wallet', access: 'ADMIN', permission: 'WALLETS_MANAGE', response: ref('Topup') },
  { method: 'post', path: '/admin/topups/{id}/reject', tag: 'Admin: Wallets', summary: 'Payment not found: reject the request', access: 'ADMIN', permission: 'WALLETS_MANAGE', body: top.rejectTopupBody, response: ref('Topup') },
  { method: 'get', path: '/admin/wallets', tag: 'Admin: Wallets', summary: 'Wallets (+ user)', access: 'ADMIN', permission: 'WALLETS_MANAGE', query: wal.adminWalletsQuery, response: arr(ref('Wallet')), paginated: true },
  { method: 'get', path: '/admin/wallets/{userId}/transactions', tag: 'Admin: Wallets', summary: 'User ledger', access: 'ADMIN', permission: 'WALLETS_MANAGE', query: txn.listTransactionsQuery, response: arr(ref('WalletTxn')), paginated: true },
  { method: 'post', path: '/admin/wallets/{userId}/adjust', tag: 'Admin: Wallets', summary: 'Manual credit/debit', access: 'ADMIN', permission: 'WALLETS_MANAGE', idempotent: true, body: wal.adjustBody, response: ref('WalletTxn'), status: 201 },
  { method: 'get', path: '/admin/analytics/clicks', tag: 'Admin: Analytics', summary: 'Click analytics', access: 'ADMIN', permission: 'REPORTS_VIEW', query: ana.adminClicksQuery, response: obj({ daily: arr(ref('DailyClicks')), topCampaigns: arr(obj({ campaignId: uuid, title: str, total: int, unique: int })), devices: arr(obj({ deviceType: str, count: int })) }) },
  { method: 'get', path: '/admin/fraud-flags', tag: 'Admin: Fraud', summary: 'Fraud flags', access: 'ADMIN', permission: 'FRAUD_MANAGE', query: fraud.listFraudQuery, response: arr(ref('FraudFlag')), paginated: true },
  { method: 'patch', path: '/admin/fraud-flags/{id}', tag: 'Admin: Fraud', summary: 'Update fraud flag', access: 'ADMIN', permission: 'FRAUD_MANAGE', body: fraud.updateFraudBody, response: ref('FraudFlag') },
  { method: 'get', path: '/admin/reward-rules', tag: 'Admin: Config', summary: 'Reward rules', access: 'ADMIN', permission: 'CONFIG_MANAGE', response: arr(ref('RewardRule')) },
  { method: 'put', path: '/admin/reward-rules/{activityType}', tag: 'Admin: Config', summary: 'Update reward rule', access: 'ADMIN', permission: 'CONFIG_MANAGE', body: rew.updateRewardRuleBody, response: ref('RewardRule') },
  { method: 'get', path: '/admin/banners', tag: 'Admin: Banners', summary: 'All banners', access: 'ADMIN', permission: 'CONFIG_MANAGE', response: arr(ref('Banner')) },
  { method: 'post', path: '/admin/banners', tag: 'Admin: Banners', summary: 'Create banner', access: 'ADMIN', permission: 'CONFIG_MANAGE', body: ban.bannerBody, response: ref('Banner'), status: 201 },
  { method: 'put', path: '/admin/banners/{id}', tag: 'Admin: Banners', summary: 'Replace banner', access: 'ADMIN', permission: 'CONFIG_MANAGE', body: ban.bannerBody, response: ref('Banner') },
  { method: 'delete', path: '/admin/banners/{id}', tag: 'Admin: Banners', summary: 'Delete banner', access: 'ADMIN', permission: 'CONFIG_MANAGE', response: obj({ deleted: bool }) },
  { method: 'get', path: '/admin/config', tag: 'Admin: Config', summary: 'System config', access: 'ADMIN', permission: 'CONFIG_MANAGE', response: arr(ref('ConfigEntry')) },
  { method: 'put', path: '/admin/config/{key}', tag: 'Admin: Config', summary: 'Set config value', access: 'ADMIN', permission: 'CONFIG_MANAGE', body: adm.configValueBody, response: ref('ConfigEntry') },
  { method: 'post', path: '/admin/notifications/broadcast', tag: 'Admin: Notifications', summary: 'Broadcast notification', access: 'ADMIN', permission: 'NOTIFICATIONS_MANAGE', body: notif.broadcastBody, response: obj({ sent: int }) },
  { method: 'get', path: '/admin/audit-logs', tag: 'Admin: Audit', summary: 'Audit logs', access: 'ADMIN', permission: 'AUDIT_VIEW', query: aud.auditListQuery, response: arr(ref('AuditLog')), paginated: true },
  { method: 'get', path: '/admin/admins', tag: 'Admin: Admins', summary: 'List admins', access: 'ADMIN', permission: 'ADMINS_MANAGE', response: arr(ref('User')) },
  { method: 'post', path: '/admin/admins', tag: 'Admin: Admins', summary: 'Create admin', access: 'ADMIN', permission: 'ADMINS_MANAGE', body: adm.createAdminBody, response: ref('User'), status: 201 },
  { method: 'patch', path: '/admin/admins/{userId}', tag: 'Admin: Admins', summary: 'Update admin', access: 'ADMIN', permission: 'ADMINS_MANAGE', body: adm.updateAdminBody, response: ref('User') },
];

const ACCESS_TEXT: Record<Access, string> = {
  public: 'Public.',
  optional: 'Public; a Bearer token attributes the action to the user.',
  auth: 'Requires a Bearer access token.',
  USER: 'Role USER.',
  INFLUENCER: 'Role INFLUENCER.',
  INFLUENCER_OR_ADMIN: 'INFLUENCER (owner) or ADMIN.',
  ADMIN: 'Role ADMIN.',
};

function buildOperation(e: Endpoint): JsonSchema {
  const parameters: JsonSchema[] = [...pathParams(e.path)];
  if (e.query) parameters.push(...queryParams(e.query));
  if (e.idempotent) {
    parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', format: 'uuid' }, description: 'Unique per logical request; retries with the same key return the original result.' });
  }
  const status = String(e.status ?? 200);
  const successBody = obj(
    { success: { type: 'boolean', enum: [true] }, data: e.response ?? empty, ...(e.paginated ? { meta: ref('PageMeta') } : {}) },
    ['success', 'data'],
  );
  const responses: JsonSchema =
    e.status === 302
      ? { '302': { description: 'Redirect to reel URL' }, '404': { description: 'Unknown link', content: { 'application/json': { schema: ref('Error') } } } }
      : {
          [status]: { description: 'Success', content: { 'application/json': { schema: successBody } } },
          '400': { description: 'Validation / bad request', content: { 'application/json': { schema: ref('Error') } } },
          ...(e.access !== 'public' && e.access !== 'optional'
            ? {
                '401': { description: 'UNAUTHORIZED / TOKEN_EXPIRED', content: { 'application/json': { schema: ref('Error') } } },
                '403': { description: 'FORBIDDEN', content: { 'application/json': { schema: ref('Error') } } },
              }
            : {}),
          '404': { description: 'NOT_FOUND', content: { 'application/json': { schema: ref('Error') } } },
          '409': { description: 'CONFLICT', content: { 'application/json': { schema: ref('Error') } } },
          '429': { description: 'RATE_LIMITED', content: { 'application/json': { schema: ref('Error') } } },
        };
  const op: JsonSchema = {
    tags: [e.tag],
    summary: e.summary,
    description: `${ACCESS_TEXT[e.access]}${e.permission ? ` Permission: \`${e.permission}\` (super admins bypass).` : ''}`,
    operationId: `${e.method}${e.path.replace(/[{}]/g, '').replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
    parameters,
    responses,
  };
  if (e.access !== 'public') op.security = e.access === 'optional' ? [{}, { bearerAuth: [] }] : [{ bearerAuth: [] }];
  if (e.body) op.requestBody = { required: true, content: { 'application/json': { schema: toSchema(e.body) } } };
  if (e.multipart) op.requestBody = { required: true, content: { 'multipart/form-data': { schema: e.multipart } } };
  if (e.serverRoot) op.servers = [{ url: env.API_PUBLIC_URL }];
  return op;
}

let cached: JsonSchema | null = null;

export function buildOpenApiSpec(): JsonSchema {
  if (cached) return cached;
  const paths: Record<string, Record<string, JsonSchema>> = {};
  for (const e of E) {
    paths[e.path] ??= {};
    paths[e.path]![e.method] = buildOperation(e);
  }
  cached = {
    openapi: '3.0.3',
    info: {
      title: 'Influencer Marketing & Rewards API',
      version: '1.0.0',
      description:
        'All money values are integer **paise** (₹1 = 100). Success envelope `{ success: true, data, meta? }`; error envelope `{ success: false, error: { code, message, details? } }`. ' +
        'On `401 TOKEN_EXPIRED` call `/auth/refresh` once and retry. Money-mutating endpoints require `Idempotency-Key`.',
    },
    servers: [{ url: `${env.API_PUBLIC_URL.replace(/\/$/, '')}/api/v1` }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      schemas,
    },
    paths,
  };
  return cached;
}

export const endpointCount = E.length;
