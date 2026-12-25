// ONE-TIME migration: every product's `image` field currently points at a
// static file under public/products/ (e.g. "/products/2912-shampoos.png").
// This reads each such file, stores its bytes in MongoDB via GridFS (the
// same bucket src/lib/imagesStore.ts uses), and repoints the product at the
// resulting "/api/images/<id>" route — so public/products/ can be deleted
// afterward without breaking any existing product image.
//
// The product detail page also shows a second, larger "zoom" photo that
// isn't stored anywhere on the product record: src/app/product/[slug]/
// ProductDetailView.tsx derives its filename from `image`'s numeric prefix
// (e.g. "2912-shampoos.png" -> "/products/2912-zoom.png"). This migration
// uploads that file too, where it exists, and sets it explicitly on the new
// `detailImage` field, so the derived-filename convention (which only works
// for files still sitting in public/products/) can be retired.
//
// Safe to re-run: a product whose image already starts with "/api/images/"
// is left untouched.
//
// Usage:
//   node scripts/migrateProductImagesToDb.ts            # dry run (default)
//   node scripts/migrateProductImagesToDb.ts --apply     # performs the writes
//
// Requires Node.js 23.6+ (built-in TypeScript type stripping), same as the
// other scripts in this directory.
//
// Loads MONGODB_URI (and MONGODB_DB_NAME) from .env.local via @next/env —
// the same loader Next.js's own CLI uses — so this connects to exactly the
// database the running app uses. Does not print the connection string.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { MongoClient, GridFSBucket } from "mongodb";
import nextEnv from "@next/env";
import type { AdminProduct } from "../src/lib/productFormat";

// See scripts/recoverOrderDDSKX1DT7.ts for why default-import + destructure
// is used here instead of a named import.
const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const APPLY = process.argv.includes("--apply");

const PUBLIC_DIR = path.resolve(import.meta.dirname, "..", "public");
const IMAGE_BUCKET_NAME = "productImages"; // must match src/lib/imagesStore.ts

const EXT_TO_CONTENT_TYPE: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

function getDbName(): string {
  return process.env.MONGODB_DB_NAME || "drdesta";
}

function getUri(): string {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set. Add it to .env.local.");
  return uri;
}

async function main() {
  console.log(APPLY ? "Running for real (--apply).\n" : "Dry run (pass --apply to write).\n");

  const client = new MongoClient(getUri());
  await client.connect();
  const db = client.db(getDbName());
  const bucket = new GridFSBucket(db, { bucketName: IMAGE_BUCKET_NAME });
  const collection = db.collection<AdminProduct>("products");

  const products = await collection.find({}).toArray();

  let migrated = 0;
  let skipped = 0;
  let failed = 0;

  for (const product of products) {
    const image = product.image;
    if (!image || !image.startsWith("/products/")) {
      skipped += 1;
      continue;
    }

    const ext = path.extname(image).toLowerCase();
    const contentType = EXT_TO_CONTENT_TYPE[ext];
    if (!contentType) {
      console.error(`[skip] ${product.id}: unsupported extension "${ext}" (${image})`);
      failed += 1;
      continue;
    }

    const filePath = path.join(PUBLIC_DIR, image);
    let buffer: Buffer;
    try {
      buffer = await readFile(filePath);
    } catch (err) {
      console.error(`[skip] ${product.id}: could not read ${filePath}: ${(err as Error).message}`);
      failed += 1;
      continue;
    }

    // Companion "zoom" photo for the detail page, if one exists on disk and
    // isn't just the same file as the main image (true when `image` itself
    // is already the "<N>-zoom.png" file).
    const zoomMatch = image.match(/\/products\/(\d+)-/);
    const zoomPath =
      zoomMatch && path.basename(image) !== `${zoomMatch[1]}-zoom.png`
        ? path.join(PUBLIC_DIR, "products", `${zoomMatch[1]}-zoom.png`)
        : null;
    let zoomBuffer: Buffer | null = null;
    if (zoomPath) {
      try {
        zoomBuffer = await readFile(zoomPath);
      } catch {
        zoomBuffer = null; // no distinct zoom photo for this product — fine, not an error
      }
    }

    if (!APPLY) {
      console.log(
        `[dry-run] ${product.id}: would migrate ${image} (${buffer.length} bytes)` +
          (zoomBuffer ? ` + detail image (${zoomBuffer.length} bytes)` : "")
      );
      migrated += 1;
      continue;
    }

    const uploadStream = bucket.openUploadStream(path.basename(image), {
      metadata: { contentType },
    });
    await new Promise<void>((resolve, reject) => {
      uploadStream.once("error", reject);
      uploadStream.once("finish", () => resolve());
      uploadStream.end(buffer);
    });
    const newUrl = `/api/images/${uploadStream.id.toString()}`;

    let detailImageUrl: string | undefined;
    if (zoomBuffer) {
      const zoomUploadStream = bucket.openUploadStream(path.basename(zoomPath!), {
        metadata: { contentType: "image/png" },
      });
      await new Promise<void>((resolve, reject) => {
        zoomUploadStream.once("error", reject);
        zoomUploadStream.once("finish", () => resolve());
        zoomUploadStream.end(zoomBuffer!);
      });
      detailImageUrl = `/api/images/${zoomUploadStream.id.toString()}`;
    }

    await collection.updateOne(
      { id: product.id },
      {
        $set: {
          image: newUrl,
          ...(detailImageUrl ? { detailImage: detailImageUrl } : {}),
        },
      }
    );
    console.log(
      `[ok] ${product.id}: ${image} -> ${newUrl}` +
        (detailImageUrl ? ` (detail: ${detailImageUrl})` : "")
    );
    migrated += 1;
  }

  console.log(
    `\nDone. migrated=${migrated} skipped=${skipped} failed=${failed} total=${products.length}`
  );

  await client.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
