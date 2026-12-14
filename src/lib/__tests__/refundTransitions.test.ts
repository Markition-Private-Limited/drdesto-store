import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/mongodb", () => ({ getDb: vi.fn() }));

import type { Collection } from "mongodb";
import {
  claimRefundAttempt,
  applyRefundResult,
  markRefundAttemptAmbiguous,
  REFUND_ATTEMPT_STALE_MS,
} from "@/lib/refundTransitions";
import type { Order } from "@/lib/orderFormat";

function createMockOrdersCollection(initial: Order[]): Collection<Order> {
  const store = new Map(initial.map((o) => [o.id, { ...o }]));

  function matches(doc: Order, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, condition]) => {
      const value = (doc as unknown as Record<string, unknown>)[key];
      if (condition && typeof condition === "object") {
        const cond = condition as Record<string, unknown>;
        if ("$in" in cond) return (cond.$in as unknown[]).includes(value);
        if ("$nin" in cond) return !(cond.$nin as unknown[]).includes(value);
        if ("$lte" in cond) return typeof value === "string" && value <= (cond.$lte as string);
        if ("$exists" in cond || "$ne" in cond) {
          if ("$exists" in cond && cond.$exists === true && value === undefined) return false;
          if ("$ne" in cond && value === cond.$ne) return false;
          return true;
        }
      }
      return value === condition;
    });
  }

  return {
    async findOne(filter: Record<string, unknown>) {
      for (const doc of store.values()) {
        if (matches(doc, filter)) return { ...doc };
      }
      return null;
    },
    async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>) {
      for (const doc of store.values()) {
        if (matches(doc, filter)) {
          const set = (update as { $set?: Partial<Order> }).$set ?? {};
          const unset = (update as { $unset?: Record<string, unknown> }).$unset ?? {};
          const updated = { ...doc, ...set } as Record<string, unknown>;
          for (const key of Object.keys(unset)) delete updated[key];
          store.set(doc.id, updated as unknown as Order);
          return { ...updated } as unknown as Order;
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
    phone: "",
    country: "United Arab Emirates",
    street: "",
    apartment: "",
    city: "",
    state: "",
    notes: "",
    paymentLabel: "Credit / Debit Cards",
    items: [],
    subtotal: 50,
    fee: 0,
    feeLabel: "",
    total: 50,
    idempotencyKey: "key-1",
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    paymentStatus: "paid",
    stripePaymentIntentId: "pi_123",
    ...overrides,
  };
}

describe("claimRefundAttempt — new attempt (from no-refund or failed)", () => {
  it("claims a normal paid card order, sets the given attemptId, marks isNewAttempt true", async () => {
    const col = createMockOrdersCollection([makeOrder()]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("claimed");
    if (result.outcome === "claimed") {
      expect(result.isNewAttempt).toBe(true);
      expect(result.order.refundStatus).toBe("requested");
      expect(result.order.refundAttemptId).toBe("attempt-001");
      expect(result.order.refundRequestedAt).toBeTruthy();
    }
  });

  it("re-claims after a confirmed failed attempt with a new attemptId, clears failure reason", async () => {
    const col = createMockOrdersCollection([
      makeOrder({ refundStatus: "failed", refundAttemptId: "attempt-old", refundFailureReason: "card issuer declined" }),
    ]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-002");
    expect(result.outcome).toBe("claimed");
    if (result.outcome === "claimed") {
      expect(result.isNewAttempt).toBe(true);
      expect(result.order.refundAttemptId).toBe("attempt-002");
      expect(result.order.refundFailureReason).toBeUndefined();
    }
  });

  it("reports not_found for a missing order", async () => {
    const col = createMockOrdersCollection([]);
    const result = await claimRefundAttempt(col, "DDS-NOPE", "attempt-001");
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("refuses a COD order (not_paid)", async () => {
    const col = createMockOrdersCollection([makeOrder({ paymentStatus: "cod", stripePaymentIntentId: undefined })]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("not_paid");
  });

  it("refuses a bank-transfer order (not_paid)", async () => {
    const col = createMockOrdersCollection([
      makeOrder({ paymentStatus: "bank_transfer_pending", stripePaymentIntentId: undefined }),
    ]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("not_paid");
  });

  it("refuses a check-payment order (not_paid)", async () => {
    const col = createMockOrdersCollection([
      makeOrder({ paymentStatus: "check_pending", stripePaymentIntentId: undefined }),
    ]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("not_paid");
  });

  it("refuses an awaiting-payment card order (not_paid)", async () => {
    const col = createMockOrdersCollection([
      makeOrder({ paymentStatus: "awaiting_payment", stripePaymentIntentId: undefined }),
    ]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("not_paid");
  });

  it("refuses a paid order with no stripePaymentIntentId (no_payment_reference)", async () => {
    const col = createMockOrdersCollection([makeOrder({ stripePaymentIntentId: undefined })]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("no_payment_reference");
  });

  it("refuses an already-succeeded refund", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "succeeded" })]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("already_in_progress_or_done");
  });

  it("refuses a pending refund (already in-flight)", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "pending" })]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-001");
    expect(result.outcome).toBe("already_in_progress_or_done");
  });

  it("refuses a recently-requested refund (not yet stale)", async () => {
    const col = createMockOrdersCollection([
      makeOrder({ refundStatus: "requested", refundAttemptId: "attempt-live", refundRequestedAt: new Date().toISOString() }),
    ]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-002");
    expect(result.outcome).toBe("already_in_progress_or_done");
  });

  it("only one of two concurrent NEW claims on the same order succeeds", async () => {
    const col = createMockOrdersCollection([makeOrder()]);
    const [a, b] = await Promise.all([
      claimRefundAttempt(col, "DDS-TEST01", "attempt-A"),
      claimRefundAttempt(col, "DDS-TEST01", "attempt-B"),
    ]);
    const outcomes = [a.outcome, b.outcome].sort();
    expect(outcomes).toEqual(["already_in_progress_or_done", "claimed"]);
  });
});

describe("claimRefundAttempt — ambiguous retry (reuses existing attemptId)", () => {
  it("re-claims an ambiguous order, keeps the existing attemptId (not the new one), marks isNewAttempt false", async () => {
    const col = createMockOrdersCollection([
      makeOrder({ refundStatus: "ambiguous", refundAttemptId: "attempt-original" }),
    ]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-new-ignored");
    expect(result.outcome).toBe("claimed");
    if (result.outcome === "claimed") {
      expect(result.isNewAttempt).toBe(false);
      // The existing attemptId must be preserved — the new one was deliberately ignored
      expect(result.order.refundAttemptId).toBe("attempt-original");
      expect(result.order.refundStatus).toBe("requested");
    }
  });
});

describe("claimRefundAttempt — stale-requested crash recovery", () => {
  it("demotes a stale requested claim to ambiguous and re-claims it, preserving the original attemptId", async () => {
    const staleTime = new Date(Date.now() - REFUND_ATTEMPT_STALE_MS - 1000).toISOString();
    const col = createMockOrdersCollection([
      makeOrder({ refundStatus: "requested", refundAttemptId: "attempt-crashed", refundRequestedAt: staleTime }),
    ]);
    const result = await claimRefundAttempt(col, "DDS-TEST01", "attempt-new-ignored");
    expect(result.outcome).toBe("claimed");
    if (result.outcome === "claimed") {
      expect(result.isNewAttempt).toBe(false);
      expect(result.order.refundAttemptId).toBe("attempt-crashed");
      expect(result.order.refundStatus).toBe("requested");
    }
  });
});

describe("applyRefundResult", () => {
  it("resolves a requested refund to succeeded", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "requested" })]);
    const updated = await applyRefundResult(col, "DDS-TEST01", {
      status: "succeeded",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
    expect(updated?.refundStatus).toBe("succeeded");
    expect(updated?.stripeRefundId).toBe("re_1");
    expect(updated?.refundedAmount).toBe(5000);
  });

  it("resolves a requested refund to pending", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "requested" })]);
    const updated = await applyRefundResult(col, "DDS-TEST01", {
      status: "pending",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
    expect(updated?.refundStatus).toBe("pending");
  });

  it("resolves a pending refund to succeeded (async webhook reconciliation)", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "pending", stripeRefundId: "re_1" })]);
    const updated = await applyRefundResult(col, "DDS-TEST01", {
      status: "succeeded",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
    expect(updated?.refundStatus).toBe("succeeded");
  });

  it("resolves a pending refund to failed (async webhook reconciliation)", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "pending", stripeRefundId: "re_1" })]);
    const updated = await applyRefundResult(col, "DDS-TEST01", {
      status: "failed",
      stripeRefundId: "re_1",
      reason: "insufficient_funds",
    });
    expect(updated?.refundStatus).toBe("failed");
    expect(updated?.refundFailureReason).toBe("insufficient_funds");
  });

  it("never downgrades an already-succeeded refund (stale/duplicate webhook)", async () => {
    const col = createMockOrdersCollection([
      makeOrder({ refundStatus: "succeeded", stripeRefundId: "re_1", refundedAmount: 5000 }),
    ]);
    const updated = await applyRefundResult(col, "DDS-TEST01", {
      status: "failed",
      stripeRefundId: "re_1",
      reason: "late/duplicate event",
    });
    expect(updated).toBeUndefined();
    const doc = await col.findOne({ id: "DDS-TEST01" });
    expect(doc?.refundStatus).toBe("succeeded");
  });

  it("is a no-op for an order with no refund in flight at all", async () => {
    const col = createMockOrdersCollection([makeOrder()]);
    const updated = await applyRefundResult(col, "DDS-TEST01", {
      status: "succeeded",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
    expect(updated).toBeUndefined();
  });

  it("is a no-op for an ambiguous order (must be re-claimed first)", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "ambiguous", refundAttemptId: "attempt-001" })]);
    const updated = await applyRefundResult(col, "DDS-TEST01", {
      status: "succeeded",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
    expect(updated).toBeUndefined();
    const doc = await col.findOne({ id: "DDS-TEST01" });
    expect(doc?.refundStatus).toBe("ambiguous");
  });
});

describe("markRefundAttemptAmbiguous", () => {
  it("marks a requested claim ambiguous with the given reason", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "requested" })]);
    const updated = await markRefundAttemptAmbiguous(col, "DDS-TEST01", "network timeout calling Stripe");
    expect(updated?.refundStatus).toBe("ambiguous");
    expect(updated?.refundFailureReason).toBe("network timeout calling Stripe");
  });

  it("is a no-op if the order is not in requested state (someone else already resolved it)", async () => {
    const col = createMockOrdersCollection([makeOrder({ refundStatus: "pending" })]);
    const updated = await markRefundAttemptAmbiguous(col, "DDS-TEST01", "should not apply");
    expect(updated).toBeUndefined();
    const doc = await col.findOne({ id: "DDS-TEST01" });
    expect(doc?.refundStatus).toBe("pending");
  });

  it("never touches an order with no refund claim at all", async () => {
    const col = createMockOrdersCollection([makeOrder()]);
    const updated = await markRefundAttemptAmbiguous(col, "DDS-TEST01", "should not apply");
    expect(updated).toBeUndefined();
  });
});
