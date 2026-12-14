import type { OrderReviewData } from "@/lib/orderReview";
import { isKnownPaymentLabel } from "@/lib/paymentMethods";

export const ORDER_STATUSES = [
  "pending",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  pending: "Pending",
  processing: "Processing",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

// Payment status is intentionally separate from the fulfillment OrderStatus
// above. It's additive: existing orders saved before this field existed
// simply don't have it (see PAYMENT_STATUS_LABELS' handling of `undefined`
// in the admin UI), and nothing here changes how OrderStatus works.
export const PAYMENT_STATUSES = [
  "awaiting_payment",
  "paid",
  "payment_failed",
  "expired",
  "session_creation_failed",
  "cod",
  "bank_transfer_pending",
  "check_pending",
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  awaiting_payment: "Awaiting payment",
  paid: "Paid",
  payment_failed: "Payment failed",
  expired: "Payment session expired",
  session_creation_failed: "Payment could not be started",
  cod: "Cash on delivery",
  bank_transfer_pending: "Awaiting bank transfer",
  check_pending: "Awaiting check",
};

// Tracks an admin-triggered Stripe refund, entirely separate from
// PaymentStatus above (which only ever moves forward from
// "awaiting_payment" toward "paid" or a terminal non-payment state — see
// paymentTransitions.ts). An order's paymentStatus stays "paid" even after
// a successful refund; refundStatus is what actually answers "did the
// customer get their money back."
// "requested": we've committed (via an atomic Mongo claim) to calling
//   Stripe's Refund API for this attempt, before that call has been made —
//   a very short-lived state used to fence concurrent cancellations/
//   retries. Recoverable after a crash: see refundTransitions.ts's
//   stale-"requested" reclaim.
// "pending": Stripe accepted the refund but it hasn't settled yet (some
//   payment methods confirm asynchronously) — must never be presented to
//   the customer as money already returned.
// "succeeded": Stripe has confirmed the refund completed.
// "failed": Stripe gave a *definite* answer that no refund resulted —
//   either the Refund object itself reports "failed"/"canceled", or
//   Stripe's API rejected the request outright with an error response.
//   Because this is a confirmed negative (Stripe is known to have NOT
//   created a refund), a deliberate new attempt is allowed to start from
//   here, with a brand-new refundAttemptId/idempotency key.
// "ambiguous": the Stripe API call itself threw (network failure, timeout,
//   or anything else that doesn't tell us whether Stripe ever received or
//   processed the request). This is NOT the same as "failed": we do not
//   know whether a real refund already exists on Stripe's side. A new
//   attempt (new idempotency key) must never be allowed from here — doing
//   so could create a second real refund if the original request actually
//   succeeded but its response was merely lost. The only safe next step
//   is to retry the SAME attempt (same refundAttemptId, same idempotency
//   key), which either replays Stripe's cached original outcome or makes
//   the one real attempt if Stripe never received it — see
//   refundService.ts and refundTransitions.ts's claimAmbiguousRetry.
export const REFUND_STATUSES = ["requested", "pending", "succeeded", "failed", "ambiguous"] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

export const REFUND_STATUS_LABELS: Record<RefundStatus, string> = {
  requested: "Refund requested",
  pending: "Refund pending",
  succeeded: "Refund completed",
  failed: "Refund failed",
  ambiguous: "Refund status unknown",
};

export type Order = OrderReviewData & {
  id: string;
  status: OrderStatus;
  createdAt: string;
  updatedAt: string;
  paymentStatus?: PaymentStatus;
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  // Added for duplicate-order protection. Optional: orders created before
  // this existed simply don't have them.
  idempotencyFingerprint?: string;
  // Added for automatic Stripe refunds on admin cancellation. All optional:
  // absent entirely for any order that has never had a refund attempted.
  refundStatus?: RefundStatus;
  // The persisted identity of the CURRENT (most recent) refund attempt —
  // set once when an attempt first claims "requested" and never changed
  // again except by a deliberate new attempt starting from a confirmed
  // "failed". Every retry of an "ambiguous" attempt reuses this value, and
  // it's what the Stripe idempotency key and refund metadata are derived
  // from (see refundService.ts) — this is the field that makes "retry the
  // same attempt" vs "start a new attempt" a real, persisted distinction
  // rather than something inferred at call time.
  refundAttemptId?: string;
  stripeRefundId?: string;
  refundedAmount?: number;
  refundedCurrency?: string;
  refundFailureReason?: string;
  refundRequestedAt?: string;
  refundUpdatedAt?: string;
};

export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === "string" && (ORDER_STATUSES as readonly string[]).includes(value);
}

// Checkout request shape the server will actually trust: customer/address
// fields plus {href, qty} pairs. Prices, line totals, subtotal, fee and
// total are never read from the request — the API route recalculates all
// of them from MongoDB product data (see src/app/api/orders/route.ts).
export type CheckoutItemInput = { href: string; qty: number };

export type CheckoutInput = {
  customerName: string;
  email: string;
  phone: string;
  country: string;
  street: string;
  apartment: string;
  city: string;
  state: string;
  notes: string;
  paymentLabel: string;
  items: CheckoutItemInput[];
  // Opaque, client-generated per checkout attempt — see ordersStore.ts for
  // how it's used to detect and safely dedupe duplicate submissions.
  idempotencyKey: string;
};

export type CheckoutParseResult =
  | { ok: true; value: CheckoutInput }
  | { ok: false; error: string };

const MAX_NOTES_LENGTH = 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TWO_WORDS_RE = /\S+\s+\S+/;

export function parseCheckoutInput(body: unknown): CheckoutParseResult {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Invalid request body." };
  }
  const b = body as Record<string, unknown>;

  const customerName = typeof b.customerName === "string" ? b.customerName.trim() : "";
  if (!customerName || !TWO_WORDS_RE.test(customerName)) {
    return { ok: false, error: "First and last name are required." };
  }

  const email = typeof b.email === "string" ? b.email.trim() : "";
  if (!email || !EMAIL_RE.test(email)) {
    return { ok: false, error: "A valid email address is required." };
  }

  const phone = typeof b.phone === "string" ? b.phone.trim() : "";
  if (!phone) {
    return { ok: false, error: "A phone number is required." };
  }

  const str = (key: string): string =>
    typeof b[key] === "string" ? (b[key] as string).trim() : "";

  // Required for every payment method, including COD and bank transfer,
  // which can't be fulfilled without a physical shipping address.
  // Apartment/unit stays optional.
  const street = str("street");
  if (!street) {
    return { ok: false, error: "A street address is required." };
  }

  const city = str("city");
  if (!city) {
    return { ok: false, error: "A city is required." };
  }

  const state = str("state");
  if (!state) {
    return { ok: false, error: "A state / county is required." };
  }

  const notes = str("notes");
  if (notes.length > MAX_NOTES_LENGTH) {
    return { ok: false, error: "Order notes are too long." };
  }

  const idempotencyKey = str("idempotencyKey");
  if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 200) {
    return { ok: false, error: "Invalid checkout session. Please restart checkout." };
  }

  const paymentLabel = str("paymentLabel");
  if (!isKnownPaymentLabel(paymentLabel)) {
    return { ok: false, error: "Invalid payment method." };
  }

  if (!Array.isArray(b.items) || b.items.length === 0) {
    return { ok: false, error: "Order must include at least one item." };
  }

  const items: CheckoutItemInput[] = [];
  for (const raw of b.items) {
    if (typeof raw !== "object" || raw === null) {
      return { ok: false, error: "Invalid item in order." };
    }
    const item = raw as Record<string, unknown>;
    const href = typeof item.href === "string" ? item.href.trim() : "";
    if (!href.startsWith("/product/")) {
      return { ok: false, error: "Invalid product reference." };
    }
    const qty = item.qty;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty <= 0) {
      return { ok: false, error: "Invalid item quantity." };
    }
    items.push({ href, qty });
  }

  const mergedQtyByHref = new Map<string, number>();
  for (const item of items) {
    mergedQtyByHref.set(item.href, (mergedQtyByHref.get(item.href) ?? 0) + item.qty);
  }

  return {
    ok: true,
    value: {
      customerName,
      email,
      phone,
      country: str("country") || "United Arab Emirates",
      street,
      apartment: str("apartment"),
      city,
      state,
      notes,
      paymentLabel,
      items: Array.from(mergedQtyByHref.entries()).map(([href, qty]) => ({ href, qty })),
      idempotencyKey,
    },
  };
}
