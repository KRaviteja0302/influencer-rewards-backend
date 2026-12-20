import type { RewardRule } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { otpRequestBody, otpVerifyBody, passwordBody } from '../src/modules/auth/schema';
import { createCampaignBody } from '../src/modules/campaigns/schema';
import { defaultActivity, detectPlatform, platformName, setCustomPlatforms } from '../src/modules/campaigns/platform';
import { validateConfigValue } from '../src/services/systemConfig';
import { allowedCounts, countPricePaise, countTaskActivity, enabledTasksFor, targetLabel } from '../src/modules/campaigns/countTasks';
import { platformFeeOn } from '../src/modules/campaigns/fees';
import { availableSlots, batchOf } from '../src/modules/slots/allocation';
import { canTransition, computeAutoStatus } from '../src/modules/campaigns/status';
import { createSubmissionBody } from '../src/modules/activities/schema';
import { validateActivitiesAgainstRules } from '../src/modules/rewards/service';
import { createWithdrawalBody } from '../src/modules/withdrawals/schema';
import { updateProfileBody } from '../src/modules/users/schema';
import { detectImageMime } from '../src/lib/storage';
import { maskAccountNumber, maskPhone, serialize } from '../src/utils/response';
import { normalizeIndianPhone } from '../src/utils/phone';
import { paginationQuery } from '../src/utils/pagination';
import { severityFor } from '../src/modules/fraud/service';
import { startOfIstDay } from '../src/modules/withdrawals/service';

describe('phone normalisation', () => {
  it.each([
    ['9876543210', '+919876543210'],
    ['+919876543210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['09876543210', '+919876543210'],
    ['+91 98765-43210', '+919876543210'],
  ])('%s → %s', (input, out) => expect(normalizeIndianPhone(input)).toBe(out));

  it.each(['12345', '5876543210', '+14155550123', '98765432101', 'abcdefghij', ''])('rejects %s', (input) => {
    expect(normalizeIndianPhone(input)).toBeNull();
  });

  it('otp schemas normalise and validate', () => {
    expect(otpRequestBody.parse({ phone: '9876543210' })).toEqual({ phone: '+919876543210' });
    expect(otpRequestBody.safeParse({ phone: '123' }).success).toBe(false);
    expect(otpVerifyBody.safeParse({ phone: '9876543210', code: '12345' }).success).toBe(false);
    expect(otpVerifyBody.safeParse({ phone: '9876543210', code: '123456', role: 'ADMIN' }).success).toBe(false);
    expect(otpVerifyBody.parse({ phone: '9876543210', code: '123456', role: 'INFLUENCER' }).role).toBe('INFLUENCER');
  });

  it('passwords need 8+ chars, a letter and a digit', () => {
    expect(passwordBody.safeParse({ newPassword: 'short1' }).success).toBe(false);
    expect(passwordBody.safeParse({ newPassword: 'onlyletters' }).success).toBe(false);
    expect(passwordBody.safeParse({ newPassword: 'goodpass123' }).success).toBe(true);
  });
});

describe('campaign validation', () => {
  const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const base = {
    title: 'Diwali reel promo',
    description: 'Watch and like our Diwali reel to earn rewards.',
    reelUrl: 'https://www.instagram.com/reel/Cxyz123/',
    startDate: future(1),
    endDate: future(10),
    budgetPaise: 100_000,
    activities: [{ type: 'LIKE', title: 'Like the reel', rewardPaise: 500 }],
  };

  it('accepts a valid campaign', () => {
    expect(createCampaignBody.safeParse(base).success).toBe(true);
  });

  it.each([
    ['https://www.instagram.com/reel/Cxyz123/', 'INSTAGRAM'],
    ['https://youtu.be/dQw4w9WgXcQ', 'YOUTUBE'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'YOUTUBE'],
    ['https://m.youtube.com/shorts/abc123', 'YOUTUBE'],
    ['https://www.youtube.com/@channel', 'YOUTUBE'],
    ['https://www.facebook.com/page/posts/123', 'FACEBOOK'],
    ['https://fb.watch/abc/', 'FACEBOOK'],
    ['https://g.page/r/CabcDEF/review', 'GOOGLE_REVIEW'],
    ['https://maps.app.goo.gl/abc123', 'GOOGLE_REVIEW'],
    ['https://search.google.com/local/writereview?placeid=ChIJ', 'GOOGLE_REVIEW'],
    ['https://www.google.com/maps/place/Cafe', 'GOOGLE_REVIEW'],
    ['https://x.com/someone/status/1234567890', 'X'],
    ['https://twitter.com/someone', 'X'],
    ['https://mobile.twitter.com/some_one/status/99/', 'X'],
  ])('recognises %s as %s', (reelUrl, platform) => {
    expect(detectPlatform(reelUrl)).toBe(platform);
    expect(createCampaignBody.safeParse({ title: 'My post', reelUrl }).success).toBe(true);
  });

  it.each([
    'https://www.youtube.com/redirect?q=https://evil.com',
    'https://youtube.com/',
    'https://www.facebook.com/l.php?u=https://evil.com',
    'https://l.facebook.com/l.php?u=https://evil.com',
    'https://www.google.com/url?q=https://evil.com',
    'https://www.google.com/maps/../url?q=https://evil.com',
    'https://www.google.com/mapsfoo',
    'https://goo.gl/abc',
    'http://youtu.be/abc',
    'https://youtube.com.evil.com/watch?v=1',
    'https://youtube.com@evil.com/watch',
    'https://x.com/i/redirect?url=https://evil.com',
    'https://x.com/intent/tweet?url=https://evil.com',
    'https://t.co/abc',
    'https://x.com/',
    'https://twitter.com/share?url=https://evil.com',
  ])('refuses %s', (url) => expect(detectPlatform(url)).toBeNull());

  it('Google review activity never carries a reward', () => {
    expect(defaultActivity('GOOGLE_REVIEW', 2000).rewardPaise).toBe(0);
    expect(defaultActivity('YOUTUBE', 2000)).toMatchObject({ rewardPaise: 2000, requiresEvidence: true, maxPerUser: 1 });
  });

  it('only allows https links of known platforms (no open redirect)', () => {
    for (const reelUrl of ['https://evil.com/reel/1', 'http://instagram.com/reel/1', 'javascript:alert(1)', 'https://instagram.com.evil.com/x']) {
      expect(createCampaignBody.safeParse({ ...base, reelUrl }).success).toBe(false);
    }
  });

  it('rejects endDate before startDate, empty activities, fractional reward', () => {
    expect(createCampaignBody.safeParse({ ...base, endDate: future(0.5) }).success).toBe(false);
    expect(createCampaignBody.safeParse({ ...base, activities: [] }).success).toBe(false);
    expect(createCampaignBody.safeParse({ ...base, activities: [{ type: 'LIKE', title: 'x y', rewardPaise: 1.5 }] }).success).toBe(false);
    // reward > budget is checked in the service (budget/reward may come from config defaults)
  });

  it('accepts the simple form: only title + reel URL', () => {
    const simple = createCampaignBody.safeParse({ title: 'My reel', reelUrl: 'https://www.instagram.com/reel/Cxyz123/' });
    expect(simple.success).toBe(true);
    expect(createCampaignBody.safeParse({ title: 'My reel' }).success).toBe(false);
    expect(createCampaignBody.safeParse({ reelUrl: 'https://www.instagram.com/reel/Cxyz123/' }).success).toBe(false);
  });

  const rule = (over: Partial<RewardRule>): RewardRule => ({
    id: 'r', activityType: 'LIKE', defaultRewardPaise: 300n, minRewardPaise: 100n, maxRewardPaise: 2000n,
    requiresEvidence: true, isEnabled: true, createdAt: new Date(), updatedAt: new Date(), ...over,
  });

  it('enforces reward rules (min/max/enabled) and evidence requirement', () => {
    const rules = new Map([
      ['LIKE', rule({})],
      ['WATCH_REEL', rule({ activityType: 'WATCH_REEL', requiresEvidence: false })],
      ['SHARE', rule({ activityType: 'SHARE', isEnabled: false })],
    ] as const);
    expect(validateActivitiesAgainstRules([{ type: 'LIKE', rewardPaise: 500, requiresEvidence: false }], rules)).toEqual([true]);
    expect(validateActivitiesAgainstRules([{ type: 'WATCH_REEL', rewardPaise: 500 }], rules)).toEqual([false]);
    expect(() => validateActivitiesAgainstRules([{ type: 'LIKE', rewardPaise: 50 }], rules)).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    expect(() => validateActivitiesAgainstRules([{ type: 'LIKE', rewardPaise: 5000 }], rules)).toThrow();
    expect(() => validateActivitiesAgainstRules([{ type: 'SHARE', rewardPaise: 500 }], rules)).toThrow();
    expect(() => validateActivitiesAgainstRules([{ type: 'FOLLOW', rewardPaise: 500 }], rules)).toThrow();
  });

  it('auto status: APPROVED → ACTIVE at start, → COMPLETED after end', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const c = (status: 'APPROVED' | 'ACTIVE' | 'PAUSED' | 'PENDING_APPROVAL', s: string, e: string) => ({ status, startDate: new Date(s), endDate: new Date(e) });
    expect(computeAutoStatus(c('APPROVED', '2026-06-15T00:00:00Z', '2026-06-20T00:00:00Z'), now)).toBe('ACTIVE');
    expect(computeAutoStatus(c('APPROVED', '2026-06-16T00:00:00Z', '2026-06-20T00:00:00Z'), now)).toBeNull();
    expect(computeAutoStatus(c('ACTIVE', '2026-06-01T00:00:00Z', '2026-06-15T11:59:59Z'), now)).toBe('COMPLETED');
    expect(computeAutoStatus(c('PAUSED', '2026-06-01T00:00:00Z', '2026-06-15T11:00:00Z'), now)).toBe('COMPLETED');
    expect(computeAutoStatus(c('APPROVED', '2026-06-01T00:00:00Z', '2026-06-10T00:00:00Z'), now)).toBe('COMPLETED');
    expect(computeAutoStatus(c('PENDING_APPROVAL', '2026-06-01T00:00:00Z', '2026-06-10T00:00:00Z'), now)).toBeNull();
  });

  it('transition rules per actor', () => {
    expect(canTransition('PENDING_APPROVAL', 'APPROVED', 'ADMIN')).toBe(true);
    expect(canTransition('PENDING_APPROVAL', 'APPROVED', 'OWNER')).toBe(false);
    expect(canTransition('ACTIVE', 'PAUSED', 'OWNER')).toBe(true);
    expect(canTransition('COMPLETED', 'ACTIVE', 'ADMIN')).toBe(false);
    expect(canTransition('CANCELLED', 'ACTIVE', 'OWNER')).toBe(false);
  });
});

describe('withdrawal validation', () => {
  it('UPI requires a valid UPI id', () => {
    expect(createWithdrawalBody.safeParse({ amountPaise: 10_000, method: 'UPI', upiId: 'ravi@okaxis' }).success).toBe(true);
    expect(createWithdrawalBody.safeParse({ amountPaise: 10_000, method: 'UPI' }).success).toBe(false);
    expect(createWithdrawalBody.safeParse({ amountPaise: 10_000, method: 'UPI', upiId: 'not-a-upi' }).success).toBe(false);
  });

  it('bank transfer requires holder, 9–18 digit account and IFSC', () => {
    const ok = { amountPaise: 10_000, method: 'BANK_TRANSFER', accountHolder: 'Ravi Kumar', accountNumber: '123456789012', ifsc: 'hdfc0001234' };
    const parsed = createWithdrawalBody.parse(ok);
    expect(parsed.ifsc).toBe('HDFC0001234');
    expect(createWithdrawalBody.safeParse({ ...ok, ifsc: 'HDFC1234' }).success).toBe(false);
    expect(createWithdrawalBody.safeParse({ ...ok, accountNumber: '12AB' }).success).toBe(false);
    expect(createWithdrawalBody.safeParse({ ...ok, amountPaise: -1 }).success).toBe(false);
    expect(createWithdrawalBody.safeParse({ ...ok, amountPaise: 100.5 }).success).toBe(false);
  });

  it('IST day boundary', () => {
    // 2026-03-10 20:00 UTC = 2026-03-11 01:30 IST → IST day starts 2026-03-10 18:30 UTC
    expect(startOfIstDay(new Date('2026-03-10T20:00:00Z')).toISOString()).toBe('2026-03-10T18:30:00.000Z');
    expect(startOfIstDay(new Date('2026-03-10T10:00:00Z')).toISOString()).toBe('2026-03-09T18:30:00.000Z');
  });
});

describe('misc validation', () => {
  it('submission multipart fields', () => {
    const ok = createSubmissionBody.parse({ campaignId: '11111111-1111-4111-8111-111111111111', activityId: '22222222-2222-4222-8222-222222222222', instagramUsername: '@ravi.k', note: '' });
    expect(ok.instagramUsername).toBe('ravi.k');
    expect(ok.note).toBeUndefined();
    expect(createSubmissionBody.safeParse({ campaignId: 'x', activityId: 'y' }).success).toBe(false);
  });

  it('profile fields', () => {
    expect(updateProfileBody.safeParse({ upiId: 'ravi@ybl', instagramHandle: '@ravi_k' }).success).toBe(true);
    expect(updateProfileBody.safeParse({ dateOfBirth: '2020-01-01' }).success).toBe(false);
    expect(updateProfileBody.safeParse({ role: 'ADMIN' }).success).toBe(false); // strict: no privilege escalation
  });

  it('pagination caps limit at 100', () => {
    expect(paginationQuery.parse({})).toMatchObject({ page: 1, limit: 20, order: 'desc' });
    expect(paginationQuery.safeParse({ limit: '101' }).success).toBe(false);
    expect(paginationQuery.parse({ page: '3', limit: '50' })).toMatchObject({ page: 3, limit: 50 });
  });

  it('masks phone and account numbers; serialises BigInt as number', () => {
    expect(maskPhone('+919876543210')).toBe('+91 ******3210');
    expect(maskAccountNumber('123456789012')).toBe('XXXXXXXX9012');
    expect(serialize({ a: 10n, b: [1n] })).toEqual({ a: 10, b: [1] });
  });

  it('detects real image types from magic bytes', () => {
    expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(detectImageMime(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))).toBe('image/webp');
    expect(detectImageMime(Buffer.from('<?php echo 1; ?>'))).toBeNull();
  });

  it('fraud severity escalates with the threshold multiple', () => {
    expect(severityFor(21, 20)).toBe('MEDIUM');
    expect(severityFor(60, 20)).toBe('HIGH');
    expect(severityFor(100, 20)).toBe('CRITICAL');
  });
});

describe('apps added by the admin', () => {
  const snap = { key: 'SNAPCHAT', name: 'Snapchat', domains: ['snapchat.com'], enabled: true, feePaise: 5000, rewardPaise: 500 };
  beforeAll(() => setCustomPlatforms([snap]));
  afterAll(() => setCustomPlatforms([]));

  it.each(['https://www.snapchat.com/add/someone', 'https://story.snapchat.com/s/abc', 'https://snapchat.com/spotlight/xyz?share_id=1'])('accepts %s', (u) =>
    expect(detectPlatform(u)).toBe('SNAPCHAT'));

  it.each([
    'https://snapchat.com/redirect?to=x',
    'https://snapchat.com/a?url=https://evil.com',
    'https://snapchat.com/a?u=https%3A%2F%2Fevil.com',
    'https://snapchat.com//evil.com',
    'https://snapchat.com.evil.com/a',
    'https://evilsnapchat.com/a',
    'http://snapchat.com/a',
  ])('refuses %s', (u) => expect(detectPlatform(u)).toBeNull());

  it('names and default task use the admin name', () => {
    expect(platformName('SNAPCHAT')).toBe('Snapchat');
    expect(platformName('GONE')).toBe('Link');
    expect(defaultActivity('SNAPCHAT', 500)).toMatchObject({ title: 'Open the link on Snapchat', rewardPaise: 500 });
  });

  it('checks what the admin saves', () => {
    const ok = validateConfigValue('campaign.customPlatforms', [{ ...snap, domains: ['https://www.Snapchat.com/'] }]) as { domains: string[] }[];
    expect(ok[0].domains).toEqual(['snapchat.com']);
    for (const bad of [
      [{ ...snap, key: 'INSTAGRAM' }],
      [{ ...snap, domains: ['bit.ly'] }],
      [{ ...snap, domains: ['m.youtube.com'] }],
      [{ ...snap, domains: ['localhost'] }],
      [snap, { ...snap, key: 'SNAP2' }],
    ]) {
      expect(() => validateConfigValue('campaign.customPlatforms', bad)).toThrow();
    }
  });
});

describe('count-based campaigns', () => {
  const tasks = {
    INSTAGRAM_LIKE: { enabled: true, size: 50, pricePaise: 2000, rewardPaise: 25, maxPacks: 3 },
    YOUTUBE_SHORT: { enabled: false, size: 50, pricePaise: 2000, rewardPaise: 25, maxPacks: 1 },
    YOUTUBE_LONG: { enabled: true, size: 20, pricePaise: 2000, rewardPaise: 60, maxPacks: 1, watchMinutes: 15 },
  };
  it('admin settings are checked', () => {
    expect(() => validateConfigValue('campaign.countTasks', tasks)).not.toThrow();
    expect(() => validateConfigValue('campaign.countTasks', { ...tasks, INSTAGRAM_LIKE: { enabled: true, size: 20, maxPacks: 1 } })).not.toThrow();
    expect(() => validateConfigValue('campaign.countTasks', { ...tasks, INSTAGRAM_LIKE: { ...tasks.INSTAGRAM_LIKE, maxPacks: 0 } })).toThrow();
    expect(() => validateConfigValue('campaign.countTasks', { ...tasks, INSTAGRAM_LIKE: { ...tasks.INSTAGRAM_LIKE, size: 0 } })).toThrow();
    expect(() => validateConfigValue('campaign.countTasks', { ...tasks, YOUTUBE_LONG: { ...tasks.YOUTUBE_LONG, watchMinutes: undefined } })).toThrow();
  });
  it('old settings (price per person) become a price per link', () => {
    const old = {
      INSTAGRAM_LIKE: { enabled: true, pricePaise: 40, rewardPaise: 25, min: 50, max: 1000 },
      YOUTUBE_SHORT: { enabled: false, pricePaise: 40, rewardPaise: 25, min: 50, max: 1000 },
      YOUTUBE_LONG: { enabled: false, pricePaise: 100, rewardPaise: 60, min: 20, max: 500, watchMinutes: 15 },
    };
    const v = validateConfigValue('campaign.countTasks', old) as unknown as typeof tasks;
    expect(v.INSTAGRAM_LIKE).toEqual({ enabled: true, size: 50, pricePaise: 2000, rewardPaise: 25, maxPacks: 20 });
    expect(v.YOUTUBE_LONG).toEqual({ enabled: false, size: 20, pricePaise: 2000, rewardPaise: 60, maxPacks: 25, watchMinutes: 15 });
  });
  it('price per link: 50 likes ₹20, 100 likes ₹40, other counts refused', () => {
    expect(allowedCounts(tasks.INSTAGRAM_LIKE)).toEqual([50, 100, 150]);
    expect(countPricePaise(tasks.INSTAGRAM_LIKE, 50)).toBe(2000);
    expect(countPricePaise(tasks.INSTAGRAM_LIKE, 100)).toBe(4000);
    expect(countPricePaise(tasks.INSTAGRAM_LIKE, 75)).toBeNull();
    expect(countPricePaise(tasks.INSTAGRAM_LIKE, 200)).toBeNull();
    expect(countPricePaise(tasks.YOUTUBE_SHORT, 100)).toBeNull();
  });
  it('tasks per app and what users do', () => {
    expect(enabledTasksFor('INSTAGRAM', tasks)).toEqual(['INSTAGRAM_LIKE']);
    expect(enabledTasksFor('YOUTUBE', tasks)).toEqual(['YOUTUBE_LONG']);
    expect(enabledTasksFor('GOOGLE_REVIEW', tasks)).toEqual([]);
    expect(countTaskActivity('YOUTUBE_LONG', tasks.YOUTUBE_LONG, 1000)).toMatchObject({ title: 'Like, comment and watch 15 minutes', rewardPaise: 1000, maxPerUser: 1 });
    expect(targetLabel('INSTAGRAM_LIKE', 100)).toBe('100 likes & comments');
  });
  it('create body accepts a target', () => {
    const ok = createCampaignBody.safeParse({ title: 'My post', reelUrl: 'https://www.instagram.com/reel/abc/', target: { task: 'INSTAGRAM_LIKE', count: 100 } });
    expect(ok.success).toBe(true);
    expect(createCampaignBody.safeParse({ title: 'My post', reelUrl: 'https://www.instagram.com/reel/abc/', target: { task: 'TIKTOK', count: 1 } }).success).toBe(false);
  });
});

describe('platform fee and slot maths', () => {
  it('fixed or percent, never on a free link', () => {
    expect(platformFeeOn(10_000n, { type: 'FIXED', value: 500 })).toBe(500n);
    expect(platformFeeOn(10_000n, { type: 'PERCENT', value: 10 })).toBe(1_000n);
    expect(platformFeeOn(255n, { type: 'PERCENT', value: 10 })).toBe(26n);
    expect(platformFeeOn(0n, { type: 'FIXED', value: 500 })).toBe(0n);
    expect(platformFeeOn(300n, { type: 'FIXED', value: 500 })).toBe(300n);
    expect(() => validateConfigValue('campaign.platformFee', { type: 'PERCENT', value: 10 })).not.toThrow();
    expect(() => validateConfigValue('campaign.platformFee', { type: 'PERCENT', value: 101 })).toThrow();
    expect(() => validateConfigValue('campaign.platformFee', { type: 'FIXED', value: -1 })).toThrow();
  });
  it('available = total - completed - reserved; slot 51 is in batch 2', () => {
    expect(availableSlots({ totalSlots: 50, completedSlots: 10, reservedSlots: 25 })).toBe(15);
    expect([1, 50, 51, 100, 101].map((n) => batchOf(n, 50))).toEqual([1, 1, 2, 2, 3]);
  });
});
