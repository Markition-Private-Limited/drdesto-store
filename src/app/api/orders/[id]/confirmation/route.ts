import { NextResponse } from "next/server";
import { getOrderForConfirmation } from "@/lib/ordersStore";
import { isLockedOut, recordFailedAttempt, clearAttempts } from "@/lib/loginRateLimit";

const GENERIC_ERROR = "We couldn't verify this order.";

function getClientKey(request: Request): string {
  const forwardedFor = request.headers.get("x-forwarded-for");
  return `confirm:${forwardedFor?.split(",")[0]?.trim() || "unknown"}`;
}

// Public, but requires the order id AND the exact Stripe Checkout Session
// id attached to that order (delivered via success_url's
// {CHECKOUT_SESSION_ID} placeholder) before anything is returned — the
// same session-id binding the webhook already enforces before any
// payment-state mutation. Returns only a narrow, display-safe projection:
// never email, phone, address, Stripe ids, or the idempotency
// key/fingerprint. A wrong id and a right id with a mismatched or missing
// session id produce the exact same generic response, so this endpoint
// can't be used to probe whether an order id exists or to guess session
// ids. This endpoint never writes anything — payment status is read-only
// here, exactly as stored in the database; it is only ever changed by the
// webhook (see stripeWebhookProcessor.ts).
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const clientKey = getClientKey(request);

  const lockout = isLockedOut(clientKey);
  if (lockout.locked) {
    const minutes = Math.ceil(lockout.retryAfterMs / 60000);
    return NextResponse.json(
      { error: `Too many attempts. Please try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` },
      { status: 429 }
    );
  }

  const { id } = await params;
  const sessionId = new URL(request.url).searchParams.get("session_id") ?? "";

  if (!id.trim() || !sessionId.trim()) {
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 400 });
  }

  try {
    const result = await getOrderForConfirmation(id, sessionId);
    if (!result) {
      recordFailedAttempt(clientKey);
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 404 });
    }
    clearAttempts(clientKey);
    return NextResponse.json({ order: result });
  } catch {
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
  }
}
