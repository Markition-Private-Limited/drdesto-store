import { NextResponse, after } from "next/server";
import type Stripe from "stripe";
import { getStripe } from "@/lib/stripe";
import {
  getOrderById,
  markOrderPaid,
  markOrderPaymentNotCompleted,
  applyOrderRefundResult,
} from "@/lib/ordersStore";
import {
  claimStripeEvent,
  renewStripeEventLease,
  completeStripeEvent,
  releaseStripeEvent,
  DEFAULT_LEASE_MS,
} from "@/lib/stripeEvents";
import { processStripeEvent, type ProcessorDeps } from "@/lib/stripeWebhookProcessor";
import { attemptPaidConfirmationEmail } from "@/lib/email";

const deps: ProcessorDeps = {
  claim: claimStripeEvent,
  renew: renewStripeEventLease,
  complete: completeStripeEvent,
  release: releaseStripeEvent,
  getOrder: getOrderById,
  markPaid: markOrderPaid,
  markNotCompleted: markOrderPaymentNotCompleted,
  sendPaidConfirmation: attemptPaidConfirmationEmail,
  applyRefundResult: applyOrderRefundResult,
  // Lets the paid-confirmation email run after this response is sent
  // (via Vercel's waitUntil, under next/server's after()) instead of
  // inside the request's own response time — see the comment in
  // stripeWebhookProcessor.ts's handlePaidSession for why.
  scheduleAfterResponse: after,
  leaseMs: DEFAULT_LEASE_MS,
};

export async function POST(request: Request) {
  const signature = request.headers.get("stripe-signature");
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!signature || !webhookSecret) {
    return NextResponse.json({ error: "Webhook is not configured." }, { status: 400 });
  }

  const rawBody = await request.text();

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch {
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }

  const result = await processStripeEvent(event, deps);
  return NextResponse.json(result.body, { status: result.httpStatus });
}
