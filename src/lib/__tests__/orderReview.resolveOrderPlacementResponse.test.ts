import { describe, it, expect } from "vitest";
import { resolveOrderPlacementResponse } from "@/lib/orderReview";

// Pure-logic regression coverage for OrderReviewContent.tsx's response
// handling, extracted so it's testable without a DOM/component-test
// harness (this project has none). Proves the customer-facing contract:
// a card order whose Stripe Checkout Session could not be created must
// resolve to "error" (never "redirect" or "placed"), carrying the
// server's own message — see src/app/api/orders/route.ts's
// cleanupFailedCardOrder/createStripeSessionForOrder, which is what
// actually produces that message in production.
describe("resolveOrderPlacementResponse", () => {
  it("a successful card checkout resolves to redirect with the Stripe Checkout URL", () => {
    const outcome = resolveOrderPlacementResponse(
      { ok: true },
      { checkoutUrl: "https://checkout.stripe.com/cs_test_1", order: { id: "DDS-ABC123" } }
    );
    expect(outcome).toEqual({
      kind: "redirect",
      checkoutUrl: "https://checkout.stripe.com/cs_test_1",
      orderId: "DDS-ABC123",
    });
  });

  it("a failed card checkout (Stripe session creation failure) resolves to error with the server's exact message, never redirect", () => {
    const serverMessage =
      "Card payments are temporarily unavailable. Your order has not been placed. Please try again later or choose another payment method.";
    const outcome = resolveOrderPlacementResponse({ ok: false }, { error: serverMessage });
    expect(outcome).toEqual({ kind: "error", message: serverMessage });
  });

  it("any non-ok response resolves to error, surfacing the server's message verbatim rather than a generic string", () => {
    const outcome = resolveOrderPlacementResponse(
      { ok: false },
      { error: "This checkout session no longer matches your cart or details. Please restart checkout." }
    );
    expect(outcome).toEqual({
      kind: "error",
      message: "This checkout session no longer matches your cart or details. Please restart checkout.",
    });
  });

  it("falls back to a generic message only when the server gave no error text at all", () => {
    expect(resolveOrderPlacementResponse({ ok: false }, null)).toEqual({
      kind: "error",
      message: "We couldn't place your order. Please try again.",
    });
    expect(resolveOrderPlacementResponse({ ok: false }, {})).toEqual({
      kind: "error",
      message: "We couldn't place your order. Please try again.",
    });
  });

  it("a successful COD/bank-transfer/check order (no checkoutUrl) resolves to placed", () => {
    const outcome = resolveOrderPlacementResponse({ ok: true }, { order: { id: "DDS-COD001" } });
    expect(outcome).toEqual({ kind: "placed", orderNumber: "DDS-COD001" });
  });

  it("a malformed success response (ok but missing order) resolves to error, not placed or redirect", () => {
    expect(resolveOrderPlacementResponse({ ok: true }, {})).toEqual({
      kind: "error",
      message: "We couldn't place your order. Please try again.",
    });
    expect(
      resolveOrderPlacementResponse({ ok: true }, { checkoutUrl: "https://checkout.stripe.com/cs_test_1" })
    ).toEqual({
      kind: "error",
      message: "We couldn't place your order. Please try again.",
    });
  });
});
