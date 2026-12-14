import { describe, it, expect, vi, beforeEach } from "vitest";

// These tests exercise only the route's own auth gating, validation,
// response shaping, and email-scheduling decision — never a real
// database or a real Resend call. ordersStore.updateOrderStatus and
// email.attemptStatusUpdateEmail each have their own dedicated test
// coverage elsewhere.
vi.mock("@/lib/ordersStore", () => ({
  updateOrderStatus: vi.fn(),
}));
vi.mock("@/lib/email", () => ({
  attemptStatusUpdateEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/adminAuth", () => ({
  ADMIN_SESSION_COOKIE: "admin_session",
  isValidSessionToken: vi.fn(),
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
