import type { Collection } from "mongodb";
import type { Order, RefundStatus } from "@/lib/orderFormat";

// Deliberately has NO import of "@/lib/mongodb" — same reasoning as
// paymentTransitions.ts: this module exists so the pure,
// collection-injectable refund logic can be exercised (by tests, and by
// src/lib/refundService.ts) without ever importing src/lib/mongodb.ts or
// paying its eager-connection cost just to reach this code.

// Only a successfully paid card order can ever be refunded. COD, bank
// transfer and check orders never reach "paid" at all (see
// getInitialPaymentStatusForLabel in paymentMethods.ts), so gating on this
// single PaymentStatus is sufficient to exclude every non-Stripe payment
// method — no separate "is this a card order" check is needed.
const REFUND_ELIGIBLE_PAYMENT_STATUS = "paid";

// A refund attempt that's currently live (someone is actively mid-attempt,
// or Stripe is still settling it) or already fully resolved successfully.
// Neither can ever be the starting point for a brand-new attempt.
const REFUND_LIVE_OR_DONE: RefundStatus[] = ["requested", "pending", "succeeded"];

// How long a "requested" claim can sit unresolved before it's treated as
// abandoned (e.g. the process that claimed it crashed or was killed
// between claiming and ever calling Stripe, or between Stripe responding
// and the result being persisted). Deliberately generous relative to a
// single HTTP request's lifetime — this exists purely for crash recovery,
// not normal operation, where claim -> Stripe call -> persisted result
// all happen within one request.
export const REFUND_ATTEMPT_STALE_MS = 2 * 60 * 1000;

export type ClaimRefundOutcome =
  | { outcome: "claimed"; order: Order; isNewAttempt: boolean }
  // "not_found": no such order.
  // "not_paid": the order's paymentStatus isn't "paid" — never a Stripe
  //   card order, or a card order that was never actually confirmed paid.
  //   Includes COD/bank transfer/check, and awaiting/failed/expired card
  //   orders.
  // "no_payment_reference": paymentStatus is "paid" but the order has no
  //   stripePaymentIntentId recorded — refunding would require guessing an
  //   id, which must never happen.
  // "already_in_progress_or_done": a refund attempt is currently live
  //   ("requested" or "pending"), or has already fully succeeded. Also
  //   covers the (expected, non-racy) case where another caller won a
  //   concurrent claim in the instant between this call's two atomic
  //   sub-attempts.
  | { outcome: "not_found" }
  | { outcome: "not_paid"; order: Order }
  | { outcome: "no_payment_reference"; order: Order }
  | { outcome: "already_in_progress_or_done"; order: Order };

function nowIso(): string {
  return new Date().toISOString();
}

// Claims a brand-new attempt: only ever matches when there is no refund
// attempt at all yet, or the most recent one ended in a *confirmed*
// "failed" — i.e. Stripe is definitely known to have created no refund.
// Mints a fresh refundAttemptId (and clears any old failure reason), which
// in turn becomes a brand-new Stripe idempotency key — safe precisely
// because we know for certain no refund exists yet to collide with.
async function claimNewAttempt(
  collection: Collection<Order>,
  id: string,
  newAttemptId: string
): Promise<Order | null> {
  const now = nowIso();
  return collection.findOneAndUpdate(
    {
      id,
      paymentStatus: REFUND_ELIGIBLE_PAYMENT_STATUS,
      stripePaymentIntentId: { $exists: true, $ne: "" },
      refundStatus: { $nin: [...REFUND_LIVE_OR_DONE, "ambiguous"] },
    },
    {
      $set: {
        refundStatus: "requested",
        refundAttemptId: newAttemptId,
        refundRequestedAt: now,
        refundUpdatedAt: now,
        updatedAt: now,
      },
      $unset: { refundFailureReason: "" },
    },
    { returnDocument: "after", projection: { _id: 0 } }
  );
}

// Claims a retry of the CURRENT ambiguous attempt. Deliberately does not
// touch refundAttemptId — reusing it is the entire point, since that's
// what makes the resulting Stripe call idempotent with whatever (if
// anything) the original ambiguous call actually did. This is the only
// sanctioned way to act on an "ambiguous" order: never claimNewAttempt
// (see REFUND_LIVE_OR_DONE above, which excludes "ambiguous" from a fresh
// start on purpose).
async function claimAmbiguousRetry(collection: Collection<Order>, id: string): Promise<Order | null> {
  const now = nowIso();
  return collection.findOneAndUpdate(
    {
      id,
      paymentStatus: REFUND_ELIGIBLE_PAYMENT_STATUS,
      stripePaymentIntentId: { $exists: true, $ne: "" },
      refundStatus: "ambiguous",
    },
    { $set: { refundStatus: "requested", refundUpdatedAt: now, updatedAt: now } },
    { returnDocument: "after", projection: { _id: 0 } }
  );
}

// Demotes a "requested" claim that has sat unresolved for longer than
// REFUND_ATTEMPT_STALE_MS — the crash-recovery path. This never itself
// re-claims the attempt (that would let a single call silently resume
// work nobody can be sure is safe to resume yet); it only reclassifies an
// abandoned "requested" as "ambiguous", which then goes through the exact
// same reconciliation path (claimAmbiguousRetry, same attemptId/key) as
// any other ambiguous outcome. claimRefundAttempt below chains this
// straight into claimAmbiguousRetry so a caller never has to know the
// difference or click twice.
async function reclaimStaleRequestedAsAmbiguous(collection: Collection<Order>, id: string): Promise<Order | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - REFUND_ATTEMPT_STALE_MS).toISOString();
  return collection.findOneAndUpdate(
    {
      id,
      paymentStatus: REFUND_ELIGIBLE_PAYMENT_STATUS,
      stripePaymentIntentId: { $exists: true, $ne: "" },
      refundStatus: "requested",
      refundRequestedAt: { $lte: staleBefore },
    },
    {
      $set: {
        refundStatus: "ambiguous",
        refundFailureReason:
          "A previous refund attempt was interrupted before a definite result was recorded (e.g. a server restart); its outcome is unknown and must be reconciled with Stripe before any new attempt.",
        refundUpdatedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    },
    { returnDocument: "after", projection: { _id: 0 } }
  );
}

// Atomically claims the right to make one Stripe refund API call for this
// order — either a brand-new attempt (fresh id/key, only from "no attempt
// yet" or a confirmed "failed") or a retry of the current attempt (same
// id/key, only from "ambiguous", including one just recovered from a
// stale "requested"). Two concurrent callers can never both succeed: each
// underlying write is its own atomic Mongo filter, and after any one of
// them succeeds, every other filter this function tries stops matching
// for the rest of this call and any concurrent one — see the dedicated
// concurrency tests in refundTransitions.test.ts.
//
// This claim alone is NOT what prevents a duplicate Stripe refund across
// *separate* (non-concurrent) attempts — that's the job of the Stripe
// idempotency key derived from refundAttemptId (see refundService.ts).
// What this claim guarantees is narrower but still essential: that at any
// instant, at most one in-flight call is allowed to exist for a given
// order, and that a new idempotency key is only ever minted once Stripe
// has definitively confirmed (via "failed") that no refund resulted from
// the previous one.
export async function claimRefundAttempt(
  collection: Collection<Order>,
  id: string,
  newAttemptId: string
): Promise<ClaimRefundOutcome> {
  const claimedNew = await claimNewAttempt(collection, id, newAttemptId);
  if (claimedNew) return { outcome: "claimed", order: claimedNew, isNewAttempt: true };

  const claimedRetry = await claimAmbiguousRetry(collection, id);
  if (claimedRetry) return { outcome: "claimed", order: claimedRetry, isNewAttempt: false };

  const recovered = await reclaimStaleRequestedAsAmbiguous(collection, id);
  if (recovered) {
    const claimedAfterRecovery = await claimAmbiguousRetry(collection, id);
    if (claimedAfterRecovery) return { outcome: "claimed", order: claimedAfterRecovery, isNewAttempt: false };
  }

  // Nothing matched — find out why, rather than assuming.
  const current = await collection.findOne({ id }, { projection: { _id: 0 } });
  if (!current) return { outcome: "not_found" };
  if (current.paymentStatus !== REFUND_ELIGIBLE_PAYMENT_STATUS) {
    return { outcome: "not_paid", order: current };
  }
  if (!current.stripePaymentIntentId) {
    return { outcome: "no_payment_reference", order: current };
  }
  return { outcome: "already_in_progress_or_done", order: current };
}

export type RefundResult =
  | { status: "succeeded"; stripeRefundId: string; amount: number; currency: string }
  | { status: "pending"; stripeRefundId: string; amount: number; currency: string }
  | { status: "failed"; stripeRefundId?: string; reason: string };

// Resolves a refund this process (or a webhook delivery reconciling an
// earlier "pending"/"requested" one) previously claimed. Fenced on the
// order's own current refundStatus: only "requested" or "pending" can be
// moved — never "succeeded" (a later, possibly out-of-order, event can
// never downgrade a refund already confirmed complete) and never
// "ambiguous" directly (an ambiguous attempt must first be re-claimed via
// claimAmbiguousRetry, which moves it to "requested" — this keeps there
// being exactly one path into a definite result, not two).
export async function applyRefundResult(
  collection: Collection<Order>,
  id: string,
  result: RefundResult
): Promise<Order | undefined> {
  const updatedAt = nowIso();

  const setFields: Partial<Order> =
    result.status === "failed"
      ? {
          refundStatus: "failed",
          refundFailureReason: result.reason,
          ...(result.stripeRefundId ? { stripeRefundId: result.stripeRefundId } : {}),
          refundUpdatedAt: updatedAt,
          updatedAt,
        }
      : {
          refundStatus: result.status,
          stripeRefundId: result.stripeRefundId,
          refundedAmount: result.amount,
          refundedCurrency: result.currency,
          refundUpdatedAt: updatedAt,
          updatedAt,
        };

  const updated = await collection.findOneAndUpdate(
    { id, refundStatus: { $in: ["requested", "pending"] } },
    { $set: setFields },
    { returnDocument: "after", projection: { _id: 0 } }
  );
  return updated ?? undefined;
}

// Marks a claimed attempt as ambiguous — used when the Stripe API call
// itself throws (network error, timeout, or any other exception) rather
// than returning a definite result. Deliberately distinct from "failed":
// we do not know whether Stripe ever received or processed the request,
// so a later retry must reuse this exact attempt (same refundAttemptId,
// same idempotency key) rather than starting fresh — see
// claimAmbiguousRetry and refundService.ts.
export async function markRefundAttemptAmbiguous(
  collection: Collection<Order>,
  id: string,
  reason: string
): Promise<Order | undefined> {
  const updatedAt = nowIso();
  const updated = await collection.findOneAndUpdate(
    { id, refundStatus: "requested" },
    {
      $set: {
        refundStatus: "ambiguous",
        refundFailureReason: reason,
        refundUpdatedAt: updatedAt,
        updatedAt,
      },
    },
    { returnDocument: "after", projection: { _id: 0 } }
  );
  return updated ?? undefined;
}
