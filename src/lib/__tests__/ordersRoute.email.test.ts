import { describe, it, expect, vi, beforeEach } from "vitest";

// This file exercises only the checkout route's own email-integration
// behavior — never a real database, Stripe, or Resend. Pricing/stock
// validation, order persistence, and Stripe session creation are each
// covered by their own existing test files; mocked here so this route's
// email wiring can be tested in isolation.
vi.mock("@/lib/ordersStore", () => ({
  createOrder: vi.fn(),
  attachStripeSession: vi.fn(),
  markOrderPaymentNotCompleted: vi.fn(),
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

import { createOrder, getOrderByIdempotencyKey } from "@/lib/ordersStore";
import { calculateVerifiedOrder } from "@/lib/checkoutPricing";
import { getStripe } from "@/lib/stripe";
import { attemptOrderConfirmationEmail } from "@/lib/email";
import { POST } from "@/app/api/orders/route";
import type { Order } from "@/lib/orderFormat";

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
    paymentLabel: "Cash on delivery",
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
    paymentLabel: "Cash on delivery",
    items: [{ href: "/product/x", name: "Test Product", brand: "TEST", price: "AED 50.00", image: "/x.png", qty: 1 }],
    subtotal: 50,
    shipping: 20,
    fee: 20,
    feeLabel: "Cash on delivery",
    total: 90,
    idempotencyKey: "idempotency-key-00000001",
    idempotencyFingerprint: "fingerprint-1",
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    paymentStatus: "cod",
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(getOrderByIdempotencyKey).mockReset().mockResolvedValue(undefined);
  vi.mocked(createOrder).mockReset();
  vi.mocked(calculateVerifiedOrder).mockReset();
  vi.mocked(attemptOrderConfirmationEmail).mockReset().mockResolvedValue(undefined);
  vi.mocked(getStripe).mockReset();
});

describe("POST /api/orders — order_confirmation email integration", () => {
  it("attempts the order_confirmation email, awaited, for a fresh COD order and still returns 201", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });

    const res = await POST(makeRequest(makeBody()));
    expect(res.status).toBe(201);
    expect(attemptOrderConfirmationEmail).toHaveBeenCalledTimes(1);
    expect(attemptOrderConfirmationEmail).toHaveBeenCalledWith(order);
  });

  it("attempts the email for fresh bank-transfer and check orders too", async () => {
    for (const label of ["Direct bank transfer", "Check payments"]) {
      vi.mocked(attemptOrderConfirmationEmail).mockClear();
      const order = makeOrder({
        paymentLabel: label,
        paymentStatus: label === "Direct bank transfer" ? "bank_transfer_pending" : "check_pending",
      });
      vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
      vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });

      const res = await POST(makeRequest(makeBody({ paymentLabel: label, idempotencyKey: `key-${label}-00000` })));
      expect(res.status).toBe(201);
      expect(attemptOrderConfirmationEmail).toHaveBeenCalledWith(order);
    }
  });

  it("does not attempt the email for a fresh card order", async () => {
    const order = makeOrder({ paymentLabel: "Credit / Debit Cards", paymentStatus: "awaiting_payment" });
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    vi.mocked(getStripe).mockReturnValue({
      checkout: { sessions: { create: vi.fn().mockResolvedValue({ id: "cs_test_1", url: "https://stripe/cs_test_1" }) } },
    } as unknown as ReturnType<typeof getStripe>);

    const res = await POST(makeRequest(makeBody({ paymentLabel: "Credit / Debit Cards" })));
    expect(res.status).toBe(201);
    expect(attemptOrderConfirmationEmail).not.toHaveBeenCalled();
  });

  it("attempts the email again on an idempotent retry of an existing COD order", async () => {
    const existing = makeOrder();
    vi.mocked(getOrderByIdempotencyKey).mockResolvedValue(existing);

    const res = await POST(makeRequest(makeBody()));
    expect(res.status).toBe(200);
    expect(attemptOrderConfirmationEmail).toHaveBeenCalledWith(existing);
  });

  it("does not attempt the email on a retry of an existing awaiting-payment (card) order", async () => {
    const existing = makeOrder({ paymentLabel: "Credit / Debit Cards", paymentStatus: "awaiting_payment" });
    vi.mocked(getOrderByIdempotencyKey).mockResolvedValue(existing);
    vi.mocked(getStripe).mockReturnValue({
      checkout: { sessions: { create: vi.fn().mockResolvedValue({ id: "cs_test_1", url: "https://stripe/cs_test_1" }) } },
    } as unknown as ReturnType<typeof getStripe>);

    const res = await POST(makeRequest(makeBody({ paymentLabel: "Credit / Debit Cards" })));
    expect(res.status).toBe(200);
    expect(attemptOrderConfirmationEmail).not.toHaveBeenCalled();
  });

  it("genuinely awaits the email attempt before responding — not fire-and-forget", async () => {
    // A fire-and-forget call (missing `await`) would let POST's response
    // get built and returned before the mocked email promise resolves,
    // even though that promise does eventually resolve. Recording the
    // order these two things actually happen in — rather than just
    // asserting the mock was called — is what distinguishes "awaited"
    // from "fired and forgotten but called synchronously".
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });

    const events: string[] = [];
    vi.mocked(attemptOrderConfirmationEmail).mockImplementation(async () => {
      await Promise.resolve(); // force at least one microtask of delay
      events.push("email resolved");
    });

    await POST(makeRequest(makeBody()));
    events.push("POST resolved");

    expect(events).toEqual(["email resolved", "POST resolved"]);
  });

  it("a thrown email error does not fail order creation — still returns 201 with the order", async () => {
    const order = makeOrder();
    vi.mocked(calculateVerifiedOrder).mockResolvedValue({ ok: true, value: order });
    vi.mocked(createOrder).mockResolvedValue({ order, isNew: true });
    vi.mocked(attemptOrderConfirmationEmail).mockRejectedValue(new Error("resend down"));

    const res = await POST(makeRequest(makeBody()));
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.order.id).toBe(order.id);
  });
});
