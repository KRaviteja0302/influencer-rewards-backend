import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** Image upload / view / delete (Cloudflare R2 stand-in) against a real PostgreSQL. Needs TEST_DATABASE_URL (…test…), else skipped. */
const url = process.env.TEST_DATABASE_URL;
const usable = !!url && /\/[^/?]*test[^/?]*(\?|$)/.test(url);

describe.skipIf(!usable)('Files (PostgreSQL)', () => {
  let db: typeof import('../src/lib/prisma').prisma;
  let files: typeof import('../src/modules/files/service');
  let storage: typeof import('../src/lib/storage');
  const bucket = new Map<string, { body: Buffer; type: string }>();
  const user = (id: string) => ({ id, role: 'USER' as const, status: 'ACTIVE' as const, admin: null });
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code: string; message: string }) => `${e.code}: ${e.message}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    db = (await import('../src/lib/prisma')).prisma;
    files = await import('../src/modules/files/service');
    storage = await import('../src/lib/storage');
    storage.setStorage({
      kind: 's3',
      put: async (key, body, type) => {
        bucket.set(key, { body, type });
        return { key, url: `https://api.test/uploads/${key}` };
      },
      delete: async (key) => {
        bucket.delete(key);
      },
      signedUrl: async (key, secs) => `https://r2.test/${key}?X-Amz-Expires=${secs}&X-Amz-Signature=abc`,
    });
  });
  beforeEach(async () => {
    bucket.clear();
    await db.$executeRawUnsafe('TRUNCATE user_files, users CASCADE');
  });
  afterAll(async () => {
    storage.setStorage(null);
    await db.$disconnect();
  });

  it('compresses, stores only the key, gives a short signed link to the owner only, then deletes', async () => {
    const a = await db.user.create({ data: { phone: '+919811111111', role: 'USER' } });
    const b = await db.user.create({ data: { phone: '+919822222222', role: 'USER' } });
    const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#e1306c' } }).png().toBuffer();

    const up = await files.upload(user(a.id), { buffer: big, size: big.length } as Express.Multer.File);
    expect(up.key).toMatch(/^files\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.webp$/);
    expect(up.mimeType).toBe('image/webp');
    expect(up).not.toHaveProperty('url');
    const saved = bucket.get(up.key)!;
    const meta = await sharp(saved.body).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(1600);
    expect(saved.body.length).toBeLessThan(big.length);

    expect((await files.list(user(a.id), { page: 1, limit: 20 })).meta.total).toBe(1);
    expect((await files.list(user(b.id), { page: 1, limit: 20 })).meta.total).toBe(0);

    const link = await files.signedUrl(up.id, user(a.id));
    expect(link.url).toContain('X-Amz-Signature');
    expect(link.expiresAt).toBeInstanceOf(Date);
    expect(await code(files.signedUrl(up.id, user(b.id)))).toMatch(/^NOT_FOUND/);
    expect(await code(files.remove(up.id, user(b.id)))).toMatch(/^NOT_FOUND/);

    expect(await files.remove(up.id, user(a.id))).toEqual({ id: up.id, deleted: true });
    expect(bucket.size).toBe(0);
    expect(await db.userFile.count()).toBe(0);
  });

  it('refuses files that are not real images', async () => {
    const a = await db.user.create({ data: { phone: '+919833333333', role: 'USER' } });
    const fake = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not really')]);
    expect(await code(files.upload(user(a.id), { buffer: fake, size: fake.length } as Express.Multer.File))).toMatch(/could not be read/);
    expect(await code(files.upload(user(a.id), { buffer: Buffer.from('<?php ?>'), size: 8 } as Express.Multer.File))).toMatch(/Only JPG, PNG or WEBP/);
    expect(bucket.size).toBe(0);
  });
});
