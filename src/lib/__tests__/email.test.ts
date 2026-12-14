import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/mongodb", () => ({ getDb: vi.fn() }));

import {
  attemptDelivery,
  attemptPaidConfirmationEmail,
  attemptStatusUpdateEmail,
  buildOrderConfirmationEmail,
  buildPaidConfirmationEmail,
  buildStatusUpdateEmail,
  MissingResendApiKeyError,
  sendStatusUpdateEmail,
  type SendEmailFn,
} from "@/lib/email";
import { getDb } from "@/lib/mongodb";
import { ensurePendingDelivery, claimDeliveryAutomatic, deliveryId } from "@/lib/emailDelivery";
import { createMockDeliveryCollection } from "./emailDeliveryMock";
import { ORDER_STATUSES, type Order, type OrderStatus } from "@/lib/orderFormat";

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
    items: [
      { href: "/product/x", name: "CeraVe Cleanser", brand: "CeraVe", price: "AED 50.00", image: "/x.png", qty: 2 },
    ],
    subtotal: 100,
    shipping: 20,
    fee: 20,
    feeLabel: "Cash on delivery",
    total: 140,
    idempotencyKey: "key-1",
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    paymentStatus: "cod",
    ...overrides,
  };
}

const EMAIL_TYPE = "order_confirmation" as const;

describe("email content", () => {
  it("order_confirmation never claims payment was received for COD", () => {
    const content = buildOrderConfirmationEmail(makeOrder({ paymentStatus: "cod" }));
    expect(content.html).toContain("Payment is due on delivery.");
    expect(content.html).not.toMatch(/payment.*received/i);
    expect(content.text).toContain("Payment is due on delivery.");
  });

  it("order_confirmation for bank transfer uses the approved wording, no invented bank details", () => {
    const content = buildOrderConfirmationEmail(makeOrder({ paymentStatus: "bank_transfer_pending" }));
    expect(content.html).toContain("Bank transfer instructions will be provided by the store");
    expect(content.html).not.toMatch(/account number|IBAN|routing/i);
  });

  it("order_confirmation for check uses the approved wording", () => {
    const content = buildOrderConfirmationEmail(makeOrder({ paymentStatus: "check_pending" }));
    expect(content.html).toContain("Payment instructions will be provided by the store");
  });

  it("paid_confirmation confirms successful payment", () => {
    const content = buildPaidConfirmationEmail(makeOrder({ paymentStatus: "paid" }));
    expect(content.html).toMatch(/payment confirmed|received your payment/i);
  });

  it("displays order id, customer name, items, quantities, subtotal, shipping, fee and total using AED formatting", () => {
    const order = makeOrder();
    const content = buildOrderConfirmationEmail(order);
    expect(content.html).toContain(order.id);
    expect(content.html).toContain("Jane Doe");
    expect(content.html).toContain("CeraVe Cleanser");
    expect(content.html).toContain(">2<"); // qty
    expect(content.html).toContain("AED 100.00"); // subtotal
    expect(content.html).toContain("AED 20.00"); // shipping or fee
    expect(content.html).toContain("AED 140.00"); // total
    expect(content.text).toContain("AED 140.00");
  });

  it("escapes HTML-significant customer-controlled values", () => {
    const order = makeOrder({
      customerName: '<img src=x onerror=alert(1)>',
      items: [
        { href: "/product/x", name: "<script>bad()</script>", brand: "X", price: "AED 10.00", image: "/x.png", qty: 1 },
      ],
    });
    const content = buildOrderConfirmationEmail(order);
    expect(content.html).not.toContain("<img src=x onerror=alert(1)>");
    expect(content.html).not.toContain("<script>bad()</script>");
    expect(content.html).toContain("&lt;script&gt;");
  });

  it("has a readable plain-text version distinct from the HTML", () => {
    const content = buildOrderConfirmationEmail(makeOrder());
    expect(content.text).not.toContain("<");
    expect(content.text.length).toBeGreaterThan(0);
  });

  it("never invents a delivery date or tracking number", () => {
    const content = buildOrderConfirmationEmail(makeOrder());
    expect(content.html).not.toMatch(/tracking number|delivery date|arrives on/i);
  });
});

describe("attemptDelivery — orchestration", () => {
  function makeFakeSend(result: Awaited<ReturnType<SendEmailFn>>): SendEmailFn {
    return vi.fn().mockResolvedValue(result);
  }

  it("sends with the correct sender, reply-to and recipient", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    const sendEmail = makeFakeSend({ data: { id: "resend_msg_1" }, error: null });
    await attemptDelivery(col, sendEmail, order, EMAIL_TYPE, buildOrderConfirmationEmail);

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const [payload] = vi.mocked(sendEmail).mock.calls[0];
    expect(payload.from).toBe("Dr Desto Store <no-reply@mail.drdestastore.com>");
    expect(payload.replyTo).toBe("destamohammed23@gmail.com");
    expect(payload.to).toBe(order.email);
  });

  it("uses the stable idempotency key — emailType/orderId, no attempt number", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    const sendEmail = makeFakeSend({ data: { id: "resend_msg_1" }, error: null });
    await attemptDelivery(col, sendEmail, order, EMAIL_TYPE, buildOrderConfirmationEmail);

    const [, options] = vi.mocked(sendEmail).mock.calls[0];
    expect(options.idempotencyKey).toBe(deliveryId(EMAIL_TYPE, order.id));

    // A second attempt (simulating a retry) must reuse the exact same key.
    await ensurePendingDelivery(col, EMAIL_TYPE, order.id); // no-op, already exists
    const sendEmail2 = makeFakeSend({ data: { id: "resend_msg_2" }, error: null });
    // Force it back to "pending" to simulate a fresh retry opportunity.
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, order.id) },
      { $set: { status: "pending" } },
      { returnDocument: "after" }
    );
    await attemptDelivery(col, sendEmail2, order, EMAIL_TYPE, buildOrderConfirmationEmail);
    const [, options2] = vi.mocked(sendEmail2).mock.calls[0];
    expect(options2.idempotencyKey).toBe(options.idempotencyKey);
  });

  it("marks sent and stores the Resend message id on success", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    const sendEmail = makeFakeSend({ data: { id: "resend_msg_42" }, error: null });
    await attemptDelivery(col, sendEmail, order, EMAIL_TYPE, buildOrderConfirmationEmail);

    const row = col.dump()[0];
    expect(row.status).toBe("sent");
    expect(row.resendMessageId).toBe("resend_msg_42");
  });

  it("marks failed on a definite Resend error response", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    const sendEmail = makeFakeSend({ data: null, error: { message: "invalid_from_address" } });
    await attemptDelivery(col, sendEmail, order, EMAIL_TYPE, buildOrderConfirmationEmail);

    const row = col.dump()[0];
    expect(row.status).toBe("failed");
    expect(row.lastError).toBe("invalid_from_address");
  });

  it("marks ambiguous on an uncertain (thrown) failure, such as a timeout", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    const sendEmail: SendEmailFn = vi.fn().mockRejectedValue(new Error("fetch timed out"));
    await attemptDelivery(col, sendEmail, order, EMAIL_TYPE, buildOrderConfirmationEmail);

    const row = col.dump()[0];
    expect(row.status).toBe("ambiguous");
  });

  it("marks failed (not ambiguous) when the API key is missing — a definite, known non-send", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    const sendEmail: SendEmailFn = vi.fn().mockRejectedValue(new MissingResendApiKeyError());
    await attemptDelivery(col, sendEmail, order, EMAIL_TYPE, buildOrderConfirmationEmail);

    const row = col.dump()[0];
    expect(row.status).toBe("failed");
  });

  it("never sends again once the delivery is already sent", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    const firstSend = makeFakeSend({ data: { id: "resend_msg_1" }, error: null });
    await attemptDelivery(col, firstSend, order, EMAIL_TYPE, buildOrderConfirmationEmail);
    expect(col.dump()[0].status).toBe("sent");

    const secondSend = makeFakeSend({ data: { id: "resend_msg_2" }, error: null });
    await attemptDelivery(col, secondSend, order, EMAIL_TYPE, buildOrderConfirmationEmail);
    expect(secondSend).not.toHaveBeenCalled();
    expect(col.dump()[0].resendMessageId).toBe("resend_msg_1"); // unchanged
  });

  it("never sends while another worker holds a valid (unexpired) lease", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    await ensurePendingDelivery(col, EMAIL_TYPE, order.id);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, order.id, "other-worker", 60_000);

    const sendEmail = makeFakeSend({ data: { id: "resend_msg_1" }, error: null });
    await attemptDelivery(col, sendEmail, order, EMAIL_TYPE, buildOrderConfirmationEmail);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("lease fencing: a worker that loses its lease cannot have its result recorded under the new owner", async () => {
    const col = createMockDeliveryCollection();
    const order = makeOrder();
    await ensurePendingDelivery(col, EMAIL_TYPE, order.id);
    // Simulate worker A claiming, then losing its lease (reclaimed by B)
    // before A's send call resolves.
    const claimA = await claimDeliveryAutomatic(col, EMAIL_TYPE, order.id, "owner-a", -1); // immediately stale
    expect(claimA.claimed).toBe(true);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, order.id, "owner-b", 60_000); // B reclaims

    // A's markSent (via its own ownerToken, simulated directly since
    // attemptDelivery always mints a fresh token per call) must not match.
    const { markSent } = await import("@/lib/emailDelivery");
    const ok = await markSent(col, EMAIL_TYPE, order.id, "owner-a", "resend_msg_stale");
    expect(ok).toBe(false);
    expect(col.dump()[0].leaseOwner).toBe("owner-b");
  });
});

describe("attemptPaidConfirmationEmail — paid-status guard", () => {
  it("refuses an order whose paymentStatus isn't \"paid\" — never touches the database", async () => {
    vi.mocked(getDb).mockClear();
    const order = makeOrder({ paymentStatus: "awaiting_payment" });

    await attemptPaidConfirmationEmail(order);

    // The guard must return before getDeliveriesCollection ever calls
    // getDb — so no delivery row can be created or claimed for an order
    // that isn't actually paid.
    expect(getDb).not.toHaveBeenCalled();
  });

  it("also refuses when paymentStatus is undefined", async () => {
    vi.mocked(getDb).mockClear();
    const order = makeOrder({ paymentStatus: undefined });

    await attemptPaidConfirmationEmail(order);

    expect(getDb).not.toHaveBeenCalled();
  });

  it("a paid order passes the guard and reaches the normal claim/send pipeline", async () => {
    const col = createMockDeliveryCollection();
    vi.mocked(getDb)
      .mockClear()
      .mockResolvedValue({ collection: () => col } as unknown as Awaited<ReturnType<typeof getDb>>);
    const order = makeOrder({ paymentStatus: "paid" });

    await attemptPaidConfirmationEmail(order);

    // Reached the real delivery pipeline (a row now exists for this
    // order/type) rather than being blocked by the guard. The actual send
    // outcome depends on Resend configuration in this test environment
    // (no RESEND_API_KEY here), which is exactly what attemptDelivery's
    // own tests already cover in isolation — this test's only job is to
    // prove the guard does not also block a genuinely paid order.
    expect(getDb).toHaveBeenCalledTimes(1);
    expect(col.dump()).toHaveLength(1);
    expect(col.dump()[0]._id).toBe(deliveryId("paid_confirmation", order.id));
  });
});

describe("buildStatusUpdateEmail — content", () => {
  it.each(ORDER_STATUSES)("has distinct, non-empty HTML and text wording for status %s", (status: OrderStatus) => {
    const order = makeOrder();
    const content = buildStatusUpdateEmail(order, status);
    expect(content.html).toContain(order.id);
    expect(content.text).toContain(order.id);
    expect(content.html.length).toBeGreaterThan(0);
    expect(content.text.length).toBeGreaterThan(0);
    expect(content.subject).toContain(order.id);
  });

  it("every status produces wording distinct from every other status", () => {
    const order = makeOrder();
    const bodies = ORDER_STATUSES.map((status) => buildStatusUpdateEmail(order, status).text);
    expect(new Set(bodies).size).toBe(ORDER_STATUSES.length);
  });

  it("cancellation wording clearly says the order was cancelled", () => {
    const content = buildStatusUpdateEmail(makeOrder(), "cancelled");
    expect(content.html.toLowerCase()).toContain("cancelled");
    expect(content.text.toLowerCase()).toContain("cancelled");
  });

  it("a COD/bank/check cancellation (no refund field at all) says nothing about a refund", () => {
    const content = buildStatusUpdateEmail(makeOrder({ paymentStatus: "cod" }), "cancelled");
    expect(content.text.toLowerCase()).not.toContain("refund");
  });

  it("a succeeded refund is clearly stated as completed, with the refunded amount", () => {
    const order = makeOrder({
      paymentStatus: "paid",
      paymentLabel: "Credit / Debit Cards",
      refundStatus: "succeeded",
      refundedAmount: 14000,
      refundedCurrency: "aed",
      total: 140,
    });
    const content = buildStatusUpdateEmail(order, "cancelled");
    expect(content.text.toLowerCase()).toContain("refund");
    expect(content.text).toContain("AED 140.00");
    expect(content.text.toLowerCase()).not.toContain("requested");
    expect(content.text.toLowerCase()).not.toContain("unable");
  });

  it("a pending refund never claims the money has already been returned", () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "pending" });
    const content = buildStatusUpdateEmail(order, "cancelled");
    const text = content.text.toLowerCase();
    expect(text).toContain("refund");
    expect(text).toContain("not yet been completed");
    expect(text).not.toContain("has been processed");
  });

  it("a requested (in-flight) refund is worded the same cautious way as pending", () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "requested" });
    const content = buildStatusUpdateEmail(order, "cancelled");
    expect(content.text.toLowerCase()).toContain("has not yet been completed");
  });

  it("a failed refund clearly says it did not succeed, never claiming success", () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "failed", refundFailureReason: "card declined" });
    const content = buildStatusUpdateEmail(order, "cancelled");
    const text = content.text.toLowerCase();
    expect(text).toContain("unable to process");
    expect(text).not.toContain("has been processed to your original payment method");
  });

  it("an ambiguous refund never claims success or definite failure, says we're confirming with the payment provider", () => {
    const order = makeOrder({ paymentStatus: "paid", refundStatus: "ambiguous" });
    const content = buildStatusUpdateEmail(order, "cancelled");
    const text = content.text.toLowerCase();
    expect(text).toContain("confirming");
    expect(text).not.toContain("has been processed to your original payment method");
    expect(text).not.toContain("unable to process");
  });

  it("never invents a delivery date, tracking number, shipping carrier, or payment detail", () => {
    for (const status of ORDER_STATUSES) {
      const content = buildStatusUpdateEmail(makeOrder(), status);
      const combined = `${content.html} ${content.text}`.toLowerCase();
      expect(combined).not.toMatch(/track(ing)?\s*(number|id|#)/);
      expect(combined).not.toMatch(/\bcourier\b|\bdhl\b|\baramex\b|\bfedex\b|\bups\b/);
      expect(combined).not.toMatch(/\betd\b|estimated delivery|arrive(s)? (on|by)/);
      expect(combined).not.toMatch(/bank account|card ending|iban/);
    }
  });

  it("escapes HTML-significant customer-controlled values", () => {
    const order = makeOrder({ customerName: `<script>alert("x")</script>` });
    const content = buildStatusUpdateEmail(order, "shipped");
    expect(content.html).not.toContain("<script>");
    expect(content.html).toContain("&lt;script&gt;");
  });
});

describe("sendStatusUpdateEmail / attemptStatusUpdateEmail — orchestration", () => {
  it("sends exactly one notification for a genuine status change", async () => {
    const sendEmail: SendEmailFn = vi.fn().mockResolvedValue({ data: { id: "resend_status_1" }, error: null });
    const order = makeOrder();

    await sendStatusUpdateEmail(sendEmail, order, "shipped");

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const [payload] = vi.mocked(sendEmail).mock.calls[0];
    expect(payload.to).toBe(order.email);
    expect(payload.html).toContain(order.id);
  });

  it("uses a unique idempotency key per call — two different transitions never collide", async () => {
    const sendEmail: SendEmailFn = vi.fn().mockResolvedValue({ data: { id: "resend_status_1" }, error: null });
    const order = makeOrder();

    await sendStatusUpdateEmail(sendEmail, order, "processing");
    await sendStatusUpdateEmail(sendEmail, order, "shipped");

    const keys = vi.mocked(sendEmail).mock.calls.map((call) => call[1].idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("a Resend rejection is caught and logged, never thrown", async () => {
    const sendEmail: SendEmailFn = vi.fn().mockResolvedValue({ data: null, error: { message: "invalid_to_address" } });
    await expect(sendStatusUpdateEmail(sendEmail, makeOrder(), "delivered")).resolves.toBeUndefined();
  });

  it("a thrown/uncertain send error is caught and logged, never thrown — never affects the caller", async () => {
    const sendEmail: SendEmailFn = vi.fn().mockRejectedValue(new Error("network timeout"));
    await expect(sendStatusUpdateEmail(sendEmail, makeOrder(), "cancelled")).resolves.toBeUndefined();
  });

  it("the missing-RESEND_API_KEY failure (real sendViaResend, no key in this test env) is caught and logged, never thrown", async () => {
    // attemptStatusUpdateEmail (the production wrapper) goes through the
    // real sendViaResend/getResendClient — unconfigured in this test
    // environment, so this exercises the exact failure path a deployment
    // without RESEND_API_KEY would hit, proving it never escapes to the
    // caller (the admin status-update API).
    await expect(attemptStatusUpdateEmail(makeOrder(), "processing")).resolves.toBeUndefined();
  });
});
