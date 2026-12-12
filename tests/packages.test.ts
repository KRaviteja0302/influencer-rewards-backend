import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { bannerBody } from '../src/modules/banners/schema';
import { packageBody } from '../src/modules/packages/schema';
import { assertCanCreate, liveCampaignsLabel, toUsage } from '../src/modules/packages/limits';
import { effectiveStatus } from '../src/modules/packages/service';

const pkg = { name: 'Growth', pricePaise: 149_900, durationDays: 30, maxLiveCampaigns: 5, features: ['Daily report'] };
const banner = { platform: 'YOUTUBE', title: 'Grow your channel' };

describe('package validation', () => {
  it('fills defaults', () => {
    expect(packageBody.parse(pkg)).toMatchObject({ theme: 'VIOLET', sortOrder: 0, isActive: true });
  });

  it.each([
    ['negative price', { pricePaise: -1 }],
    ['fractional paise', { pricePaise: 10.5 }],
    ['zero duration', { durationDays: 0 }],
    ['missing limit', { maxLiveCampaigns: undefined }],
    ['zero limit', { maxLiveCampaigns: 0 }],
    ['blank feature', { features: ['  '] }],
    ['unknown theme', { theme: 'PINK' }],
    ['unknown field', { hacked: true }],
  ])('rejects %s', (_label, patch) => {
    expect(packageBody.safeParse({ ...pkg, ...patch }).success).toBe(false);
  });
});

describe('banner validation', () => {
  it('accepts a banner with no link or image', () => {
    expect(bannerBody.safeParse(banner).success).toBe(true);
    expect(bannerBody.safeParse({ ...banner, linkUrl: null, imageUrl: null }).success).toBe(true);
  });

  it.each(['http://example.com', 'javascript:alert(1)', 'not a url'])('rejects link %s', (linkUrl) => {
    expect(bannerBody.safeParse({ ...banner, linkUrl }).success).toBe(false);
  });
});

describe('campaign limit', () => {
  const starter = { packageName: 'Starter', maxLiveCampaigns: 1 };
  it('no package → no campaigns', () => {
    expect(toUsage(null, 0)).toMatchObject({ max: 0, canCreate: false });
    expect(() => assertCanCreate(toUsage(null, 0))).toThrow(/Choose a package first/);
  });
  it('allows up to the limit at one time', () => {
    expect(toUsage(starter, 0).canCreate).toBe(true);
    expect(toUsage(starter, 1).canCreate).toBe(false);
    expect(() => assertCanCreate(toUsage(starter, 1))).toThrow(/Starter package allows 1 live campaign\./);
    expect(toUsage({ packageName: 'Business', maxLiveCampaigns: null }, 500).canCreate).toBe(true);
  });
  it('names the limit', () => {
    expect([1, 5, null].map(liveCampaignsLabel)).toEqual(['1 live campaign', '5 live campaigns', 'Unlimited live campaigns']);
  });
});

describe('effectiveStatus', () => {
  const now = new Date('2026-01-10T00:00:00Z');
  it('reports a finished package as EXPIRED and leaves others alone', () => {
    expect(effectiveStatus({ status: 'ACTIVE', endsAt: new Date('2026-01-09T00:00:00Z') }, now)).toBe('EXPIRED');
    expect(effectiveStatus({ status: 'ACTIVE', endsAt: new Date('2026-01-11T00:00:00Z') }, now)).toBe('ACTIVE');
    expect(effectiveStatus({ status: 'PENDING', endsAt: null }, now)).toBe('PENDING');
  });
});

describe('routes need a login', () => {
  const app = createApp();
  it.each(['/packages', '/packages/me', '/banners', '/admin/packages', '/admin/banners', '/admin/package-requests'])('GET %s → 401', async (path) => {
    expect((await request(app).get(`/api/v1${path}`)).status).toBe(401);
  });
});
