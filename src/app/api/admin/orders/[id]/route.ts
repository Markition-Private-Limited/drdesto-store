import { NextResponse, after } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_SESSION_COOKIE, isValidSessionToken } from "@/lib/adminAuth";
import { getOrderById, updateOrderStatus } from "@/lib/ordersStore";
import { isOrderStatus } from "@/lib/orderFormat";
import { attemptStatusUpdateEmail } from "@/lib/email";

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

  // Only a genuine transition gets a notification — "unchanged" (the
  // admin re-saving the status the order already has) never does.
  // Scheduled via after() rather than awaited inline so a slow Resend
  // call never delays this response — see the same pattern (and the
  // reasoning for it) in src/lib/stripeWebhookProcessor.ts.
  if (result.outcome === "updated") {
    const order = result.order;
    const newStatus = order.status;
    after(async () => {
      try {
        await attemptStatusUpdateEmail(order, newStatus);
      } catch (err) {
        console.error(`Admin order status update: notification email failed for order ${order.id}:`, err);
      }
    });
  }

  return NextResponse.json({ order: result.order });
}
