import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import sharp from 'sharp';
import { env, s3Enabled } from '../config/env';
import { ApiError } from '../utils/ApiError';
import { logger } from './logger';

export interface StoredObject {
  key: string;
  url: string;
}

export interface StorageAdapter {
  readonly kind: 'local' | 's3' | 'database';
  put(key: string, body: Buffer, contentType: string): Promise<StoredObject>;
  delete(key: string): Promise<void>;
  /** S3/R2 only: a temporary signed link to read the object. */
  signedUrl?(key: string, expiresInSeconds: number): Promise<string>;
}

/** How long a signed view link works. */
export const SIGNED_URL_SECONDS = 10 * 60;

export const ALLOWED_IMAGE_MIME = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIME)[number];

const EXT: Record<AllowedImageMime, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Detects the real image type from magic bytes (never trust the client-sent mimetype). */
export function detectImageMime(buf: Buffer): AllowedImageMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  )
    return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** e.g. evidence/2026/12/<uuid>.jpg */
export function buildObjectKey(folder: string, mime: AllowedImageMime, now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${folder}/${y}/${m}/${crypto.randomUUID()}.${EXT[mime]}`;
}

class LocalStorage implements StorageAdapter {
  readonly kind = 'local' as const;
  constructor(
    private readonly root: string,
    private readonly publicBase: string,
  ) {}

  private resolve(key: string): string {
    const root = path.resolve(this.root);
    const full = path.resolve(root, key);
    if (!full.startsWith(root + path.sep)) throw new Error('Invalid storage key');
    return full;
  }

  async put(key: string, body: Buffer): Promise<StoredObject> {
    const full = this.resolve(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, body);
    return { key, url: `${this.publicBase.replace(/\/$/, '')}/uploads/${key}` };
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }
}

class S3Storage implements StorageAdapter {
  readonly kind = 's3' as const;
  private readonly client: S3Client;

  constructor(
    private readonly bucket: string,
    region: string,
  ) {
    this.client = new S3Client({
      region,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      // Cloudflare R2 and other S3-compatible stores: only send checksums when required.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials:
        env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY
          ? { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY }
          : undefined, // fall back to the default AWS credential chain (IAM role etc.)
    });
  }

  /**
   * Public bucket (S3_PUBLIC_BASE_URL set): a direct link.
   * Private bucket (e.g. Cloudflare R2): our own /uploads/<key> link, which app.ts
   * turns into a short-lived signed link. So saved links never expire.
   */
  private publicUrl(key: string): string {
    if (env.S3_PUBLIC_BASE_URL) return `${env.S3_PUBLIC_BASE_URL.replace(/\/$/, '')}/${key}`;
    return `${env.API_PUBLIC_URL.replace(/\/$/, '')}/uploads/${key}`;
  }

  /** A temporary link to read a private object. */
  signedUrl(key: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: expiresInSeconds });
  }

  async put(key: string, body: Buffer, contentType: string): Promise<StoredObject> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
    return { key, url: this.publicUrl(key) };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

/** Keeps image bytes in Postgres; app.ts serves them at /uploads/<key>. */
class DatabaseStorage implements StorageAdapter {
  readonly kind = 'database' as const;
  constructor(private readonly publicBase: string) {}

  async put(key: string, body: Buffer, contentType: string): Promise<StoredObject> {
    const { prisma } = await import('./prisma');
    const data = new Uint8Array(body);
    await prisma.storedFile.upsert({
      where: { key },
      create: { key, mimeType: contentType, sizeBytes: body.length, data },
      update: { mimeType: contentType, sizeBytes: body.length, data },
    });
    return { key, url: `${this.publicBase.replace(/\/$/, '')}/uploads/${key}` };
  }

  async delete(key: string): Promise<void> {
    const { prisma } = await import('./prisma');
    await prisma.storedFile.deleteMany({ where: { key } });
  }
}

/** Keys look like evidence/2026/12/<uuid>.jpg; anything else is never looked up. */
export const STORED_KEY_RE = /^[a-z]{2,30}\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.(jpg|png|webp)$/;

/** The storage key inside a saved file link, e.g. …/uploads/avatars/2026/12/<uuid>.jpg. Null = not our file. */
export function storedKeyOf(url: string | null | undefined): string | null {
  const key = url?.split('/').slice(-4).join('/');
  return key && STORED_KEY_RE.test(key) ? key : null;
}

let adapter: StorageAdapter | null = null;

export function getStorage(): StorageAdapter {
  if (adapter) return adapter;
  if (s3Enabled) {
    adapter = new S3Storage(env.S3_BUCKET!, env.S3_REGION!);
    logger.info({ bucket: env.S3_BUCKET }, 'storage: using S3');
  } else if (env.STORAGE_DRIVER === 'database') {
    adapter = new DatabaseStorage(env.API_PUBLIC_URL);
    logger.info('storage: using the database');
  } else {
    adapter = new LocalStorage(path.resolve(env.UPLOAD_DIR), env.API_PUBLIC_URL);
    logger.info({ dir: path.resolve(env.UPLOAD_DIR) }, 'storage: using local uploads folder');
  }
  return adapter;
}

/** For tests. */
export function setStorage(a: StorageAdapter | null): void {
  adapter = a;
}

export interface UploadedImage {
  key: string;
  url: string;
  mimeType: AllowedImageMime;
  sizeBytes: number;
  sha256: string;
}

/** Longest side after compression. */
const MAX_IMAGE_SIDE = 1600;

/**
 * Makes an image smaller: turns it upright, shrinks it to at most 1600 px and saves it as WEBP.
 * Keeps the original when that is already smaller. Broken images are refused.
 */
export async function compressImage(buf: Buffer, mime: AllowedImageMime): Promise<{ buffer: Buffer; mime: AllowedImageMime }> {
  let out: Buffer;
  try {
    out = await sharp(buf, { limitInputPixels: 50_000_000 })
      .rotate()
      .resize({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    throw ApiError.validation('This image could not be read. Please pick another one.');
  }
  return out.length < buf.length ? { buffer: out, mime: 'image/webp' } : { buffer: buf, mime };
}

/** Validates magic bytes, hashes, compresses and stores an uploaded image buffer. */
export async function storeImage(folder: string, file: { buffer: Buffer; size: number }): Promise<UploadedImage> {
  const original = detectImageMime(file.buffer);
  if (!original) throw ApiError.validation('Only JPG, PNG or WEBP images are allowed');
  const { buffer, mime } = await compressImage(file.buffer, original);
  const key = buildObjectKey(folder, mime);
  const stored = await getStorage().put(key, buffer, mime);
  // The hash is of the original upload, so the same photo sent twice is still spotted.
  return { key: stored.key, url: stored.url, mimeType: mime, sizeBytes: buffer.length, sha256: sha256(file.buffer) };
}

export async function deleteQuietly(keys: string[]): Promise<void> {
  await Promise.all(
    keys.map((k) => getStorage().delete(k).catch((err: Error) => logger.warn({ err: err.message, key: k }, 'storage delete failed'))),
  );
}

const DEV_UPLOAD_BASE = 'http://localhost:4000/uploads/';

/**
 * Files saved while the public address was not set got links starting with
 * http://localhost:4000, which phones and browsers cannot open. When files are
 * kept on this server, points those links at the real address. Safe to run on every start.
 */
export async function repairLocalUploadUrls(): Promise<number> {
  if (s3Enabled) return 0;
  const base = `${env.API_PUBLIC_URL.replace(/\/$/, '')}/uploads/`;
  if (base === DEV_UPLOAD_BASE) return 0;
  const { prisma } = await import('./prisma');
  const counts = await prisma.$transaction([
    prisma.$executeRaw`UPDATE evidence_files SET url = ${base} || substr(url, ${DEV_UPLOAD_BASE.length + 1}::int) WHERE url LIKE ${DEV_UPLOAD_BASE + '%'}`,
    prisma.$executeRaw`UPDATE campaigns SET image_url = ${base} || substr(image_url, ${DEV_UPLOAD_BASE.length + 1}::int) WHERE image_url LIKE ${DEV_UPLOAD_BASE + '%'}`,
    prisma.$executeRaw`UPDATE user_profiles SET avatar_url = ${base} || substr(avatar_url, ${DEV_UPLOAD_BASE.length + 1}::int) WHERE avatar_url LIKE ${DEV_UPLOAD_BASE + '%'}`,
    prisma.$executeRaw`UPDATE wallet_topups SET screenshot_url = ${base} || substr(screenshot_url, ${DEV_UPLOAD_BASE.length + 1}::int) WHERE screenshot_url LIKE ${DEV_UPLOAD_BASE + '%'}`,
    prisma.$executeRaw`UPDATE banners SET image_url = ${base} || substr(image_url, ${DEV_UPLOAD_BASE.length + 1}::int) WHERE image_url LIKE ${DEV_UPLOAD_BASE + '%'}`,
  ]);
  return counts.reduce((a, b) => a + b, 0);
}
