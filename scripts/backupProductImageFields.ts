// Snapshot every product's { id, image, detailImage } to a JSON file before
// running scripts/migrateProductImagesToDb.ts, so the field values can be
// restored by hand if the migration needs to be rolled back.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { MongoClient } from "mongodb";
import nextEnv from "@next/env";
import type { AdminProduct } from "../src/lib/productFormat";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

function getDbName(): string {
  return process.env.MONGODB_DB_NAME || "drdesta";
}

function getUri(): string {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set. Add it to .env.local.");
  return uri;
}

async function main() {
  const client = new MongoClient(getUri());
  await client.connect();
  const db = client.db(getDbName());
  const products = await db
    .collection<AdminProduct>("products")
    .find({}, { projection: { _id: 0, id: 1, image: 1, detailImage: 1 } })
    .toArray();

  const outPath = path.resolve(import.meta.dirname, "..", "product-images-backup.json");
  await writeFile(outPath, JSON.stringify(products, null, 2));
  console.log(`Backed up ${products.length} products' image fields to ${outPath}`);

  await client.close();
}

main().catch((err) => {
  console.error("Backup failed:", err);
  process.exit(1);
});
