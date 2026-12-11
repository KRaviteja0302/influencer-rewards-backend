import { prisma } from '../../lib/prisma';
import { deleteQuietly, storeImage, type UploadedImage } from '../../lib/storage';
import { ApiError } from '../../utils/ApiError';

export const MAX_EVIDENCE_FILES = 3;

/** Validates (magic bytes) and stores evidence images. Cleans up already-stored files on failure. */
export async function storeEvidenceFiles(files: Express.Multer.File[]): Promise<UploadedImage[]> {
  if (files.length > MAX_EVIDENCE_FILES) throw ApiError.validation(`A maximum of ${MAX_EVIDENCE_FILES} evidence files is allowed`);
  const stored: UploadedImage[] = [];
  try {
    for (const f of files) stored.push(await storeImage('evidence', f));
  } catch (err) {
    await deleteQuietly(stored.map((s) => s.key));
    throw err;
  }
  return stored;
}

/** For each submission id, whether any of its evidence hashes also appears on a different submission. */
export async function duplicateEvidenceMap(submissionIds: string[]): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>(submissionIds.map((id) => [id, false]));
  if (submissionIds.length === 0) return result;
  const own = await prisma.evidenceFile.findMany({ where: { submissionId: { in: submissionIds } }, select: { submissionId: true, sha256: true } });
  if (own.length === 0) return result;
  const hashes = [...new Set(own.map((e) => e.sha256))];
  const all = await prisma.evidenceFile.findMany({ where: { sha256: { in: hashes } }, select: { submissionId: true, sha256: true } });
  const subsByHash = new Map<string, Set<string>>();
  for (const e of all) {
    if (!subsByHash.has(e.sha256)) subsByHash.set(e.sha256, new Set());
    subsByHash.get(e.sha256)!.add(e.submissionId);
  }
  for (const e of own) {
    const subs = subsByHash.get(e.sha256);
    if (subs && [...subs].some((s) => s !== e.submissionId)) result.set(e.submissionId, true);
  }
  return result;
}

export async function getEvidenceFile(id: string, user: Express.AuthUser) {
  const file = await prisma.evidenceFile.findUnique({ where: { id }, include: { submission: { select: { userId: true } } } });
  if (!file) throw ApiError.notFound('Evidence not found');
  if (user.role !== 'ADMIN' && file.submission.userId !== user.id) throw ApiError.notFound('Evidence not found');
  const dup = await prisma.evidenceFile.count({ where: { sha256: file.sha256, submissionId: { not: file.submissionId } } });
  return {
    id: file.id,
    submissionId: file.submissionId,
    url: file.url,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
    duplicateEvidence: dup > 0,
    createdAt: file.createdAt,
  };
}
