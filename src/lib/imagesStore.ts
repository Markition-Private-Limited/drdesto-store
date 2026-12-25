import { GridFSBucket, ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";

// Product images are stored as binary data in MongoDB (GridFS) rather than
// as files on disk, so uploads work the same way on read-only deployments
// and don't need to be committed to the repo.
const BUCKET_NAME = "productImages";

const ALLOWED_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB

async function getBucket(): Promise<GridFSBucket> {
  const db = await getDb();
  return new GridFSBucket(db, { bucketName: BUCKET_NAME });
}

export type StoredImage = {
  id: string;
  contentType: string;
  filename: string;
};

export function isAllowedImageType(contentType: string): boolean {
  return ALLOWED_CONTENT_TYPES.has(contentType);
}

export { MAX_IMAGE_BYTES };

export async function saveImage(
  buffer: Buffer,
  contentType: string,
  filename: string
): Promise<StoredImage> {
  const bucket = await getBucket();
  const uploadStream = bucket.openUploadStream(filename, {
    metadata: { contentType },
  });

  await new Promise<void>((resolve, reject) => {
    uploadStream.once("error", reject);
    uploadStream.once("finish", () => resolve());
    uploadStream.end(buffer);
  });

  return {
    id: uploadStream.id.toString(),
    contentType,
    filename,
  };
}

export async function readImage(
  id: string
): Promise<{ buffer: Buffer; contentType: string; filename: string } | null> {
  if (!ObjectId.isValid(id)) return null;

  const bucket = await getBucket();
  const _id = new ObjectId(id);

  const files = await bucket.find({ _id }).toArray();
  const file = files[0];
  if (!file) return null;

  const chunks: Buffer[] = [];
  const downloadStream = bucket.openDownloadStream(_id);

  await new Promise<void>((resolve, reject) => {
    downloadStream.on("data", (chunk) => chunks.push(chunk));
    downloadStream.once("error", reject);
    downloadStream.once("end", () => resolve());
  });

  return {
    buffer: Buffer.concat(chunks),
    contentType:
      (file.metadata?.contentType as string | undefined) ?? "application/octet-stream",
    filename: file.filename,
  };
}

export async function deleteImage(id: string): Promise<boolean> {
  if (!ObjectId.isValid(id)) return false;
  const bucket = await getBucket();
  try {
    await bucket.delete(new ObjectId(id));
    return true;
  } catch {
    return false;
  }
}
