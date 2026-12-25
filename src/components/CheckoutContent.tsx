"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import Footer from "@/components/Footer";
import { useCart, type CartItem } from "@/context/CartContext";
import {
  ORDER_REVIEW_STORAGE_KEY,
  CHECKOUT_ATTEMPT_STORAGE_KEY,
  SHIPPING_FEE,
  type OrderReviewData,
  type CheckoutAttemptFingerprint,
} from "@/lib/orderReview";
import { PAYMENT_METHODS, type PaymentMethodId } from "@/lib/paymentMethods";

type FieldErrors = Partial<
  Record<
    "firstName" | "lastName" | "email" | "phone" | "street" | "city" | "state",
    string
  >
>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return <p className="mt-1.5 text-xs text-red-600">{message}</p>;
}

type CheckoutFingerprintFields = {
  customerName: string;
  email: string;
  phone: string;
  country: string;
  street: string;
  apartment: string;
  city: string;
  state: string;
  notes: string;
  paymentLabel: string;
  items: CartItem[];
};

// Deterministic, normalized representation of every order-affecting field —
// mirrors (but is independent of) the server's own fingerprint in
// ordersStore.ts. Used only to decide, client-side, whether a submission is
// an unchanged resubmission of the current attempt (reuse its idempotency
// key) or a changed one (mint a new key). Order-independent on items so
// re-rendering the cart in a different order doesn't look like a change.
function buildCheckoutFingerprint(fields: CheckoutFingerprintFields): string {
  const items = [...fields.items]
    .map((item) => ({ href: item.href, qty: item.qty }))
    .sort((a, b) => a.href.localeCompare(b.href));
  return JSON.stringify({
    customerName: fields.customerName.trim(),
    email: fields.email.trim().toLowerCase(),
    phone: fields.phone.trim(),
    country: fields.country.trim(),
    street: fields.street.trim(),
    apartment: fields.apartment.trim(),
    city: fields.city.trim(),
    state: fields.state.trim(),
    notes: fields.notes.trim(),
    paymentLabel: fields.paymentLabel,
    items,
  });
}

function parsePrice(price: string): number {
  const n = parseFloat(price.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function formatAmount(n: number): string {
  return n.toFixed(n % 1 === 0 ? 0 : 2);
}

export default function CheckoutContent() {
  const router = useRouter();
  const { items, hydrated } = useCart();
  const [shipToDifferent, setShipToDifferent] = useState(false);
  const [payment, setPayment] = useState<PaymentMethodId>("card");
  const [errors, setErrors] = useState<FieldErrors>({});

  const cartItems = items;
  const subtotal = cartItems.reduce(
    (sum, item) => sum + parsePrice(item.price) * item.qty,
    0
  );
  const selectedMethod = PAYMENT_METHODS.find((m) => m.id === payment)!;
  const codFee = "fee" in selectedMethod ? selectedMethod.fee : 0;
  const total = subtotal + SHIPPING_FEE + codFee;

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (cartItems.length === 0) return;

    const data = new FormData(e.currentTarget);
    const firstName = ((data.get("firstName") as string) || "").trim();
    const lastName = ((data.get("lastName") as string) || "").trim();
    const email = ((data.get("email") as string) || "").trim();
    const country = (data.get("country") as string) || "United Arab Emirates";
    const phone = ((data.get("phone") as string) || "").trim();
    const street = ((data.get("street") as string) || "").trim();
    const apartment = (data.get("apartment") as string) || "";
    const city = ((data.get("city") as string) || "").trim();
    const state = ((data.get("state") as string) || "").trim();
    const notes = (data.get("notes") as string) || "";

    // Client-side checks are for immediate feedback only — the server
    // (parseCheckoutInput) re-validates everything below regardless.
    const nextErrors: FieldErrors = {};
    if (!firstName) nextErrors.firstName = "First name is required.";
    if (!lastName) nextErrors.lastName = "Last name is required.";
    if (!email) nextErrors.email = "Email address is required.";
    else if (!EMAIL_RE.test(email)) nextErrors.email = "Enter a valid email address.";
    if (!phone) nextErrors.phone = "Phone number is required.";
    if (!street) nextErrors.street = "Street address is required.";
    if (!city) nextErrors.city = "Town / City is required.";
    if (!state) nextErrors.state = "State / County is required.";

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    setErrors({});

    const customerName = `${firstName} ${lastName}`.trim();
    const fingerprint = buildCheckoutFingerprint({
      customerName,
      email,
      phone,
      country,
      street,
      apartment,
      city,
      state,
      notes,
      paymentLabel: selectedMethod.label,
      items: cartItems,
    });

    // Reuse the previous attempt's idempotency key only if this submission's
    // normalized details are identical to the last one stored — an
    // unchanged resubmission (e.g. the customer went back from review
    // without changing anything). Any change to a meaningful field, a
    // missing/corrupt companion record, or a completed checkout (which
    // clears this on success — see OrderReviewContent.tsx) all fall through
    // to minting a fresh key.
    let idempotencyKey = crypto.randomUUID();
    try {
      const storedRaw = sessionStorage.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
      if (storedRaw) {
        const stored = JSON.parse(storedRaw) as CheckoutAttemptFingerprint;
        if (stored.idempotencyKey && stored.fingerprint === fingerprint) {
          idempotencyKey = stored.idempotencyKey;
        }
      }
    } catch {
      // corrupt/unavailable storage — fall back to the fresh key above
    }

    const payload: OrderReviewData = {
      customerName,
      email,
      phone,
      country,
      street,
      apartment,
      city,
      state,
      notes,
      paymentLabel: selectedMethod.label,
      items: cartItems,
      subtotal,
      shipping: SHIPPING_FEE,
      fee: codFee,
      feeLabel: selectedMethod.label,
      total,
      idempotencyKey,
    };

    try {
      sessionStorage.setItem(ORDER_REVIEW_STORAGE_KEY, JSON.stringify(payload));
      sessionStorage.setItem(
        CHECKOUT_ATTEMPT_STORAGE_KEY,
        JSON.stringify({ idempotencyKey, fingerprint, email } satisfies CheckoutAttemptFingerprint)
      );
    } catch {
      // ignore storage errors
    }

    router.push("/checkout/review");
  };

  return (
    <div className="flex min-h-full flex-col bg-cream">
      <header className="border-b border-ink/10">
        <div className="relative mx-auto flex max-w-[1800px] items-center justify-between px-6 py-6 sm:px-10">
          <Link href="/cart" className="text-sm text-ink/70 transition-colors hover:text-ink">
            &larr; Continue shopping
          </Link>
          <Link href="/" className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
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
          {hydrated && cartItems.length === 0 ? (
            <div className="mx-auto max-w-lg py-20 text-center">
              <p className="text-xs font-semibold tracking-[0.3em] text-gold">YOUR BAG IS EMPTY</p>
              <h1 className="mt-4 font-display text-4xl text-ink">Nothing to check out yet.</h1>
              <p className="mt-4 text-base text-ink/60">
                Add a few things you love, then come back here to complete your order.
              </p>
              <Link
                href="/shop"
                className="mt-8 inline-block bg-ink px-8 py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80"
              >
                CONTINUE SHOPPING
              </Link>
            </div>
          ) : (
          <form
            onSubmit={handleSubmit}
            className="grid grid-cols-1 gap-12 lg:grid-cols-[1fr_440px]"
          >
            <div className="max-w-[640px] space-y-12">
              <div>
                <p className="text-xs font-semibold tracking-[0.3em] text-gold">YOUR ORDER</p>
                <h1 className="mt-4 font-display text-5xl text-ink sm:text-6xl">Checkout</h1>
                <p className="mt-4 text-base text-ink/60">
                  Checkout as a guest, or sign in to your account.
                </p>
              </div>

              <section>
                <h2 className="font-display text-3xl text-ink">Contact</h2>
                <div className="mt-6">
                  <label htmlFor="email" className="text-sm text-ink">
                    Email address
                  </label>
                  <input
                    id="email"
                    name="email"
                    type="email"
                    placeholder="Email address"
                    className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink placeholder:text-ink/40 focus:border-ink focus:outline-none"
                  />
                  <FieldError message={errors.email} />
                </div>
              </section>

              <section>
                <h2 className="font-display text-3xl text-ink">Billing details</h2>
                <div className="mt-6 space-y-6">
                  <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                    <div>
                      <label htmlFor="firstName" className="text-sm text-ink">
                        First name
                      </label>
                      <input
                        id="firstName"
                        name="firstName"
                        type="text"
                        placeholder="First name"
                        className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink placeholder:text-ink/40 focus:border-ink focus:outline-none"
                      />
                      <FieldError message={errors.firstName} />
                    </div>
                    <div>
                      <label htmlFor="lastName" className="text-sm text-ink">
                        Last name
                      </label>
                      <input
                        id="lastName"
                        name="lastName"
                        type="text"
                        placeholder="Last name"
                        className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink placeholder:text-ink/40 focus:border-ink focus:outline-none"
                      />
                      <FieldError message={errors.lastName} />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="country" className="text-sm text-ink">
                      Country / Region
                    </label>
                    <input
                      id="country"
                      name="country"
                      type="text"
                      defaultValue="United Arab Emirates"
                      className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink focus:border-ink focus:outline-none"
                    />
                  </div>

                  <div>
                    <label htmlFor="street" className="text-sm text-ink">
                      Street address
                    </label>
                    <input
                      id="street"
                      name="street"
                      type="text"
                      placeholder="House number and street name"
                      className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink placeholder:text-ink/40 focus:border-ink focus:outline-none"
                    />
                    <FieldError message={errors.street} />
                  </div>

                  <div>
                    <label htmlFor="apartment" className="text-sm text-ink">
                      Apartment, suite, unit, etc.{" "}
                      <span className="text-ink/40">(optional)</span>
                    </label>
                    <input
                      id="apartment"
                      name="apartment"
                      type="text"
                      className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink focus:border-ink focus:outline-none"
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                    <div>
                      <label htmlFor="city" className="text-sm text-ink">
                        Town / City
                      </label>
                      <input
                        id="city"
                        name="city"
                        type="text"
                        className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink focus:border-ink focus:outline-none"
                      />
                      <FieldError message={errors.city} />
                    </div>
                    <div>
                      <label htmlFor="state" className="text-sm text-ink">
                        State / County
                      </label>
                      <input
                        id="state"
                        name="state"
                        type="text"
                        className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink focus:border-ink focus:outline-none"
                      />
                      <FieldError message={errors.state} />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="phone" className="text-sm text-ink">
                      Phone
                    </label>
                    <input
                      id="phone"
                      name="phone"
                      type="text"
                      placeholder="+971 •• ••• ••••"
                      className="mt-2 w-full border border-ink/20 bg-white px-4 py-3 text-sm text-ink placeholder:text-ink/40 focus:border-ink focus:outline-none"
                    />
                    <FieldError message={errors.phone} />
                  </div>

                  <label className="flex items-center gap-3 text-sm text-ink">
                    <input
                      type="checkbox"
                      checked={shipToDifferent}
                      onChange={(e) => setShipToDifferent(e.target.checked)}
                      className="h-4 w-4 accent-gold"
                    />
                    Ship to a different address?
                  </label>

                  {shipToDifferent && (
                    <div className="border border-ink/10 bg-white p-6">
                      <p className="text-sm text-ink/60">
                        Shipping address fields would appear here.
                      </p>
                    </div>
                  )}

                  <div>
                    <label htmlFor="notes" className="text-sm text-ink">
                      Order notes <span className="text-ink/40">(optional)</span>
                    </label>
                    <textarea
                      id="notes"
                      name="notes"
                      rows={4}
                      placeholder="Notes about your order, e.g. special notes for delivery."
                      className="mt-2 w-full resize-none border border-ink/20 bg-white px-4 py-3 text-sm text-ink placeholder:text-ink/40 focus:border-ink focus:outline-none"
                    />
                  </div>
                </div>
              </section>

              <section>
                <h2 className="font-display text-3xl text-ink">Shipping</h2>
                <div className="mt-6 flex items-center justify-between border border-gold bg-gold/5 px-5 py-4">
                  <label className="flex items-center gap-3 text-sm text-ink">
                    <input
                      type="radio"
                      name="shipping"
                      defaultChecked
                      className="h-4 w-4 accent-gold"
                    />
                    Flat rate
                  </label>
                </div>
              </section>

              <section>
                <h2 className="font-display text-3xl text-ink">Payment</h2>
                <div className="mt-6 border border-ink/10">
                  {PAYMENT_METHODS.map((method, i) => (
                    <div
                      key={method.id}
                      className={i > 0 ? "border-t border-ink/10" : ""}
                    >
                      <label
                        className={`flex cursor-pointer items-center justify-between px-5 py-4 text-sm text-ink ${
                          payment === method.id ? "bg-gold/5" : ""
                        }`}
                      >
                        <span className="flex items-center gap-3">
                          <input
                            type="radio"
                            name="payment"
                            checked={payment === method.id}
                            onChange={() => setPayment(method.id)}
                            className="h-4 w-4 accent-gold"
                          />
                          {method.label}
                        </span>
                        {"badges" in method && (
                          <span className="flex items-center gap-1.5">
                            {method.badges.map((badge) => (
                              <span
                                key={badge}
                                className="rounded-sm border border-ink/15 bg-white px-2 py-1 text-[9px] font-semibold tracking-[0.1em] text-ink/50"
                              >
                                {badge}
                              </span>
                            ))}
                          </span>
                        )}
                      </label>

                      {method.id === "card" && payment === "card" && (
                        <div className="border-t border-ink/10 bg-white px-5 py-6">
                          <p className="text-sm leading-relaxed text-ink/60">
                            You&apos;ll enter your card details securely on Stripe&apos;s
                            payment page after reviewing your order.
                          </p>
                        </div>
                      )}

                      {"description" in method && payment === method.id && (
                        <div className="border-t border-ink/10 bg-white px-5 py-6">
                          <p className="text-sm leading-relaxed text-ink/60">
                            {method.description}
                          </p>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              <label className="flex items-center gap-3 text-sm text-ink">
                <input type="checkbox" className="h-4 w-4 accent-gold" />
                Subscribe to our newsletter
              </label>

              <button
                type="submit"
                className="w-full bg-ink py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80"
              >
                REVIEW ORDER
              </button>
            </div>

            <div className="h-fit bg-cream-dark p-8 lg:sticky lg:top-24 lg:mt-10 lg:self-start">
              <p className="text-xs font-semibold tracking-[0.3em] text-gold">
                YOUR BEAUTY BAG
              </p>

              <div className="mt-6 max-h-[320px] space-y-5 overflow-y-auto pr-1">
                {cartItems.map((cartItem) => (
                  <div key={cartItem.href} className="flex items-center gap-4">
                    <div className="relative h-14 w-14 shrink-0 overflow-hidden border border-ink/10 bg-white">
                      <Image
                        src={cartItem.image}
                        alt={cartItem.name}
                        fill
                        sizes="56px"
                        className="object-contain"
                        unoptimized={cartItem.image.startsWith("/api/images/")}
                      />
                      <span className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-gold text-[11px] font-semibold text-cream">
                        {cartItem.qty}
                      </span>
                    </div>
                    <p className="flex-1 text-sm text-ink">{cartItem.name}</p>
                    <p className="shrink-0 text-sm text-ink">
                      AED {formatAmount(parsePrice(cartItem.price) * cartItem.qty)}
                    </p>
                  </div>
                ))}
              </div>

              <div className="mt-6 flex items-center justify-between border-t border-ink/10 pt-6 text-sm">
                <span className="text-ink/60">Subtotal</span>
                <span className="text-ink">AED {formatAmount(subtotal)}</span>
              </div>
              <div className="mt-3 flex items-center justify-between text-sm">
                <span className="text-ink/60">Shipping</span>
                <span className="text-ink">AED {formatAmount(SHIPPING_FEE)}</span>
              </div>
              {codFee > 0 && (
                <div className="mt-3 flex items-center justify-between text-sm">
                  <span className="text-ink/60">Cash on delivery</span>
                  <span className="text-ink">AED {formatAmount(codFee)}</span>
                </div>
              )}

              <div className="mt-6 flex items-center justify-between border-t border-ink/10 pt-6">
                <p className="text-sm text-ink">Total</p>
                <p className="text-xl text-ink">AED {formatAmount(total)}</p>
              </div>

              <button
                type="submit"
                className="mt-6 w-full bg-ink py-4 text-xs font-semibold tracking-[0.2em] text-cream transition-opacity hover:opacity-80"
              >
                REVIEW ORDER
              </button>
            </div>
          </form>
          )}
        </div>
      </main>
      <Footer />
    </div>
  );
}
