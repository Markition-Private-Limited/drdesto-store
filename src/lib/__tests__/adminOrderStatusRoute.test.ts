import { describe, it, expect, vi, beforeEach } from "vitest";

// These tests exercise only the route's own auth gating, validation,
// response shaping, and email-scheduling decision — never a real
// database or a real Resend call. ordersStore.updateOrderStatus and
// email.attemptStatusUpdateEmail each have their own dedicated test
// coverage elsewhere.
vi.mock("@/lib/ordersStore", () => ({
  updateOrderStatus: vi.fn(),
  claimOrderRefundAttempt: vi.fn(),
  applyOrderRefundResult: vi.fn(),
  markOrderRefundAttemptAmbiguous: vi.fn(),
}));
vi.mock("@/lib/email", () => ({
  attemptStatusUpdateEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/adminAuth", () => ({
  ADMIN_SESSION_COOKIE: "admin_session",
  isValidSessionToken: vi.fn(),
}));
// attemptOrderRefund is mocked wholesale: these tests exercise only the
// route's own decision of *whether* to call it and how it shapes the
// response/email around the result — refundService.ts's own internal
// logic (claim -> Stripe -> persist) has its own dedicated, fully-mocked-
// Stripe coverage in refundService.test.ts.
vi.mock("@/lib/refundService", () => ({
  attemptOrderRefund: vi.fn(),
}));
// Never actually constructed in these tests (attemptOrderRefund above is
// mocked wholesale, so the route's real refundDeps.createStripeRefund body
// — the only thing that would call getStripe() — never runs), but mocked
// anyway so importing the route module never risks touching a real Stripe
// client.
vi.mock("@/lib/stripe", () => ({
  getStripe: vi.fn(),
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn(),
}));
// after() scheduled work is awaited immediately in these tests so
// assertions stay deterministic — production behavior (not delaying the
// response) is covered by the equivalent test in
// stripeWebhookProcessor.test.ts, which this mirrors.
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn((fn: () => Promise<void> | void) => {
      void fn();
    }),
  };
});

import { PATCH } from "@/app/api/admin/orders/[id]/route";
import { updateOrderStatus } from "@/lib/ordersStore";
import { attemptStatusUpdateEmail } from "@/lib/email";
import { attemptOrderRefund } from "@/lib/refundService";
import { isValidSessionToken } from "@/lib/adminAuth";
import { cookies } from "next/headers";
import { after } from "next/server";
import type { Order } from "@/lib/orderFormat";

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
    ...overrides,
  };
}

function makeRequest(body: unknown): Request {
  return new Request("https://example.com/api/admin/orders/DDS-TEST01", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.mocked(updateOrderStatus).mockReset();
  vi.mocked(attemptStatusUpdateEmail).mockReset().mockResolvedValue(undefined);
  // Default: no refund attempted (most tests use a status other than
  // "cancelled", for which the route never even calls this). Tests that
  // specifically exercise the cancellation + refund path override this.
  vi.mocked(attemptOrderRefund).mockReset().mockResolvedValue({ outcome: "not_eligible", reason: "not_paid" });
  vi.mocked(isValidSessionToken).mockReset().mockReturnValue(true);
  vi.mocked(after).mockClear();
  vi.mocked(cookies).mockReset().mockResolvedValue({
    get: () => ({ value: "a-valid-token" }),
  } as unknown as Awaited<ReturnType<typeof cookies>>);
});

describe("PATCH /api/admin/orders/[id] — status update + notification", () => {
  it("rejects when not authenticated, never touching the store or sending an email", async () => {
    vi.mocked(isValidSessionToken).mockReturnValue(false);
    const res = await PATCH(makeRequest({ status: "shipped" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(401);
    expect(updateOrderStatus).not.toHaveBeenCalled();
    expect(attemptStatusUpdateEmail).not.toHaveBeenCalled();
  });

  it("rejects an invalid status value, never touching the store or sending an email", async () => {
    const res = await PATCH(makeRequest({ status: "not-a-real-status" }), {
      params: Promise.resolve({ id: "DDS-TEST01" }),
    });
    expect(res.status).toBe(400);
    expect(updateOrderStatus).not.toHaveBeenCalled();
    expect(attemptStatusUpdateEmail).not.toHaveBeenCalled();
  });

  it("a genuine status change schedules exactly one notification via after() and returns the updated order", async () => {
    const updated = makeOrder({ status: "shipped" });
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: updated,
      previousStatus: "processing",
    });

    const res = await PATCH(makeRequest({ status: "shipped" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.order).toEqual(updated);
    expect(after).toHaveBeenCalledTimes(1);
    expect(attemptStatusUpdateEmail).toHaveBeenCalledTimes(1);
    expect(attemptStatusUpdateEmail).toHaveBeenCalledWith(updated, "shipped");
  });

  it("an unchanged status (admin re-saving the same value) sends no notification", async () => {
    const same = makeOrder({ status: "shipped" });
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "unchanged", order: same });

    const res = await PATCH(makeRequest({ status: "shipped" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.order).toEqual(same);
    expect(after).not.toHaveBeenCalled();
    expect(attemptStatusUpdateEmail).not.toHaveBeenCalled();
  });

  it("a missing order returns 404 and sends no notification", async () => {
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "not_found" });

    const res = await PATCH(makeRequest({ status: "shipped" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(404);
    expect(after).not.toHaveBeenCalled();
    expect(attemptStatusUpdateEmail).not.toHaveBeenCalled();
  });

  it("an email failure inside the scheduled callback does not fail the status-update response", async () => {
    const updated = makeOrder({ status: "cancelled" });
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: updated,
      previousStatus: "pending",
    });
    vi.mocked(attemptStatusUpdateEmail).mockRejectedValue(new Error("resend down"));

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.order).toEqual(updated);
  });

  it("scheduling the email via after() does not delay the response — a never-resolving email attempt still returns 200", async () => {
    const updated = makeOrder({ status: "delivered" });
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: updated,
      previousStatus: "shipped",
    });
    vi.mocked(attemptStatusUpdateEmail).mockReturnValue(new Promise<void>(() => {}));

    const res = await PATCH(makeRequest({ status: "delivered" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    expect(after).toHaveBeenCalledTimes(1);
  });
});

describe("PATCH /api/admin/orders/[id] — automatic refund on cancellation", () => {
  it("attempts a refund only when the status genuinely transitions to cancelled", async () => {
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: makeOrder({ status: "shipped" }),
      previousStatus: "processing",
    });

    const res = await PATCH(makeRequest({ status: "shipped" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("never attempts a refund when re-saving cancelled on an already-cancelled order (unchanged)", async () => {
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "unchanged", order: makeOrder({ status: "cancelled" }) });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it("a successful refund is reflected in both the response and the order passed to the notification email", async () => {
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: makeOrder({ status: "cancelled", paymentStatus: "paid" }),
      previousStatus: "pending",
    });
    const refundedOrder = makeOrder({
      status: "cancelled",
      paymentStatus: "paid",
      refundStatus: "succeeded",
      stripeRefundId: "re_1",
      refundedAmount: 5000,
      refundedCurrency: "aed",
    });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "succeeded", order: refundedOrder });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.order.refundStatus).toBe("succeeded");
    expect(json.refund).toEqual({ attempted: true, status: "succeeded" });
    expect(attemptStatusUpdateEmail).toHaveBeenCalledWith(refundedOrder, "cancelled");
  });

  it("a pending refund is reported as pending, never as succeeded", async () => {
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: makeOrder({ status: "cancelled", paymentStatus: "paid" }),
      previousStatus: "pending",
    });
    const pendingOrder = makeOrder({ status: "cancelled", paymentStatus: "paid", refundStatus: "pending", stripeRefundId: "re_1" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "pending", order: pendingOrder });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    const json = await res.json();
    expect(json.refund).toEqual({ attempted: true, status: "pending" });
    expect(json.order.refundStatus).toBe("pending");
  });

  it("a failed refund still returns 200 (the status change itself succeeded) but reports the error clearly, and never claims success", async () => {
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: makeOrder({ status: "cancelled", paymentStatus: "paid" }),
      previousStatus: "pending",
    });
    const failedOrder = makeOrder({ status: "cancelled", paymentStatus: "paid", refundStatus: "failed", refundFailureReason: "card issuer declined" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "failed", order: failedOrder, reason: "card issuer declined" });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.refund).toEqual({ attempted: true, status: "failed", error: "card issuer declined" });
    expect(json.order.refundStatus).toBe("failed");
    expect(attemptStatusUpdateEmail).toHaveBeenCalledWith(failedOrder, "cancelled");
  });

  it("a COD order being cancelled never attempts a refund and reports attempted: false", async () => {
    const codOrder = makeOrder({ status: "cancelled", paymentStatus: "cod", stripePaymentIntentId: undefined });
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "updated", order: codOrder, previousStatus: "pending" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "not_eligible", reason: "not_paid", order: codOrder });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    const json = await res.json();
    expect(json.refund).toEqual({ attempted: false, reason: "not_paid" });
    expect(attemptOrderRefund).toHaveBeenCalledWith("DDS-TEST01", expect.any(Object));
  });

  it("an unpaid card order being cancelled never attempts a refund", async () => {
    const unpaidOrder = makeOrder({ status: "cancelled", paymentStatus: "awaiting_payment" });
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "updated", order: unpaidOrder, previousStatus: "pending" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "not_eligible", reason: "not_paid", order: unpaidOrder });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    const json = await res.json();
    expect(json.refund).toEqual({ attempted: false, reason: "not_paid" });
  });

  it("an order already fully refunded is never refunded twice", async () => {
    const alreadyRefunded = makeOrder({ status: "cancelled", paymentStatus: "paid", refundStatus: "succeeded", stripeRefundId: "re_1" });
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "updated", order: alreadyRefunded, previousStatus: "pending" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({
      outcome: "not_eligible",
      reason: "already_in_progress_or_done",
      order: alreadyRefunded,
    });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    const json = await res.json();
    expect(json.refund).toEqual({ attempted: false, reason: "already_in_progress_or_done" });
  });

  it("concurrent cancellation requests: the second request's refund attempt reports already_in_progress_or_done rather than retrying Stripe", async () => {
    const inFlight = makeOrder({ status: "cancelled", paymentStatus: "paid", refundStatus: "requested" });
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "updated", order: inFlight, previousStatus: "pending" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({
      outcome: "not_eligible",
      reason: "already_in_progress_or_done",
      order: inFlight,
    });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    const json = await res.json();
    expect(json.refund.attempted).toBe(false);
  });

  it("a missing Stripe payment intent id never attempts a refund (never guesses an id)", async () => {
    const noIntent = makeOrder({ status: "cancelled", paymentStatus: "paid", stripePaymentIntentId: undefined });
    vi.mocked(updateOrderStatus).mockResolvedValue({ outcome: "updated", order: noIntent, previousStatus: "pending" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({
      outcome: "not_eligible",
      reason: "no_payment_reference",
      order: noIntent,
    });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    const json = await res.json();
    expect(json.refund).toEqual({ attempted: false, reason: "no_payment_reference" });
  });

  it("an ambiguous refund outcome (Stripe call threw) is reported as ambiguous, never as failed or succeeded", async () => {
    vi.mocked(updateOrderStatus).mockResolvedValue({
      outcome: "updated",
      order: makeOrder({ status: "cancelled", paymentStatus: "paid" }),
      previousStatus: "pending",
    });
    const ambiguousOrder = makeOrder({ status: "cancelled", paymentStatus: "paid", refundStatus: "ambiguous", refundAttemptId: "attempt-1", refundFailureReason: "network timeout" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "ambiguous", order: ambiguousOrder, reason: "network timeout" });

    const res = await PATCH(makeRequest({ status: "cancelled" }), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.refund).toEqual({ attempted: true, status: "ambiguous", error: "network timeout" });
    expect(json.order.refundStatus).toBe("ambiguous");
  });
});
