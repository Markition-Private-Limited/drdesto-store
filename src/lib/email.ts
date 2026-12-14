import crypto from "crypto";
import { Resend } from "resend";
import { ORDER_STATUS_LABELS, type Order, type OrderStatus, type RefundStatus } from "@/lib/orderFormat";
import { formatPrice } from "@/lib/productFormat";
import {
  DELIVERIES_COLLECTION,
  ensurePendingDelivery,
  claimDeliveryAutomatic,
  markSent,
  markFailed,
  markAmbiguousFromLease,
  deliveryId,
  type EmailDeliveryCollection,
  type EmailDeliveryRecord,
  type EmailType,
} from "@/lib/emailDelivery";

// Customer-facing order-confirmation / payment-confirmation emails, sent
// through Resend. This module owns both the email content and the
// claim -> send -> record-result orchestration around the Stage 1 delivery
// state machine (src/lib/emailDelivery.ts) — callers (the checkout route,
// the Stripe webhook processor) only ever call the two exported
// attempt*Email functions below and never touch the delivery row
// themselves.

const FROM_ADDRESS = "Dr Desto Store <no-reply@mail.drdestastore.com>";
const REPLY_TO_ADDRESS = "destamohammed23@gmail.com";

// Thrown (never let to escape this module) when RESEND_API_KEY isn't
// configured. Read lazily, at send time — never at module import or build
// time — so a route that merely imports this file, or a build that runs
// without the key set, never fails because of it. See src/lib/stripe.ts
// for the same lazy-singleton convention.
export class MissingResendApiKeyError extends Error {
  constructor() {
    super("RESEND_API_KEY is not set.");
    this.name = "MissingResendApiKeyError";
  }
}

let client: Resend | undefined;

function getResendClient(): Resend {
  if (!client) {
    const key = process.env.RESEND_API_KEY;
    if (!key) throw new MissingResendApiKeyError();
    client = new Resend(key);
  }
  return client;
}

// The narrow surface this module needs from Resend's SDK, so tests can
// inject a mock instead of a real client — same injectable-core convention
// used throughout this codebase (see e.g. LeaseCollection in
// stripeEvents.ts).
export type SendEmailResult =
  | { data: { id: string }; error: null }
  | { data: null; error: { message: string } };

export type SendEmailFn = (
  payload: {
    from: string;
    to: string;
    replyTo: string;
    subject: string;
    html: string;
    text: string;
    tags: { name: string; value: string }[];
  },
  options: { idempotencyKey: string }
) => Promise<SendEmailResult>;

async function sendViaResend(
  payload: Parameters<SendEmailFn>[0],
  options: Parameters<SendEmailFn>[1]
): Promise<SendEmailResult> {
  const resend = getResendClient(); // throws MissingResendApiKeyError if unconfigured
  const result = await resend.emails.send(
    {
      from: payload.from,
      to: payload.to,
      replyTo: payload.replyTo,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      tags: payload.tags,
    },
    { idempotencyKey: options.idempotencyKey }
  );
  if (result.error) return { data: null, error: { message: result.error.message } };
  if (!result.data) return { data: null, error: { message: "Resend returned no data and no error." } };
  return { data: { id: result.data.id }, error: null };
}

// --- Content -----------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

type EmailContent = { subject: string; html: string; text: string };

function renderItemsHtml(items: Order["items"]): string {
  return items
    .map(
      (item) =>
        `<tr><td>${escapeHtml(item.name)}</td><td>${item.qty}</td><td>${escapeHtml(item.price)}</td></tr>`
    )
    .join("");
}

function renderItemsText(items: Order["items"]): string {
  return items.map((item) => `- ${item.name} x${item.qty} (${item.price})`).join("\n");
}

// Deliberately never invents a delivery date, tracking number, or payment
// detail (bank account, mailing address, etc.) — only what the store has
// actually decided and recorded on the order itself, matching the exact
// wording already approved for src/lib/paymentMethods.ts.
function paymentStatusLine(order: Order): string {
  switch (order.paymentStatus) {
    case "cod":
      return "Payment is due on delivery.";
    case "bank_transfer_pending":
      return "Bank transfer instructions will be provided by the store after your order is placed.";
    case "check_pending":
      return "Payment instructions will be provided by the store after your order is placed.";
    case "paid":
      return "Your payment has been received and confirmed.";
    default:
      return "";
  }
}

function renderTotalsHtml(order: Order): string {
  const shippingRow =
    order.shipping != null ? `<tr><td>Shipping</td><td>${formatPrice(order.shipping)}</td></tr>` : "";
  const feeRow =
    order.fee > 0
      ? `<tr><td>${escapeHtml(order.feeLabel || "Fee")}</td><td>${formatPrice(order.fee)}</td></tr>`
      : "";
  return `
    <table>
      <tr><td>Subtotal</td><td>${formatPrice(order.subtotal)}</td></tr>
      ${shippingRow}
      ${feeRow}
      <tr><td><strong>Total</strong></td><td><strong>${formatPrice(order.total)}</strong></td></tr>
    </table>
  `;
}

function renderTotalsText(order: Order): string {
  const lines = [
    `Subtotal: ${formatPrice(order.subtotal)}`,
    order.shipping != null ? `Shipping: ${formatPrice(order.shipping)}` : null,
    order.fee > 0 ? `${order.feeLabel || "Fee"}: ${formatPrice(order.fee)}` : null,
    `Total: ${formatPrice(order.total)}`,
  ];
  return lines.filter((line): line is string => line !== null).join("\n");
}

export function buildOrderConfirmationEmail(order: Order): EmailContent {
  const name = escapeHtml(order.customerName);
  const orderId = escapeHtml(order.id);
  const statusLine = paymentStatusLine(order);

  const html = `
    <h1>Thank you for your order, ${name}</h1>
    <p>Your order <strong>${orderId}</strong> has been received.</p>
    <p>${escapeHtml(statusLine)}</p>
    <table>
      <thead><tr><th>Item</th><th>Qty</th><th>Price</th></tr></thead>
      <tbody>${renderItemsHtml(order.items)}</tbody>
    </table>
    ${renderTotalsHtml(order)}
  `;

  const text = [
    `Thank you for your order, ${order.customerName}`,
    ``,
    `Order ${order.id} has been received.`,
    statusLine,
    ``,
    `Items:`,
    renderItemsText(order.items),
    ``,
    renderTotalsText(order),
  ].join("\n");

  return { subject: `Order ${order.id} received — Dr Desto Store`, html, text };
}

export function buildPaidConfirmationEmail(order: Order): EmailContent {
  const name = escapeHtml(order.customerName);
  const orderId = escapeHtml(order.id);

  const html = `
    <h1>Payment confirmed, ${name}</h1>
    <p>We've received your payment for order <strong>${orderId}</strong>.</p>
    <table>
      <thead><tr><th>Item</th><th>Qty</th><th>Price</th></tr></thead>
      <tbody>${renderItemsHtml(order.items)}</tbody>
    </table>
    ${renderTotalsHtml(order)}
  `;

  const text = [
    `Payment confirmed, ${order.customerName}`,
    ``,
    `We've received your payment for order ${order.id}.`,
    ``,
    `Items:`,
    renderItemsText(order.items),
    ``,
    renderTotalsText(order),
  ].join("\n");

  return { subject: `Order ${order.id} payment confirmed — Dr Desto Store`, html, text };
}

// Cancellation-specific wording for a card order that had (or was just
// attempted to have) a Stripe refund. Deliberately never claims money has
// already landed back with the customer unless Stripe has actually
// confirmed the refund "succeeded" — "pending"/"requested" (the refund is
// in flight, not yet confirmed) and "failed" (it didn't go through) must
// say so plainly, never optimistically. `undefined` (no refund field at
// all — a COD/bank/check order, or an unpaid card order) falls through to
// the generic cancellation copy below, which says nothing about refunds
// at all, since there is nothing to refund.
function refundLineForCancellation(order: Order): string | null {
  const refundStatus: RefundStatus | undefined = order.refundStatus;
  switch (refundStatus) {
    case "succeeded": {
      const amount =
        order.refundedAmount != null ? formatPrice(order.refundedAmount / 100) : formatPrice(order.total);
      return `A full refund of ${amount} has been processed to your original payment method. Depending on your bank, it may take 5–10 business days to appear.`;
    }
    case "requested":
    case "pending":
      return "A refund has been requested and is being processed by our payment provider. We'll confirm once it's complete — this has not yet been completed.";
    case "failed":
      return "We were unable to process your refund automatically. Our team has been notified and will contact you to resolve this.";
    case "ambiguous":
      return "We're confirming your refund's status with our payment provider and will follow up once this is resolved.";
    case undefined:
      return null;
  }
}

// Separate, appropriate wording per fulfillment status — never a delivery
// date, tracking number, shipping carrier, or payment detail, none of
// which this store's admin UI actually captures. "pending" and
// "processing" intentionally do not claim anything has shipped; only
// "shipped"/"delivered" describe movement, and only in terms the order
// itself already confirms (nothing invented).
function statusUpdateCopy(status: OrderStatus, order: Order): { heading: string; body: string } {
  switch (status) {
    case "pending":
      return {
        heading: "Your order is pending",
        body: "Your order is being reviewed and will be processed shortly.",
      };
    case "processing":
      return {
        heading: "Your order is being processed",
        body: "We're now preparing your order.",
      };
    case "shipped":
      return {
        heading: "Your order has shipped",
        body: "Your order is on its way to you.",
      };
    case "delivered":
      return {
        heading: "Your order has been delivered",
        body: "Your order has been marked as delivered. We hope you enjoy it!",
      };
    case "cancelled": {
      const refundLine = refundLineForCancellation(order);
      const body = refundLine
        ? `Your order has been cancelled. ${refundLine}`
        : "Your order has been cancelled. If you weren't expecting this, please contact us.";
      return { heading: "Your order has been cancelled", body };
    }
  }
}

export function buildStatusUpdateEmail(order: Order, newStatus: OrderStatus): EmailContent {
  const name = escapeHtml(order.customerName);
  const orderId = escapeHtml(order.id);
  const { heading, body } = statusUpdateCopy(newStatus, order);
  const headingEsc = escapeHtml(heading);
  const bodyEsc = escapeHtml(body);
  const statusLabel = escapeHtml(ORDER_STATUS_LABELS[newStatus]);

  const html = `
    <h1>${headingEsc}</h1>
    <p>Hi ${name},</p>
    <p>${bodyEsc}</p>
    <p>Order <strong>${orderId}</strong> is now: <strong>${statusLabel}</strong>.</p>
  `;

  const text = [
    heading,
    ``,
    `Hi ${order.customerName},`,
    ``,
    body,
    ``,
    `Order ${order.id} is now: ${ORDER_STATUS_LABELS[newStatus]}.`,
  ].join("\n");

  return { subject: `Order ${order.id} update: ${heading} — Dr Desto Store`, html, text };
}

// --- Claim / send / record orchestration --------------------------------

// Only these three non-Stripe payment statuses are ever eligible for an
// order_confirmation email — never "awaiting_payment" (a card checkout
// that hasn't been confirmed by Stripe yet), never "paid", and never any
// card-failure status ("payment_failed", "expired",
// "session_creation_failed"), which never had an order_confirmation
// delivery row created for them in the first place.
const ORDER_CONFIRMATION_ELIGIBLE_STATUSES = new Set(["cod", "bank_transfer_pending", "check_pending"]);

async function getDeliveriesCollection(): Promise<EmailDeliveryCollection> {
  const { getDb } = await import("@/lib/mongodb");
  const db = await getDb();
  return db.collection<EmailDeliveryRecord>(DELIVERIES_COLLECTION) as unknown as EmailDeliveryCollection;
}

// The injectable core: claims the delivery automatically, sends through
// the injected sendEmail function, and records the result — never thrown
// out of this function; every failure mode (claim refusal, missing API
// key, a definite Resend error response, or a thrown/uncertain failure)
// is handled internally and simply returns.
export async function attemptDelivery(
  collection: EmailDeliveryCollection,
  sendEmail: SendEmailFn,
  order: Order,
  emailType: EmailType,
  buildContent: (order: Order) => EmailContent
): Promise<void> {
  await ensurePendingDelivery(collection, emailType, order.id);

  const ownerToken = crypto.randomUUID();
  const claim = await claimDeliveryAutomatic(collection, emailType, order.id, ownerToken);
  if (!claim.claimed) {
    // Already sent, currently held by another valid (live) lease, or not
    // yet due for retry — never a duplicate send, never an error. Still
    // logged (not an error-level log — this is an expected outcome, not a
    // failure) so a "why didn't this email send" investigation has a
    // trail to follow instead of pure silence.
    console.log(
      `attemptDelivery: skipped ${emailType}/${order.id} — not claimed (reason: ${claim.reason}).`
    );
    return;
  }

  // Stable per delivery, never suffixed with an attempt number — every
  // retry of this exact delivery (automatic, manual, or a crash-recovered
  // reclaim) reuses this same key, so Resend's own idempotency protects
  // against a real duplicate send even when this module's own bookkeeping
  // is uncertain about what happened on a prior attempt.
  const idempotencyKey = deliveryId(emailType, order.id);
  const content = buildContent(order);

  try {
    const result = await sendEmail(
      {
        from: FROM_ADDRESS,
        to: order.email,
        replyTo: REPLY_TO_ADDRESS,
        subject: content.subject,
        html: content.html,
        text: content.text,
        tags: [
          { name: "orderId", value: order.id },
          { name: "emailType", value: emailType },
        ],
      },
      { idempotencyKey }
    );

    if (result.error) {
      // Resend's API responded — the outcome is definitely known: it was
      // rejected. Safe to treat as an ordinary, retryable failure.
      console.error(
        `attemptDelivery: Resend rejected ${emailType}/${order.id}: ${result.error.message}`
      );
      await markFailed(collection, emailType, order.id, ownerToken, result.error.message);
      return;
    }

    console.log(`attemptDelivery: sent ${emailType}/${order.id} (Resend id ${result.data.id}).`);
    await markSent(collection, emailType, order.id, ownerToken, result.data.id);
  } catch (err) {
    if (err instanceof MissingResendApiKeyError) {
      // Nothing was ever sent to Resend — a definite, known non-send.
      await markFailed(collection, emailType, order.id, ownerToken, err.message);
      return;
    }
    // A thrown error (network failure, timeout, etc.) means the request
    // may or may not have reached Resend before failing — never assume
    // "not sent" here. markAmbiguousFromLease resolves the held lease
    // directly to "ambiguous" in one atomic, lease-fenced write — never
    // through an intermediate released state — so there is no window in
    // which another worker could reclaim and resend the same delivery. A
    // human can check Resend's own logs (via the orderId/emailType tags
    // attached above) before deciding to resend.
    console.error(`Email send threw an uncertain error for ${emailType}/${order.id}:`, err);
    await markAmbiguousFromLease(collection, emailType, order.id, ownerToken);
  }
}

// Production wrapper for the order_confirmation email (COD / bank
// transfer / check only). Never throws — every internal failure is caught
// and logged, so a problem here can never fail order creation or change
// payment/order status.
export async function attemptOrderConfirmationEmail(order: Order): Promise<void> {
  try {
    if (!order.paymentStatus || !ORDER_CONFIRMATION_ELIGIBLE_STATUSES.has(order.paymentStatus)) {
      return;
    }
    const collection = await getDeliveriesCollection();
    await attemptDelivery(collection, sendViaResend, order, "order_confirmation", buildOrderConfirmationEmail);
  } catch (err) {
    console.error(`attemptOrderConfirmationEmail failed for order ${order.id}:`, err);
  }
}

// Production wrapper for the paid_confirmation email. Callers (the Stripe
// webhook processor) must only ever call this after a verified payment
// has been durably recorded (markPaid's "updated" or "already_paid"
// outcome) — this function does not re-verify payment against Stripe
// itself, it only sends. It does, however, defend against being called
// with the wrong order in hand: if order.paymentStatus isn't "paid", it
// returns immediately, before ensuring/claiming any delivery row or
// contacting Resend — so a caller bug can never create a paid_confirmation
// delivery record for, or send one to, an order that isn't actually
// marked paid. Never throws.
export async function attemptPaidConfirmationEmail(order: Order): Promise<void> {
  try {
    if (order.paymentStatus !== "paid") {
      console.error(
        `attemptPaidConfirmationEmail refused: order ${order.id} has paymentStatus ` +
          `"${order.paymentStatus ?? "undefined"}", not "paid".`
      );
      return;
    }
    const collection = await getDeliveriesCollection();
    await attemptDelivery(collection, sendViaResend, order, "paid_confirmation", buildPaidConfirmationEmail);
  } catch (err) {
    console.error(`attemptPaidConfirmationEmail failed for order ${order.id}:`, err);
  }
}

// The injectable core, mirroring attemptDelivery's shape: tests supply a
// mock SendEmailFn here directly, exactly as they do for attemptDelivery,
// instead of going through the real Resend client. Never throws.
export async function sendStatusUpdateEmail(
  sendEmail: SendEmailFn,
  order: Order,
  newStatus: OrderStatus
): Promise<void> {
  try {
    const content = buildStatusUpdateEmail(order, newStatus);
    const idempotencyKey = `status_update:${order.id}:${newStatus}:${crypto.randomUUID()}`;
    const result = await sendEmail(
      {
        from: FROM_ADDRESS,
        to: order.email,
        replyTo: REPLY_TO_ADDRESS,
        subject: content.subject,
        html: content.html,
        text: content.text,
        tags: [
          { name: "orderId", value: order.id },
          { name: "emailType", value: "status_update" },
          { name: "status", value: newStatus },
        ],
      },
      { idempotencyKey }
    );
    if (result.error) {
      console.error(`attemptStatusUpdateEmail: Resend rejected status_update/${order.id}: ${result.error.message}`);
      return;
    }
    console.log(
      `attemptStatusUpdateEmail: sent status_update/${order.id} -> "${newStatus}" (Resend id ${result.data.id}).`
    );
  } catch (err) {
    console.error(`attemptStatusUpdateEmail failed for order ${order.id}:`, err);
  }
}

// Production wrapper for the admin-triggered order-status-update email.
// Deliberately does NOT go through getDeliveriesCollection/attemptDelivery
// or any orderEmailDeliveries claim/lease record: that machinery exists
// for order_confirmation/paid_confirmation, each of which is meant to
// happen at most once ever per order — a status update is the opposite
// shape, legitimately firing once per genuine transition
// (pending -> processing -> shipped -> ...), so a single per-order
// delivery row keyed only on (emailType, orderId) would wrongly treat the
// second real transition as an already-sent duplicate. Duplicate
// prevention here instead lives entirely in the caller
// (ordersStore.updateOrderStatus's atomic `status: { $ne: status }`
// filter) — this function sends unconditionally once called, with its own
// random-per-call idempotency key to protect only against Resend-level
// network retries of this one call, not against being called twice for
// two different transitions. Never throws — every failure is caught and
// logged, so a problem here can never fail the admin status-update API.
export async function attemptStatusUpdateEmail(order: Order, newStatus: OrderStatus): Promise<void> {
  await sendStatusUpdateEmail(sendViaResend, order, newStatus);
}
