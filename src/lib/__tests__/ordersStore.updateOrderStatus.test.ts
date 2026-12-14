import { describe, it, expect, vi } from "vitest";

// ordersStore.ts imports getDb from "@/lib/mongodb", which connects eagerly
// at module load — unrelated to this file's tests, which exercise only
// updateOrderStatus against a mocked collection and never call the real
// getDb().
vi.mock("@/lib/mongodb", () => ({ getDb: vi.fn() }));

import type { Collection } from "mongodb";
import { updateOrderStatus } from "@/lib/ordersStore";
import type { Order } from "@/lib/orderFormat";
import { getDb } from "@/lib/mongodb";

// Supports only the query shapes updateOrderStatus actually uses: a plain
// {id} findOne, and a findOneAndUpdate filtered on {id, status: {$ne}}
// with returnDocument "before" — enough to exercise the real atomic-filter
// semantics (no update when the status already matches) without a real
// database connection.
function createMockOrdersCollection(initial: Order[]): Collection<Order> {
  const store = new Map(initial.map((o) => [o.id, { ...o }]));

  function matchesFilter(doc: Order, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, condition]) => {
      const value = (doc as unknown as Record<string, unknown>)[key];
      if (condition && typeof condition === "object" && "$ne" in (condition as object)) {
        return value !== (condition as { $ne: unknown }).$ne;
      }
      return value === condition;
    });
  }

  return {
    async findOne(filter: Record<string, unknown>) {
      for (const doc of store.values()) {
        if (doc.id === filter.id) return { ...doc };
      }
      return null;
    },
    async findOneAndUpdate(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options: { returnDocument: "before" | "after" }
    ) {
      for (const doc of store.values()) {
        if (matchesFilter(doc, filter)) {
          const before = { ...doc };
          const set = (update as { $set: Partial<Order> }).$set;
          const after = { ...doc, ...set };
          store.set(doc.id, after);
          return options.returnDocument === "before" ? before : { ...after };
        }
      }
      return null;
    },
  } as unknown as Collection<Order>;
}

function makeOrder(overrides: Partial<Order> = {}): Order {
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
    paymentStatus: "paid",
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

describe("updateOrderStatus", () => {
  it("transitions and reports the previous status when the status genuinely changes", async () => {
    await setup([makeOrder({ status: "pending" })]);
    const result = await updateOrderStatus("DDS-TEST01", "processing");
    expect(result.outcome).toBe("updated");
    if (result.outcome !== "updated") throw new Error("unreachable");
    expect(result.previousStatus).toBe("pending");
    expect(result.order.status).toBe("processing");
  });

  it("reports 'unchanged' (not 'updated') when the requested status is already current — no write occurs", async () => {
    const col = await setup([makeOrder({ status: "shipped" })]);
    const findOneAndUpdateSpy = vi.spyOn(col, "findOneAndUpdate");
    const result = await updateOrderStatus("DDS-TEST01", "shipped");
    expect(result.outcome).toBe("unchanged");
    if (result.outcome !== "unchanged") throw new Error("unreachable");
    expect(result.order.status).toBe("shipped");
    // The atomic filter requires status !== the requested value, so the
    // write attempt itself finds nothing to match — not merely a no-op
    // after writing the same value back.
    expect(findOneAndUpdateSpy).toHaveBeenCalledTimes(1);
  });

  it("reports 'not_found' for a missing order", async () => {
    await setup([]);
    const result = await updateOrderStatus("DDS-NOPE", "processing");
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("never modifies paymentStatus when changing fulfillment status", async () => {
    await setup([makeOrder({ status: "pending", paymentStatus: "paid" })]);
    const result = await updateOrderStatus("DDS-TEST01", "delivered");
    expect(result.outcome).toBe("updated");
    if (result.outcome !== "updated") throw new Error("unreachable");
    expect(result.order.paymentStatus).toBe("paid");
  });

  it("two concurrent requests for the same transition result in exactly one 'updated' outcome", async () => {
    await setup([makeOrder({ status: "processing" })]);
    const [a, b] = await Promise.all([
      updateOrderStatus("DDS-TEST01", "shipped"),
      updateOrderStatus("DDS-TEST01", "shipped"),
    ]);
    const outcomes = [a.outcome, b.outcome].sort();
    // The mock collection is not truly concurrent (no interleaving), but
    // this still exercises that only the request whose filter still
    // matches at write time gets "updated" — the other finds the status
    // already changed and reports "unchanged".
    expect(outcomes).toEqual(["unchanged", "updated"]);
  });
});
