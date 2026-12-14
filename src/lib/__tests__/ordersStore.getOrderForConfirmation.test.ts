import { describe, it, expect, vi } from "vitest";

// ordersStore.ts imports getDb from "@/lib/mongodb", which connects eagerly
// at module load — unrelated to this file's tests, which exercise only
// getOrderForConfirmation against a mocked collection and never call the
// real getDb().
vi.mock("@/lib/mongodb", () => ({ getDb: vi.fn() }));

import type { Collection } from "mongodb";
import { getOrderForConfirmation } from "@/lib/ordersStore";
import type { Order } from "@/lib/orderFormat";
import { getDb } from "@/lib/mongodb";

function createMockOrdersCollection(initial: Order[]): Collection<Order> {
  const store = new Map(initial.map((o) => [o.id, { ...o }]));
  return {
    async findOne(filter: Record<string, unknown>) {
      for (const doc of store.values()) {
        if (doc.id === filter.id) return { ...doc };
      }
      return null;
    },
  } as unknown as Collection<Order>;
}

function makeOrder(overrides: Partial<Order>): Order {
  return {
    id: "DDS-TEST01",
    customerName: "Test Customer",
    email: "test@example.com",
    phone: "+971000000",
    country: "United Arab Emirates",
    street: "123 Test St",
    apartment: "",
    city: "Dubai",
    state: "Dubai",
    notes: "",
    paymentLabel: "Credit / Debit Cards",
    items: [
      { href: "/product/x", name: "Test Product", brand: "TEST", price: "AED 50", image: "/x.png", qty: 1 },
    ],
    subtotal: 50,
    fee: 0,
    feeLabel: "",
    total: 50,
    idempotencyKey: "key-1",
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    paymentStatus: "awaiting_payment",
    stripeSessionId: "cs_test_realsession123",
    stripePaymentIntentId: "pi_real123",
    ...overrides,
  };
}

async function setup(initial: Order[]) {
  const col = createMockOrdersCollection(initial);
  vi.mocked(getDb).mockResolvedValue({
    collection: () => col,
  } as unknown as Awaited<ReturnType<typeof getDb>>);
  return col;
}

describe("getOrderForConfirmation", () => {
  it("returns the safe projection when id and session id match exactly", async () => {
    await setup([makeOrder({})]);
    const result = await getOrderForConfirmation("DDS-TEST01", "cs_test_realsession123");
    expect(result).toEqual({
      id: "DDS-TEST01",
      status: "pending",
      paymentStatus: "awaiting_payment",
      customerName: "Test Customer",
      items: [
        { href: "/product/x", name: "Test Product", brand: "TEST", price: "AED 50", image: "/x.png", qty: 1 },
      ],
      subtotal: 50,
      fee: 0,
      feeLabel: "",
      total: 50,
    });
  });

  it("never includes email, phone, address, Stripe ids, or idempotency fields", async () => {
    await setup([makeOrder({})]);
    const result = await getOrderForConfirmation("DDS-TEST01", "cs_test_realsession123");
    expect(result).not.toBeNull();
    const keys = Object.keys(result as object);
    for (const forbidden of [
      "email",
      "phone",
      "street",
      "apartment",
      "city",
      "state",
      "country",
      "stripeSessionId",
      "stripePaymentIntentId",
      "idempotencyKey",
      "idempotencyFingerprint",
    ]) {
      expect(keys).not.toContain(forbidden);
    }
  });

  it("returns null for a wrong order id", async () => {
    await setup([makeOrder({})]);
    const result = await getOrderForConfirmation("DDS-NOPE", "cs_test_realsession123");
    expect(result).toBeNull();
  });

  it("returns null when the order id is right but the session id does not match", async () => {
    await setup([makeOrder({})]);
    const result = await getOrderForConfirmation("DDS-TEST01", "cs_test_wrongsession");
    expect(result).toBeNull();
  });

  it("returns null for a COD/bank-transfer order with no stripeSessionId at all", async () => {
    await setup([makeOrder({ stripeSessionId: undefined })]);
    const result = await getOrderForConfirmation("DDS-TEST01", "cs_test_realsession123");
    expect(result).toBeNull();
  });

  it("returns null when the session id is empty or whitespace", async () => {
    await setup([makeOrder({})]);
    expect(await getOrderForConfirmation("DDS-TEST01", "")).toBeNull();
    expect(await getOrderForConfirmation("DDS-TEST01", "   ")).toBeNull();
  });

  it("returns null when the order id is empty or whitespace", async () => {
    await setup([makeOrder({})]);
    expect(await getOrderForConfirmation("", "cs_test_realsession123")).toBeNull();
    expect(await getOrderForConfirmation("   ", "cs_test_realsession123")).toBeNull();
  });

  it("trims whitespace around both id and session id before comparing", async () => {
    await setup([makeOrder({})]);
    const result = await getOrderForConfirmation("  DDS-TEST01  ", "  cs_test_realsession123  ");
    expect(result?.id).toBe("DDS-TEST01");
  });

  it("does not match a session id that merely starts with the right prefix", async () => {
    await setup([makeOrder({})]);
    const result = await getOrderForConfirmation("DDS-TEST01", "cs_test_realsession123extra");
    expect(result).toBeNull();
  });
});
