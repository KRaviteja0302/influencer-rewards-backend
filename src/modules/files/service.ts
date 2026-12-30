import type { UserFile } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { deleteQuietly, getStorage, SIGNED_URL_SECONDS, storeImage } from '../../lib/storage';
import { hasPermission } from '../../middleware/requirePermission';
import { ApiError } from '../../utils/ApiError';
import { pageMeta, skipTake } from '../../utils/pagination';
import type { ListQuery } from './schema';

/** What the app sees: never the bucket name or any secret. */
function view(f: UserFile) {
  return { id: f.id, key: f.key, mimeType: f.mimeType, sizeBytes: f.sizeBytes, createdAt: f.createdAt };
}

/** The owner, or an admin who may manage users, can see and delete a file. */
async function findAllowed(id: string, user: Express.AuthUser): Promise<UserFile> {
  const file = await prisma.userFile.findUnique({ where: { id } });
  if (!file) throw ApiError.notFound('File not found');
  if (file.ownerId !== user.id && !hasPermission(user, 'USERS_MANAGE')) throw ApiError.notFound('File not found');
  return file;
}

export async function upload(user: Express.AuthUser, file: Express.Multer.File | undefined) {
  if (!file) throw ApiError.validation('file is required');
  const stored = await storeImage('files', file);
  try {
    const row = await prisma.userFile.create({
      data: { ownerId: user.id, key: stored.key, mimeType: stored.mimeType, sizeBytes: stored.sizeBytes },
    });
    return view(row);
  } catch (err) {
    await deleteQuietly([stored.key]);
    throw err;
  }
}

export async function list(user: Express.AuthUser, query: ListQuery) {
  const where = { ownerId: user.id };
  const [rows, total] = await Promise.all([
    prisma.userFile.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(query) }),
    prisma.userFile.count({ where }),
  ]);
  return { data: rows.map(view), meta: pageMeta(query, total) };
}

/** A temporary link to look at the image. */
export async function signedUrl(id: string, user: Express.AuthUser) {
  const file = await findAllowed(id, user);
  const storage = getStorage();
  if (storage.signedUrl) {
    const expiresAt = new Date(Date.now() + SIGNED_URL_SECONDS * 1000);
    return { url: await storage.signedUrl(file.key, SIGNED_URL_SECONDS), expiresAt };
  }
  // Files kept on this server: the normal /uploads link.
  const { env } = await import('../../config/env');
  return { url: `${env.API_PUBLIC_URL.replace(/\/$/, '')}/uploads/${file.key}`, expiresAt: null };
}

export async function remove(id: string, user: Express.AuthUser) {
  const file = await findAllowed(id, user);
  await getStorage().delete(file.key);
  await prisma.userFile.delete({ where: { id: file.id } });
  return { id: file.id, deleted: true };
}
