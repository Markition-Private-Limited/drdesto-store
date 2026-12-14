"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Mail, Phone, MapPin, CreditCard, FileText, type LucideIcon } from "lucide-react";
import {
  ORDER_STATUSES,
  ORDER_STATUS_LABELS,
  PAYMENT_STATUS_LABELS,
  REFUND_STATUS_LABELS,
  type Order,
  type OrderStatus,
  type PaymentStatus,
  type RefundStatus,
} from "@/lib/orderFormat";
import { BTN_PRIMARY, CARD, INPUT, TABLE_HEAD, TABLE_CELL } from "../../adminUi";

const TAG_STYLES: Record<OrderStatus, string> = {
  pending: "bg-[#fff4e5] text-[#9b6b2d]",
  processing: "bg-[#eaf1fb] text-[#3b6aa0]",
  shipped: "bg-[#f1ecfa] text-[#6b50a0]",
  delivered: "bg-[#eef4ec] text-[#5c7653]",
  cancelled: "bg-[#faeded] text-[#a34b4b]",
};

const REFUND_TAG_STYLES: Record<RefundStatus, string> = {
  requested: "bg-[#eaf1fb] text-[#3b6aa0]",
  pending: "bg-[#eaf1fb] text-[#3b6aa0]",
  succeeded: "bg-[#eef4ec] text-[#5c7653]",
  failed: "bg-[#faeded] text-[#a34b4b]",
  ambiguous: "bg-[#fff4e5] text-[#9b6b2d]",
};

const PAYMENT_TAG_STYLES: Record<PaymentStatus, string> = {
  awaiting_payment: "bg-[#fff4e5] text-[#9b6b2d]",
  paid: "bg-[#eef4ec] text-[#5c7653]",
  payment_failed: "bg-[#faeded] text-[#a34b4b]",
  expired: "bg-[#faeded] text-[#a34b4b]",
  session_creation_failed: "bg-[#faeded] text-[#a34b4b]",
  cod: "bg-[#eaf1fb] text-[#3b6aa0]",
  bank_transfer_pending: "bg-[#eaf1fb] text-[#3b6aa0]",
  check_pending: "bg-[#eaf1fb] text-[#3b6aa0]",
};

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
}

function SidePanel({ title, icon: Icon, children }: { title: string; icon: LucideIcon; children: ReactNode }) {
  return (
    <div className={CARD}>
      <div className="flex items-center gap-2 border-b border-ink/8 px-5 py-4">
        <Icon size={15} className="text-ink/40" />
        <h2 className="m-0 text-sm font-semibold text-ink">{title}</h2>
      </div>
      <div className="p-5">{children}</div>
    </div>
  );
}

export default function OrderDetailClient({ order: initialOrder }: { order: Order }) {
  const router = useRouter();
  const [order, setOrder] = useState<Order>(initialOrder);
  const [status, setStatus] = useState<OrderStatus>(initialOrder.status);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedStatus, setSavedStatus] = useState<OrderStatus>(initialOrder.status);
  const [retrying, setRetrying] = useState(false);
  const [refundMessage, setRefundMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const addressLines = [
    [order.street, order.apartment].filter(Boolean).join(", "),
    [order.city, order.state].filter(Boolean).join(", "),
    order.country,
  ].filter(Boolean);

  async function handleUpdateStatus() {
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error("Failed to update status.");
      const json = await res.json();
      setOrder(json.order);
      setSavedStatus(json.order.status);
      // The status itself was saved successfully even when a refund
      // attempt (triggered only by a transition into "cancelled") fails —
      // these are reported separately so a refund problem is never
      // confused with, or hidden behind, a generic "status update failed"
      // message, and never silently swallowed either.
      if (json.refund?.attempted && (json.refund.status === "failed" || json.refund.status === "ambiguous")) {
        setError(`Order cancelled, but the automatic refund ${json.refund.status === "ambiguous" ? "has an unknown outcome" : "failed"}: ${json.refund.error}`);
      }
      router.refresh();
    } catch {
      setError("Couldn't update the order status. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  const dirty = status !== savedStatus;

  const canRetryRefund =
    order.status === "cancelled" &&
    (order.refundStatus === "failed" || order.refundStatus === "ambiguous");

  async function handleRetryRefund() {
    setRetrying(true);
    setRefundMessage(null);
    setError("");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/refund`, { method: "POST" });
      const json = await res.json();
      if (!res.ok) {
        setRefundMessage({ ok: false, text: json.error ?? "Refund retry failed." });
        return;
      }
      setOrder(json.order);
      const s = json.refund?.status;
      if (s === "succeeded") {
        setRefundMessage({ ok: true, text: "Refund succeeded." });
      } else if (s === "pending") {
        setRefundMessage({ ok: true, text: "Refund is pending — Stripe will confirm shortly." });
      } else if (s === "ambiguous") {
        setRefundMessage({ ok: false, text: `Refund outcome unknown: ${json.refund.error}` });
      } else {
        setRefundMessage({ ok: false, text: `Refund failed: ${json.refund?.error ?? "Unknown error."}` });
      }
      router.refresh();
    } catch {
      setRefundMessage({ ok: false, text: "Couldn't reach the server. Please try again." });
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div>
      <div className="mb-6">
        <Link
          href="/admin/orders"
          className="mb-4 inline-flex items-center gap-1.5 text-xs font-medium text-ink/50 transition-colors hover:text-gold-dark"
        >
          <ArrowLeft size={13} />
          Back to orders
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <h1 className="m-0 font-display text-[26px] text-ink sm:text-[30px]">{order.id}</h1>
            <span className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold ${TAG_STYLES[savedStatus]}`}>
              {ORDER_STATUS_LABELS[savedStatus]}
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as OrderStatus)}
              className={INPUT}
            >
              {ORDER_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {ORDER_STATUS_LABELS[s]}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleUpdateStatus}
              disabled={saving || !dirty}
              className={BTN_PRIMARY}
            >
              {saving ? "Saving..." : "Save status"}
            </button>
          </div>
        </div>
        <div className="mt-2 text-sm text-ink/45">Placed {formatDate(order.createdAt)}</div>
        {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_320px]">
        <div className="space-y-5">
          <div className={CARD}>
            <div className="border-b border-ink/8 px-5 py-4">
              <h2 className="m-0 text-sm font-semibold text-ink">
                Items &middot; {order.items.reduce((sum, i) => sum + i.qty, 0)}
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[480px] border-collapse text-left">
                <thead>
                  <tr>
                    <th className={TABLE_HEAD}>Product</th>
                    <th className={TABLE_HEAD}>Qty</th>
                    <th className={TABLE_HEAD}>Price</th>
                  </tr>
                </thead>
                <tbody>
                  {order.items.map((item) => (
                    <tr key={item.href}>
                      <td className={TABLE_CELL}>
                        <div className="flex min-w-[190px] items-center gap-3">
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md border border-ink/8 bg-cream text-[11px] font-semibold text-ink/40">
                            {item.image ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={item.image} alt="" className="h-full w-full object-cover" />
                            ) : (
                              "DR"
                            )}
                          </div>
                          <div>
                            <div className="font-semibold text-ink">{item.name}</div>
                            <div className="text-ink/40">{item.brand}</div>
                          </div>
                        </div>
                      </td>
                      <td className={`${TABLE_CELL} text-ink/60`}>{item.qty}</td>
                      <td className={`${TABLE_CELL} text-ink/60`}>{item.price}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="space-y-2 p-5 text-[13px]">
              <div className="flex items-center justify-between">
                <span className="text-ink/60">Subtotal</span>
                <span className="text-ink">AED {order.subtotal.toFixed(2)}</span>
              </div>
              {!!order.shipping && (
                <div className="flex items-center justify-between">
                  <span className="text-ink/60">Shipping</span>
                  <span className="text-ink">AED {order.shipping.toFixed(2)}</span>
                </div>
              )}
              {order.fee > 0 && (
                <div className="flex items-center justify-between">
                  <span className="text-ink/60">{order.feeLabel}</span>
                  <span className="text-ink">AED {order.fee.toFixed(2)}</span>
                </div>
              )}
              <div className="flex items-center justify-between border-t border-ink/8 pt-2 text-sm font-semibold">
                <span className="text-ink">Total</span>
                <span className="text-ink">AED {order.total.toFixed(2)}</span>
              </div>
            </div>
          </div>

          {order.notes && (
            <SidePanel title="Order notes" icon={FileText}>
              <p className="text-[13px] leading-relaxed text-ink/70">{order.notes}</p>
            </SidePanel>
          )}
        </div>

        <div className="space-y-5">
          <SidePanel title="Customer" icon={Mail}>
            <div className="space-y-2 text-[13px]">
              <div className="font-semibold text-ink">{order.customerName}</div>
              <div className="flex items-center gap-1.5 text-ink/60">
                <Mail size={13} className="shrink-0 text-ink/30" />
                {order.email}
              </div>
              {order.phone && (
                <div className="flex items-center gap-1.5 text-ink/60">
                  <Phone size={13} className="shrink-0 text-ink/30" />
                  {order.phone}
                </div>
              )}
            </div>
          </SidePanel>

          <SidePanel title="Shipping address" icon={MapPin}>
            <div className="space-y-1 text-[13px] text-ink/70">
              {addressLines.length > 0 ? (
                addressLines.map((line, i) => <div key={i}>{line}</div>)
              ) : (
                <div className="text-ink/40">No address provided.</div>
              )}
            </div>
          </SidePanel>

          <SidePanel title="Payment" icon={CreditCard}>
            <div className="space-y-2 text-[13px] text-ink/70">
              <div>{order.paymentLabel}</div>
              {order.paymentStatus ? (
                <span
                  className={`inline-block whitespace-nowrap rounded-md px-2.5 py-1 text-[11px] font-medium ${PAYMENT_TAG_STYLES[order.paymentStatus]}`}
                >
                  {PAYMENT_STATUS_LABELS[order.paymentStatus]}
                </span>
              ) : (
                <span className="inline-block whitespace-nowrap rounded-md bg-ink/5 px-2.5 py-1 text-[11px] font-medium text-ink/40">
                  Legacy / Not recorded
                </span>
              )}
              {order.refundStatus && (
                <div>
                  <span
                    className={`inline-block whitespace-nowrap rounded-md px-2.5 py-1 text-[11px] font-medium ${REFUND_TAG_STYLES[order.refundStatus]}`}
                  >
                    {REFUND_STATUS_LABELS[order.refundStatus]}
                  </span>
                  {(order.refundStatus === "failed" || order.refundStatus === "ambiguous") &&
                    order.refundFailureReason && (
                      <p className="mt-1.5 text-[12px] text-red-600">{order.refundFailureReason}</p>
                    )}
                </div>
              )}
              {canRetryRefund && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={handleRetryRefund}
                    disabled={retrying}
                    className="rounded-md bg-gold px-3 py-1.5 text-[11px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    {retrying ? "Retrying…" : "Retry refund"}
                  </button>
                  {refundMessage && (
                    <p className={`mt-1.5 text-[12px] ${refundMessage.ok ? "text-green-700" : "text-red-600"}`}>
                      {refundMessage.text}
                    </p>
                  )}
                </div>
              )}
            </div>
          </SidePanel>
        </div>
      </div>
    </div>
  );
}
