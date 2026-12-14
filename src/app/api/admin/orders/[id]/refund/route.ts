import { NextResponse, after } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_SESSION_COOKIE, isValidSessionToken } from "@/lib/adminAuth";
import { getOrderById } from "@/lib/ordersStore";
import { attemptOrderRefund } from "@/lib/refundService";
import { refundDeps } from "@/app/api/admin/orders/[id]/route";
import { attemptStatusUpdateEmail } from "@/lib/email";

async function isAuthenticated(): Promise<boolean> {
  const cookieStore = await cookies();
  return isValidSessionToken(cookieStore.get(ADMIN_SESSION_COOKIE)?.value);
}

// POST /api/admin/orders/[id]/refund
//
// Retries a refund for a cancelled, Stripe-paid order whose previous attempt
// definitively failed ("failed") or whose outcome was genuinely ambiguous
// ("ambiguous" — same-attempt-id key reused, never a new one). Never changes
// the order's cancellation status — the order stays cancelled regardless of
// the refund outcome. Never reuses a fresh key for an ambiguous outcome.
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const order = await getOrderById(id);

  if (!order) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }

  if (order.status !== "cancelled") {
    return NextResponse.json(
      { error: "Only cancelled orders are eligible for a refund retry." },
      { status: 409 }
    );
  }

  // Reject every ineligible refundStatus. The claimRefundAttempt call below
  // is the atomic gate that actually enforces these, but we surface clear
  // HTTP errors here before reaching it so the UI shows something useful.
  const rs = order.refundStatus;
  if (rs === "succeeded") {
    return NextResponse.json({ error: "This order has already been refunded." }, { status: 409 });
  }
  if (rs === "requested" || rs === "pending") {
    return NextResponse.json(
      { error: "A refund is already in progress for this order. Please wait for it to complete." },
      { status: 409 }
    );
  }
  // "failed" and "ambiguous" are the only resting states that allow a retry —
  // "failed" = new attempt, "ambiguous" = same-key retry. Both go through the
  // same attemptOrderRefund path, which handles the distinction internally.
  if (rs !== "failed" && rs !== "ambiguous" && rs !== undefined) {
    return NextResponse.json({ error: "This order is not eligible for a refund retry." }, { status: 409 });
  }

  if (order.paymentLabel !== "Credit / Debit Cards") {
    return NextResponse.json(
      { error: "Only card orders can be refunded via Stripe. Cash-on-delivery, bank transfer, and check orders must be refunded manually." },
      { status: 409 }
    );
  }

  if (!order.stripePaymentIntentId) {
    return NextResponse.json(
      { error: "This order has no Stripe payment reference and cannot be refunded automatically." },
      { status: 409 }
    );
  }

  if (order.paymentStatus !== "paid") {
    return NextResponse.json(
      { error: "Only orders that have been successfully paid can be refunded." },
      { status: 409 }
    );
  }

  const refundOutcome = await attemptOrderRefund(id, refundDeps);
  const refundedOrder = refundOutcome.outcome !== "not_eligible" ? refundOutcome.order : order;

  // Notify the customer of the updated refund status after a successful
  // retry — deferred via after() so a slow Resend call never delays the
  // admin's response, same as the main status-update route.
  if (refundOutcome.outcome === "succeeded" || refundOutcome.outcome === "pending") {
    const emailOrder = refundedOrder;
    after(async () => {
      try {
        await attemptStatusUpdateEmail(emailOrder, emailOrder.status);
      } catch (err) {
        console.error(`Refund retry: notification email failed for order ${emailOrder.id}:`, err);
      }
    });
  }

  if (refundOutcome.outcome === "not_eligible") {
    // The claim failed — the order's state didn't match what we just read
    // (concurrent request won the race). Return current state.
    return NextResponse.json(
      {
        error: "Refund retry not eligible.",
        reason: refundOutcome.reason,
        order: refundedOrder,
      },
      { status: 409 }
    );
  }

  const refundResponse =
    refundOutcome.outcome === "failed"
      ? { attempted: true as const, status: "failed" as const, error: refundOutcome.reason }
      : refundOutcome.outcome === "ambiguous"
        ? { attempted: true as const, status: "ambiguous" as const, error: refundOutcome.reason }
        : { attempted: true as const, status: refundOutcome.outcome as "succeeded" | "pending" };

  return NextResponse.json({ order: refundedOrder, refund: refundResponse });
}
