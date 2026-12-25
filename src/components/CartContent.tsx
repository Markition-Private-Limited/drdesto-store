"use client";

import { useEffect } from "react";
import Image from "next/image";
import Link from "next/link";
import { Heart, Minus, Plus, ShoppingBag } from "lucide-react";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import Reveal from "@/components/Reveal";
import { useCart } from "@/context/CartContext";
import { SHIPPING_FEE } from "@/lib/orderReview";

function parsePrice(price: string): number {
  const n = parseFloat(price.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function formatAmount(n: number): string {
  return n.toFixed(n % 1 === 0 ? 0 : 2);
}

export default function CartContent() {
  const { items, updateQty, removeItem, getMaxQty, notices, refreshStock } = useCart();

  useEffect(() => {
    refreshStock();
  }, [refreshStock]);

  // A line is blocked when its product is unavailable / out of stock.
  const isBlocked = (href: string) => getMaxQty(href) === 0;
  const hasBlockedItems = items.some((item) => isBlocked(item.href));

  const subtotal = items.reduce(
    (sum, item) => (isBlocked(item.href) ? sum : sum + parsePrice(item.price) * item.qty),
    0
  );

  return (
    <div className="flex min-h-full flex-col bg-white">
      <Navbar />
      <main className="flex-1">
        <div className="mx-auto max-w-[1800px] px-6 pt-10 pb-20 sm:px-10">
          <p className="text-xs font-semibold tracking-[0.3em] text-gold">YOUR BEAUTY BAG</p>
          <h1 className="mt-4 font-display text-4xl text-ink sm:text-5xl">
            Your everyday, considered.
          </h1>
          <p className="mt-4 text-base text-ink/60">Review your selected beauty essential.</p>

          {items.length === 0 ? (
            <Reveal className="mt-20 flex flex-col items-center justify-center border border-ink/10 bg-white py-20 text-center">
              <ShoppingBag size={32} strokeWidth={1.25} className="text-ink/30" />
              <p className="mt-6 font-display text-2xl text-ink">Your beauty bag is empty.</p>
              <p className="mt-2 text-sm text-ink/50">
                Explore the collection and find something you&rsquo;ll love.
              </p>
              <Link
                href="/shop"
                className="mt-8 inline-flex w-fit items-center bg-ink px-8 py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-colors hover:bg-gold"
              >
                SHOP ALL
              </Link>
            </Reveal>
          ) : (
            <div className="mt-14 grid grid-cols-1 gap-12 lg:grid-cols-[1fr_440px]">
              <div className="mx-auto flex w-full max-w-[820px] flex-col gap-10 sm:gap-6">
                {items.map((item) => (
                  <Reveal key={item.href} className="grid grid-cols-[96px_1fr] gap-4 sm:grid-cols-[200px_1fr] sm:gap-6">
                    <Link
                      href={item.href}
                      className="relative aspect-[320/400] w-full max-w-[96px] overflow-hidden sm:max-w-[200px]"
                    >
                      <Image
                        src={item.image}
                        alt={item.name}
                        fill
                        sizes="250px"
                        className="object-contain"
                        unoptimized={item.image.startsWith("/api/images/")}
                      />
                    </Link>

                    <div className="flex flex-col sm:pt-3">
                      <p className="text-[10px] font-semibold tracking-[0.2em] text-gold sm:text-xs sm:tracking-[0.3em]">
                        {item.brand}
                      </p>
                      <Link href={item.href}>
                        <h2 className="mt-1 font-display text-base leading-snug text-ink transition-colors hover:text-gold sm:mt-2 sm:text-xl">
                          {item.name}
                        </h2>
                      </Link>
                      <p className="mt-2 text-sm text-ink sm:mt-3 sm:text-base">{item.price}</p>

                      {(() => {
                        const max = getMaxQty(item.href);
                        const blocked = max === 0;
                        const atMax = max !== undefined && item.qty >= max;
                        const btn =
                          "px-2 py-1.5 text-ink/50 transition-colors hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-ink/50 sm:px-2.5 sm:py-2";
                        return (
                          <>
                            <div className="mt-3 flex w-fit items-center border border-ink/20 sm:mt-4">
                              <button
                                type="button"
                                onClick={() => updateQty(item.href, item.qty - 1)}
                                disabled={blocked || item.qty <= 1}
                                className={btn}
                                aria-label="Decrease quantity"
                              >
                                <Minus size={12} className="sm:hidden" />
                                <Minus size={12} className="hidden sm:block" />
                              </button>
                              <span className="w-7 text-center text-xs text-ink sm:w-8 sm:text-sm">{item.qty}</span>
                              <button
                                type="button"
                                onClick={() => updateQty(item.href, item.qty + 1)}
                                disabled={blocked || atMax}
                                className={btn}
                                aria-label="Increase quantity"
                              >
                                <Plus size={12} className="sm:hidden" />
                                <Plus size={12} className="hidden sm:block" />
                              </button>
                            </div>
                            {blocked ? (
                              <p className="mt-2 text-xs text-red-700/80">
                                This product is currently unavailable. Remove it to continue to checkout.
                              </p>
                            ) : notices[item.href] ? (
                              <p className="mt-2 text-xs text-red-700/80">{notices[item.href]}</p>
                            ) : atMax ? (
                              <p className="mt-2 text-xs text-ink/50">
                                Maximum available quantity ({max}) selected.
                              </p>
                            ) : null}
                          </>
                        );
                      })()}

                      <div className="mt-3 flex items-center gap-4 sm:mt-4 sm:gap-5">
                        <button
                          type="button"
                          onClick={() => removeItem(item.href)}
                          className="text-xs text-ink/50 underline-offset-2 transition-colors hover:text-ink hover:underline sm:text-sm"
                        >
                          Remove
                        </button>
                        <button
                          type="button"
                          className="flex items-center gap-1 text-xs text-ink/50 transition-colors hover:text-ink sm:gap-1 sm:text-sm"
                        >
                          <Heart size={12} strokeWidth={1.5} className="sm:hidden" />
                          <Heart size={12} strokeWidth={1.5} className="hidden sm:block" />
                          Save for later
                        </button>
                      </div>
                    </div>
                  </Reveal>
                ))}

                <Link
                  href="/shop"
                  className="mt-4 flex w-full items-center justify-center border border-ink py-4 text-xs font-semibold tracking-[0.2em] text-ink transition-colors hover:bg-ink hover:text-cream"
                >
                  CONTINUE SHOPPING
                </Link>
              </div>

              <Reveal className="h-fit bg-cream p-8 sm:border sm:border-ink/10 sm:shadow-md">
                <p className="text-xs font-semibold tracking-[0.3em] text-gold">ORDER SUMMARY</p>

                {items.length > 1 && (
                  <div className="mt-6 flex flex-col gap-4">
                    {items.map((item) => (
                      <div key={item.href} className="flex items-start justify-between gap-4">
                        <p className="text-sm text-ink">{item.name}</p>
                        <p className="shrink-0 text-right text-sm text-ink/50">
                          AED {item.price.replace(/[^0-9.]/g, "")} &middot; Quantity {item.qty}
                        </p>
                      </div>
                    ))}
                  </div>
                )}

                <div
                  className={`flex items-center justify-between ${
                    items.length > 1 ? "mt-6 border-t border-ink/10 pt-6" : "mt-6"
                  }`}
                >
                  <p className="text-sm text-ink">Items subtotal &nbsp;&middot;&nbsp; AED</p>
                  <p className="text-xl text-ink">{formatAmount(subtotal)}</p>
                </div>

                <div className="mt-6 border-t border-ink/10 pt-6">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-ink/60">Shipping</span>
                    <span className="text-ink">AED {formatAmount(SHIPPING_FEE)}</span>
                  </div>
                </div>

                <div className="mt-6 flex items-center justify-between border-t border-ink/10 pt-6">
                  <p className="text-sm text-ink">Estimated total &nbsp;&middot;&nbsp; AED</p>
                  <p className="text-xl text-ink">{formatAmount(subtotal + SHIPPING_FEE)}</p>
                </div>
                <p className="mt-2 text-xs text-ink/40">
                  Cash on delivery adds an AED 20 fee at checkout.
                </p>

                {hasBlockedItems ? (
                  <>
                    <span
                      aria-disabled="true"
                      className="mt-8 flex w-full cursor-not-allowed items-center justify-center bg-ink/30 py-4 text-xs font-semibold tracking-[0.2em] text-cream"
                    >
                      PROCEED TO CHECKOUT
                    </span>
                    <p className="mt-3 text-xs text-red-700/80">
                      Remove unavailable items to continue to checkout.
                    </p>
                  </>
                ) : (
                  <Link
                    href="/checkout"
                    className="mt-8 flex w-full items-center justify-center bg-ink py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80"
                  >
                    PROCEED TO CHECKOUT
                  </Link>
                )}
              </Reveal>
            </div>
          )}
        </div>
      </main>
      <Footer />
    </div>
  );
}
