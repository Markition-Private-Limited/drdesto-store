import { getDb } from "@/lib/mongodb";
import {
  formatPrice,
  slugify,
  type AdminProduct,
  type ProductInput,
} from "@/lib/productFormat";

// MongoDB-backed store. Every API route and admin UI page calls only the
// exported functions in this file, so nothing else needs to change.
const COLLECTION = "products";

async function uniqueId(base: string): Promise<string> {
  const safeBase = base || "product";
  const db = await getDb();
  const collection = db.collection<AdminProduct>(COLLECTION);
  let id = safeBase;
  let n = 1;
  while (await collection.findOne({ id }, { projection: { _id: 1 } })) {
    id = `${safeBase}-${n}`;
    n += 1;
  }
  return id;
}

export async function getAllProducts(): Promise<AdminProduct[]> {
  const db = await getDb();
  return db
    .collection<AdminProduct>(COLLECTION)
    .find({}, { projection: { _id: 0 } })
    .toArray();
}

export async function getProductById(id: string): Promise<AdminProduct | undefined> {
  const db = await getDb();
  const product = await db
    .collection<AdminProduct>(COLLECTION)
    .findOne({ id }, { projection: { _id: 0 } });
  return product ?? undefined;
}

export async function createProduct(input: ProductInput): Promise<AdminProduct> {
  const id = await uniqueId(slugify(input.name));
  const product: AdminProduct = {
    id,
    href: `/product/${id}`,
    name: input.name,
    brand: input.brand,
    description: input.description,
    image: input.image,
    detailImage: input.detailImage || undefined,
    price: formatPrice(input.salePrice ?? input.regularPrice),
    oldPrice: formatPrice(input.regularPrice),
    categories: input.categories,
    available: input.available,
    stock: input.stock,
  };

  const db = await getDb();
  // Guard against a last-moment collision (e.g. concurrent admin requests)
  // instead of silently overwriting an existing product with the same id.
  const result = await db
    .collection<AdminProduct>(COLLECTION)
    .updateOne({ id }, { $setOnInsert: product }, { upsert: true });
  if (!result.upsertedId) {
    throw new Error(`Product id "${id}" already exists.`);
  }
  return product;
}

export async function updateProduct(
  id: string,
  input: ProductInput
): Promise<AdminProduct | null> {
  const db = await getDb();
  const collection = db.collection<AdminProduct>(COLLECTION);
  const existing = await collection.findOne({ id }, { projection: { _id: 0 } });
  if (!existing) return null;

  const updated: AdminProduct = {
    ...existing,
    name: input.name,
    brand: input.brand,
    description: input.description,
    image: input.image,
    detailImage: input.detailImage || undefined,
    price: formatPrice(input.salePrice ?? input.regularPrice),
    oldPrice: formatPrice(input.regularPrice),
    categories: input.categories,
    available: input.available,
    stock: input.stock,
  };

  await collection.updateOne({ id }, { $set: updated });
  return updated;
}

export async function deleteProduct(id: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.collection<AdminProduct>(COLLECTION).deleteOne({ id });
  return result.deletedCount > 0;
}

export function parseProductInput(body: unknown): ProductInput | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;

  if (typeof b.name !== "string" || !b.name.trim()) return null;
  if (typeof b.brand !== "string" || !b.brand.trim()) return null;

  const regularPrice = Number(b.regularPrice);
  if (!Number.isFinite(regularPrice) || regularPrice < 0) return null;

  let salePrice: number | null = null;
  if (b.salePrice !== null && b.salePrice !== undefined && b.salePrice !== "") {
    const parsed = Number(b.salePrice);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    salePrice = parsed;
  }

  const stock = Number(b.stock);
  if (!Number.isFinite(stock) || stock < 0) return null;

  return {
    name: b.name.trim(),
    brand: b.brand.trim(),
    description: typeof b.description === "string" ? b.description.trim() : "",
    image: typeof b.image === "string" ? b.image.trim() : "",
    detailImage: typeof b.detailImage === "string" ? b.detailImage.trim() : undefined,
    regularPrice,
    salePrice,
    stock: Math.floor(stock),
    categories: Array.isArray(b.categories)
      ? b.categories.filter((c): c is string => typeof c === "string")
      : [],
    available: Boolean(b.available),
  };
}
