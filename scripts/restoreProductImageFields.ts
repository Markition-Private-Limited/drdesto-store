// Rollback counterpart to scripts/backupProductImageFields.ts: restores
// every product's { image, detailImage } from product-images-backup.json.
// Does NOT delete anything already uploaded to GridFS — it only repoints
// the product documents back to their pre-migration values.
//
// Usage:
//   node scripts/restoreProductImageFields.ts            # dry run (default)
//   node scripts/restoreProductImageFields.ts --apply     # performs the writes
import { readFile } from "node:fs/promises";
import path from "node:path";
import { MongoClient } from "mongodb";
import nextEnv from "@next/env";
import type { AdminProduct } from "../src/lib/productFormat";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const APPLY = process.argv.includes("--apply");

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

  const backupPath = path.resolve(import.meta.dirname, "..", "product-images-backup.json");
  const backup = JSON.parse(await readFile(backupPath, "utf8")) as Array<
    Pick<AdminProduct, "id" | "image" | "detailImage">
  >;

  const client = new MongoClient(getUri());
  await client.connect();
  const db = client.db(getDbName());
  const collection = db.collection<AdminProduct>("products");

  let restored = 0;
  for (const entry of backup) {
    if (!APPLY) {
      console.log(`[dry-run] ${entry.id}: would restore image=${entry.image}`);
      restored += 1;
      continue;
    }
    await collection.updateOne(
      { id: entry.id },
      entry.detailImage
        ? { $set: { image: entry.image, detailImage: entry.detailImage } }
        : { $set: { image: entry.image }, $unset: { detailImage: "" } }
    );
    restored += 1;
  }

  console.log(`\nDone. restored=${restored} total=${backup.length}`);
  await client.close();
}

main().catch((err) => {
  console.error("Restore failed:", err);
  process.exit(1);
});
