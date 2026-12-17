import { NextResponse } from "next/server";
import {
  createOrder,
  attachStripeSession,
  markOrderPaymentNotCompleted,
  deleteUnattachedOrder,
  getOrderByIdempotencyKey,
  computeIdempotencyFingerprint,
} from "@/lib/ordersStore";
import { parseCheckoutInput, type Order } from "@/lib/orderFormat";
import { calculateVerifiedOrder } from "@/lib/checkoutPricing";
import { getInitialPaymentStatusForLabel } from "@/lib/paymentMethods";
import { getStripe } from "@/lib/stripe";
import { parsePrice } from "@/lib/productFormat";
import { isLockedOut, recordFailedAttempt } from "@/lib/loginRateLimit";
import { attemptOrderConfirmationEmail } from "@/lib/email";

function toFils(aed: number): number {
  return Math.round(aed * 100);
}

// attemptOrderConfirmationEmail already catches every error it can raise
// internally and never throws — this wrapper is a second, defensive layer
// at the actual call site, so a bug or an unexpected throw inside the
// email module can still never fail order creation or change what this
// route returns to the customer.
async function safeAttemptOrderConfirmationEmail(order: Order): Promise<void> {
  try {
    await attemptOrderConfirmationEmail(order);
  } catch (err) {
    console.error(`Order-confirmation email attempt failed for order ${order.id}:`, err);
  }
}

// Separate key prefix ("order:") so this never shares a lockout with admin
// login ("<ip>") or order tracking ("track:"/"status:"). Reuses the same
// in-memory limiter as the rest of the app — see loginRateLimit.ts for why
// that's only a first line of defense: it resets on every server restart
// and, in a serverless deployment (e.g. Vercel), is NOT shared across
// instances, so a single client could in practice get a fresh limit per
// instance it happens to land on. It still meaningfully raises the bar
// against casual scripted flooding of order creation on a given instance.
function getClientKey(request: Request): string {
  const forwardedFor = request.headers.get("x-forwarded-for");
  return `order:${forwardedFor?.split(",")[0]?.trim() || "unknown"}`;
}

// Creates the Stripe Checkout Session for an order (new, or an existing
// "awaiting_payment" order being retried). Stripe's own idempotency key is
// derived from `order.id`, which is now stable across retries of the same
// idempotency key, so a retry here returns the already-created session
// instead of creating a second one.
async function createStripeSessionForOrder(order: Order, origin: string) {
  const stripe = getStripe();

  const lineItems = order.items.map((item) => ({
    price_data: {
      currency: "aed",
      product_data: { name: item.name },
      unit_amount: toFils(parsePrice(item.price)),
    },
    quantity: item.qty,
  }));

  // Charged as its own line item (not folded into subtotal) so Stripe
  // actually collects the same amount included in order.total below —
  // order.shipping is only set on orders created after shipping existed
  // (see SHIPPING_FEE in checkoutPricing.ts); older pending orders simply
  // have no shipping line, matching the total they were created with.
  if (order.shipping) {
    lineItems.push({
      price_data: {
        currency: "aed",
        product_data: { name: "Shipping" },
        unit_amount: toFils(order.shipping),
      },
      quantity: 1,
    });
  }

  if (order.fee > 0) {
    lineItems.push({
      price_data: {
        currency: "aed",
        product_data: { name: order.feeLabel || "Fee" },
        unit_amount: toFils(order.fee),
      },
      quantity: 1,
    });
  }

  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      line_items: lineItems,
      success_url: `${origin}/checkout/confirmation?orderId=${order.id}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/checkout/review`,
      customer_email: order.email,
      client_reference_id: order.id,
      metadata: { orderId: order.id },
    },
    { idempotencyKey: `checkout-session-${order.id}` }
  );

  // Stripe did create a session object but gave us nothing to redirect the
  // customer to — the customer can never reach it, so it's exactly as
  // unusable as one that was never recorded. Expire it (best-effort) before
  // treating this as a failure.
  if (!session.url) {
    await safeExpireStripeSession(session.id);
    throw new Error("Stripe session has no redirect URL.");
  }

  // A real, usable Stripe Checkout Session now exists. If recording its id
  // on the order fails, nothing in our database will ever reference it —
  // expire it (best-effort) so it can never be completed, then rethrow so
  // the caller never returns this checkoutUrl or treats the order as
  // placed.
  try {
    await attachStripeSession(order.id, session.id);
  } catch (err) {
    await safeExpireStripeSession(session.id);
    throw err;
  }

  return session;
}

// Best-effort only: never lets a failure to expire mask or replace the
// original error that triggered this cleanup attempt. Logs only the
// Stripe session id (not sensitive) and the error's own message/name —
// never request/response bodies, which could contain customer details.
async function safeExpireStripeSession(sessionId: string): Promise<void> {
  try {
    await getStripe().checkout.sessions.expire(sessionId);
  } catch (err) {
    console.error(
      `Failed to expire orphaned Stripe Checkout Session ${sessionId}:`,
      err instanceof Error ? err.message : "unknown error"
    );
  }
}

// Shared cleanup for a card order whose Stripe Checkout Session could not
// be created or recorded: removes the order so no "placed" order is left
// behind in MongoDB or the admin dashboard. Falls back to the old, visible
// "payment could not be started" marking only if the delete didn't match
// anything — i.e. the order was no longer in the pristine state this
// cleanup expects, which should never happen in practice (nothing else
// touches a fresh "awaiting_payment" order with no stripeSessionId in the
// brief window between createOrder and this call) but is handled rather
// than silently ignored if it ever does.
async function cleanupFailedCardOrder(id: string): Promise<void> {
  const deleted = await deleteUnattachedOrder(id);
  if (!deleted) {
    await markOrderPaymentNotCompleted(id, "session_creation_failed");
  }
}

// Shared by both ways an "existing order" can surface: a direct lookup by
// idempotency key before any new order is created, and losing a concurrent
// insert race inside createOrder. Both paths run the exact same fingerprint
// comparison before the existing order is ever trusted or reused.
async function handleExistingOrderRetry(
  existing: Order,
  fingerprint: string,
  request: Request
): Promise<NextResponse> {
  if (existing.idempotencyFingerprint !== fingerprint) {
    return NextResponse.json(
      {
        error:
          "This checkout session no longer matches your cart or details. Please restart checkout.",
      },
      { status: 409 }
    );
  }

  if (existing.paymentStatus !== "awaiting_payment") {
    // Already resolved (paid, cod, bank transfer, failed, expired, or any
    // other terminal/non-card state) — never reopen a Stripe session for it.
    // Ensures the order_confirmation delivery row exists and attempts it
    // here too (not only on fresh creation below) — an idempotent retry of
    // an existing COD/bank/check order must still get its email even if
    // the original request crashed before the delivery row was ever
    // created. attemptOrderConfirmationEmail is a no-op for card/paid
    // orders and never throws.
    await safeAttemptOrderConfirmationEmail(existing);
    return NextResponse.json({ order: existing }, { status: 200 });
  }

  const origin = request.headers.get("origin") ?? new URL(request.url).origin;
  try {
    const session = await createStripeSessionForOrder(existing, origin);
    return NextResponse.json(
      { checkoutUrl: session.url, order: { id: existing.id } },
      { status: 200 }
    );
  } catch (err) {
    console.error("Stripe checkout session creation failed:", err);
    await cleanupFailedCardOrder(existing.id);
    return NextResponse.json(
      {
        error:
          "Card payments are temporarily unavailable. Your order has not been placed. Please try again later or choose another payment method.",
      },
      { status: 502 }
    );
  }
}

export async function POST(request: Request) {
  const clientKey = getClientKey(request);
  const lockout = isLockedOut(clientKey);
  if (lockout.locked) {
    const minutes = Math.ceil(lockout.retryAfterMs / 60000);
    return NextResponse.json(
      { error: `Too many attempts. Please try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` },
      { status: 429 }
    );
  }
  recordFailedAttempt(clientKey);

  const body = await request.json().catch(() => null);
  if (body === null) {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const parsed = parseCheckoutInput(body);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  const fingerprint = computeIdempotencyFingerprint(parsed.value);

  // Look up an existing order for this idempotency key BEFORE doing any
  // fresh product/stock validation — a genuine retry should return what was
  // already decided for the first attempt, not re-run pricing/stock checks
  // that could legitimately differ (e.g. stock sold out in between) and
  // produce a confusing result for what is, from the customer's side, the
  // same submission.
  const existingByKey = await getOrderByIdempotencyKey(parsed.value.idempotencyKey);
  if (existingByKey) {
    return handleExistingOrderRetry(existingByKey, fingerprint, request);
  }

  const calculated = await calculateVerifiedOrder(parsed.value);
  if (!calculated.ok) {
    // The losing side of a concurrent request for the same idempotency key
    // can fail this check (e.g. stock changed between the pre-check above
    // and now) even though the winning request already created the order.
    // Re-check before surfacing the error, so a genuine concurrent retry
    // still gets its existing order back — through the same fingerprint
    // check and Stripe handling as any other existing-order match — rather
    // than a confusing stock/pricing error.
    const raceWinner = await getOrderByIdempotencyKey(parsed.value.idempotencyKey);
    if (raceWinner) {
      return handleExistingOrderRetry(raceWinner, fingerprint, request);
    }
    return NextResponse.json({ error: calculated.error }, { status: 400 });
  }

  const paymentStatus = getInitialPaymentStatusForLabel(parsed.value.paymentLabel);

  let created;
  try {
    created = await createOrder(calculated.value, fingerprint, paymentStatus);
  } catch {
    return NextResponse.json({ error: "Order could not be placed." }, { status: 500 });
  }

  if (!created.isNew) {
    // Lost a concurrent race to another request with the same idempotency
    // key — run the exact same existing-order handling as the pre-check
    // above rather than treating this as a fresh order.
    return handleExistingOrderRetry(created.order, fingerprint, request);
  }

  const order = created.order;

  // COD / Bank transfer / Check — no Stripe involved. Attempt the
  // order_confirmation email inline, awaited, before responding — never
  // fire-and-forget. Any failure here is already caught inside
  // attemptOrderConfirmationEmail and never propagates, so it can never
  // fail order creation or change the order's payment status.
  if (order.paymentStatus !== "awaiting_payment") {
    await safeAttemptOrderConfirmationEmail(order);
    return NextResponse.json({ order }, { status: 201 });
  }

  // Card — create a Stripe Checkout Session for the server-verified total.
  const origin = request.headers.get("origin") ?? new URL(request.url).origin;
  try {
    const session = await createStripeSessionForOrder(order, origin);
    return NextResponse.json(
      { checkoutUrl: session.url, order: { id: order.id } },
      { status: 201 }
    );
  } catch (err) {
    console.error("Stripe checkout session creation failed:", err);
    await cleanupFailedCardOrder(order.id);
    return NextResponse.json(
      {
        error:
          "Card payments are temporarily unavailable. Your order has not been placed. Please try again later or choose another payment method.",
      },
      { status: 502 }
    );
  }
}
