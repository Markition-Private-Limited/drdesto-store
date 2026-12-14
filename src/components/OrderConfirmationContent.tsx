"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import { Check, Clock, AlertTriangle } from "lucide-react";
import Footer from "@/components/Footer";
import type { CartItem } from "@/context/CartContext";
import {
  ORDER_CONFIRMATION_STORAGE_KEY,
  CHECKOUT_ATTEMPT_STORAGE_KEY,
  type OrderConfirmationData,
} from "@/lib/orderReview";

type LiveStatus = { id: string; paymentStatus: string | null } | null;

// What the server returns from the session-id-verified /confirmation
// endpoint — deliberately narrower than OrderConfirmationData: no email,
// phone, or address, since that endpoint never exposes them.
type VerifiedConfirmation = {
  id: string;
  status: string;
  paymentStatus: string | null;
  customerName: string;
  items: CartItem[];
  subtotal: number;
  fee: number;
  feeLabel: string;
  total: number;
};

// "local": a COD/bank-transfer order, confirmed on this same device in the
// same tab with no redirect away and back — OrderReviewContent.tsx writes
// the real order's data here synchronously before navigating, so this is
// already genuine data, not a guess.
// "verified": reached via Stripe's success_url, so the order was fetched
// and verified against the database by session id — works regardless of
// sessionStorage, device, or browser.
// "failed": neither a local record nor a server verification succeeded —
// there is no real order data to show, so none is fabricated.
type ConfirmationView =
  | { kind: "loading" }
  | { kind: "local"; data: OrderConfirmationData }
  | { kind: "verified"; data: VerifiedConfirmation }
  | { kind: "failed" };

function parsePrice(price: string): number {
  const n = parseFloat(price.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function formatAmount(n: number): string {
  return n.toFixed(n % 1 === 0 ? 0 : 2);
}

export default function OrderConfirmationContent() {
  const searchParams = useSearchParams();
  const [view, setView] = useState<ConfirmationView>({ kind: "loading" });
  const [liveStatus, setLiveStatus] = useState<LiveStatus>(null);

  useEffect(() => {
    const orderIdParam = searchParams.get("orderId");
    const sessionId = searchParams.get("session_id");

    // Stripe-return path: a session_id is present, so the order is looked
    // up and verified server-side against the database — sessionStorage
    // (same-device, same-tab only) is never relied on here, since the
    // whole point of this path is to work even when it's empty, cleared,
    // or the customer returns on a different device/browser. Payment
    // status is never trusted from the URL either — it comes back from
    // this verified server read, never a hardcoded fallback or URL-shape
    // check, and is never written by this page.
    if (orderIdParam) {
      // Any orderId in the URL means this is (or claims to be) a
      // Stripe-return visit — once an orderId is present, this path is
      // authoritative and never falls through to local/COD sessionStorage
      // below, even if session_id is missing or empty. A genuine COD
      // confirmation never carries an orderId in the URL at all (see
      // OrderReviewContent.tsx's bare `router.push("/checkout/confirmation")`),
      // so this can't misclassify a real COD visit.
      if (!sessionId) {
        let cancelled = false;
        Promise.resolve().then(() => {
          if (!cancelled) setView({ kind: "failed" });
        });
        return () => {
          cancelled = true;
        };
      }

      let cancelled = false;
      fetch(
        `/api/orders/${encodeURIComponent(orderIdParam)}/confirmation?session_id=${encodeURIComponent(sessionId)}`
      )
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (cancelled) return;
          if (json?.order) {
            setView({ kind: "verified", data: json.order });
            // Only ever clear the retry key on a server-confirmed "paid"
            // status for this exact order — the same rule the local/COD
            // path below applies.
            if (json.order.id === orderIdParam && json.order.paymentStatus === "paid") {
              try {
                sessionStorage.removeItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
              } catch {
                // ignore storage errors
              }
            }
          } else {
            setView({ kind: "failed" });
          }
        })
        .catch(() => {
          if (!cancelled) setView({ kind: "failed" });
        });
      return () => {
        cancelled = true;
      };
    }

    // COD / bank transfer / other non-Stripe path. The sessionStorage read
    // itself is synchronous, but the resulting setState calls are deferred
    // to a microtask (matching the Stripe-return branch's async shape)
    // rather than called directly in the effect body.
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;

      let localData: OrderConfirmationData | null = null;
      try {
        const raw = sessionStorage.getItem(ORDER_CONFIRMATION_STORAGE_KEY);
        if (raw) localData = JSON.parse(raw) as OrderConfirmationData;
      } catch {
        // ignore corrupt storage
      }

      if (!localData) {
        setView({ kind: "failed" });
        return;
      }
      setView({ kind: "local", data: localData });

      // Live payment-status check for the COD/bank-transfer path, using
      // the email the customer entered on this same device/tab (safe to
      // use here — it's their own locally-stored data, not read from the
      // URL or shown to a different visitor). Never clears the retry key
      // except on a server-confirmed "paid" status for this exact order.
      if (!localData.orderNumber || !localData.email) return;
      const orderNumber = localData.orderNumber;
      fetch(`/api/orders/${encodeURIComponent(orderNumber)}/status?email=${encodeURIComponent(localData.email)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (cancelled) return;
          setLiveStatus(json);
          if (json?.id === orderNumber && json?.paymentStatus === "paid") {
            try {
              sessionStorage.removeItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
            } catch {
              // ignore storage errors
            }
          }
        })
        .catch(() => {
          if (!cancelled) setLiveStatus(null);
        });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const display =
    view.kind === "local"
      ? {
          orderNumber: view.data.orderNumber,
          customerName: view.data.customerName,
          email: view.data.email as string | null,
          country: view.data.country as string | null,
          items: view.data.items,
          subtotal: view.data.subtotal,
          fee: view.data.fee,
          feeLabel: view.data.feeLabel,
          total: view.data.total,
        }
      : view.kind === "verified"
        ? {
            orderNumber: view.data.id,
            customerName: view.data.customerName,
            email: null as string | null,
            country: null as string | null,
            items: view.data.items,
            subtotal: view.data.subtotal,
            fee: view.data.fee,
            feeLabel: view.data.feeLabel,
            total: view.data.total,
          }
        : null;

  const totalQty = display?.items.reduce((sum, item) => sum + item.qty, 0) ?? 0;
  const firstItemName = display?.items[0]?.name ?? "";

  const paymentStatus =
    view.kind === "verified" ? view.data.paymentStatus : view.kind === "local" ? liveStatus?.paymentStatus ?? null : null;
  const paymentBanner =
    paymentStatus === "paid"
      ? { Icon: Check, text: "Payment confirmed.", className: "text-gold" }
      : paymentStatus === "awaiting_payment"
        ? {
            Icon: Clock,
            text: "Payment pending — we'll update you once it's confirmed.",
            className: "text-ink/60",
          }
        : paymentStatus === "payment_failed" || paymentStatus === "expired"
          ? {
              Icon: AlertTriangle,
              text: "Payment was not completed. Please contact us or try again.",
              className: "text-red-600",
            }
          : null;

  return (
    <div className="flex min-h-full flex-col bg-cream">
      <header className="border-b border-ink/10">
        <div className="mx-auto flex max-w-[1800px] items-center justify-between px-6 py-6 sm:px-10">
          <Link href="/shop" className="text-sm text-ink/70 transition-colors hover:text-ink">
            &larr; Continue shopping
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
          <p className="text-xs tracking-[0.25em] text-ink/50">CHECKOUT / PROTOTYPE</p>
        </div>
      </header>

      <main className="flex-1">
        {view.kind === "loading" && (
          <div className="mx-auto max-w-[1800px] px-6 py-24 text-center sm:px-10">
            <p className="text-sm text-ink/60">Verifying your order&hellip;</p>
          </div>
        )}

        {view.kind === "failed" && (
          <div className="mx-auto max-w-[1800px] px-6 py-24 sm:px-10">
            <div className="mx-auto max-w-[560px] text-center">
              <AlertTriangle className="mx-auto text-ink/40" size={28} strokeWidth={2} />
              <h1 className="mt-6 font-display text-4xl text-ink">
                We couldn&apos;t verify this order.
              </h1>
              <p className="mt-4 text-sm leading-relaxed text-ink/60">
                This can happen if the confirmation link is incomplete, expired, or was
                opened on a different device. If you completed a payment, your order is
                safe — please check your email receipt, or look it up below.
              </p>
              <div className="mt-8 flex flex-col gap-4 sm:flex-row sm:justify-center">
                <Link
                  href="/track-order"
                  className="flex items-center justify-center bg-ink px-8 py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80"
                >
                  TRACK YOUR ORDER
                </Link>
                <Link
                  href="/contact"
                  className="flex items-center justify-center border border-ink px-8 py-4 text-xs font-semibold tracking-[0.2em] text-ink transition-colors hover:bg-ink hover:text-cream"
                >
                  CONTACT US
                </Link>
              </div>
            </div>
          </div>
        )}

        {display && (
          <div className="mx-auto max-w-[1800px] px-6 pt-10 pb-24 sm:px-10">
            <div className="grid grid-cols-1 gap-12 lg:grid-cols-[1fr_440px]">
              <div className="max-w-[640px]">
                <p className="text-xs tracking-[0.2em] text-ink/40">
                  ILLUSTRATIVE CHECKOUT &middot; {firstItemName.toUpperCase()} &middot;{" "}
                  {totalQty} ITEM{totalQty > 1 ? "S" : ""}
                </p>
                <p className="mt-6 text-xs font-semibold tracking-[0.3em] text-gold">
                  YOUR ORDER
                </p>
                <h1 className="mt-4 font-display text-5xl text-ink sm:text-6xl">
                  Order confirmation
                </h1>
                <p className="mt-4 text-base text-ink/60">
                  A few considered steps, then back to your day.
                </p>

                <Check className="mt-14 text-gold" size={28} strokeWidth={2} />

                <h2 className="mt-6 font-display text-4xl leading-snug text-ink">
                  Thank you for shopping with us.
                </h2>
                <p className="mt-4 text-base text-ink/60">
                  Your order confirmation will appear here.
                </p>

                <p className="mt-8 text-xs font-semibold tracking-[0.3em] text-gold">
                  ORDER #{display.orderNumber}
                </p>
                <p className="mt-4 text-sm leading-relaxed text-ink/60">
                  We&apos;ve received your order and our team will begin preparing it
                  shortly.
                </p>

                {paymentBanner && (
                  <div className={`mt-4 flex items-center gap-2 text-sm ${paymentBanner.className}`}>
                    <paymentBanner.Icon size={15} strokeWidth={2} />
                    {paymentBanner.text}
                  </div>
                )}

                <div className="mt-8 flex flex-col gap-4 sm:flex-row">
                  <Link
                    href="/shop"
                    className="flex items-center justify-center bg-ink px-8 py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80"
                  >
                    CONTINUE SHOPPING
                  </Link>
                  <Link
                    href={`/track-order?orderId=${encodeURIComponent(display.orderNumber)}`}
                    className="flex items-center justify-center border border-ink px-8 py-4 text-xs font-semibold tracking-[0.2em] text-ink transition-colors hover:bg-ink hover:text-cream"
                  >
                    TRACK ORDER
                  </Link>
                </div>

                <div className="mt-14 space-y-6">
                  <div>
                    <p className="text-sm text-ink/60">Customer information</p>
                    <p className="mt-1 text-sm text-ink">
                      {display.customerName}
                      {display.email ? ` · ${display.email}` : ""}
                    </p>
                  </div>
                  {display.country && (
                    <div>
                      <p className="text-sm text-ink/60">Delivery address</p>
                      <p className="mt-1 text-sm text-ink">
                        Your entered address &middot; {display.country}
                      </p>
                    </div>
                  )}
                </div>
              </div>

              <div className="h-fit bg-cream-dark p-8 lg:mt-10">
                <p className="text-xs font-semibold tracking-[0.3em] text-gold">
                  YOUR BEAUTY BAG
                </p>

                <div className="mt-6 space-y-6">
                  {display.items.map((item) => (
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
                  <p className="text-xl text-ink">{formatAmount(display.subtotal)}</p>
                </div>

                {display.fee > 0 && (
                  <div className="mt-4 flex items-center justify-between text-sm">
                    <span className="text-ink/60">{display.feeLabel}</span>
                    <span className="text-ink">AED {formatAmount(display.fee)}</span>
                  </div>
                )}

                <div className="mt-4 flex items-center justify-between text-sm">
                  <span className="text-ink/60">Delivery</span>
                  <span className="text-ink/60">To be confirmed</span>
                </div>
                <div className="mt-3 flex items-center justify-between text-sm">
                  <span className="text-ink/60">Tax</span>
                  <span className="text-ink/60">Where applicable</span>
                </div>

                <p className="mt-6 text-xs leading-relaxed text-ink/40">
                  Final total is confirmed once delivery and any applicable taxes have
                  been calculated.
                </p>
              </div>
            </div>
          </div>
        )}
      </main>
      <Footer />
    </div>
  );
}
