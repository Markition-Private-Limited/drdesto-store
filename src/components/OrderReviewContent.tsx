"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import Footer from "@/components/Footer";
import {
  ORDER_CONFIRMATION_STORAGE_KEY,
  ORDER_REVIEW_STORAGE_KEY,
  CHECKOUT_ATTEMPT_STORAGE_KEY,
  resolveOrderPlacementResponse,
  type OrderReviewData,
} from "@/lib/orderReview";

type ReviewView =
  | { kind: "loading" }
  | { kind: "data"; data: OrderReviewData }
  | { kind: "empty" };

function parsePrice(price: string): number {
  const n = parseFloat(price.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function formatAmount(n: number): string {
  return n.toFixed(n % 1 === 0 ? 0 : 2);
}

export default function OrderReviewContent() {
  const router = useRouter();
  const [view, setView] = useState<ReviewView>({ kind: "loading" });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      try {
        const raw = sessionStorage.getItem(ORDER_REVIEW_STORAGE_KEY);
        if (raw) {
          setView({ kind: "data", data: JSON.parse(raw) as OrderReviewData });
          return;
        }
      } catch {
        // fall through to the empty state below
      }
      setView({ kind: "empty" });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (view.kind === "loading") {
    return (
      <div className="flex min-h-full flex-col items-center justify-center bg-cream py-24">
        <p className="text-sm text-ink/50">Loading your order…</p>
      </div>
    );
  }

  if (view.kind === "empty") {
    return (
      <div className="flex min-h-full flex-col bg-cream">
        <main className="flex-1">
          <div className="mx-auto max-w-lg px-6 py-24 text-center">
            <p className="text-xs font-semibold tracking-[0.3em] text-gold">ORDER REVIEW</p>
            <h1 className="mt-4 font-display text-4xl text-ink">
              We couldn&rsquo;t find your order details.
            </h1>
            <p className="mt-4 text-base text-ink/60">
              Please start again from your cart.
            </p>
            <Link
              href="/cart"
              className="mt-8 inline-block bg-ink px-8 py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80"
            >
              BACK TO CART
            </Link>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  const data = view.data;
  const totalQty = data.items.reduce((sum, item) => sum + item.qty, 0);
  const firstItemName = data.items[0]?.name ?? "";

  const handlePlaceOrder = async () => {
    setSubmitting(true);
    setError("");

    let res: Response;
    let json: { error?: string; checkoutUrl?: string; order?: { id: string } } | null;
    try {
      res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      json = await res.json().catch(() => null);
    } catch {
      // Network-level failure — never reached the server at all. Stay on
      // this page; never a success/confirmation state for a request that
      // never got a response.
      setError("We couldn't place your order. Please check your connection and try again.");
      setSubmitting(false);
      return;
    }

    const outcome = resolveOrderPlacementResponse(res, json);

    if (outcome.kind === "error") {
      // Covers every failure case, including a card order whose Stripe
      // Checkout Session could not be created: stay on this page, show the
      // server's own message (verbatim — e.g. the card-specific
      // "temporarily unavailable" text from src/app/api/orders/route.ts),
      // and never redirect anywhere, confirmation page included.
      setError(outcome.message);
      setSubmitting(false);
      return;
    }

    if (outcome.kind === "redirect") {
      // Card payment: hand off to Stripe's hosted checkout page. Save the
      // real order's confirmation data now, keyed by its actual id — the
      // same sessionStorage write the "placed" branch below does — so that
      // when Stripe's success_url brings the browser back to
      // /checkout/confirmation, that page finds the real order instead of
      // falling back to its hardcoded placeholder. This is a same-tab
      // round trip, so sessionStorage (scoped to the tab, not the origin)
      // survives the navigation to Stripe and back.
      try {
        sessionStorage.setItem(
          ORDER_CONFIRMATION_STORAGE_KEY,
          JSON.stringify({ ...data, orderNumber: outcome.orderId })
        );
      } catch {
        // ignore storage errors
      }
      // Leave `submitting` true — the browser is navigating away. Do NOT
      // clear the companion fingerprint record here — a checkout URL only
      // means a Stripe session was created, not that payment succeeded.
      // If the customer cancels or the payment fails, Stripe returns
      // them to /checkout/review (cancel_url) with this order still
      // "awaiting_payment"; they must be able to retry it with the same
      // idempotency key. It's cleared only once payment is actually
      // confirmed, in OrderConfirmationContent.tsx (reached via Stripe's
      // success_url only after a completed payment).
      window.location.href = outcome.checkoutUrl;
      return;
    }

    // outcome.kind === "placed": COD / bank transfer / check, or a
    // resolved retry of an already-placed order.
    try {
      sessionStorage.setItem(
        ORDER_CONFIRMATION_STORAGE_KEY,
        JSON.stringify({ ...data, orderNumber: outcome.orderNumber })
      );
      sessionStorage.removeItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    router.push("/checkout/confirmation");
  };

  return (
    <div className="flex min-h-full flex-col bg-cream">
      <header className="border-b border-ink/10">
        <div className="mx-auto flex max-w-[1800px] items-center justify-between px-6 py-6 sm:px-10">
          <Link href="/checkout" className="text-sm text-ink/70 transition-colors hover:text-ink">
            &larr; Back to checkout
          </Link>
          <Link href="/">
            <Image
              src="/logo.png"
              alt="Dr Desta Store — Cosmetic and Beauty"
              width={819}
              height={933}
              priority
              className="h-12 w-auto object-contain"
            />
          </Link>
        </div>
      </header>

      <main className="flex-1">
        <div className="mx-auto max-w-[1800px] px-6 pt-10 pb-24 sm:px-10">
          <div className="grid grid-cols-1 gap-12 lg:grid-cols-[1fr_440px]">
            <div className="max-w-[640px] space-y-8">
              <div>
                <p className="text-xs tracking-[0.2em] text-ink/40">
                  {firstItemName.toUpperCase()} &middot; {totalQty} ITEM
                  {totalQty > 1 ? "S" : ""}
                </p>
                <p className="mt-6 text-xs font-semibold tracking-[0.3em] text-gold">
                  YOUR ORDER
                </p>
                <h1 className="mt-4 font-display text-5xl text-ink sm:text-6xl">
                  Order review
                </h1>
                <p className="mt-4 text-base text-ink/60">
                  A few considered steps, then back to your day.
                </p>
              </div>

              <section>
                <p className="text-xs font-semibold tracking-[0.3em] text-gold">CUSTOMER</p>
                <p className="mt-4 text-sm text-ink">
                  {data.customerName} &middot; {data.email}
                </p>
              </section>

              <section className="border-t border-ink/10 pt-8">
                <p className="text-xs font-semibold tracking-[0.3em] text-gold">
                  SHIPPING ADDRESS
                </p>
                <p className="mt-4 text-sm text-ink">
                  {data.street}
                  {data.apartment ? `, ${data.apartment}` : ""}
                </p>
                <p className="mt-1 text-sm text-ink/40">
                  {data.city}, {data.state} &middot; {data.country}
                </p>
              </section>

              <section className="border-t border-ink/10 pt-8">
                <p className="text-xs font-semibold tracking-[0.3em] text-gold">DELIVERY</p>
                <p className="mt-4 text-sm text-ink">
                  Standard delivery &middot; AED {formatAmount(data.shipping ?? 0)}
                </p>
              </section>

              <section className="border-t border-ink/10 pt-8">
                <p className="text-xs font-semibold tracking-[0.3em] text-gold">PAYMENT</p>
                <p className="mt-4 text-sm text-ink">{data.paymentLabel}</p>
              </section>

              <div className="border-t border-ink/10 pt-8">
                <p className="text-xs leading-relaxed text-ink/40">
                  By placing your order, you agree to the Terms &amp; Conditions.
                </p>
              </div>

              {error && <p className="text-sm text-red-600">{error}</p>}

              <button
                type="button"
                onClick={handlePlaceOrder}
                disabled={submitting}
                className="w-full bg-ink py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80 disabled:opacity-50"
              >
                {submitting ? "PLACING ORDER..." : "PLACE ORDER"}
              </button>
            </div>

            <div className="h-fit bg-cream-dark p-8 lg:mt-10">
              <p className="text-xs font-semibold tracking-[0.3em] text-gold">
                YOUR BEAUTY BAG
              </p>

              <div className="mt-6 space-y-6">
                {data.items.map((item) => (
                  <div key={item.href}>
                    <h3 className="font-display text-xl leading-snug text-ink">
                      {item.name}
                    </h3>
                    <div className="mt-4 flex items-center justify-between text-sm">
                      <span className="text-ink/60">Quantity</span>
                      <span className="text-ink">{item.qty}</span>
                    </div>
                    <div className="mt-3 flex items-center justify-between text-sm">
                      <span className="text-ink/60">Unit price &nbsp;&middot;&nbsp; AED</span>
                      <span className="text-ink">{formatAmount(parsePrice(item.price))}</span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-6 flex items-center justify-between border-t border-ink/10 pt-6">
                <p className="text-sm text-ink">Items subtotal &nbsp;&middot;&nbsp; AED</p>
                <p className="text-xl text-ink">{formatAmount(data.subtotal)}</p>
              </div>

              <div className="mt-4 flex items-center justify-between text-sm">
                <span className="text-ink/60">Shipping</span>
                <span className="text-ink">AED {formatAmount(data.shipping ?? 0)}</span>
              </div>

              {data.fee > 0 && (
                <div className="mt-3 flex items-center justify-between text-sm">
                  <span className="text-ink/60">{data.feeLabel}</span>
                  <span className="text-ink">AED {formatAmount(data.fee)}</span>
                </div>
              )}

              <div className="mt-6 flex items-center justify-between border-t border-ink/10 pt-6">
                <p className="text-sm text-ink">Total</p>
                <p className="text-xl text-ink">AED {formatAmount(data.total)}</p>
              </div>
            </div>
          </div>
        </div>
      </main>
      <Footer />
    </div>
  );
}
