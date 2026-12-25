import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression coverage for the card-checkout safety fix: a card order must
// never be left behind in MongoDB (and therefore never visible in the
// admin dashboard) when Stripe Checkout Session creation — or recording
// its id on the order — fails. Mocked here exactly like
// ordersRoute.email.test.ts: no real database, Stripe, or Resend call.
vi.mock("@/lib/ordersStore", () => ({
  createOrder: vi.fn(),
  attachStripeSession: vi.fn().mockResolvedValue(undefined),
  markOrderPaymentNotCompleted: vi.fn().mockResolvedValue({ outcome: "updated" }),
  deleteUnattachedOrder: vi.fn().mockResolvedValue(true),
  getOrderByIdempotencyKey: vi.fn(),
  computeIdempotencyFingerprint: vi.fn().mockReturnValue("fingerprint-1"),
}));
vi.mock("@/lib/checkoutPricing", () => ({ calculateVerifiedOrder: vi.fn() }));
vi.mock("@/lib/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("@/lib/loginRateLimit", () => ({
  isLockedOut: vi.fn().mockReturnValue({ locked: false }),
  recordFailedAttempt: vi.fn(),
}));
vi.mock("@/lib/email", () => ({ attemptOrderConfirmationEmail: vi.fn().mockResolvedValue(undefined) }));

import {
  createOrder,
  attachStripeSession,
  markOrderPaymentNotCompleted,
  deleteUnattachedOrder,
  getOrderByIdempotencyKey,
} from "@/lib/ordersStore";
import { calculateVerifiedOrder } from "@/lib/checkoutPricing";
import { getStripe } from "@/lib/stripe";
import { attemptOrderConfirmationEmail } from "@/lib/email";
import { POST } from "@/app/api/orders/route";
import { processStripeEvent, type ProcessorDeps } from "@/lib/stripeWebhookProcessor";
import type { Order } from "@/lib/orderFormat";
import type Stripe from "stripe";

function makeBody(overrides: Record<string, unknown> = {}) {
  return {
    customerName: "Jane Doe",
    email: "jane@example.com",
    phone: "050 000 0000",
    country: "United Arab Emirates",
    street: "1 Test Street",
    apartment: "",
    city: "Dubai",
    state: "Dubai",
    notes: "",
    paymentLabel: "Credit / Debit Cards",
    items: [{ href: "/product/x", qty: 1 }],
    idempotencyKey: "idempotency-key-00000001",
    ...overrides,
  };
}

function makeRequest(body: unknown, ip = "203.0.113.1"): Request {
  return new Request("https://example.com/api/orders", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
}

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: "DDS-TEST01",
    customerName: "Jane Doe",
    email: "jane@example.com",
    phone: "050 000 0000",
    country: "United Arab Emirates",
    street: "1 Test Street",
    apartment: "",
    city: "Dubai",
    state: "Dubai",
    notes: "",
    paymentLabel: "Credit / Debit Cards",
    items: [{ href: "/product/x", name: "Test Product", brand: "TEST", price: "AED 50.00", image: "/x.png", qty: 1 }],
    subtotal: 50,
    shipping: 20,
    fee: 0,
    feeLabel: "",
    total: 70,
    idempotencyKey: "idempotency-key-00000001",
    idempotencyFingerprint: "fingerprint-1",
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    paymentStatus: "awaiting_payment",
    ...overrides,
  };
}

function mockStripe(overrides: Partial<ReturnType<typeof getStripe>["checkout"]["sessions"]> = {}) {
  const stripeMock = {
    checkout: {
      sessions: {
        create: vi.fn().mockResolvedValue({ id: "cs_test_1", url: "https://stripe/cs_test_1" }),
        expire: vi.fn().mockResolvedValue({ id: "cs_test_1", status: "expired" }),
        ...overrides,
      },
    },
  } as unknown as ReturnType<typeof getStripe>;
  vi.mocked(getStripe).mockReturnValue(stripeMock);
  return stripeMock;
}

beforeEach(() => {
  vi.mocked(getOrderByIdempotencyKey).mockReset().mockResolvedValue(undefined);
  vi.mocked(createOrder).mockReset();
  vi.mocked(calculateVerifiedOrder).mockReset();
  vi.mocked(attachStripeSession).mockReset().mockResolvedValue(undefined);
  vi.mocked(markOrderPaymentNotCompleted).mockReset().mockResolvedValue({ outcome: "updated" } as never);
  vi.mocked(deleteUnattachedOrder).mockReset().mockResolvedValue(true);
  vi.mocked(attemptOrderConfirmationEmail).mockReset().mockResolvedValue(undefined);
  vi.mocked(getStripe).mockReset();
});

describe("POST /api/orders — card checkout: Stripe session creation succeeds", () => {
  it("1. saves the order and returns the Checkout URL", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    mockStripe();

    const res = await POST(makeRequest(makeBody()));
    const json = await res.json();

    expect(res.status).toBe(201);
    expect(json.checkoutUrl).toBe("https://stripe/cs_test_1");
    expect(json.order.id).toBe(order.id);
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(attachStripeSession).toHaveBeenCalledWith(order.id, "cs_test_1");
    expect(deleteUnattachedOrder).not.toHaveBeenCalled();
    expect(markOrderPaymentNotCompleted).not.toHaveBeenCalled();
  });
});

describe("POST /api/orders — card checkout: Stripe session creation fails", () => {
  it("2. deletes the just-created order and never returns a Checkout URL", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    mockStripe({ create: vi.fn().mockRejectedValue(new Error("Stripe API unreachable")) });

    const res = await POST(makeRequest(makeBody()));
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json.checkoutUrl).toBeUndefined();
    expect(json.error).toBe(
      "Card payments are temporarily unavailable. Your order has not been placed. Please try again later or choose another payment method."
    );
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(order.id);
    // No usable session was ever created, so there's nothing on Stripe's
    // side to expire.
    expect(attachStripeSession).not.toHaveBeenCalled();
  });

  it("falls back to the visible 'could not be started' marking if the order was no longer in its pristine state", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    vi.mocked(deleteUnattachedOrder).mockResolvedValue(false);
    mockStripe({ create: vi.fn().mockRejectedValue(new Error("Stripe API unreachable")) });

    const res = await POST(makeRequest(makeBody()));
    expect(res.status).toBe(502);
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(order.id);
    expect(markOrderPaymentNotCompleted).toHaveBeenCalledWith(order.id, "session_creation_failed");
  });
});

describe("POST /api/orders — card checkout: Stripe returns an invalid Checkout URL", () => {
  it("3. treats a missing session.url as a failure, expires the session, and leaves no placed order", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    const stripe = mockStripe({ create: vi.fn().mockResolvedValue({ id: "cs_test_bad", url: null }) });

    const res = await POST(makeRequest(makeBody()));
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json.checkoutUrl).toBeUndefined();
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_test_bad");
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(order.id);
    expect(attachStripeSession).not.toHaveBeenCalled();
  });
});

describe("POST /api/orders — card checkout: MongoDB persistence fails after Stripe succeeds", () => {
  it("4. does not return the Checkout URL and expires the Stripe session", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    vi.mocked(attachStripeSession).mockRejectedValue(new Error("Mongo write failed"));
    const stripe = mockStripe();

    const res = await POST(makeRequest(makeBody()));
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json.checkoutUrl).toBeUndefined();
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_test_1");
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(order.id);
  });

  it("logs the expire failure without throwing, and still surfaces the original error", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    vi.mocked(attachStripeSession).mockRejectedValue(new Error("Mongo write failed"));
    mockStripe({ expire: vi.fn().mockRejectedValue(new Error("Stripe expire also failed")) });

    const res = await POST(makeRequest(makeBody()));
    expect(res.status).toBe(502);
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(order.id);
  });
});

describe("POST /api/orders — card checkout: duplicate/concurrent submissions", () => {
  it("5. a retry of an existing awaiting-payment order never calls createOrder/calculateVerifiedOrder again, and a Stripe failure there is cleaned up the same way", async () => {
    const existing = makeOrder();
    vi.mocked(getOrderByIdempotencyKey).mockResolvedValue(existing);
    mockStripe({ create: vi.fn().mockRejectedValue(new Error("Stripe API unreachable")) });

    const res = await POST(makeRequest(makeBody()));
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json.error).toMatch(/temporarily unavailable/i);
    expect(calculateVerifiedOrder).not.toHaveBeenCalled();
    expect(createOrder).not.toHaveBeenCalled();
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(existing.id);
  });

  it("a race-losing request (createOrder isNew: false) reuses the winner's order and the same cleanup path on Stripe failure", async () => {
    const order = makeOrder();
    const winner = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order: winner, isNew: false });
    mockStripe({ create: vi.fn().mockRejectedValue(new Error("Stripe API unreachable")) });

    const res = await POST(makeRequest(makeBody()));
    expect(res.status).toBe(502);
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(winner.id);
  });

  it("a genuine retry after a cleaned-up failure proceeds through the normal fresh-order path (self-healing)", async () => {
    // First attempt: nothing exists yet, Stripe fails, order is deleted.
    vi.mocked(getOrderByIdempotencyKey).mockResolvedValueOnce(undefined);
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValueOnce({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValueOnce({ order, isNew: true });
    mockStripe({ create: vi.fn().mockRejectedValue(new Error("transient")) });

    const first = await POST(makeRequest(makeBody()));
    expect(first.status).toBe(502);
    expect(deleteUnattachedOrder).toHaveBeenCalledWith(order.id);

    // Second attempt, same idempotency key: nothing was left behind, so
    // getOrderByIdempotencyKey correctly finds nothing and the route
    // proceeds through the fresh-order path again rather than being
    // permanently stuck.
    vi.mocked(getOrderByIdempotencyKey).mockResolvedValueOnce(undefined);
    vi.mocked(calculateVerifiedOrder).mockResolvedValueOnce({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValueOnce({ order, isNew: true });
    mockStripe();

    const second = await POST(makeRequest(makeBody()));
    const json = await second.json();
    expect(second.status).toBe(201);
    expect(json.checkoutUrl).toBe("https://stripe/cs_test_1");
  });
});

describe("Stripe webhook — a failed/cleaned-up card checkout can never be marked Paid", () => {
  function makeSessionEvent(overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Event {
    const session: Partial<Stripe.Checkout.Session> = {
      id: "cs_test_1",
      object: "checkout.session",
      payment_status: "paid",
      amount_total: 7000,
      currency: "aed",
      metadata: { orderId: "DDS-TEST01" },
      client_reference_id: null,
      payment_intent: "pi_123",
      ...overrides,
    };
    return {
      id: "evt_1",
      type: "checkout.session.completed",
      data: { object: session },
    } as unknown as Stripe.Event;
  }

  function makeWebhookDeps(overrides: Partial<ProcessorDeps> = {}): ProcessorDeps {
    return {
      claim: vi.fn().mockResolvedValue({ claimed: true }),
      renew: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      release: vi.fn().mockResolvedValue(true),
      getOrder: vi.fn().mockResolvedValue(undefined),
      markPaid: vi.fn(),
      markNotCompleted: vi.fn(),
      sendPaidConfirmation: vi.fn().mockResolvedValue(undefined),
      applyRefundResult: vi.fn(),
      scheduleAfterResponse: vi.fn((fn: () => Promise<void> | void) => {
        void fn();
      }),
      leaseMs: 45_000,
      generateOwnerToken: () => "owner-token",
      ...overrides,
    };
  }

  it("6. a checkout.session.completed event for a deleted (never-placed) order fails loudly and never marks anything paid", async () => {
    // Exactly the state left behind after cleanupFailedCardOrder: the
    // order no longer exists at all.
    const deps = makeWebhookDeps({ getOrder: vi.fn().mockResolvedValue(undefined) });
    const result = await processStripeEvent(makeSessionEvent(), deps);

    expect(result.httpStatus).toBe(500);
    expect(deps.markPaid).not.toHaveBeenCalled();
    expect(deps.sendPaidConfirmation).not.toHaveBeenCalled();
  });

  it("an order left without a stored stripeSessionId (the rare fallback-marked case) also can never be marked paid", async () => {
    const orphan = makeOrder({ stripeSessionId: undefined, paymentStatus: "session_creation_failed" });
    const deps = makeWebhookDeps({ getOrder: vi.fn().mockResolvedValue(orphan) });
    const result = await processStripeEvent(makeSessionEvent(), deps);

    expect(result.httpStatus).toBe(500);
    expect(deps.markPaid).not.toHaveBeenCalled();
    expect(deps.sendPaidConfirmation).not.toHaveBeenCalled();
  });
});

describe("POST /api/orders — other payment methods are unaffected", () => {
  it("7. COD checkout still creates an order successfully, with no Stripe or cleanup calls", async () => {
    const order = makeOrder({ paymentLabel: "Cash on delivery", paymentStatus: "cod", fee: 20, feeLabel: "Cash on delivery" });
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });

    const res = await POST(makeRequest(makeBody({ paymentLabel: "Cash on delivery" })));
    const json = await res.json();

    expect(res.status).toBe(201);
    expect(json.order.id).toBe(order.id);
    expect(getStripe).not.toHaveBeenCalled();
    expect(deleteUnattachedOrder).not.toHaveBeenCalled();
    expect(markOrderPaymentNotCompleted).not.toHaveBeenCalled();
  });

  it("8. bank transfer and check checkout remain unchanged — no Stripe or cleanup calls either", async () => {
    for (const label of ["Direct bank transfer", "Check payments"]) {
      vi.mocked(createOrder).mockClear();
      const order = makeOrder({
        paymentLabel: label,
        paymentStatus: label === "Direct bank transfer" ? "bank_transfer_pending" : "check_pending",
      });
      vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
      vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });

      const res = await POST(makeRequest(makeBody({ paymentLabel: label, idempotencyKey: `key-${label}-0000` })));
      expect(res.status).toBe(201);
      expect(getStripe).not.toHaveBeenCalled();
      expect(deleteUnattachedOrder).not.toHaveBeenCalled();
    }
  });
});
