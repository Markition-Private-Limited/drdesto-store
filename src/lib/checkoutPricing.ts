import { getProductBySlug } from "@/lib/products";
import { formatPrice, parsePrice } from "@/lib/productFormat";
import type { CheckoutInput } from "@/lib/orderFormat";
import type { OrderReviewData } from "@/lib/orderReview";
import { getFeeForLabel } from "@/lib/paymentMethods";

export type CalculateOrderResult =
  | { ok: true; value: OrderReviewData }
  | { ok: false; error: string };

// Flat shipping charge: once per order, regardless of how many products or
// how much quantity is in the cart — never multiplied by item count.
// Charged on every order (card, COD, check, bank transfer) on top of any
// payment-method-specific fee (currently only COD's own AED 20 fee).
export const SHIPPING_FEE = 20;

function slugFromHref(href: string): string {
  return href.replace(/^\/product\//, "");
}

// The only place order amounts are computed. Every price, the subtotal, the
// fee and the total are derived here from live MongoDB product data —
// nothing from the client (price, name, brand, image, subtotal, fee, total)
// is ever trusted. Pure with respect to storage: callers decide whether to
// persist the result.
export async function calculateVerifiedOrder(
  input: CheckoutInput
): Promise<CalculateOrderResult> {
  const items: OrderReviewData["items"] = [];

  for (const requested of input.items) {
    const product = await getProductBySlug(slugFromHref(requested.href));

    if (!product) {
      return { ok: false, error: `Product not found: ${requested.href}` };
    }
    if (product.available === false) {
      return { ok: false, error: `Product is unavailable: ${product.name}` };
    }
    if (requested.qty > product.stock) {
      return { ok: false, error: `Insufficient stock for: ${product.name}` };
    }

    items.push({
      href: requested.href,
      name: product.name,
      brand: product.brand,
      price: formatPrice(parsePrice(product.price)),
      image: product.image,
      qty: requested.qty,
    });
  }

  const subtotal = items.reduce((sum, item) => sum + parsePrice(item.price) * item.qty, 0);
  const fee = getFeeForLabel(input.paymentLabel);
  const total = subtotal + SHIPPING_FEE + fee;

  return {
    ok: true,
    value: {
      customerName: input.customerName,
      email: input.email,
      phone: input.phone,
      country: input.country,
      street: input.street,
      apartment: input.apartment,
      city: input.city,
      state: input.state,
      notes: input.notes,
      paymentLabel: input.paymentLabel,
      items,
      subtotal,
      shipping: SHIPPING_FEE,
      fee,
      feeLabel: fee > 0 ? input.paymentLabel : "",
      total,
      idempotencyKey: input.idempotencyKey,
    },
  };
}
