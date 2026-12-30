import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** Website contact form and settings against a real PostgreSQL. Needs TEST_DATABASE_URL (…test…), else skipped. */
const url = process.env.TEST_DATABASE_URL;
const usable = !!url && /\/[^/?]*test[^/?]*(\?|$)/.test(url);

describe.skipIf(!usable)('Website (PostgreSQL)', () => {
  let db: typeof import('../src/lib/prisma').prisma;
  let web: typeof import('../src/modules/website/service');
  let config: typeof import('../src/services/systemConfig');
  const actor = { actorId: null, actorRole: null, ip: '10.0.0.1', userAgent: 'test' };
  const body = {
    name: 'Asha Rao',
    email: 'asha@shop.in',
    phone: '+91 98765 43210',
    company: 'Asha Sarees',
    service: 'Instagram Marketing' as const,
    message: 'We want to grow our Instagram page.',
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    db = (await import('../src/lib/prisma')).prisma;
    web = await import('../src/modules/website/service');
    config = await import('../src/services/systemConfig');
  });
  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE website_enquiries, system_configs, audit_logs CASCADE');
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it('saves a contact message, lists it for the admin and marks it done', async () => {
    expect(await web.createEnquiry(body, actor)).toEqual({ received: true });
    const { data, meta } = await web.adminList({ page: 1, limit: 20, order: 'desc', status: 'NEW' } as never);
    expect(meta.total).toBe(1);
    expect(data[0]).toMatchObject({ name: 'Asha Rao', phone: '+919876543210', company: 'Asha Sarees', status: 'NEW' });
    const done = await web.markDone(data[0]!.id, actor);
    expect(done.status).toBe('DONE');
    expect(done.handledAt).toBeTruthy();
    expect((await web.adminList({ page: 1, limit: 20, order: 'desc', status: 'NEW' } as never)).meta.total).toBe(0);
  });

  it('drops bot messages that fill the hidden field', async () => {
    expect(await web.createEnquiry({ ...body, website: 'http://spam' }, actor)).toEqual({ received: true });
    expect(await db.websiteEnquiry.count()).toBe(0);
  });

  it('public content mixes business details and website links; empty when not set', async () => {
    const empty = await web.publicContent();
    expect(empty).toMatchObject({ instagramUrl: '', heroImageUrl: '', email: '' });
    const value = { ...config.CONFIG_DEFAULTS['website.content'], instagramUrl: 'https://instagram.com/goviral', phone: '+91 98765 43210' };
    expect(config.CONFIG_VALIDATORS['website.content']!.safeParse(value).success).toBe(true);
    expect(config.CONFIG_VALIDATORS['website.content']!.safeParse({ ...value, youtubeUrl: 'http://x.com' }).success).toBe(false);
    await db.systemConfig.create({ data: { key: 'website.content', value } });
    config.invalidateConfigCache('website.content');
    expect(await web.publicContent()).toMatchObject({ instagramUrl: 'https://instagram.com/goviral', phone: '+91 98765 43210' });
  });
});
