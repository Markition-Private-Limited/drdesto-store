import { NextResponse, after } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_SESSION_COOKIE, isValidSessionToken } from "@/lib/adminAuth";
import {
  getOrderById,
  updateOrderStatus,
  claimOrderRefundAttempt,
  applyOrderRefundResult,
  markOrderRefundAttemptAmbiguous,
} from "@/lib/ordersStore";
import { isOrderStatus, type Order } from "@/lib/orderFormat";
import { attemptStatusUpdateEmail } from "@/lib/email";
import { getStripe } from "@/lib/stripe";
import { attemptOrderRefund, type RefundServiceDeps, type RefundAttemptOutcome } from "@/lib/refundService";

export const refundDeps: RefundServiceDeps = {
  claim: claimOrderRefundAttempt,
  applyResult: applyOrderRefundResult,
  markAmbiguous: markOrderRefundAttemptAmbiguous,
  createStripeRefund: async ({ paymentIntentId, idempotencyKey, orderId, attemptId }) => {
    const refund = await getStripe().refunds.create(
      // metadata.orderId and metadata.attemptId let the webhook correlate an
      // async refund-status-change event back to this order AND this exact
      // attempt — so a stale webhook for a superseded attempt is safely
      // ignored. See stripeWebhookProcessor.ts's handleRefundUpdated.
      { payment_intent: paymentIntentId, metadata: { orderId, attemptId } },
      { idempotencyKey }
    );
    return {
      id: refund.id,
      status: refund.status,
      amount: refund.amount,
      currency: refund.currency,
      failure_reason: refund.failure_reason,
    };
  },
};

async function isAuthenticated(): Promise<boolean> {
  const cookieStore = await cookies();
  return isValidSessionToken(cookieStore.get(ADMIN_SESSION_COOKIE)?.value);
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const order = await getOrderById(id);
  if (!order) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json({ order });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;

  const body = await request.json().catch(() => null);
  const status = (body as Record<string, unknown> | null)?.status;
  if (!isOrderStatus(status)) {
    return NextResponse.json({ error: "Invalid status." }, { status: 400 });
  }

  const result = await updateOrderStatus(id, status);

  if (result.outcome === "not_found") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  // Only a genuine transition ever triggers a refund attempt or a
  // notification — "unchanged" (the admin re-saving the status the order
  // already has) never does either. In particular, this means a refund is
  // only ever attempted once per cancellation, exactly when the order's
  // status actually moves into "cancelled" — never on a second PATCH that
  // merely re-saves "cancelled" on an order already in that state (that
  // call reports "unchanged" and reaches none of this).
  if (result.outcome === "unchanged") {
    return NextResponse.json({ order: result.order });
  }

  let order: Order = result.order;
  let refundOutcome: RefundAttemptOutcome | null = null;

  if (order.status === "cancelled") {
    // Awaited inline, unlike the notification email below: the admin
    // needs to know right away whether the refund actually succeeded,
    // is still pending at Stripe, or failed — reporting success
    // optimistically and finding out later would be exactly the kind of
    // silent-failure this feature must avoid.
    refundOutcome = await attemptOrderRefund(order.id, refundDeps);
    order = refundOutcome.order ?? order;
  }

  // Scheduled via after() rather than awaited inline so a slow Resend
  // call never delays this response — see the same pattern (and the
  // reasoning for it) in src/lib/stripeWebhookProcessor.ts. Uses the
  // final `order` (post-refund-attempt, if one was made), so the email's
  // wording is never built from a stale pre-refund snapshot.
  const newStatus = order.status;
  const emailOrder = order;
  after(async () => {
    try {
      await attemptStatusUpdateEmail(emailOrder, newStatus);
    } catch (err) {
      console.error(`Admin order status update: notification email failed for order ${emailOrder.id}:`, err);
    }
  });

  const refundResponse =
    refundOutcome === null
      ? undefined
      : refundOutcome.outcome === "not_eligible"
        ? { attempted: false as const, reason: refundOutcome.reason }
        : refundOutcome.outcome === "failed"
          ? { attempted: true as const, status: "failed" as const, error: refundOutcome.reason }
          : refundOutcome.outcome === "ambiguous"
            ? { attempted: true as const, status: "ambiguous" as const, error: refundOutcome.reason }
            : { attempted: true as const, status: refundOutcome.outcome as "succeeded" | "pending" };

  return NextResponse.json({ order, ...(refundResponse ? { refund: refundResponse } : {}) });
}
