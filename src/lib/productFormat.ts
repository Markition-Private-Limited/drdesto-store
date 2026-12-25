import type { Product } from "@/components/ProductCard";

export type AdminProduct = Product & {
  id: string;
  stock: number;
};

export type ProductInput = {
  name: string;
  brand: string;
  description: string;
  image: string;
  detailImage?: string;
  regularPrice: number;
  salePrice: number | null;
  stock: number;
  categories: string[];
  available: boolean;
};

export const CATEGORY_OPTIONS = [
  "skincare",
  "haircare",
  "body-care",
  "sunscreens",
  "new-arrivals",
  "cleansers",
  "face-creams",
  "facial-oils",
  "masks-exfoliants",
  "serums-treatments",
  "conditioners",
  "growth-products",
  "hair-oils",
  "masks-treatments",
  "shampoos",
  "body-creams",
  "body-lotions",
  "soaps-cleansers",
];

export const LOW_STOCK_THRESHOLD = 5;

export function formatPrice(value: number): string {
  return `AED ${value.toFixed(2)}`;
}

export function parsePrice(value: string | undefined | null): number {
  if (!value) return 0;
  const match = value.match(/[\d.]+/);
  return match ? parseFloat(match[0]) : 0;
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
