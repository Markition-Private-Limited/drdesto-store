import crypto from "crypto";
import type { Order } from "@/lib/orderFormat";
import type { ClaimRefundOutcome, RefundResult } from "@/lib/refundTransitions";

// Everything attemptOrderRefund needs from the outside world, injected so
// tests can supply mocks instead of a real database/Stripe connection —
// same convention as ProcessorDeps in stripeWebhookProcessor.ts. Production
// wiring lives in src/app/api/admin/orders/[id]/route.ts and
// src/app/api/admin/orders/[id]/refund/route.ts (both share one refundDeps
// object — see the latter for why that's safe).
export type RefundServiceDeps = {
  claim: (id: string, newAttemptId: string) => Promise<ClaimRefundOutcome>;
  applyResult: (id: string, result: RefundResult) => Promise<Order | undefined>;
  // Marks a claimed attempt "ambiguous" (Stripe's own API call threw) —
  // never "failed". See orderFormat.ts's RefundStatus docs for why these
  // are deliberately not the same state.
  markAmbiguous: (id: string, reason: string) => Promise<Order | undefined>;
  // The narrow surface this needs from Stripe's refunds.create — kept
  // minimal so tests can inject a plain mock instead of a real Stripe
  // client. Production passes a thin wrapper around
  // getStripe().refunds.create(...).
  createStripeRefund: (params: {
    paymentIntentId: string;
    idempotencyKey: string;
    orderId: string;
    attemptId: string;
  }) => Promise<StripeRefundLike>;
  // Injectable so tests can assert on exactly which attempt id a given
  // call used, and so identical-looking attempts in the same test don't
  // collide. Production uses a real random id.
  generateAttemptId?: () => string;
};

// The subset of Stripe's Refund object this module actually reads.
export type StripeRefundLike = {
  id: string;
  status: string | null;
  amount: number;
  currency: string;
  failure_reason?: string | null;
};

export type RefundAttemptOutcome =
  | { outcome: "succeeded"; order: Order }
  | { outcome: "pending"; order: Order }
  | { outcome: "failed"; order: Order; reason: string }
  // Stripe's own API call threw — we genuinely don't know whether a
  // refund now exists on Stripe's side. Deliberately distinct from
  // "failed": a caller must never present this to an admin as "the
  // refund failed," and must never trigger a fresh retry attempt (a new
  // idempotency key) from it — only a retry of this SAME attempt is safe
  // (see attemptOrderRefund's claim call, which handles that
  // automatically the next time it's invoked for this order).
  | { outcome: "ambiguous"; order: Order; reason: string }
  // Mirrors ClaimRefundOutcome's non-"claimed" cases: the refund was never
  // attempted at all, so there is nothing to report as failed — this is
  // the expected, correct outcome for a COD/bank/check order, an unpaid
  // card order, an order with no Stripe payment reference, or one that's
  // already refunded/in progress/unresolved.
  | {
      outcome: "not_eligible";
      reason: "not_found" | "not_paid" | "no_payment_reference" | "already_in_progress_or_done";
      order?: Order;
    };

function defaultGenerateAttemptId(): string {
  return crypto.randomUUID();
}

// Derived from the order id AND the attempt id — never just the order id.
// A brand-new attempt (fresh attemptId, only ever minted after a
// *confirmed* "failed" — see refundTransitions.claimNewAttempt) gets a key
// Stripe has never seen before, so it can never replay a stale cached
// response from an earlier, different attempt. A retry of the SAME
// ambiguous attempt reuses the exact same attemptId (see
// refundTransitions.claimAmbiguousRetry), and therefore the exact same
// key — which is what makes that retry safe: Stripe either replays the
// original attempt's real outcome (if it was received) or this becomes
// the one genuine attempt (if it wasn't). This is the fix for the earlier
// design's flaw, where a single key stable for the order's entire
// lifetime would have replayed a *failed* response forever, and offered
// no way to distinguish "safe to mint a new key" from "must reconcile
// first."
export function refundIdempotencyKeyForAttempt(orderId: string, attemptId: string): string {
  return `refund:${orderId}:${attemptId}`;
}

function describeUnexpectedStatus(status: string | null): string {
  return `Stripe returned an unexpected refund status ("${status ?? "null"}").`;
}

// Orchestrates one refund attempt for an order: atomically claims the
// right to attempt it (see refundTransitions.ts for why this matters under
// concurrent cancellations and retries), calls Stripe, and persists
// whatever Stripe actually reports — never anything else. A thrown error
// from Stripe (network failure, timeout, or any other exception) is
// treated as "ambiguous," not "failed" — a materially different, less
// permissive state (see RefundAttemptOutcome above).
export async function attemptOrderRefund(
  orderId: string,
  deps: RefundServiceDeps
): Promise<RefundAttemptOutcome> {
  const newAttemptId = (deps.generateAttemptId ?? defaultGenerateAttemptId)();
  const claim = await deps.claim(orderId, newAttemptId);
  if (claim.outcome !== "claimed") {
    return {
      outcome: "not_eligible",
      reason: claim.outcome,
      order: "order" in claim ? claim.order : undefined,
    };
  }

  const order = claim.order;
  const paymentIntentId = order.stripePaymentIntentId;
  const attemptId = order.refundAttemptId;
  // claimRefundAttempt's own filter already requires a non-empty
  // stripePaymentIntentId (and always sets refundAttemptId) to match —
  // this can only fail if the order document changed shape between that
  // read and here, which should never happen. Still never guess an id:
  // treat it as a definite, immediate failure — no Stripe call was ever
  // made, so there is zero risk of an unconfirmed refund existing, and
  // retrying right away (with a fresh attempt) is completely safe.
  if (!paymentIntentId || !attemptId) {
    const reason = !paymentIntentId
      ? "Order has no Stripe payment intent id recorded."
      : "Refund attempt has no attempt id recorded.";
    const updated = await deps.applyResult(orderId, { status: "failed", reason });
    return { outcome: "failed", order: updated ?? order, reason };
  }

  const idempotencyKey = refundIdempotencyKeyForAttempt(orderId, attemptId);

  let stripeRefund: StripeRefundLike;
  try {
    stripeRefund = await deps.createStripeRefund({ paymentIntentId, idempotencyKey, orderId, attemptId });
  } catch (err) {
    // Genuinely ambiguous: there is no reliable way to tell "Stripe never
    // got this" apart from "Stripe got it, processed it, and the response
    // was lost in transit" from a thrown error alone. Marking this
    // "ambiguous" (not "failed") is what prevents a later retry from ever
    // minting a fresh idempotency key here — the only safe next step is
    // retrying this exact attempt.
    const reason = err instanceof Error ? err.message : "Unknown error calling Stripe's Refund API.";
    const updated = await deps.markAmbiguous(orderId, reason);
    return { outcome: "ambiguous", order: updated ?? order, reason };
  }

  const amount = stripeRefund.amount;
  const currency = stripeRefund.currency;

  if (stripeRefund.status === "succeeded") {
    const result: RefundResult = { status: "succeeded", stripeRefundId: stripeRefund.id, amount, currency };
    const updated = await deps.applyResult(orderId, result);
    return { outcome: "succeeded", order: updated ?? order };
  }

  if (stripeRefund.status === "pending" || stripeRefund.status === "requires_action") {
    const result: RefundResult = { status: "pending", stripeRefundId: stripeRefund.id, amount, currency };
    const updated = await deps.applyResult(orderId, result);
    return { outcome: "pending", order: updated ?? order };
  }

  // "failed", "canceled", null, or anything else Stripe might ever
  // return — Stripe itself responded, so this is a confirmed negative,
  // never "ambiguous" and never success.
  const reason = stripeRefund.failure_reason || describeUnexpectedStatus(stripeRefund.status);
  const result: RefundResult = { status: "failed", stripeRefundId: stripeRefund.id, reason };
  const updated = await deps.applyResult(orderId, result);
  return { outcome: "failed", order: updated ?? order, reason };
}
