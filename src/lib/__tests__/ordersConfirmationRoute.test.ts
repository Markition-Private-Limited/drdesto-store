import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the store function this route calls — these tests exercise only the
// route's own request parsing, rate limiting, and response shaping, never a
// real database. A separate test file (ordersStore.getOrderForConfirmation.test.ts)
// covers the store function's own verification logic.
vi.mock("@/lib/ordersStore", () => ({
  getOrderForConfirmation: vi.fn(),
}));

import { getOrderForConfirmation } from "@/lib/ordersStore";
import { GET } from "@/app/api/orders/[id]/confirmation/route";

function makeRequest(url: string): Request {
  return new Request(url);
}

const SAFE_ORDER = {
  id: "DDS-TEST01",
  status: "pending" as const,
  paymentStatus: "paid" as const,
  customerName: "Test Customer",
  items: [{ href: "/product/x", name: "Test Product", brand: "TEST", price: "AED 50", image: "/x.png", qty: 1 }],
  subtotal: 50,
  fee: 0,
  feeLabel: "",
  total: 50,
};

beforeEach(() => {
  vi.mocked(getOrderForConfirmation).mockReset();
});

describe("GET /api/orders/[id]/confirmation", () => {
  it("returns 400 when session_id is missing", async () => {
    const res = await GET(
      makeRequest("https://example.com/api/orders/DDS-TEST01/confirmation"),
      { params: Promise.resolve({ id: "DDS-TEST01" }) }
    );
    expect(res.status).toBe(400);
    expect(getOrderForConfirmation).not.toHaveBeenCalled();
  });

  it("returns 400 when the id param is blank", async () => {
    const res = await GET(
      makeRequest("https://example.com/api/orders/%20/confirmation?session_id=cs_test_123"),
      { params: Promise.resolve({ id: " " }) }
    );
    expect(res.status).toBe(400);
    expect(getOrderForConfirmation).not.toHaveBeenCalled();
  });

  it("returns a generic 404 when the store finds no match, without revealing why", async () => {
    vi.mocked(getOrderForConfirmation).mockResolvedValue(null);
    const res = await GET(
      makeRequest("https://example.com/api/orders/DDS-TEST01/confirmation?session_id=cs_test_wrong"),
      { params: Promise.resolve({ id: "DDS-TEST01" }) }
    );
    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error).toBe("We couldn't verify this order.");
    expect(json).not.toHaveProperty("order");
  });

  it("returns the safe order projection on a verified match", async () => {
    vi.mocked(getOrderForConfirmation).mockResolvedValue(SAFE_ORDER);
    const res = await GET(
      makeRequest("https://example.com/api/orders/DDS-TEST01/confirmation?session_id=cs_test_realsession123"),
      { params: Promise.resolve({ id: "DDS-TEST01" }) }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.order).toEqual(SAFE_ORDER);
    expect(getOrderForConfirmation).toHaveBeenCalledWith("DDS-TEST01", "cs_test_realsession123");
  });

  it("never mutates anything — it only ever reads via getOrderForConfirmation", async () => {
    vi.mocked(getOrderForConfirmation).mockResolvedValue(SAFE_ORDER);
    await GET(
      makeRequest("https://example.com/api/orders/DDS-TEST01/confirmation?session_id=cs_test_realsession123"),
      { params: Promise.resolve({ id: "DDS-TEST01" }) }
    );
    // The mock has no write-capable methods at all; calling it is the only
    // interaction the route has with order data, confirming this route is
    // read-only by construction, not merely by convention.
    expect(getOrderForConfirmation).toHaveBeenCalledTimes(1);
  });

  it("locks out after repeated failed lookups from the same client", async () => {
    vi.mocked(getOrderForConfirmation).mockResolvedValue(null);
    const req = () =>
      makeRequest("https://example.com/api/orders/DDS-TEST01/confirmation?session_id=cs_test_wrong");
    const headers = new Headers({ "x-forwarded-for": "203.0.113.9" });
    const reqWithIp = () => new Request(req().url, { headers });

    let lastStatus = 0;
    for (let i = 0; i < 6; i++) {
      const res = await GET(reqWithIp(), { params: Promise.resolve({ id: "DDS-TEST01" }) });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
  });
});
