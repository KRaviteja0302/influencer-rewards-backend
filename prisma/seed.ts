/**
 * Seeds reference data only — no fake users or campaigns.
 *  - reward_rules for every ActivityType
 *  - default system_configs (withdrawal limits, fraud thresholds, support FAQ)
 *  - sample packages and banners (first run only; admins edit them in the web panel)
 *  - a super admin from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD / SEED_ADMIN_PHONE
 * Idempotent: safe to run repeatedly. Existing config values and rules are NOT overwritten.
 */
import 'dotenv/config';
import bcrypt from 'bcrypt';
import { PrismaClient, type ActivityType, type Prisma } from '@prisma/client';
import { normalizeIndianPhone } from '../src/utils/phone';

const prisma = new PrismaClient();

const REWARD_RULES: Record<ActivityType, { def: number; min: number; max: number; evidence: boolean }> = {
  LINK_CLICK: { def: 200, min: 100, max: 2_000, evidence: true }, // ₹2 (₹1–₹20)
  WATCH_REEL: { def: 300, min: 100, max: 2_000, evidence: true }, // ₹3
  LIKE: { def: 300, min: 100, max: 2_000, evidence: true }, // ₹3
  COMMENT: { def: 500, min: 200, max: 5_000, evidence: true }, // ₹5
  SHARE: { def: 1_000, min: 300, max: 10_000, evidence: true }, // ₹10
  FOLLOW: { def: 1_000, min: 300, max: 10_000, evidence: true }, // ₹10
  SAVE: { def: 500, min: 200, max: 5_000, evidence: true }, // ₹5
  CUSTOM: { def: 2_000, min: 100, max: 100_000, evidence: true }, // ₹20 (₹1–₹1,000)
};

const FAQ = [
  {
    question: 'How do I earn rewards?',
    answer:
      'Open a live campaign, complete an activity (for example watch a reel on Instagram or a video on YouTube) and submit proof with a clear screenshot. Our team reviews every submission; once approved, the reward moves to your available wallet balance.',
  },
  {
    question: 'Why is my reward showing as "pending"?',
    answer:
      'Rewards stay pending until an admin verifies your screenshot. Reviews usually finish within 24–48 hours. If a submission is rejected you will see the reason in the app and the pending amount is removed.',
  },
  {
    question: 'Do link clicks earn money automatically?',
    answer:
      'No. Clicking a campaign link only opens the post and is counted for the influencer’s analytics. Rewards are paid only for activities you submit and that our team approves.',
  },
  {
    question: 'What kind of screenshot should I upload?',
    answer:
      'Upload an uncropped JPG, PNG or WEBP screenshot (max 5 MB, up to 3 per submission) that clearly shows your account name and the completed action. Edited, reused or someone else’s screenshots are rejected and may lead to account suspension.',
  },
  {
    question: 'What is the minimum withdrawal amount?',
    answer:
      'You can withdraw once your available balance is at least ₹100. Withdrawals are paid to your UPI ID or Indian bank account (account number + IFSC). There is also a daily withdrawal limit shown in the app.',
  },
  {
    question: 'How long do withdrawals take?',
    answer:
      'Withdrawal requests are reviewed by our finance team and are normally paid within 1–3 working days. When paid you receive a notification with the UTR/reference number that you can verify in your bank or UPI app.',
  },
  {
    question: 'My withdrawal was rejected. What happens to my money?',
    answer:
      'The full amount is returned to your available wallet balance immediately and the reason is shown on the withdrawal. Please correct the UPI ID or bank details and request again.',
  },
  {
    question: 'Can I create more than one account?',
    answer:
      'No. Each person may hold only one account linked to their own mobile number. Multiple accounts, fake engagement or automated activity are detected by our fraud checks and lead to suspension and forfeiture of rewards.',
  },
  {
    question: 'How do I become an influencer on the platform?',
    answer:
      'Go to Profile → Become an influencer, enter your Instagram handle and profile link. Our team verifies the account; once verified you can create campaigns with a budget and reward activities from the web dashboard.',
  },
  {
    question: 'How do I delete my account or download my data?',
    answer:
      'Go to Profile → Privacy. You can download a copy of your data at any time or request account deletion. Deletion removes your personal details; transaction records are kept as required by Indian law.',
  },
];

const CONFIGS: { key: string; value: Prisma.InputJsonValue; description: string }[] = [
  { key: 'withdrawal.minPaise', value: 10_000, description: 'Minimum withdrawal amount in paise (₹100 = 10000).' },
  { key: 'withdrawal.maxPaisePerDay', value: 5_000_000, description: 'Maximum total withdrawal amount per user per calendar day (IST) in paise (₹50,000).' },
  { key: 'withdrawal.maxOpenRequests', value: 3, description: 'Maximum number of withdrawals a user can have in progress at once.' },
  { key: 'fraud.clickVelocity.maxClicks', value: 20, description: 'Raise CLICK_VELOCITY flag when one fingerprint exceeds this many clicks in the window.' },
  { key: 'fraud.clickVelocity.windowMinutes', value: 10, description: 'Window (minutes) for click velocity detection.' },
  { key: 'fraud.accountsPerIp.maxAccounts', value: 5, description: 'Raise MULTI_ACCOUNT_IP flag when more distinct accounts sign in from one IP in the window.' },
  { key: 'fraud.accountsPerIp.windowHours', value: 24, description: 'Window (hours) for multi-account-per-IP detection.' },
  { key: 'fraud.withdrawalAfterApprovals.minApprovals', value: 10, description: 'Raise RAPID_WITHDRAWAL flag when a withdrawal follows at least this many approvals in the window.' },
  { key: 'fraud.withdrawalAfterApprovals.windowHours', value: 24, description: 'Window (hours) for rapid-withdrawal detection.' },
  { key: 'support.faq', value: FAQ, description: 'FAQ entries shown in apps: [{ question, answer }].' },
  {
    key: 'support.contact',
    value: { email: process.env.SUPPORT_EMAIL ?? 'support@example.com', hours: 'Mon–Sat, 10:00–18:00 IST' },
    description: 'Support contact details shown in apps.',
  },
];

const ALL_PERMISSIONS = [
  'USERS_MANAGE',
  'INFLUENCERS_MANAGE',
  'CAMPAIGNS_MANAGE',
  'VERIFICATIONS_MANAGE',
  'WALLETS_MANAGE',
  'WITHDRAWALS_MANAGE',
  'FRAUD_MANAGE',
  'NOTIFICATIONS_MANAGE',
  'CONFIG_MANAGE',
  'ADMINS_MANAGE',
  'AUDIT_VIEW',
  'REPORTS_VIEW',
] as const;

async function seedRewardRules() {
  for (const [type, r] of Object.entries(REWARD_RULES) as [ActivityType, (typeof REWARD_RULES)[ActivityType]][]) {
    await prisma.rewardRule.upsert({
      where: { activityType: type },
      create: {
        activityType: type,
        defaultRewardPaise: BigInt(r.def),
        minRewardPaise: BigInt(r.min),
        maxRewardPaise: BigInt(r.max),
        requiresEvidence: r.evidence,
        isEnabled: true,
      },
      update: {},
    });
  }
  console.warn(`✔ reward_rules: ${Object.keys(REWARD_RULES).length} activity types`);
}

async function seedConfigs() {
  for (const c of CONFIGS) {
    await prisma.systemConfig.upsert({
      where: { key: c.key },
      create: { key: c.key, value: c.value, description: c.description },
      update: { description: c.description },
    });
  }
  console.warn(`✔ system_configs: ${CONFIGS.length} keys`);
}

/** Sample cards so the app is not empty on day one. Edit or delete them in the admin panel. */
const SAMPLE_PACKAGES: Prisma.PackageCreateManyInput[] = [
  {
    name: 'Starter',
    tagline: 'Try it out with your first reel',
    pricePaise: 49_900n,
    durationDays: 30,
    maxLiveCampaigns: 1,
    theme: 'OCEAN',
    sortOrder: 1,
    features: ['Click tracking link', 'Basic report', 'Email support'],
  },
  {
    name: 'Growth',
    tagline: 'For creators posting every week',
    pricePaise: 149_900n,
    durationDays: 30,
    theme: 'VIOLET',
    badge: 'Most popular',
    sortOrder: 2,
    maxLiveCampaigns: 5,
    features: ['Instagram Reels and YouTube promotion', 'Daily click report', 'Priority review'],
  },
  {
    name: 'Pro',
    tagline: 'Reach people on every platform',
    pricePaise: 399_900n,
    durationDays: 90,
    theme: 'SUNSET',
    badge: 'Best value',
    sortOrder: 3,
    maxLiveCampaigns: 15,
    features: ['Instagram, YouTube and Facebook', 'Home screen banner', 'Phone support'],
  },
  {
    name: 'Business',
    tagline: 'For brands and local shops',
    pricePaise: 999_900n,
    durationDays: 180,
    theme: 'NIGHT',
    sortOrder: 4,
    maxLiveCampaigns: null,
    features: ['All platforms', 'Google review link for your customers', 'Dedicated manager'],
  },
];

const SAMPLE_BANNERS: Prisma.BannerCreateManyInput[] = [
  { platform: 'INSTAGRAM_REELS', title: 'Get more eyes on your Reels', subtitle: 'Share your reel with our community', sortOrder: 1 },
  { platform: 'YOUTUBE', title: 'Grow your YouTube channel', subtitle: 'Promote your Shorts and videos', sortOrder: 2 },
  { platform: 'FACEBOOK', title: 'Reach more people on Facebook', subtitle: 'Bring visitors to your page and posts', sortOrder: 3 },
  { platform: 'GOOGLE_REVIEW', title: 'Ask customers for a Google review', subtitle: 'Share one link with people who visited you', sortOrder: 4 },
];

/** Runs once (marked in system_configs), so cards an admin deletes do not come back on restart. */
async function seedSamples() {
  const key = 'seed.samplesAdded';
  if (await prisma.systemConfig.findUnique({ where: { key } })) return;
  await prisma.$transaction(async (tx) => {
    if ((await tx.package.count()) === 0) await tx.package.createMany({ data: SAMPLE_PACKAGES });
    if ((await tx.banner.count()) === 0) await tx.banner.createMany({ data: SAMPLE_BANNERS });
    await tx.systemConfig.create({ data: { key, value: true, description: 'Internal marker: sample packages and banners were added once.' } });
  });
  console.warn(`✔ samples: ${SAMPLE_PACKAGES.length} packages, ${SAMPLE_BANNERS.length} banners`);
}

async function seedSuperAdmin() {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  const rawPhone = process.env.SEED_ADMIN_PHONE;
  const name = process.env.SEED_ADMIN_NAME?.trim() || 'Super Admin';
  if (!email || !password || !rawPhone) {
    console.warn('… super admin skipped (set SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD and SEED_ADMIN_PHONE)');
    return;
  }
  const phone = normalizeIndianPhone(rawPhone);
  if (!phone) throw new Error('SEED_ADMIN_PHONE must be a valid Indian mobile number');
  if (password.length < 10 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new Error('SEED_ADMIN_PASSWORD must be ≥ 10 characters and contain letters and digits');
  }
  const rounds = Number(process.env.BCRYPT_ROUNDS ?? 12);
  const passwordHash = await bcrypt.hash(password, rounds);

  const existing = await prisma.user.findFirst({ where: { OR: [{ email }, { phone }] }, include: { adminUser: true } });
  if (existing) {
    if (existing.role !== 'ADMIN') throw new Error(`A non-admin user already uses ${email} or ${phone}`);
    await prisma.user.update({
      where: { id: existing.id },
      data: {
        status: 'ACTIVE',
        adminUser: existing.adminUser
          ? { update: { isSuperAdmin: true, permissions: [...ALL_PERMISSIONS] } }
          : { create: { fullName: name, isSuperAdmin: true, permissions: [...ALL_PERMISSIONS] } },
      },
    });
    console.warn(`✔ super admin exists: ${existing.email ?? email} (password unchanged)`);
    return;
  }
  const user = await prisma.user.create({
    data: {
      email,
      phone,
      passwordHash,
      role: 'ADMIN',
      profile: { create: { fullName: name } },
      wallet: { create: {} },
      adminUser: { create: { fullName: name, isSuperAdmin: true, permissions: [...ALL_PERMISSIONS] } },
    },
  });
  await prisma.auditLog.create({
    data: { actorId: null, action: 'ADMIN_SEEDED', entityType: 'USER', entityId: user.id, after: { email, isSuperAdmin: true } },
  });
  console.warn(`✔ super admin created: ${email}`);
}

async function main() {
  await seedRewardRules();
  await seedConfigs();
  await seedSamples();
  await seedSuperAdmin();
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
