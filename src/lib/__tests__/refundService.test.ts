import { describe, it, expect, vi } from "vitest";
import { attemptOrderRefund, refundIdempotencyKeyForAttempt, type RefundServiceDeps } from "@/lib/refundService";
import type { Order } from "@/lib/orderFormat";

// This file never touches Stripe or MongoDB — every dependency is a
// vi.fn() mock, per RefundServiceDeps. No real network call, no real
// refund, no real database write happens anywhere in this test file.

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

const FIXED_ATTEMPT_ID = "fixed-attempt-id";

function makeDeps(overrides: Partial<RefundServiceDeps> = {}): RefundServiceDeps {
  return {
    claim: vi.fn().mockResolvedValue({
      outcome: "claimed",
      isNewAttempt: true,
      order: makeOrder({ refundStatus: "requested", refundAttemptId: FIXED_ATTEMPT_ID }),
    }),
    applyResult: vi.fn().mockImplementation(async (_id, result) =>
      makeOrder({
        refundStatus: result.status,
        refundAttemptId: FIXED_ATTEMPT_ID,
        ...(result.status === "failed"
          ? { refundFailureReason: result.reason }
          : { refundedAmount: result.amount, refundedCurrency: result.currency }),
        stripeRefundId: result.stripeRefundId,
      })
    ),
    markAmbiguous: vi.fn().mockImplementation(async (_id, reason) =>
      makeOrder({ refundStatus: "ambiguous", refundAttemptId: FIXED_ATTEMPT_ID, refundFailureReason: reason })
    ),
    createStripeRefund: vi.fn().mockResolvedValue({ id: "re_1", status: "succeeded", amount: 5000, currency: "aed" }),
    generateAttemptId: vi.fn().mockReturnValue(FIXED_ATTEMPT_ID),
    ...overrides,
  };
}

describe("refundIdempotencyKeyForAttempt", () => {
  it("is stable for the same orderId and attemptId", () => {
    expect(refundIdempotencyKeyForAttempt("DDS-ABC", "attempt-1")).toBe(
      refundIdempotencyKeyForAttempt("DDS-ABC", "attempt-1")
    );
  });
  it("differs when the attemptId differs (new attempt vs old)", () => {
    expect(refundIdempotencyKeyForAttempt("DDS-ABC", "attempt-1")).not.toBe(
      refundIdempotencyKeyForAttempt("DDS-ABC", "attempt-2")
    );
  });
  it("differs when the orderId differs", () => {
    expect(refundIdempotencyKeyForAttempt("DDS-ABC", "attempt-1")).not.toBe(
      refundIdempotencyKeyForAttempt("DDS-XYZ", "attempt-1")
    );
  });
});

describe("attemptOrderRefund — successful refund", () => {
  it("claims with the generated attemptId, calls Stripe with the per-attempt idempotency key and attemptId metadata, persists a succeeded result", async () => {
    const deps = makeDeps();
    const result = await attemptOrderRefund("DDS-TEST01", deps);

    expect(deps.generateAttemptId).toHaveBeenCalled();
    expect(deps.claim).toHaveBeenCalledWith("DDS-TEST01", FIXED_ATTEMPT_ID);
    expect(deps.createStripeRefund).toHaveBeenCalledWith({
      paymentIntentId: "pi_123",
      idempotencyKey: refundIdempotencyKeyForAttempt("DDS-TEST01", FIXED_ATTEMPT_ID),
      orderId: "DDS-TEST01",
      attemptId: FIXED_ATTEMPT_ID,
    });
    expect(deps.applyResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "succeeded",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
    expect(result.outcome).toBe("succeeded");
  });
});

describe("attemptOrderRefund — pending refund", () => {
  it("never reports succeeded for a pending Stripe refund", async () => {
    const deps = makeDeps({
      createStripeRefund: vi.fn().mockResolvedValue({ id: "re_1", status: "pending", amount: 5000, currency: "aed" }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("pending");
    expect(deps.applyResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "pending",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
  });

  it("treats requires_action the same as pending, never as success", async () => {
    const deps = makeDeps({
      createStripeRefund: vi.fn().mockResolvedValue({ id: "re_1", status: "requires_action", amount: 5000, currency: "aed" }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("pending");
  });
});

describe("attemptOrderRefund — failed refund (definite Stripe rejection)", () => {
  it("reports failed when Stripe's refund object reports a failed status", async () => {
    const deps = makeDeps({
      createStripeRefund: vi.fn().mockResolvedValue({
        id: "re_1",
        status: "failed",
        amount: 5000,
        currency: "aed",
        failure_reason: "expired_or_canceled_card",
      }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed") expect(result.reason).toBe("expired_or_canceled_card");
    expect(deps.applyResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "failed",
      stripeRefundId: "re_1",
      reason: "expired_or_canceled_card",
    });
    // Never calls markAmbiguous for a definite failure — that's reserved for
    // thrown/uncertain errors where we genuinely don't know what Stripe did.
    expect(deps.markAmbiguous).not.toHaveBeenCalled();
  });
});

describe("attemptOrderRefund — thrown/ambiguous errors", () => {
  it("marks the attempt AMBIGUOUS (not failed) when Stripe's API throws", async () => {
    const deps = makeDeps({ createStripeRefund: vi.fn().mockRejectedValue(new Error("network timeout")) });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    // A thrown error means we don't know if Stripe processed the request —
    // this must NEVER be reported as "failed" (which would allow a new
    // idempotency key on the next attempt).
    expect(result.outcome).toBe("ambiguous");
    if (result.outcome === "ambiguous") expect(result.reason).toBe("network timeout");
    expect(deps.markAmbiguous).toHaveBeenCalledWith("DDS-TEST01", "network timeout");
    // Never calls applyResult for a thrown error
    expect(deps.applyResult).not.toHaveBeenCalled();
  });

  it("handles a non-Error throw without crashing, still marks ambiguous", async () => {
    const deps = makeDeps({ createStripeRefund: vi.fn().mockRejectedValue("a raw string rejection") });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("ambiguous");
    expect(deps.markAmbiguous).toHaveBeenCalled();
  });
});

describe("attemptOrderRefund — idempotency key: new attempt vs ambiguous retry", () => {
  it("a new attempt (isNewAttempt: true) uses the freshly-generated attemptId as the idempotency key", async () => {
    const deps = makeDeps();
    await attemptOrderRefund("DDS-TEST01", deps);
    expect(deps.createStripeRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: refundIdempotencyKeyForAttempt("DDS-TEST01", FIXED_ATTEMPT_ID),
        attemptId: FIXED_ATTEMPT_ID,
      })
    );
  });

  it("an ambiguous retry (isNewAttempt: false) reuses the existing attemptId — same key as before", async () => {
    const existingAttemptId = "attempt-from-before";
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({
        outcome: "claimed",
        isNewAttempt: false,
        order: makeOrder({ refundStatus: "requested", refundAttemptId: existingAttemptId }),
      }),
    });
    await attemptOrderRefund("DDS-TEST01", deps);
    // The key must be derived from the order's existing refundAttemptId (returned
    // by the claim), not from the generateAttemptId call — which was for the NEW
    // attempt that the claim rejected in favour of the existing one.
    expect(deps.createStripeRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: refundIdempotencyKeyForAttempt("DDS-TEST01", existingAttemptId),
        attemptId: existingAttemptId,
      })
    );
  });
});

describe("attemptOrderRefund — duplicate / concurrent requests", () => {
  it("two sequential calls: the second sees the order already resolved and never calls Stripe again", async () => {
    const deps = makeDeps();
    const first = await attemptOrderRefund("DDS-TEST01", deps);
    expect(first.outcome).toBe("succeeded");
    expect(deps.createStripeRefund).toHaveBeenCalledTimes(1);

    const depsSecondCall = makeDeps({
      claim: vi.fn().mockResolvedValue({
        outcome: "already_in_progress_or_done",
        order: makeOrder({ refundStatus: "succeeded" }),
      }),
    });
    const second = await attemptOrderRefund("DDS-TEST01", depsSecondCall);
    expect(second.outcome).toBe("not_eligible");
    if (second.outcome === "not_eligible") expect(second.reason).toBe("already_in_progress_or_done");
    expect(depsSecondCall.createStripeRefund).not.toHaveBeenCalled();
  });

  it("a concurrent request that loses the claim race never calls Stripe", async () => {
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({
        outcome: "already_in_progress_or_done",
        order: makeOrder({ refundStatus: "requested" }),
      }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("not_eligible");
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });
});

describe("attemptOrderRefund — never-refund guards", () => {
  it("never attempts a refund for a COD order", async () => {
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({ outcome: "not_paid", order: makeOrder({ paymentStatus: "cod" }) }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("not_eligible");
    if (result.outcome === "not_eligible") expect(result.reason).toBe("not_paid");
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });

  it("never attempts a refund for an unpaid card order", async () => {
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({ outcome: "not_paid", order: makeOrder({ paymentStatus: "awaiting_payment" }) }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("not_eligible");
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });

  it("never attempts a refund for a bank-transfer order", async () => {
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({ outcome: "not_paid", order: makeOrder({ paymentStatus: "bank_transfer_pending" }) }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("not_eligible");
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });

  it("never attempts a refund for a check-payment order", async () => {
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({ outcome: "not_paid", order: makeOrder({ paymentStatus: "check_pending" }) }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("not_eligible");
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });

  it("never attempts a refund for a paid order missing its Stripe payment intent id", async () => {
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({ outcome: "no_payment_reference", order: makeOrder({ stripePaymentIntentId: undefined }) }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("not_eligible");
    if (result.outcome === "not_eligible") expect(result.reason).toBe("no_payment_reference");
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });

  it("never attempts a second refund for an already-refunded order", async () => {
    const deps = makeDeps({
      claim: vi.fn().mockResolvedValue({ outcome: "already_in_progress_or_done", order: makeOrder({ refundStatus: "succeeded" }) }),
    });
    const result = await attemptOrderRefund("DDS-TEST01", deps);
    expect(result.outcome).toBe("not_eligible");
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });

  it("reports not_found cleanly for a missing order, without attempting Stripe", async () => {
    const deps = makeDeps({ claim: vi.fn().mockResolvedValue({ outcome: "not_found" }) });
    const result = await attemptOrderRefund("DDS-NOPE", deps);
    expect(result.outcome).toBe("not_eligible");
    if (result.outcome === "not_eligible") {
      expect(result.reason).toBe("not_found");
      expect(result.order).toBeUndefined();
    }
    expect(deps.createStripeRefund).not.toHaveBeenCalled();
  });
});
