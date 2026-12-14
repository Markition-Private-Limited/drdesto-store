import { describe, it, expect, vi } from "vitest";
import { calculateVerifiedOrder, SHIPPING_FEE } from "@/lib/checkoutPricing";
import { getProductBySlug } from "@/lib/products";
import type { CheckoutInput } from "@/lib/orderFormat";
import type { AdminProduct } from "@/lib/productFormat";

vi.mock("@/lib/products", () => ({ getProductBySlug: vi.fn() }));

function makeProduct(overrides: Partial<AdminProduct> = {}): AdminProduct {
  return {
    id: "1",
    name: "Mouth spray for bad breath",
    brand: "DR DESTA",
    description: "",
    price: "AED 10",
    oldPrice: "",
    image: "/products/spray.png",
    href: "/product/mouth-spray",
    available: true,
    stock: 10,
    categories: [],
    ...overrides,
  };
}

function makeInput(overrides: Partial<CheckoutInput> = {}): CheckoutInput {
  return {
    customerName: "Jane Doe",
    email: "jane@example.com",
    phone: "+971500000000",
    country: "United Arab Emirates",
    street: "123 Main St",
    apartment: "",
    city: "Dubai",
    state: "Dubai",
    notes: "",
    paymentLabel: "Credit / Debit Cards",
    items: [{ href: "/product/mouth-spray", qty: 1 }],
    idempotencyKey: "test-idempotency-key-123",
    ...overrides,
  };
}

describe("calculateVerifiedOrder — shipping", () => {
  it("adds AED 20 flat shipping on top of the subtotal for a card payment", async () => {
    vi.mocked(getProductBySlug).mockResolvedValue(makeProduct({ price: "AED 10" }));

    const result = await calculateVerifiedOrder(
      makeInput({ paymentLabel: "Credit / Debit Cards" })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.subtotal).toBe(10);
    expect(result.value.shipping).toBe(SHIPPING_FEE);
    expect(result.value.fee).toBe(0);
    expect(result.value.total).toBe(30);
  });

  it("charges shipping plus the existing COD fee for cash on delivery", async () => {
    vi.mocked(getProductBySlug).mockResolvedValue(makeProduct({ price: "AED 10" }));

    const result = await calculateVerifiedOrder(
      makeInput({ paymentLabel: "Cash on delivery" })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.subtotal).toBe(10);
    expect(result.value.shipping).toBe(20);
    expect(result.value.fee).toBe(20);
    expect(result.value.total).toBe(50);
  });

  it("charges shipping only once per order, regardless of quantity", async () => {
    vi.mocked(getProductBySlug).mockResolvedValue(makeProduct({ price: "AED 10" }));

    const result = await calculateVerifiedOrder(
      makeInput({ items: [{ href: "/product/mouth-spray", qty: 5 }] })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.subtotal).toBe(50);
    expect(result.value.shipping).toBe(20);
    expect(result.value.total).toBe(70);
  });

  it("charges shipping only once per order across multiple distinct items", async () => {
    vi.mocked(getProductBySlug).mockImplementation(async (slug: string) =>
      slug === "mouth-spray"
        ? makeProduct({ price: "AED 10" })
        : makeProduct({ price: "AED 15", name: "Other product" })
    );

    const result = await calculateVerifiedOrder(
      makeInput({
        items: [
          { href: "/product/mouth-spray", qty: 1 },
          { href: "/product/other", qty: 2 },
        ],
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.subtotal).toBe(40);
    expect(result.value.shipping).toBe(20);
    expect(result.value.total).toBe(60);
  });
});
