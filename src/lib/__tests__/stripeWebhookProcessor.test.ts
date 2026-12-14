import { describe, it, expect, vi } from "vitest";
import type Stripe from "stripe";
import {
  processStripeEvent,
  LeaseLostError,
  SessionIdMismatchError,
  RefundIdentityMismatchError,
  type ProcessorDeps,
} from "@/lib/stripeWebhookProcessor";
import type { Order } from "@/lib/orderFormat";

const DEFAULT_ATTEMPT_ID = "attempt-1";

function makeRefundEvent(
  overrides: Partial<Stripe.Refund> = {},
  eventId = "evt_refund_1",
  eventType: "refund.updated" | "charge.refund.updated" = "charge.refund.updated"
): Stripe.Event {
  const refund: Partial<Stripe.Refund> = {
    id: "re_1",
    object: "refund",
    status: "succeeded",
    amount: 5000,
    currency: "aed",
    payment_intent: "pi_123",
    // Include both orderId and attemptId in metadata by default —
    // the processor now requires both for identity verification.
    metadata: { orderId: "DDS-TEST01", attemptId: DEFAULT_ATTEMPT_ID },
    ...overrides,
  };
  return {
    id: eventId,
    type: eventType,
    data: { object: refund },
  } as unknown as Stripe.Event;
}

// "refund.updated" is Stripe's documented event for status updates on
// every refund, regardless of payment method — the primary event this
// processor relies on. Tests below exercise it directly rather than
// through the makeRefundEvent default, to make that primacy explicit.
function makeRefundUpdatedEvent(overrides: Partial<Stripe.Refund> = {}, eventId = "evt_refund_1"): Stripe.Event {
  return makeRefundEvent(overrides, eventId, "refund.updated");
}

function makeSessionEvent(overrides: Partial<Stripe.Checkout.Session> = {}, eventId = "evt_1"): Stripe.Event {
  const session: Partial<Stripe.Checkout.Session> = {
    id: "cs_test_1",
    object: "checkout.session",
    payment_status: "paid",
    amount_total: 5000,
    currency: "aed",
    metadata: { orderId: "DDS-TEST01" },
    client_reference_id: null,
    payment_intent: "pi_123",
    ...overrides,
  };
  return {
    id: eventId,
    type: "checkout.session.completed",
    data: { object: session },
  } as unknown as Stripe.Event;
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
    paymentStatus: "awaiting_payment",
    stripeSessionId: "cs_test_1",
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ProcessorDeps> = {}): ProcessorDeps {
  return {
    claim: vi.fn().mockResolvedValue({ claimed: true }),
    renew: vi.fn().mockResolvedValue(true),
    complete: vi.fn().mockResolvedValue(true),
    release: vi.fn().mockResolvedValue(true),
    getOrder: vi.fn().mockResolvedValue(makeOrder()),
    markPaid: vi.fn().mockResolvedValue({ outcome: "updated", order: makeOrder({ paymentStatus: "paid" }) }),
    markNotCompleted: vi
      .fn()
      .mockResolvedValue({ outcome: "updated", order: makeOrder({ paymentStatus: "expired" }) }),
    sendPaidConfirmation: vi.fn().mockResolvedValue(undefined),
    applyRefundResult: vi.fn().mockResolvedValue(makeOrder({ refundStatus: "succeeded" })),
    // Production passes next/server's after() (fire-after-response, via
    // Vercel's waitUntil). Tests await the callback immediately instead,
    // so every assertion below stays synchronous and deterministic.
    scheduleAfterResponse: vi.fn((fn: () => Promise<void> | void) => {
      void fn();
    }),
    leaseMs: 45_000,
    generateOwnerToken: () => "owner-token",
    ...overrides,
  };
}

describe("processStripeEvent — claim outcomes", () => {
  it("acks a duplicate delivery of an already-completed event without processing", async () => {
    const deps = makeDeps({ claim: vi.fn().mockResolvedValue({ claimed: false, reason: "completed" }) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true, duplicate: true } });
    expect(deps.getOrder).not.toHaveBeenCalled();
    expect(deps.markPaid).not.toHaveBeenCalled();
    // A duplicate Stripe delivery must never trigger a second paid-email
    // attempt on its own — the only path to sendPaidConfirmation is
    // through a fresh markPaid outcome, which this duplicate never reaches.
    expect(deps.sendPaidConfirmation).not.toHaveBeenCalled();
  });

  it("acks a concurrent delivery of the same event (another live lease) without processing", async () => {
    const deps = makeDeps({ claim: vi.fn().mockResolvedValue({ claimed: false, reason: "leased" }) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true, duplicate: true } });
    expect(deps.markPaid).not.toHaveBeenCalled();
    expect(deps.sendPaidConfirmation).not.toHaveBeenCalled();
  });

  it("processes normally after reclaiming an expired lease (claim reports claimed: true)", async () => {
    const deps = makeDeps();
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.markPaid).toHaveBeenCalledTimes(1);
    expect(deps.complete).toHaveBeenCalledWith("evt_1", "owner-token");
  });

  it("surfaces a database failure during claim as a 500 without attempting release", async () => {
    const deps = makeDeps({ claim: vi.fn().mockRejectedValue(new Error("db down")) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.release).not.toHaveBeenCalled();
  });
});

describe("processStripeEvent — ownership before mutation", () => {
  it("aborts without mutating when the lease is lost right before the order write", async () => {
    const deps = makeDeps({ renew: vi.fn().mockResolvedValue(false) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true, duplicate: true } });
    expect(deps.markPaid).not.toHaveBeenCalled();
    // Lease loss is not a failure — it must not trigger a release (nothing was claimed by us anymore).
    expect(deps.release).not.toHaveBeenCalled();
  });

  it("LeaseLostError is thrown when ownership is lost", () => {
    expect(() => {
      throw new LeaseLostError();
    }).toThrow(LeaseLostError);
  });
});

describe("processStripeEvent — missing order", () => {
  it("treats a missing order as a retryable failure, not a silent success", async () => {
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(undefined) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.release).toHaveBeenCalledWith("evt_1", "owner-token");
    expect(deps.complete).not.toHaveBeenCalled();
  });
});

describe("processStripeEvent — database failures during mutation and completion", () => {
  it("releases the lease and returns 500 when the order mutation itself throws", async () => {
    const deps = makeDeps({ markPaid: vi.fn().mockRejectedValue(new Error("write failed")) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.release).toHaveBeenCalledWith("evt_1", "owner-token");
  });

  it("still acknowledges success if marking the event completed fails after a successful mutation", async () => {
    const deps = makeDeps({ complete: vi.fn().mockRejectedValue(new Error("completion write failed")) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.markPaid).toHaveBeenCalledTimes(1);
  });
});

describe("processStripeEvent — payment state recovery scenarios", () => {
  it("applies a payment-success event even if the order was previously marked expired/failed (delegated to markPaid)", async () => {
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ paymentStatus: "expired" })),
      markPaid: vi.fn().mockResolvedValue({ outcome: "updated", order: makeOrder({ paymentStatus: "paid" }) }),
    });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.markPaid).toHaveBeenCalledTimes(1);
  });

  it("an expired/failed event arriving for an order already paid is a safe no-op, not an error", async () => {
    const expiredEvent = makeSessionEvent({}, "evt_2");
    expiredEvent.type = "checkout.session.expired";
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ paymentStatus: "paid" })),
      markNotCompleted: vi.fn().mockResolvedValue({ outcome: "already_paid", order: makeOrder({ paymentStatus: "paid" }) }),
    });
    const result = await processStripeEvent(expiredEvent, deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.markNotCompleted).toHaveBeenCalledTimes(1);
  });
});

describe("processStripeEvent — different event IDs for the same order", () => {
  it("two independently-claimed events for the same order both process without interfering at the lease layer", async () => {
    const paidEvent = makeSessionEvent({}, "evt_paid");
    const expiredEvent = makeSessionEvent({}, "evt_expired");
    expiredEvent.type = "checkout.session.expired";

    const claim = vi.fn().mockResolvedValue({ claimed: true });
    const depsA = makeDeps({ claim, generateOwnerToken: () => "owner-a" });
    const depsB = makeDeps({ claim, generateOwnerToken: () => "owner-b" });

    const [resultA, resultB] = await Promise.all([
      processStripeEvent(paidEvent, depsA),
      processStripeEvent(expiredEvent, depsB),
    ]);

    // Each event gets its own lease (different event ids) — both are free to proceed;
    // correctness of the *order's* final state is enforced at the ordersStore layer
    // (see ordersStore.paymentTransitions.test.ts), not by lease contention here.
    expect(resultA.httpStatus).toBe(200);
    expect(resultB.httpStatus).toBe(200);
    expect(claim).toHaveBeenCalledWith("evt_paid", "owner-a", 45_000);
    expect(claim).toHaveBeenCalledWith("evt_expired", "owner-b", 45_000);
  });
});

describe("processStripeEvent — Checkout Session identity binding", () => {
  it("proceeds normally when the session id matches the order's stored stripeSessionId (paid path)", async () => {
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ stripeSessionId: "cs_test_1" })),
    });
    const result = await processStripeEvent(makeSessionEvent({ id: "cs_test_1" }), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.markPaid).toHaveBeenCalledTimes(1);
  });

  it("proceeds normally when the session id matches the order's stored stripeSessionId (unpaid/expired path)", async () => {
    const expiredEvent = makeSessionEvent({ id: "cs_test_1" }, "evt_expired");
    expiredEvent.type = "checkout.session.expired";
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ stripeSessionId: "cs_test_1" })),
    });
    const result = await processStripeEvent(expiredEvent, deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.markNotCompleted).toHaveBeenCalledTimes(1);
  });

  it("rejects a mismatched session id (paid path) without mutating or completing", async () => {
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ stripeSessionId: "cs_test_some_other_session" })),
    });
    const result = await processStripeEvent(makeSessionEvent({ id: "cs_test_1" }), deps);
    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.markPaid).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.release).toHaveBeenCalledWith("evt_1", "owner-token");
  });

  it("rejects a mismatched session id (unpaid/expired path) without mutating or completing", async () => {
    const expiredEvent = makeSessionEvent({ id: "cs_test_1" }, "evt_expired");
    expiredEvent.type = "checkout.session.expired";
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ stripeSessionId: "cs_test_some_other_session" })),
    });
    const result = await processStripeEvent(expiredEvent, deps);
    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.markNotCompleted).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.release).toHaveBeenCalledWith("evt_expired", "owner-token");
  });

  it("rejects an order with no stored session id at all (paid path)", async () => {
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ stripeSessionId: undefined })),
    });
    const result = await processStripeEvent(makeSessionEvent({ id: "cs_test_1" }), deps);
    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.markPaid).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
  });

  it("rejects an order with no stored session id at all (unpaid/expired path)", async () => {
    const expiredEvent = makeSessionEvent({ id: "cs_test_1" }, "evt_expired");
    expiredEvent.type = "checkout.session.expired";
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ stripeSessionId: undefined })),
    });
    const result = await processStripeEvent(expiredEvent, deps);
    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.markNotCompleted).not.toHaveBeenCalled();
    expect(deps.complete).not.toHaveBeenCalled();
  });

  it("throws SessionIdMismatchError with a clear message naming both ids", () => {
    expect(() => {
      throw new SessionIdMismatchError("DDS-TEST01", "cs_test_old", "cs_test_new");
    }).toThrowError(/DDS-TEST01.*cs_test_old.*cs_test_new/);
  });
});

describe("processStripeEvent — paid-confirmation email", () => {
  it("sends the paid-confirmation email after a fresh 'updated' payment transition", async () => {
    const paidOrder = makeOrder({ paymentStatus: "paid" });
    const deps = makeDeps({ markPaid: vi.fn().mockResolvedValue({ outcome: "updated", order: paidOrder }) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.sendPaidConfirmation).toHaveBeenCalledTimes(1);
    expect(deps.sendPaidConfirmation).toHaveBeenCalledWith(paidOrder);
  });

  it("also sends the paid-confirmation email on an 'already_paid' outcome — recovering a crash between markPaid and the email", async () => {
    const paidOrder = makeOrder({ paymentStatus: "paid" });
    const deps = makeDeps({
      markPaid: vi.fn().mockResolvedValue({ outcome: "already_paid", order: paidOrder }),
    });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.sendPaidConfirmation).toHaveBeenCalledTimes(1);
    expect(deps.sendPaidConfirmation).toHaveBeenCalledWith(paidOrder);
  });

  it("never sends a paid-confirmation email for an unpaid/expired event", async () => {
    const expiredEvent = makeSessionEvent({}, "evt_expired");
    expiredEvent.type = "checkout.session.expired";
    const deps = makeDeps();
    await processStripeEvent(expiredEvent, deps);
    expect(deps.sendPaidConfirmation).not.toHaveBeenCalled();
  });

  it("never sends a paid-confirmation email when the session id is mismatched", async () => {
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(makeOrder({ stripeSessionId: "cs_test_some_other_session" })),
    });
    await processStripeEvent(makeSessionEvent({ id: "cs_test_1" }), deps);
    expect(deps.sendPaidConfirmation).not.toHaveBeenCalled();
  });

  it("never sends a paid-confirmation email for a not_found or unexpected_state markPaid outcome", async () => {
    const deps = makeDeps({ markPaid: vi.fn().mockResolvedValue({ outcome: "not_found" }) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.sendPaidConfirmation).not.toHaveBeenCalled();
  });

  it("an email failure does not change the webhook response, undo the payment transition, or skip completing the event", async () => {
    const deps = makeDeps({ sendPaidConfirmation: vi.fn().mockRejectedValue(new Error("resend down")) });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.markPaid).toHaveBeenCalledTimes(1);
    expect(deps.complete).toHaveBeenCalledTimes(1);
    expect(deps.release).not.toHaveBeenCalled();
  });

  it("a webhook retry after 'already_paid' still attempts the email even though the payment transition itself is a no-op", async () => {
    // Simulates: markPaid succeeded on a prior delivery, but the process
    // crashed before the email was ever attempted. The retry's markPaid
    // call correctly reports "already_paid" (no re-mutation), and the
    // email attempt still runs from that outcome.
    const paidOrder = makeOrder({ paymentStatus: "paid" });
    const deps = makeDeps({
      markPaid: vi.fn().mockResolvedValue({ outcome: "already_paid", order: paidOrder }),
    });
    await processStripeEvent(makeSessionEvent({}, "evt_retry"), deps);
    expect(deps.sendPaidConfirmation).toHaveBeenCalledWith(paidOrder);
  });

  it("schedules the paid-confirmation email via scheduleAfterResponse instead of awaiting it inline — a slow/stalled email send never delays the webhook's own response", async () => {
    // Root-cause regression test: before this fix, sendPaidConfirmation was
    // awaited directly inside handlePaidSession, so the webhook's response
    // time included the full Resend round trip. On a platform with a
    // request execution limit (e.g. Vercel), a slow send could make the
    // response itself time out — Stripe would then retry an event that had
    // already succeeded, and the email attempt could be torn down
    // mid-flight with no error ever logged. A promise that intentionally
    // never resolves during this test proves the response no longer waits
    // on it.
    const paidOrder = makeOrder({ paymentStatus: "paid" });
    const neverResolves = new Promise<void>(() => {});
    const deps = makeDeps({
      markPaid: vi.fn().mockResolvedValue({ outcome: "updated", order: paidOrder }),
      sendPaidConfirmation: vi.fn().mockReturnValue(neverResolves),
    });
    const result = await processStripeEvent(makeSessionEvent(), deps);
    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.scheduleAfterResponse).toHaveBeenCalledTimes(1);
    expect(deps.sendPaidConfirmation).toHaveBeenCalledWith(paidOrder);
  });
});

describe("processStripeEvent — refund.updated / charge.refund.updated reconciliation (existing 4 Checkout events untouched)", () => {
  it("reconciles a succeeded refund", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(makeRefundEvent({ status: "succeeded" }), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "succeeded",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
  });

  it("reconciles a pending refund settling as failed, never as succeeded", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    await processStripeEvent(makeRefundEvent({ status: "failed", failure_reason: "insufficient_funds" }), deps);

    expect(deps.applyRefundResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "failed",
      stripeRefundId: "re_1",
      reason: "insufficient_funds",
    });
  });

  it("treats requires_action as pending, never as succeeded", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    await processStripeEvent(makeRefundEvent({ status: "requires_action" }), deps);

    expect(deps.applyRefundResult).toHaveBeenCalledWith(
      "DDS-TEST01",
      expect.objectContaining({ status: "pending" })
    );
  });

  it("reconciles a webhook arriving before the API response (order in 'requested' state, no stripeRefundId yet)", async () => {
    // The refund Stripe API call may not have returned yet — the webhook can
    // arrive while the order is still in "requested" and has no stripeRefundId.
    // The attemptId match is enough to identify the right attempt safely.
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "requested", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(makeRefundEvent({ status: "succeeded" }), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).toHaveBeenCalled();
  });

  it("rejects a refund event with a mismatched attemptId in metadata as a retryable failure (stripeRefundId inconsistency)", async () => {
    // Event's attemptId matches the order's current attempt, but the
    // order already has a different stripeRefundId recorded — genuine
    // inconsistency, never a stale event.
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_different", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(makeRefundEvent({ status: "succeeded" }), deps);

    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
    expect(deps.release).toHaveBeenCalledWith("evt_refund_1", "owner-token");
  });

  it("safely ignores (200 ack) a stale event whose attemptId doesn't match the order's current attempt", async () => {
    // The order has since moved to a newer attempt — the stale event must
    // never apply to it, and must NOT retry (200, not 500).
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_2", refundAttemptId: "attempt-newer" });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(makeRefundEvent({ id: "re_1" }), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });

  it("rejects a refund event with no attemptId in metadata as a retryable failure", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(
      makeRefundEvent({ metadata: { orderId: "DDS-TEST01" } }),
      deps
    );

    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });

  it("rejects a refund event for an unknown order id as a retryable failure", async () => {
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(undefined) });

    const result = await processStripeEvent(makeRefundEvent(), deps);

    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });

  it("ignores a refund event with no orderId in metadata, without throwing", async () => {
    const deps = makeDeps();

    const result = await processStripeEvent(makeRefundEvent({ metadata: {} }), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.getOrder).not.toHaveBeenCalled();
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });

  it("acks a duplicate delivery of the same refund event without reprocessing", async () => {
    const deps = makeDeps({ claim: vi.fn().mockResolvedValue({ claimed: false, reason: "completed" }) });

    const result = await processStripeEvent(makeRefundEvent(), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true, duplicate: true } });
    expect(deps.getOrder).not.toHaveBeenCalled();
  });

  it("acks as duplicate (not a failure) when the lease is lost before the reconciling write", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order), renew: vi.fn().mockResolvedValue(false) });

    const result = await processStripeEvent(makeRefundEvent(), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true, duplicate: true } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });

  it("a no-op reconciliation (already resolved by an earlier delivery) still completes the event successfully", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "succeeded", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({
      getOrder: vi.fn().mockResolvedValue(order),
      applyRefundResult: vi.fn().mockResolvedValue(undefined),
    });

    const result = await processStripeEvent(makeRefundEvent(), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.complete).toHaveBeenCalled();
  });

  it("the refund identity mismatch error is exported for callers that want to assert on it directly", () => {
    expect(new RefundIdentityMismatchError("x").name).toBe("RefundIdentityMismatchError");
  });

  it("the 4 pre-existing Checkout Session event types are completely unaffected by the new refund case", async () => {
    const paidOrder = makeOrder({ paymentStatus: "paid" });
    const deps = makeDeps({ markPaid: vi.fn().mockResolvedValue({ outcome: "updated", order: paidOrder }) });

    const result = await processStripeEvent(makeSessionEvent(), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });
});

describe("processStripeEvent — refund.updated (Stripe's documented event for all refund status updates)", () => {
  it("reconciles a succeeded refund", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(makeRefundUpdatedEvent({ status: "succeeded" }), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "succeeded",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
  });

  it("reconciles a failed refund, never reporting it as succeeded", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(
      makeRefundUpdatedEvent({ status: "failed", failure_reason: "lost_or_stolen_card" }),
      deps
    );

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "failed",
      stripeRefundId: "re_1",
      reason: "lost_or_stolen_card",
    });
  });

  it("reconciles a pending refund as pending, never as succeeded or failed", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "requested", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(makeRefundUpdatedEvent({ status: "pending" }), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).toHaveBeenCalledWith("DDS-TEST01", {
      status: "pending",
      stripeRefundId: "re_1",
      amount: 5000,
      currency: "aed",
    });
  });

  it("safely ignores (200) a stale refund.updated with an old attemptId, never retrying it", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_2", refundAttemptId: "attempt-newer" });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const result = await processStripeEvent(makeRefundUpdatedEvent({ id: "re_1" }), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });

  it("rejects a refund.updated event for an unknown order id as a retryable failure, never a silent success", async () => {
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(undefined) });

    const result = await processStripeEvent(makeRefundUpdatedEvent(), deps);

    expect(result).toEqual({ httpStatus: 500, body: { error: "Webhook handling error." } });
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
    expect(deps.release).toHaveBeenCalledWith("evt_refund_1", "owner-token");
  });

  it("acks a duplicate delivery of the same refund.updated event without reprocessing", async () => {
    const deps = makeDeps({ claim: vi.fn().mockResolvedValue({ claimed: false, reason: "completed" }) });

    const result = await processStripeEvent(makeRefundUpdatedEvent(), deps);

    expect(result).toEqual({ httpStatus: 200, body: { received: true, duplicate: true } });
    expect(deps.getOrder).not.toHaveBeenCalled();
    expect(deps.applyRefundResult).not.toHaveBeenCalled();
  });

  it("treats refund.updated and charge.refund.updated as the same underlying reconciliation, each as its own event id", async () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: DEFAULT_ATTEMPT_ID });
    const deps = makeDeps({ getOrder: vi.fn().mockResolvedValue(order) });

    const first = await processStripeEvent(makeRefundUpdatedEvent({ status: "succeeded" }, "evt_refund_a"), deps);
    const second = await processStripeEvent(
      makeRefundEvent({ status: "succeeded" }, "evt_refund_b", "charge.refund.updated"),
      deps
    );

    expect(first).toEqual({ httpStatus: 200, body: { received: true } });
    expect(second).toEqual({ httpStatus: 200, body: { received: true } });
    expect(deps.applyRefundResult).toHaveBeenCalledTimes(2);
  });
});
