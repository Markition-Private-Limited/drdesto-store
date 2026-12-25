"use client";

import { useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { CATEGORY_OPTIONS, slugify, parsePrice, type AdminProduct } from "@/lib/productFormat";
import { BTN_PRIMARY, BTN_SECONDARY, BTN_SMALL_SECONDARY, CARD, INPUT_FULL } from "../adminUi";

type Props = {
  mode: "create" | "edit";
  initial?: AdminProduct;
  categoryOptions?: string[];
};

function Field({
  label,
  children,
  wide,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className={wide ? "sm:col-span-2" : ""}>
      <label className="mb-1.5 block text-xs font-medium text-ink/60">{label}</label>
      {children}
    </div>
  );
}

function FormSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="border-b border-ink/8 p-6 last:border-b-0">
      <div className="mb-5">
        <h2 className="m-0 text-sm font-semibold text-ink">{title}</h2>
        {description && <p className="mt-1 text-xs text-ink/45">{description}</p>}
      </div>
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">{children}</div>
    </div>
  );
}

export default function ProductForm({ mode, initial, categoryOptions }: Props) {
  const router = useRouter();
  const [name, setName] = useState(initial?.name ?? "");
  const [brand, setBrand] = useState(initial?.brand ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [image, setImage] = useState(initial?.image ?? "");
  const [uploadingImage, setUploadingImage] = useState(false);
  const [imageError, setImageError] = useState("");
  const [regularPrice, setRegularPrice] = useState(
    initial ? String(parsePrice(initial.oldPrice) || "") : ""
  );
  const [salePrice, setSalePrice] = useState(
    initial?.price ? String(parsePrice(initial.price)) : ""
  );
  const [stock, setStock] = useState(initial ? String(initial.stock) : "0");
  const [categories, setCategories] = useState<string[]>(initial?.categories ?? []);
  const [available, setAvailable] = useState(initial?.available !== false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const baseOptions = categoryOptions ?? CATEGORY_OPTIONS;
  const [availableCategories, setAvailableCategories] = useState<string[]>(() => [
    ...baseOptions,
    ...(initial?.categories ?? []).filter((c) => !baseOptions.includes(c)),
  ]);
  const [newCategory, setNewCategory] = useState("");
  const [addingCategory, setAddingCategory] = useState(false);
  const [categoryError, setCategoryError] = useState("");

  async function handleImageSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setImageError("");
    setUploadingImage(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch("/api/admin/images", { method: "POST", body: formData });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setImageError(data?.error ?? "Failed to upload image.");
        return;
      }
      setImage(data.url as string);
    } catch {
      setImageError("Something went wrong uploading the image.");
    } finally {
      setUploadingImage(false);
    }
  }

  function toggleCategory(cat: string) {
    setCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
    );
  }

  async function handleAddCategory() {
    const slug = slugify(newCategory);
    if (!slug) return;

    if (availableCategories.includes(slug)) {
      setCategories((prev) => (prev.includes(slug) ? prev : [...prev, slug]));
      setNewCategory("");
      setCategoryError("");
      return;
    }

    setAddingCategory(true);
    setCategoryError("");
    try {
      const res = await fetch("/api/admin/categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newCategory }),
      });
      if (!res.ok) throw new Error("Failed to add category.");
      const data = await res.json();
      setAvailableCategories(data.categories as string[]);
      setCategories((prev) => [...prev, slug]);
      setNewCategory("");
    } catch {
      setCategoryError("Couldn't add that category. Please try again.");
    } finally {
      setAddingCategory(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");

    const regular = Number(regularPrice);
    if (!name.trim() || !brand.trim() || !Number.isFinite(regular) || regular < 0) {
      setError("Please fill in the required fields with valid values.");
      return;
    }

    const sale = salePrice.trim() === "" ? null : Number(salePrice);
    if (sale !== null && (!Number.isFinite(sale) || sale < 0)) {
      setError("Sale price must be a valid number.");
      return;
    }
    if (sale !== null && sale > regular) {
      setError("Sale price cannot exceed regular price.");
      return;
    }

    const stockNum = Number(stock);
    if (!Number.isFinite(stockNum) || stockNum < 0) {
      setError("Stock quantity must be zero or more.");
      return;
    }

    setSaving(true);

    const payload = {
      name: name.trim(),
      brand: brand.trim(),
      description: description.trim(),
      image: image.trim(),
      regularPrice: regular,
      salePrice: sale,
      stock: Math.floor(stockNum),
      categories,
      available,
    };

    const url = mode === "create" ? "/api/admin/products" : `/api/admin/products/${initial?.id}`;
    const method = mode === "create" ? "POST" : "PUT";

    try {
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error ?? "Failed to save product.");
        setSaving(false);
        return;
      }

      router.push("/admin/products");
      router.refresh();
    } catch {
      setError("Something went wrong. Please try again.");
      setSaving(false);
    }
  }

  return (
    <div className={`max-w-[820px] ${CARD}`}>
      <form onSubmit={handleSubmit}>
        <FormSection title="Basic information" description="The name and brand shown to customers.">
          <Field label="Product name *" wide>
            <input value={name} onChange={(e) => setName(e.target.value)} required className={INPUT_FULL} />
          </Field>

          <Field label="Brand *">
            <input value={brand} onChange={(e) => setBrand(e.target.value)} required className={INPUT_FULL} />
          </Field>
        </FormSection>

        <FormSection title="Pricing & stock" description="What customers pay and how many you have on hand.">
          <Field label="Regular price (AED) *">
            <input
              type="number"
              min="0"
              step="0.01"
              value={regularPrice}
              onChange={(e) => setRegularPrice(e.target.value)}
              required
              className={INPUT_FULL}
            />
          </Field>

          <Field label="Sale price (AED)">
            <input
              type="number"
              min="0"
              step="0.01"
              value={salePrice}
              onChange={(e) => setSalePrice(e.target.value)}
              placeholder="Leave blank for no sale"
              className={INPUT_FULL}
            />
          </Field>

          <Field label="Stock quantity *">
            <input
              type="number"
              min="0"
              step="1"
              value={stock}
              onChange={(e) => setStock(e.target.value)}
              required
              className={INPUT_FULL}
            />
          </Field>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-ink/60">Visibility</label>
            <label className="flex h-[42px] items-center gap-2.5 rounded-lg border border-ink/15 bg-white px-3.5">
              <input
                type="checkbox"
                id="available"
                checked={available}
                onChange={(e) => setAvailable(e.target.checked)}
                className="h-4 w-4 accent-gold"
              />
              <span className="text-sm text-ink/70">Available for sale</span>
            </label>
          </div>
        </FormSection>

        <FormSection title="Media & description" description="Image and copy shown on the product page.">
          <Field label="Product image" wide>
            <div className="flex items-center gap-4">
              {image && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={image}
                  alt="Product preview"
                  className="h-16 w-16 rounded-lg border border-ink/15 object-cover"
                />
              )}
              <div className="flex-1">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                  onChange={handleImageSelect}
                  disabled={uploadingImage}
                  className={INPUT_FULL}
                />
                <p className="mt-1 text-xs text-ink/45">
                  {uploadingImage
                    ? "Uploading..."
                    : "PNG, JPEG, WebP, GIF or AVIF, up to 8MB. Stored in the database."}
                </p>
                {imageError && <p className="mt-1 text-xs text-red-600">{imageError}</p>}
              </div>
            </div>
          </Field>

          <Field label="Description" wide>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={4}
              className={`${INPUT_FULL} min-h-[90px] resize-none`}
            />
          </Field>
        </FormSection>

        <div className="border-b border-ink/8 p-6">
          <label className="mb-1.5 block text-xs font-medium text-ink/60">Categories</label>
          <div className="flex flex-wrap gap-2">
            {availableCategories.map((cat) => (
              <button
                type="button"
                key={cat}
                onClick={() => toggleCategory(cat)}
                className={`rounded-full border px-3 py-1 text-xs transition-all duration-150 hover:scale-105 active:scale-100 ${
                  categories.includes(cat)
                    ? "border-gold bg-gold text-white"
                    : "border-ink/15 text-ink/70 hover:border-gold hover:bg-cream"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>

          <div className="mt-4 flex items-center gap-2">
            <input
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddCategory();
                }
              }}
              placeholder="Add a new category..."
              className={`max-w-[220px] ${INPUT_FULL}`}
            />
            <button
              type="button"
              onClick={handleAddCategory}
              disabled={addingCategory || !newCategory.trim()}
              className={BTN_SMALL_SECONDARY}
            >
              <Plus size={13} />
              {addingCategory ? "Adding..." : "Add"}
            </button>
          </div>
          {categoryError && <p className="mt-2 text-xs text-red-600">{categoryError}</p>}
        </div>

        <div className="flex items-center justify-end gap-3 bg-cream/40 p-6">
          {error && <p className="mr-auto text-sm text-red-600">{error}</p>}
          <button type="button" onClick={() => router.push("/admin/products")} className={BTN_SECONDARY}>
            Cancel
          </button>
          <button type="submit" disabled={saving || uploadingImage} className={BTN_PRIMARY}>
            {saving ? "Saving..." : "Save product"}
          </button>
        </div>
      </form>
    </div>
  );
}
