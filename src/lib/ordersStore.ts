import crypto from "crypto";
import { getDb } from "@/lib/mongodb";
import { generateOrderNumber, type OrderReviewData } from "@/lib/orderReview";
import { type Order, type OrderStatus, type PaymentStatus, type CheckoutInput } from "@/lib/orderFormat";
import {
  applyOrderPaid,
  applyOrderNotCompleted,
  PAID_ELIGIBLE_STATUSES,
  NOT_COMPLETED_ELIGIBLE_STATUSES,
  type PaymentTransitionOutcome,
} from "@/lib/paymentTransitions";
import {
  claimRefundAttempt,
  applyRefundResult,
  markRefundAttemptAmbiguous,
  type ClaimRefundOutcome,
  type RefundResult,
} from "@/lib/refundTransitions";

const COLLECTION = "orders";

async function getCollection() {
  const db = await getDb();
  return db.collection<Order>(COLLECTION);
}

// Re-exported for backward compatibility: existing importers (tests,
// stripeWebhookProcessor.ts) and anyone reading this file for "every
// PaymentStatus the app has" context keep working unchanged. The pure
// logic itself now lives in src/lib/paymentTransitions.ts, which has no
// dependency on src/lib/mongodb.ts — see that file's comment for why.
export {
  applyOrderPaid,
  applyOrderNotCompleted,
  PAID_ELIGIBLE_STATUSES,
  NOT_COMPLETED_ELIGIBLE_STATUSES,
  type PaymentTransitionOutcome,
};

async function uniqueOrderId(): Promise<string> {
  const collection = await getCollection();
  let id = generateOrderNumber();
  while (await collection.findOne({ id }, { projection: { _id: 0, id: 1 } })) {
    id = generateOrderNumber();
  }
  return id;
}

export async function getAllOrders(): Promise<Order[]> {
  const collection = await getCollection();
  return collection
    .find({}, { projection: { _id: 0 } })
    .sort({ createdAt: -1 })
    .toArray();
}

export async function getOrderById(id: string): Promise<Order | undefined> {
  const collection = await getCollection();
  const order = await collection.findOne({ id }, { projection: { _id: 0 } });
  return order ?? undefined;
}

export async function getOrderByIdempotencyKey(idempotencyKey: string): Promise<Order | undefined> {
  const collection = await getCollection();
  const order = await collection.findOne({ idempotencyKey }, { projection: { _id: 0 } });
  return order ?? undefined;
}

// A one-way digest of every order-affecting field the customer controls
// (cart contents, customer/shipping details, payment method) — deliberately
// excludes price/subtotal/fee/total, which are server-computed from live
// product data, not customer intent. Used to detect whether a request
// reusing an idempotency key is really a retry of the same attempt, or a
// different one (e.g. a changed cart or payment method) wrongly reusing an
// old key. Stored as just this hex digest — never the underlying fields —
// so comparing it exposes nothing about the customer beyond what the order
// document itself already records.
export function computeIdempotencyFingerprint(input: CheckoutInput): string {
  const items = input.items
    .map((item) => ({ href: item.href, qty: item.qty }))
    .sort((a, b) => a.href.localeCompare(b.href));
  const canonical = {
    customerName: input.customerName,
    email: input.email.toLowerCase(),
    phone: input.phone,
    country: input.country,
    street: input.street,
    apartment: input.apartment,
    city: input.city,
    state: input.state,
    notes: input.notes,
    paymentLabel: input.paymentLabel,
    items,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export type OrderTrackingInfo = {
  id: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus | null;
  createdAt: string;
};

// Public-facing lookup for the customer tracking page. Requires the email
// used on the order as a second factor — an order id alone is never enough
// to look up or display anything here. Returns only the minimal, non-private
// fields a customer needs to see their fulfillment status; never the address,
// phone, items, or full email. A wrong id and a right id with a wrong email
// are indistinguishable to the caller (both resolve to `null`), so this
// can't be used to probe whether an order id exists.
export async function getOrderForTracking(
  id: string,
  email: string
): Promise<OrderTrackingInfo | null> {
  const trimmedId = id.trim();
  const trimmedEmail = email.trim().toLowerCase();
  if (!trimmedId || !trimmedEmail) return null;

  const collection = await getCollection();
  const order = await collection.findOne(
    { id: trimmedId },
    { projection: { _id: 0, id: 1, email: 1, status: 1, paymentStatus: 1, createdAt: 1 } }
  );
  if (!order || order.email.trim().toLowerCase() !== trimmedEmail) {
    return null;
  }

  return {
    id: order.id,
    status: order.status,
    paymentStatus: order.paymentStatus ?? null,
    createdAt: order.createdAt,
  };
}

export type OrderConfirmationInfo = {
  id: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus | null;
  customerName: string;
  items: Order["items"];
  subtotal: number;
  shipping?: number;
  fee: number;
  feeLabel: string;
  total: number;
};

// Public-facing lookup for the post-Stripe-redirect confirmation page.
// Requires the exact Stripe Checkout Session id attached to this order
// (via success_url's {CHECKOUT_SESSION_ID} placeholder) as a second
// factor — the same session-id binding the webhook already enforces
// before any payment-state mutation (see paymentTransitions.ts and the
// webhook route) — so an order id alone is never enough to look up or
// display anything here. Returns only what the confirmation page needs to
// render: never email, phone, address, Stripe ids, or the idempotency
// key/fingerprint. A wrong id, a right id with no stripeSessionId (e.g. a
// COD/bank-transfer order, which never goes through this path), and a
// right id with a mismatched session id are all indistinguishable to the
// caller (all resolve to `null`), so this can't be used to probe whether
// an order id exists or to guess session ids. This function never writes
// anything — payment status here is read-only, exactly as stored; it is
// only ever changed by the webhook.
export async function getOrderForConfirmation(
  id: string,
  sessionId: string
): Promise<OrderConfirmationInfo | null> {
  const trimmedId = id.trim();
  const trimmedSessionId = sessionId.trim();
  if (!trimmedId || !trimmedSessionId) return null;

  const collection = await getCollection();
  const order = await collection.findOne(
    { id: trimmedId },
    {
      projection: {
        _id: 0,
        id: 1,
        status: 1,
        paymentStatus: 1,
        stripeSessionId: 1,
        customerName: 1,
        items: 1,
        subtotal: 1,
        shipping: 1,
        fee: 1,
        feeLabel: 1,
        total: 1,
      },
    }
  );
  if (!order || !order.stripeSessionId || order.stripeSessionId !== trimmedSessionId) {
    return null;
  }

  return {
    id: order.id,
    status: order.status,
    paymentStatus: order.paymentStatus ?? null,
    customerName: order.customerName,
    items: order.items,
    subtotal: order.subtotal,
    shipping: order.shipping,
    fee: order.fee,
    feeLabel: order.feeLabel,
    total: order.total,
  };
}

// Creates an order keyed by idempotencyKey rather than by the freshly
// generated order `id`: the upsert's match filter is the idempotency key,
// so two requests racing on the same key can never both insert. `isNew`
// tells the caller whether this call's insert won (false means the
// returned order is someone else's already-created order for this key —
// the caller must run the same fingerprint check it would for any other
// existing-order match before trusting/reusing it).
export async function createOrder(
  input: OrderReviewData,
  idempotencyFingerprint: string,
  paymentStatus?: PaymentStatus
): Promise<{ order: Order; isNew: boolean }> {
  const collection = await getCollection();
  const id = await uniqueOrderId();
  const now = new Date().toISOString();
  const order: Order = {
    ...input,
    id,
    idempotencyFingerprint,
    status: "pending",
    createdAt: now,
    updatedAt: now,
    ...(paymentStatus ? { paymentStatus } : {}),
  };

  try {
    const result = await collection.findOneAndUpdate(
      { idempotencyKey: input.idempotencyKey },
      { $setOnInsert: order },
      { upsert: true, returnDocument: "after", projection: { _id: 0 } }
    );
    if (!result) {
      throw new Error("Order upsert returned no document.");
    }
    return { order: result, isNew: result.id === id };
  } catch (err: unknown) {
    // A unique-index violation on idempotencyKey here means we lost a
    // concurrent race to another request creating the same order — not a
    // real failure. Fetch the winner instead of surfacing an error. Any
    // other error (including a collision on the separate `id` index, or an
    // unrelated database error) is rethrown unchanged.
    const mongoErr = err as { code?: number; keyPattern?: Record<string, unknown> };
    if (mongoErr.code === 11000 && mongoErr.keyPattern && "idempotencyKey" in mongoErr.keyPattern) {
      const existing = await getOrderByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        return { order: existing, isNew: false };
      }
    }
    throw err;
  }
}

// Records the Stripe Checkout Session created for this order. Does not
// touch paymentStatus — the webhook is the only place that changes it.
export async function attachStripeSession(id: string, stripeSessionId: string): Promise<void> {
  const collection = await getCollection();
  const result = await collection.updateOne(
    { id },
    { $set: { stripeSessionId, updatedAt: new Date().toISOString() } }
  );
  if (result.matchedCount === 0) {
    throw new Error(`attachStripeSession: no order found with id ${id}.`);
  }
}

// Removes a card order that never made it past Stripe Checkout Session
// creation — used only when the session couldn't be created at all, or
// when it was created but recording its id on the order then failed. The
// filter only ever matches an order still in the exact pristine state
// createOrder() leaves it in (fulfillment status "pending", payment status
// "awaiting_payment", no stripeSessionId yet): this can never remove an
// order the webhook, an admin, or any other process has already touched,
// so it is safe to call even if the caller's premise turns out to be
// stale. Returns false (rather than throwing) when nothing matched, so
// the caller can fall back to a visible, flagged state instead of
// silently doing nothing.
export async function deleteUnattachedOrder(id: string): Promise<boolean> {
  const collection = await getCollection();
  const result = await collection.deleteOne({
    id,
    status: "pending",
    paymentStatus: "awaiting_payment",
    stripeSessionId: { $exists: false },
  });
  return result.deletedCount === 1;
}

// Thin production wrappers over the pure, injectable functions above.
// Returns a PaymentTransitionOutcome, not Order | null: callers must now
// handle "already_paid", "not_found" and "unexpected_state" distinctly
// from a real transition, rather than treating any non-match the same way.
export async function markOrderPaid(
  id: string,
  info: { paymentIntentId: string; amount: number; currency: string }
): Promise<PaymentTransitionOutcome> {
  const collection = await getCollection();
  return applyOrderPaid(collection, id, info);
}

export async function markOrderPaymentNotCompleted(
  id: string,
  status: "payment_failed" | "expired" | "session_creation_failed"
): Promise<PaymentTransitionOutcome> {
  const collection = await getCollection();
  return applyOrderNotCompleted(collection, id, status);
}

// Distinguishes a genuine transition from a no-op (the admin re-saving the
// status the order already has) and a missing order — callers must react
// differently to each rather than treating any non-match the same way.
// "unchanged" and "not_found" are both legitimate, successful outcomes,
// not errors.
export type StatusUpdateOutcome =
  | { outcome: "updated"; order: Order; previousStatus: OrderStatus }
  | { outcome: "unchanged"; order: Order }
  | { outcome: "not_found" };

// Thin production wrappers over the pure, injectable refund-transition
// functions above — same convention as markOrderPaid/
// markOrderPaymentNotCompleted. Used by src/lib/refundService.ts's
// production wiring in the admin order-status route, and directly by
// that route's/webhook's reconciliation logic.
export async function claimOrderRefundAttempt(
  id: string,
  newAttemptId: string
): Promise<ClaimRefundOutcome> {
  const collection = await getCollection();
  return claimRefundAttempt(collection, id, newAttemptId);
}

export async function applyOrderRefundResult(
  id: string,
  result: RefundResult
): Promise<Order | undefined> {
  const collection = await getCollection();
  return applyRefundResult(collection, id, result);
}

export async function markOrderRefundAttemptAmbiguous(
  id: string,
  reason: string
): Promise<Order | undefined> {
  const collection = await getCollection();
  return markRefundAttemptAmbiguous(collection, id, reason);
}

export async function updateOrderStatus(
  id: string,
  status: OrderStatus
): Promise<StatusUpdateOutcome> {
  const collection = await getCollection();
  const updatedAt = new Date().toISOString();

  // Atomic: the filter only matches a document whose current status is
  // genuinely different from the requested one, so two requests racing to
  // set the same status can never both report "updated" — at most one
  // write can match a given document at a time, and whichever loses the
  // race simply finds nothing left to update (surfaced below as
  // "unchanged"). Never touches paymentStatus — that field is owned
  // exclusively by applyOrderPaid/applyOrderNotCompleted.
  const before = await collection.findOneAndUpdate(
    { id, status: { $ne: status } },
    { $set: { status, updatedAt } },
    { returnDocument: "before", projection: { _id: 0 } }
  );
  if (before) {
    return {
      outcome: "updated",
      // `before` is the pre-update document — apply the same $set fields
      // ourselves rather than issuing a second round trip to re-read it.
      order: { ...before, status, updatedAt },
      previousStatus: before.status,
    };
  }

  // The filter didn't match — find out why, rather than assuming.
  const current = await collection.findOne({ id }, { projection: { _id: 0 } });
  if (!current) return { outcome: "not_found" };
  return { outcome: "unchanged", order: current };
}
