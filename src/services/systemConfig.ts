import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { ApiError } from '../utils/ApiError';

/** Defaults used when a key is missing in system_configs (the seed writes the same values). */
export const CONFIG_DEFAULTS = {
  'campaign.autoApprove': true as boolean,
  'campaign.defaultRewardPaise': 1_000,
  'campaign.rewardsPaise': { INSTAGRAM: 1_000, YOUTUBE: 1_000, FACEBOOK: 1_000, X: 1_000, GOOGLE_VISIT: 1_000 } as Record<
    'INSTAGRAM' | 'YOUTUBE' | 'FACEBOOK' | 'X' | 'GOOGLE_VISIT',
    number
  >,
  'campaign.defaultBudgetPaise': 100_000,
  'campaign.feesPaise': { INSTAGRAM: 10_000, YOUTUBE: 10_000, FACEBOOK: 10_000, GOOGLE_REVIEW: 10_000, X: 10_000 } as Record<
    'INSTAGRAM' | 'YOUTUBE' | 'FACEBOOK' | 'GOOGLE_REVIEW' | 'X',
    number
  >,
  // Count-based tasks: one link = `size` people (e.g. 50 likes) for `pricePaise` (e.g. ₹20).
  // The influencer may buy up to `maxPacks` of them (1 = only 50). The users share the price after the
  // platform fee, and the price is the app's campaign.feesPaise (rewardPaise and pricePaise here are old and not used).
  // Off = that app uses the normal price per link.
  'campaign.countTasks': {
    INSTAGRAM_LIKE: { enabled: false, size: 50, pricePaise: 2_000, maxPacks: 1 },
    YOUTUBE_SHORT: { enabled: false, size: 50, pricePaise: 2_000, maxPacks: 1 },
    YOUTUBE_LONG: { enabled: false, size: 20, pricePaise: 2_000, maxPacks: 1, watchMinutes: 15 },
  } as Record<
    'INSTAGRAM_LIKE' | 'YOUTUBE_SHORT' | 'YOUTUBE_LONG',
    { enabled: boolean; size: number; pricePaise: number; rewardPaise?: number; maxPacks: number; watchMinutes?: number }
  >,
  // Apps the admin added in the panel (name, websites, on/off, price, reward). See campaigns/platform.ts.
  'campaign.customPlatforms': [] as {
    key: string;
    name: string;
    domains: string[];
    enabled: boolean;
    feePaise: number;
    rewardPaise: number;
    instructions?: string;
  }[],
  // Platform fee added on top of the campaign price. Shown to influencers only, never to users.
  // FIXED: value in paise per campaign. PERCENT: whole percent of the price. 0 = no fee.
  'campaign.platformFee': { type: 'FIXED', value: 0 } as { type: 'FIXED' | 'PERCENT'; value: number },
  // On/off switch per app. Off = influencers cannot create new campaigns for that app.
  'campaign.platformsEnabled': { INSTAGRAM: true, YOUTUBE: true, FACEBOOK: true, GOOGLE_REVIEW: true, X: false } as Record<
    'INSTAGRAM' | 'YOUTUBE' | 'FACEBOOK' | 'GOOGLE_REVIEW' | 'X',
    boolean
  >,
  'payment.receiver': { upiId: '', payeeName: '', bankDetails: '' },
  'topup.minPaise': 10_000,
  // Money audit: bank balance the admin typed in, and the day it was true (YYYY-MM-DD, IST). Empty = from the start.
  'audit.openingBalance': { amountPaise: 0, asOf: '' },
  'withdrawal.minPaise': 10_000,
  'withdrawal.maxPaisePerDay': 5_000_000,
  'withdrawal.maxOpenRequests': 3,
  'fraud.clickVelocity.maxClicks': 20,
  'fraud.clickVelocity.windowMinutes': 10,
  'fraud.accountsPerIp.maxAccounts': 5,
  'fraud.accountsPerIp.windowHours': 24,
  'fraud.withdrawalAfterApprovals.minApprovals': 10,
  'fraud.withdrawalAfterApprovals.windowHours': 24,
  'support.faq': [] as { question: string; answer: string }[],
  'support.contact': { email: 'support@example.com', hours: 'Mon–Sat, 10:00–18:00 IST' },
  // Public website: phone, social links and pictures set in the admin panel. Empty = not shown.
  'website.content': {
    phone: '',
    whatsapp: '',
    instagramUrl: '',
    youtubeUrl: '',
    facebookUrl: '',
    refundUrl: '',
    appUrl: '',
    heroImageUrl: '',
    aboutImageUrl: '',
  } as WebsiteContent,
} as const;

export interface WebsiteContent {
  phone: string;
  whatsapp: string;
  instagramUrl: string;
  youtubeUrl: string;
  facebookUrl: string;
  refundUrl: string;
  appUrl: string;
  heroImageUrl: string;
  aboutImageUrl: string;
}

export type ConfigKey = keyof typeof CONFIG_DEFAULTS;

const positiveInt = z.number().int().positive();
/** ₹1 to ₹1,000 paid to each user who does the task. */
const rewardPaise = z.number().int().min(100).max(100_000);
/** ₹0 (free) up to ₹1,00,000 per link. */
const feePaise = z.number().int().min(0).max(10_000_000);

/** Settings saved before packs (price per person, smallest/largest count) are turned into packs. */
function upgradeOldCountTask(v: unknown): unknown {
  if (!v || typeof v !== 'object' || 'size' in v || !('min' in v)) return v;
  const o = v as { enabled?: unknown; pricePaise?: number; rewardPaise?: unknown; min?: number; max?: number; watchMinutes?: unknown };
  const size = Number(o.min) || 1;
  return {
    enabled: o.enabled,
    size,
    pricePaise: Number(o.pricePaise) * size,
    rewardPaise: o.rewardPaise,
    maxPacks: Math.min(50, Math.max(1, Math.floor((Number(o.max) || size) / size))),
    ...(o.watchMinutes !== undefined ? { watchMinutes: o.watchMinutes } : {}),
  };
}
const countTask = z.preprocess(
  upgradeOldCountTask,
  z
    .object({
      enabled: z.boolean(),
      size: z.number().int().min(1).max(10_000),
      /** Old and not used: the price is campaign.feesPaise of the app. */
      pricePaise: z.number().int().min(0).max(10_000_000).optional(),
      rewardPaise: z.number().int().min(1).max(1_000_000).optional(),
      maxPacks: z.number().int().min(1).max(50),
      watchMinutes: z.number().int().min(1).max(180).optional(),
    })
    .strict(),
);

const RESERVED_KEYS = new Set(['INSTAGRAM', 'YOUTUBE', 'FACEBOOK', 'GOOGLE_REVIEW', 'GOOGLE_VISIT', 'X', 'OTHER']);
/** Sites that already have their own checks, and link shorteners (they can send users anywhere). */
const BLOCKED_DOMAINS = [
  'instagram.com', 'instagr.am', 'youtube.com', 'youtu.be', 'facebook.com', 'fb.watch', 'fb.com', 'x.com', 'twitter.com',
  'google.com', 'google.co.in', 'g.page', 'goo.gl', 'app.goo.gl', 'bit.ly', 't.co', 'tinyurl.com', 'rb.gy', 'cutt.ly',
  'is.gd', 'ow.ly', 'buff.ly', 'shorturl.at', 'lnkd.in', 'linktr.ee', 'onrender.com',
];
const customDomain = z
  .string()
  .trim()
  .toLowerCase()
  .transform((d) => d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, ''))
  .pipe(
    z
      .string()
      .regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/, 'Enter a website like snapchat.com')
      .refine((d) => !BLOCKED_DOMAINS.some((b) => d === b || d.endsWith(`.${b}`)), 'This website cannot be added here'),
  );
/** Value validators for known keys (unknown keys accept any JSON). */
export const CONFIG_VALIDATORS: Partial<Record<string, z.ZodTypeAny>> = {
  'campaign.autoApprove': z.boolean(),
  'campaign.defaultRewardPaise': z.number().int().min(100).max(100_000),
  'campaign.rewardsPaise': z
    // GOOGLE_VISIT: paid visit-photo task on Google campaigns; 0 = no visit task.
    .object({ INSTAGRAM: rewardPaise, YOUTUBE: rewardPaise, FACEBOOK: rewardPaise, X: rewardPaise.optional(), GOOGLE_VISIT: z.number().int().min(0).max(100_000) })
    .strict(),
  'campaign.defaultBudgetPaise': z.number().int().min(100),
  'campaign.feesPaise': z
    // X is optional so prices saved before X was added still load.
    .object({ INSTAGRAM: feePaise, YOUTUBE: feePaise, FACEBOOK: feePaise, GOOGLE_REVIEW: feePaise, X: feePaise.optional() })
    .strict(),
  'campaign.countTasks': z
    .object({ INSTAGRAM_LIKE: countTask, YOUTUBE_SHORT: countTask, YOUTUBE_LONG: countTask })
    .strict()
    .refine((v) => (v.YOUTUBE_LONG.watchMinutes ?? 0) >= 1, { message: 'Set the minimum watch minutes', path: ['YOUTUBE_LONG', 'watchMinutes'] }),
  'campaign.customPlatforms': z
    .array(
      z
        .object({
          key: z.string().regex(/^[A-Z][A-Z0-9_]{1,29}$/, 'Key: capital letters, numbers or _'),
          name: z.string().trim().min(2).max(40),
          domains: z.array(customDomain).min(1).max(5),
          enabled: z.boolean(),
          feePaise,
          rewardPaise,
          instructions: z.string().trim().max(500).optional(),
        })
        .strict(),
    )
    .max(20)
    .superRefine((list, ctx) => {
      const keys = new Set<string>();
      const domains = new Set<string>();
      list.forEach((c, i) => {
        if (RESERVED_KEYS.has(c.key) || keys.has(c.key)) ctx.addIssue({ code: 'custom', path: [i, 'key'], message: `The name ${c.name} is already used` });
        keys.add(c.key);
        for (const d of c.domains) {
          if (domains.has(d)) ctx.addIssue({ code: 'custom', path: [i, 'domains'], message: `${d} is used by two apps` });
          domains.add(d);
        }
      });
    }),
  'campaign.platformsEnabled': z
    .object({
      INSTAGRAM: z.boolean(),
      YOUTUBE: z.boolean(),
      FACEBOOK: z.boolean(),
      GOOGLE_REVIEW: z.boolean(),
      X: z.boolean().optional(),
    })
    .strict(),
  'campaign.platformFee': z
    .object({ type: z.enum(['FIXED', 'PERCENT']), value: z.number().int().min(0).max(10_000_000) })
    .strict()
    .refine((v) => v.type === 'FIXED' || v.value <= 100, { message: 'Percent must be 0 to 100', path: ['value'] }),
  'payment.receiver': z
    .object({
      // Empty = not set up yet; the app then cannot start a top-up.
      upiId: z.union([z.literal(''), z.string().trim().regex(/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,64}$/, 'Invalid UPI ID')]),
      payeeName: z.string().trim().max(100),
      bankDetails: z.string().trim().max(500),
    })
    .strict(),
  'topup.minPaise': z.number().int().min(100).max(10_000_000),
  'audit.openingBalance': z
    .object({
      amountPaise: z.number().int().min(-100_000_000_000).max(100_000_000_000),
      asOf: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')]),
    })
    .strict(),
  'withdrawal.minPaise': z.number().int().min(100),
  'withdrawal.maxPaisePerDay': positiveInt,
  'withdrawal.maxOpenRequests': positiveInt.max(50),
  'fraud.clickVelocity.maxClicks': positiveInt,
  'fraud.clickVelocity.windowMinutes': positiveInt.max(1440),
  'fraud.accountsPerIp.maxAccounts': positiveInt,
  'fraud.accountsPerIp.windowHours': positiveInt.max(720),
  'fraud.withdrawalAfterApprovals.minApprovals': positiveInt,
  'fraud.withdrawalAfterApprovals.windowHours': positiveInt.max(720),
  'support.faq': z.array(z.object({ question: z.string().min(3).max(300), answer: z.string().min(1).max(4000) })).max(100),
  'support.contact': z
    .object({
      email: z.union([z.literal(''), z.string().trim().email('Enter a valid email').max(255)]),
      hours: z.string().trim().max(120).default(''),
      businessName: z.string().trim().max(120).optional(),
      address: z.string().trim().max(300).optional(),
      grievanceOfficer: z.string().trim().max(120).optional(),
    })
    .strict(),
  'website.content': (() => {
    const link = z.union([z.literal(''), z.string().trim().max(500).url('Enter a full link starting with https://').startsWith('https://', 'Use a link starting with https://')]);
    const phone = z.union([z.literal(''), z.string().trim().regex(/^\+?[0-9 ]{10,16}$/, 'Enter a phone number like +91 98765 43210')]);
    return z
      .object({
        phone,
        whatsapp: phone,
        instagramUrl: link,
        youtubeUrl: link,
        facebookUrl: link,
        refundUrl: link,
        appUrl: link,
        heroImageUrl: link,
        aboutImageUrl: link,
      })
      .strict();
  })(),
};

export const CONFIG_DESCRIPTIONS: Record<string, string> = {
  'campaign.autoApprove':
    'true: campaigns go live immediately (admins can still pause/cancel). false: campaigns wait for admin approval.',
  'campaign.rewardsPaise': 'Reward paid to each user per app for links without a count, in paise (₹10 = 1000). Allowed ₹1–₹1,000. GOOGLE_VISIT pays for a visit photo on Google campaigns (0 = off); Google reviews themselves are never paid.',
  'campaign.defaultRewardPaise': 'Not used any more (see campaign.rewardsPaise). Reward per user (paise) for campaigns created with only title + reel URL (₹10 = 1000). Allowed ₹1–₹1,000.',
  'campaign.feesPaise': 'Price per campaign link in paise, taken from the influencer\'s wallet when the campaign is created (₹100 = 10000).',
  'payment.receiver': 'Where influencers send money to fill their wallet: UPI ID, name shown in the UPI app, and optional bank details.',
  'audit.openingBalance': 'Bank balance on a start day, typed by the admin. The money audit adds money in and takes away money out from that day.',
  'campaign.countTasks': 'Tasks with a count (Instagram likes, YouTube Short, YouTube Long): on/off, people per link (size), most links per campaign (maxPacks), minimum watch minutes.',
  'campaign.customPlatforms': 'Apps added by the admin: name, websites allowed for links, on/off, price per link and reward per user.',
  'campaign.platformFee': 'Platform fee taken from inside the price, shown to influencers only: FIXED (paise per link) or PERCENT (of the price). 0 = no fee.',
  'campaign.platformsEnabled': 'Which apps influencers can create new campaigns for. Off = hidden for new campaigns; running ones keep going.',
  'topup.minPaise': 'Smallest amount an influencer can add to their wallet in one go (₹100 = 10000).',
  'campaign.defaultBudgetPaise': 'Not used any more: users of one link never get more than its price after the platform fee. Admins can change a campaign\'s budget later.',
  'withdrawal.minPaise': 'Minimum withdrawal amount in paise (₹100 = 10000).',
  'withdrawal.maxPaisePerDay': 'Maximum total withdrawal amount per user per calendar day (IST) in paise.',
  'withdrawal.maxOpenRequests': 'Maximum number of withdrawals a user can have in REQUESTED/APPROVED/PROCESSING at once.',
  'fraud.clickVelocity.maxClicks': 'Raise CLICK_VELOCITY flag when one fingerprint/IP exceeds this many clicks in the window.',
  'fraud.clickVelocity.windowMinutes': 'Window (minutes) for click velocity detection.',
  'fraud.accountsPerIp.maxAccounts': 'Raise MULTI_ACCOUNT_IP flag when more distinct accounts log in from one IP within the window.',
  'fraud.accountsPerIp.windowHours': 'Window (hours) for multi-account-per-IP detection.',
  'fraud.withdrawalAfterApprovals.minApprovals': 'Raise RAPID_WITHDRAWAL flag when a withdrawal follows at least this many approvals in the window.',
  'fraud.withdrawalAfterApprovals.windowHours': 'Window (hours) for rapid-withdrawal detection.',
  'support.faq': 'FAQ entries shown in apps: [{ question, answer }].',
  'support.contact': 'Business name, address, support email, hours and grievance officer, shown in the app and on the Terms and Privacy pages.',
  'website.content': 'Public website: phone, WhatsApp, Instagram / YouTube / Facebook links, refund page, app link and pictures. Empty = not shown.',
};

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { value: unknown; at: number }>();

export async function getConfig<K extends ConfigKey>(key: K): Promise<(typeof CONFIG_DEFAULTS)[K]> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as (typeof CONFIG_DEFAULTS)[K];
  let value: unknown = CONFIG_DEFAULTS[key];
  try {
    const row = await prisma.systemConfig.findUnique({ where: { key } });
    if (row) {
      const validator = CONFIG_VALIDATORS[key];
      const parsed = validator ? validator.safeParse(row.value) : { success: true as const, data: row.value };
      if (parsed.success) value = parsed.data;
    }
  } catch {
    // DB unavailable → defaults
  }
  cache.set(key, { value, at: Date.now() });
  return value as (typeof CONFIG_DEFAULTS)[K];
}

export async function getNumberConfig(key: ConfigKey): Promise<number> {
  return Number(await getConfig(key));
}

export function invalidateConfigCache(key?: string) {
  if (key) cache.delete(key);
  else cache.clear();
}

export async function listConfigs() {
  const rows = await prisma.systemConfig.findMany({ where: { NOT: { key: { startsWith: 'seed.' } } }, orderBy: { key: 'asc' } });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const out = rows.map((r) => ({ key: r.key, value: r.value, description: r.description ?? CONFIG_DESCRIPTIONS[r.key] ?? null, updatedAt: r.updatedAt }));
  // Include known keys not yet persisted so admins can see effective defaults.
  for (const [key, value] of Object.entries(CONFIG_DEFAULTS)) {
    if (!byKey.has(key)) out.push({ key, value: value as Prisma.JsonValue, description: CONFIG_DESCRIPTIONS[key] ?? null, updatedAt: null as unknown as Date });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export function validateConfigValue(key: string, value: unknown): Prisma.InputJsonValue {
  const validator = CONFIG_VALIDATORS[key];
  if (!validator) {
    if (value === null || value === undefined) throw ApiError.validation('value is required');
    return value as Prisma.InputJsonValue;
  }
  const parsed = validator.safeParse(value);
  if (!parsed.success) {
    throw ApiError.validation(`Invalid value for ${key}`, parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return parsed.data as Prisma.InputJsonValue;
}
