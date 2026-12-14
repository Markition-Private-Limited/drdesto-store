import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/ordersStore", () => ({
  getOrderById: vi.fn(),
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
vi.mock("@/lib/refundService", () => ({
  attemptOrderRefund: vi.fn(),
  refundIdempotencyKeyForAttempt: vi.fn(),
}));
vi.mock("@/lib/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("@/app/api/admin/orders/[id]/route", () => ({
  refundDeps: {},
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn(),
}));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn((fn: () => Promise<void> | void) => { void fn(); }),
  };
});

import { POST } from "@/app/api/admin/orders/[id]/refund/route";
import { getOrderById } from "@/lib/ordersStore";
import { attemptOrderRefund } from "@/lib/refundService";
import { isValidSessionToken } from "@/lib/adminAuth";
import { cookies } from "next/headers";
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
    status: "cancelled",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    paymentStatus: "paid",
    stripePaymentIntentId: "pi_123",
    ...overrides,
  };
}

function makeRequest(): Request {
  return new Request("https://example.com/api/admin/orders/DDS-TEST01/refund", { method: "POST" });
}

beforeEach(() => {
  vi.mocked(getOrderById).mockReset();
  vi.mocked(attemptOrderRefund).mockReset();
  vi.mocked(isValidSessionToken).mockReset().mockReturnValue(true);
  vi.mocked(cookies).mockReset().mockResolvedValue({
    get: () => ({ value: "a-valid-token" }),
  } as unknown as Awaited<ReturnType<typeof cookies>>);
});

describe("POST /api/admin/orders/[id]/refund — authentication", () => {
  it("rejects unauthenticated requests with 401", async () => {
    vi.mocked(isValidSessionToken).mockReturnValue(false);
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(401);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });
});

describe("POST /api/admin/orders/[id]/refund — eligibility rejections", () => {
  it("returns 404 for a missing order", async () => {
    vi.mocked(getOrderById).mockResolvedValue(undefined);
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(404);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects a non-cancelled order with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ status: "pending", refundStatus: "failed" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toMatch(/cancelled/i);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects when refundStatus is succeeded with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "succeeded" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toMatch(/already been refunded/i);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects when refundStatus is requested (in-progress) with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "requested" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toMatch(/already in progress/i);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects when refundStatus is pending (in-progress) with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "pending" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects a COD order with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ paymentLabel: "Cash on delivery", refundStatus: "failed" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toMatch(/cash-on-delivery/i);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects a bank transfer order with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ paymentLabel: "Direct bank transfer", refundStatus: "failed" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects an order with no stripePaymentIntentId with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ stripePaymentIntentId: undefined, refundStatus: "failed" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toMatch(/no Stripe payment reference/i);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });

  it("rejects an unpaid order (paymentStatus !== paid) with 409", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ paymentStatus: "awaiting_payment", refundStatus: "failed" }));
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
    expect(res.status).toBe(409);
    expect(attemptOrderRefund).not.toHaveBeenCalled();
  });
});

describe("POST /api/admin/orders/[id]/refund — retry outcomes", () => {
  it("allows retry when refundStatus is failed (new attempt)", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "failed" }));
    const refundedOrder = makeOrder({ refundStatus: "succeeded", stripeRefundId: "re_1", refundedAmount: 5000, refundedCurrency: "aed" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "succeeded", order: refundedOrder });

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.refund).toEqual({ attempted: true, status: "succeeded" });
    expect(json.order.refundStatus).toBe("succeeded");
    expect(attemptOrderRefund).toHaveBeenCalledTimes(1);
  });

  it("allows retry when refundStatus is ambiguous (same-key retry)", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "ambiguous", refundAttemptId: "attempt-orig" }));
    const pendingOrder = makeOrder({ refundStatus: "pending", stripeRefundId: "re_1", refundAttemptId: "attempt-orig" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "pending", order: pendingOrder });

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.refund).toEqual({ attempted: true, status: "pending" });
    expect(attemptOrderRefund).toHaveBeenCalledTimes(1);
  });

  it("reports ambiguous accurately when the retry itself throws", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "failed" }));
    const ambiguousOrder = makeOrder({ refundStatus: "ambiguous", refundAttemptId: "attempt-1" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "ambiguous", order: ambiguousOrder, reason: "timeout again" });

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.refund).toEqual({ attempted: true, status: "ambiguous", error: "timeout again" });
  });

  it("reports failed accurately when Stripe definitively rejects the retry", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "failed" }));
    const failedOrder = makeOrder({ refundStatus: "failed", refundFailureReason: "do_not_honor" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "failed", order: failedOrder, reason: "do_not_honor" });

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.refund).toEqual({ attempted: true, status: "failed", error: "do_not_honor" });
  });

  it("concurrent retry requests: a concurrent request that loses the claim race gets a 409", async () => {
    // The first concurrent request claims the attempt; the second sees
    // "already_in_progress_or_done" from attemptOrderRefund (the atomic
    // claim returns that outcome).
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "failed" }));
    const inProgressOrder = makeOrder({ refundStatus: "requested" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({
      outcome: "not_eligible",
      reason: "already_in_progress_or_done",
      order: inProgressOrder,
    });

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.reason).toBe("already_in_progress_or_done");
  });

  it("never changes the order's cancellation status during a retry", async () => {
    vi.mocked(getOrderById).mockResolvedValue(makeOrder({ refundStatus: "failed" }));
    const refundedOrder = makeOrder({ status: "cancelled", refundStatus: "succeeded" });
    vi.mocked(attemptOrderRefund).mockResolvedValue({ outcome: "succeeded", order: refundedOrder });

    const res = await POST(makeRequest(), { params: Promise.resolve({ id: "DDS-TEST01" }) });

    const json = await res.json();
    // The order's status must remain "cancelled" — it was not changed by the retry
    expect(json.order.status).toBe("cancelled");
  });
});
