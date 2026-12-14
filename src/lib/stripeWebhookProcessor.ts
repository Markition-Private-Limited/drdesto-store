import crypto from "crypto";
import type Stripe from "stripe";
import type { Order } from "@/lib/orderFormat";
import type { PaymentTransitionOutcome } from "@/lib/ordersStore";
import type { ClaimOutcome } from "@/lib/stripeEvents";
import type { RefundResult } from "@/lib/refundTransitions";

// Everything the processor needs from the outside world, injected so tests
// can supply mocks instead of a real database/Stripe connection. Production
// wiring lives in src/app/api/stripe/webhook/route.ts.
export type ProcessorDeps = {
  claim: (eventId: string, ownerToken: string, leaseMs: number) => Promise<ClaimOutcome>;
  renew: (eventId: string, ownerToken: string, leaseMs: number) => Promise<boolean>;
  complete: (eventId: string, ownerToken: string) => Promise<boolean>;
  release: (eventId: string, ownerToken: string) => Promise<boolean>;
  getOrder: (id: string) => Promise<Order | undefined>;
  markPaid: (
    id: string,
    info: { paymentIntentId: string; amount: number; currency: string }
  ) => Promise<PaymentTransitionOutcome>;
  markNotCompleted: (
    id: string,
    status: "payment_failed" | "expired" | "session_creation_failed"
  ) => Promise<PaymentTransitionOutcome>;
  // Sends the paid_confirmation email. Called only after a verified
  // payment has been durably recorded (see handlePaidSession) — never for
  // an unpaid, expired, failed, or identity-mismatched event. Must not
  // throw in a way that affects the webhook's own response; any error is
  // caught locally where this is called, not here.
  sendPaidConfirmation: (order: Order) => Promise<void>;
  // Reconciles an async refund-status change reported by Stripe (see
  // handleRefundUpdated) into the order's own refundStatus. Shares the
  // exact same fencing rules as refundTransitions.applyRefundResult: only
  // ever moves an order out of "requested"/"pending", never "succeeded".
  applyRefundResult: (id: string, result: RefundResult) => Promise<Order | undefined>;
  // Schedules work to run after the webhook's HTTP response has already
  // been sent, so a slow or stalled downstream call (Resend's API, an
  // extra MongoDB round trip) can never add to the webhook's own response
  // latency or push it past Stripe's/the platform's timeout — which would
  // otherwise risk Stripe treating a successfully-processed event as
  // failed and retrying it unnecessarily. Production wiring passes
  // `after` from "next/server" (backed by Vercel's waitUntil, so the work
  // still runs to completion); tests pass a synchronous stub that awaits
  // the callback immediately, so assertions stay deterministic.
  scheduleAfterResponse: (fn: () => Promise<void> | void) => void;
  leaseMs: number;
  generateOwnerToken?: () => string;
};

export type ProcessResult =
  | { httpStatus: 200; body: { received: true; duplicate?: true } }
  | { httpStatus: 500; body: { error: string } };

// Thrown internally when a worker discovers, right before mutating, that
// it no longer owns the event's lease. Caught specially in
// processStripeEvent so this is acknowledged to Stripe as a (harmless)
// duplicate rather than surfaced as a failure needing a retry — another
// worker already owns, and is responsible for, this delivery.
class LeaseLostError extends Error {
  constructor() {
    super("Lost the event lease before mutating the order.");
    this.name = "LeaseLostError";
  }
}

// Thrown when the verified session's id doesn't match the order's own
// stored stripeSessionId (including when the order has none stored yet).
// Never caught specially — it's handled exactly like a missing order: a
// clearly logged, retryable failure, never a silent success.
class SessionIdMismatchError extends Error {
  constructor(orderId: string, expected: string | undefined, actual: string) {
    super(
      `Stripe webhook: session id mismatch for order "${orderId}" ` +
        `(order has "${expected ?? "none"}", event has "${actual}").`
    );
    this.name = "SessionIdMismatchError";
  }
}

function assertSessionIdMatches(orderId: string, order: Order, session: Stripe.Checkout.Session): void {
  if (!order.stripeSessionId || order.stripeSessionId !== session.id) {
    throw new SessionIdMismatchError(orderId, order.stripeSessionId, session.id);
  }
}

function orderIdFromSession(session: Stripe.Checkout.Session): string | null {
  return session.metadata?.orderId ?? session.client_reference_id ?? null;
}

function logTransitionOutcome(action: string, orderId: string, result: PaymentTransitionOutcome): void {
  switch (result.outcome) {
    case "updated":
      console.log(`Stripe webhook: order ${orderId} transitioned (${action}).`);
      return;
    case "already_paid":
      console.log(`Stripe webhook: order ${orderId} was already paid — ${action} event is a no-op.`);
      return;
    case "not_found":
      // We already checked the order exists before calling this — seeing
      // this means it vanished in between (e.g. a concurrent deletion).
      console.error(`Stripe webhook: order ${orderId} vanished during ${action} transition.`);
      return;
    case "unexpected_state":
      console.error(
        `Stripe webhook: order ${orderId} was in an unexpected payment status for ${action}; left unchanged.`
      );
      return;
  }
}

async function handlePaidSession(
  session: Stripe.Checkout.Session,
  deps: ProcessorDeps,
  eventId: string,
  ownerToken: string
): Promise<void> {
  const orderId = orderIdFromSession(session);
  if (!orderId) return;

  const order = await deps.getOrder(orderId);
  if (!order) {
    // Missing order is now a retryable failure, not a silent no-op — see
    // the outer catch in processStripeEvent. This matters once Preview and
    // Production use separate databases: an event whose order genuinely
    // isn't in *this* database should fail loudly and retry/eventually
    // show up as a failed delivery in Stripe's dashboard, not succeed
    // silently while doing nothing.
    throw new Error(`Stripe webhook: unknown order id "${orderId}"`);
  }

  // Identity binding: the order id in the event's metadata isn't enough on
  // its own — the order must also have this exact Checkout Session
  // recorded against it (set by attachStripeSession when the session was
  // created). A missing or mismatched stored session id is treated the
  // same as a missing order: a clearly logged, retryable failure, never a
  // silent success — it must never reach the mutation below.
  assertSessionIdMatches(orderId, order, session);

  // Never trust the webhook's own claim of success in isolation — verify
  // the session really is paid, then verify the amount and currency match
  // what the server itself calculated for this order, before mutating
  // anything. Unchanged from before this change.
  if (session.payment_status !== "paid") return;

  const expectedAmountFils = Math.round(order.total * 100);
  if (session.amount_total !== expectedAmountFils || session.currency !== "aed") {
    console.error(
      `Stripe webhook: amount/currency mismatch for order ${orderId} ` +
        `(expected ${expectedAmountFils} aed, got ${session.amount_total} ${session.currency})`
    );
    return;
  }

  const stillOwn = await deps.renew(eventId, ownerToken, deps.leaseMs);
  if (!stillOwn) {
    throw new LeaseLostError();
  }

  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? "";

  const result = await deps.markPaid(orderId, {
    paymentIntentId,
    amount: session.amount_total ?? 0,
    currency: session.currency ?? "aed",
  });
  logTransitionOutcome("paid", orderId, result);

  // Both "updated" (this event just transitioned the order) and
  // "already_paid" (a prior delivery already did — including a crash that
  // happened after markPaid committed but before this email attempt ever
  // ran) attempt the paid_confirmation email. The delivery's own claim
  // fencing (see src/lib/email.ts) makes this safe to call every time
  // without risking a duplicate send — it's exactly what lets a webhook
  // retry recover from that crash window. Never reached for "not_found"
  // or "unexpected_state".
  //
  // Scheduled via scheduleAfterResponse rather than awaited inline: the
  // payment transition above has already committed, so the webhook can
  // (and should) respond to Stripe immediately. Awaiting the full
  // Resend round trip here would add the email's latency directly to the
  // webhook's own response time, risking a platform/Stripe timeout on an
  // otherwise-successful event — which would make Stripe retry an event
  // that already succeeded, and could cause this exact symptom: the order
  // correctly shows "Paid" (markPaid already committed) while the
  // confirmation email never gets attempted or logged, because the
  // function was torn down before the send ever ran. Caught locally
  // inside the scheduled callback: an email failure here must never undo
  // the payment transition above or turn this webhook into a 500
  // response — see the outer try/catch in processStripeEvent, which this
  // is deliberately kept out of.
  if (result.outcome === "updated" || result.outcome === "already_paid") {
    const order = result.order;
    deps.scheduleAfterResponse(async () => {
      try {
        await deps.sendPaidConfirmation(order);
      } catch (err) {
        console.error(`Stripe webhook: paid-confirmation email failed for order ${orderId}:`, err);
      }
    });
  }
}

async function handleUnpaidSession(
  session: Stripe.Checkout.Session,
  status: "payment_failed" | "expired",
  deps: ProcessorDeps,
  eventId: string,
  ownerToken: string
): Promise<void> {
  const orderId = orderIdFromSession(session);
  if (!orderId) return;

  const order = await deps.getOrder(orderId);
  if (!order) {
    throw new Error(`Stripe webhook: unknown order id "${orderId}"`);
  }

  assertSessionIdMatches(orderId, order, session);

  const stillOwn = await deps.renew(eventId, ownerToken, deps.leaseMs);
  if (!stillOwn) {
    throw new LeaseLostError();
  }

  // markNotCompleted only transitions an order that is still
  // "awaiting_payment" — if a paid event has already (even out of order)
  // moved it to "paid", this is a safe, correctly-refused no-op.
  const result = await deps.markNotCompleted(orderId, status);
  logTransitionOutcome(status, orderId, result);
}

// Thrown when a refund event's order id (from its own metadata — refunds
// have no client_reference_id) doesn't resolve to an order, or resolves to
// one whose stored stripeRefundId doesn't match this exact refund. Handled
// identically to a missing/mismatched order elsewhere in this file: a
// clearly logged, retryable failure, never a silent success — this must
// never reach the mutation below, so a refund event can never be used to
// alter the wrong order's refund state.
class RefundIdentityMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefundIdentityMismatchError";
  }
}

function refundResultFromStripeStatus(refund: Stripe.Refund): RefundResult {
  if (refund.status === "succeeded") {
    return { status: "succeeded", stripeRefundId: refund.id, amount: refund.amount, currency: refund.currency };
  }
  if (refund.status === "pending" || refund.status === "requires_action") {
    return { status: "pending", stripeRefundId: refund.id, amount: refund.amount, currency: refund.currency };
  }
  return {
    status: "failed",
    stripeRefundId: refund.id,
    reason: refund.failure_reason || `Stripe reported refund status "${refund.status ?? "null"}".`,
  };
}

// Reconciles an asynchronous refund-status change (a refund that was
// "pending" at creation time later settling as succeeded or failed, or a
// refund's recorded status being corrected by Stripe). Deliberately never
// creates or initiates a refund itself — that only ever happens via
// refundService.attemptOrderRefund, called from the admin order-status
// route. This handler only ever reconciles the result of a refund that
// already exists.
async function handleRefundUpdated(
  refund: Stripe.Refund,
  deps: ProcessorDeps,
  eventId: string,
  ownerToken: string
): Promise<void> {
  const orderId = refund.metadata?.orderId;
  if (!orderId) return;

  // Identity binding — requires both orderId AND attemptId. The attemptId is
  // what links this webhook event to this order's current attempt, not just
  // to the order. Without it we cannot know which attempt this event belongs
  // to, so we treat it as unverifiable and throw (retryable) rather than
  // apply it blindly. Any refund our code creates will always have attemptId
  // in its metadata (see the createStripeRefund call in route.ts).
  const attemptId = refund.metadata?.attemptId;
  if (!attemptId) {
    throw new RefundIdentityMismatchError(
      `Stripe refund webhook: missing attemptId in refund metadata for order "${orderId}" ` +
        `(refund "${refund.id}"). Cannot verify which attempt this event belongs to.`
    );
  }

  const order = await deps.getOrder(orderId);
  if (!order) {
    throw new RefundIdentityMismatchError(`Stripe refund webhook: unknown order id "${orderId}"`);
  }

  // Stale-event guard: if the event's attemptId doesn't match the order's
  // current refundAttemptId, this event was for a superseded attempt and must
  // be safely ignored — not retried (retrying would never help, since the
  // order has moved on). Log and return normally so processStripeEvent calls
  // complete() and acks 200 to Stripe, preventing infinite retries.
  if (order.refundAttemptId !== attemptId) {
    console.log(
      `Stripe refund webhook: stale event for order "${orderId}" — ` +
        `event has attemptId "${attemptId}", order has "${order.refundAttemptId ?? "none"}". Ignoring.`
    );
    return;
  }

  // Secondary defensive check: if the order already has a stripeRefundId
  // recorded AND it differs from this refund's id despite a matching
  // attemptId, something is genuinely inconsistent — throw rather than apply
  // potentially wrong data.
  if (order.stripeRefundId && order.stripeRefundId !== refund.id) {
    throw new RefundIdentityMismatchError(
      `Stripe refund webhook: refund id mismatch for order "${orderId}" despite matching attemptId ` +
        `(order has refundId "${order.stripeRefundId}", event has "${refund.id}"). Unexpected inconsistency.`
    );
  }

  const stillOwn = await deps.renew(eventId, ownerToken, deps.leaseMs);
  if (!stillOwn) {
    throw new LeaseLostError();
  }

  const result = await deps.applyRefundResult(orderId, refundResultFromStripeStatus(refund));
  if (!result) {
    // Not an error — applyRefundResult's own fencing (only "requested"/
    // "pending" can be moved) means this is a no-op exactly when the
    // refund was already reconciled by an earlier delivery of this or a
    // later event, or (in principle) already reached "succeeded" via some
    // other path. Nothing further to do either way.
    console.log(`Stripe refund webhook: order ${orderId} refund reconciliation was a no-op (already resolved).`);
    return;
  }
  console.log(`Stripe refund webhook: order ${orderId} refund reconciled to "${result.refundStatus}".`);
}

function defaultGenerateOwnerToken(): string {
  return crypto.randomUUID();
}

export async function processStripeEvent(event: Stripe.Event, deps: ProcessorDeps): Promise<ProcessResult> {
  const ownerToken = (deps.generateOwnerToken ?? defaultGenerateOwnerToken)();

  let claimOutcome: ClaimOutcome;
  try {
    claimOutcome = await deps.claim(event.id, ownerToken, deps.leaseMs);
  } catch (err) {
    console.error("Stripe webhook: failed to claim event:", err);
    return { httpStatus: 500, body: { error: "Webhook handling error." } };
  }

  if (!claimOutcome.claimed) {
    return { httpStatus: 200, body: { received: true, duplicate: true } };
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        await handlePaidSession(event.data.object as Stripe.Checkout.Session, deps, event.id, ownerToken);
        break;
      }
      case "checkout.session.async_payment_failed": {
        await handleUnpaidSession(
          event.data.object as Stripe.Checkout.Session,
          "payment_failed",
          deps,
          event.id,
          ownerToken
        );
        break;
      }
      case "checkout.session.expired": {
        await handleUnpaidSession(
          event.data.object as Stripe.Checkout.Session,
          "expired",
          deps,
          event.id,
          ownerToken
        );
        break;
      }
      // Stripe documents "refund.updated" as the event that covers status
      // updates for every refund, regardless of payment method — the
      // correct primary source for reconciliation. "charge.refund.updated"
      // is kept alongside it purely as additional compatibility coverage:
      // Stripe's older, payment-method-scoped refund-update event, in case
      // it's still configured on the Dashboard's webhook endpoint for some
      // payment methods. Both carry the same Stripe.Refund object shape
      // and are handled identically — see handleRefundUpdated. Receiving
      // both for the same underlying refund update is itself safe: each
      // is its own Stripe event id, so the claim/complete lease machinery
      // treats a second one as an ordinary (even if redundant) delivery,
      // and applyRefundResult's own fencing makes the second write a
      // harmless no-op once the first has already resolved it.
      case "refund.updated":
      case "charge.refund.updated": {
        await handleRefundUpdated(event.data.object as Stripe.Refund, deps, event.id, ownerToken);
        break;
      }
      default:
        break;
    }
  } catch (err) {
    if (err instanceof LeaseLostError) {
      // Another worker now owns this event and is responsible for it —
      // nothing was mutated, so there's nothing to release or retry here.
      return { httpStatus: 200, body: { received: true, duplicate: true } };
    }
    console.error("Stripe webhook handling error:", err);
    try {
      await deps.release(event.id, ownerToken);
    } catch (releaseErr) {
      console.error("Stripe webhook: failed to release lease after error:", releaseErr);
    }
    return { httpStatus: 500, body: { error: "Webhook handling error." } };
  }

  try {
    await deps.complete(event.id, ownerToken);
  } catch (err) {
    // The order mutation above already succeeded (or was safely declined)
    // — failing to record completion only risks a redundant future retry,
    // which every mutation here is already safe to receive again. Log and
    // still acknowledge success.
    console.error("Stripe webhook: failed to mark event completed:", err);
  }

  return { httpStatus: 200, body: { received: true } };
}

// Re-exported for tests that want to assert on the error type without
// importing it from deep inside this module's internals.
export { LeaseLostError, SessionIdMismatchError, RefundIdentityMismatchError };
