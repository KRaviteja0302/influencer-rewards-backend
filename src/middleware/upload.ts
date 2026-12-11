import multer from 'multer';
import { env } from '../config/env';
import { ALLOWED_IMAGE_MIME } from '../lib/storage';
import { ApiError } from '../utils/ApiError';

const storage = multer.memoryStorage();

function imageFilter(_req: Express.Request, file: Express.Multer.File, cb: multer.FileFilterCallback) {
  if ((ALLOWED_IMAGE_MIME as readonly string[]).includes(file.mimetype)) return cb(null, true);
  cb(ApiError.validation(`Unsupported file type ${file.mimetype}. Allowed: jpg, png, webp`, { field: file.fieldname }));
}

const maxBytes = Math.floor(env.MAX_UPLOAD_MB * 1024 * 1024);

/** Single image under field `file` (avatars, campaign images). */
export const singleImage = multer({ storage, fileFilter: imageFilter, limits: { fileSize: maxBytes, files: 1, fields: 20 } }).single('file');

/** Up to 3 evidence images under field `files` (alias `files[]` accepted). */
export const evidenceImages = multer({
  storage,
  fileFilter: imageFilter,
  limits: { fileSize: maxBytes, files: 3, fields: 20, fieldSize: 10 * 1024 },
}).fields([
  { name: 'files', maxCount: 3 },
  { name: 'files[]', maxCount: 3 },
]);

export function collectEvidenceFiles(files: unknown): Express.Multer.File[] {
  if (!files) return [];
  if (Array.isArray(files)) return files as Express.Multer.File[];
  const map = files as Record<string, Express.Multer.File[]>;
  const all = [...(map['files'] ?? []), ...(map['files[]'] ?? [])];
  if (all.length > 3) throw ApiError.validation('A maximum of 3 evidence files is allowed');
  return all;
}
