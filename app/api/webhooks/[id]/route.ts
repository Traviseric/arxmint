// ============================================================
// ArxMint — Webhook Subscription Item API
// DELETE /api/webhooks/:id — unregister a subscription (Zapier unsubscribeHook)
//
// Auth: Authorization: Bearer arx_live_<token>
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { resolveMerchantPrincipal } from "@/lib/merchant-dashboard-auth";
import { deleteWebhook } from "@/lib/webhook-engine";

// ---- DELETE /api/webhooks/:id ----

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const merchantId = await resolveMerchantPrincipal(req);
  if (!merchantId) {
    return NextResponse.json(
      { error: "Unauthorized — valid arx_live_* or arx_test_* API key required" },
      { status: 401 }
    );
  }

  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: "Webhook ID is required" }, { status: 400 });
  }

  try {
    const deleted = await deleteWebhook(id, merchantId);
    if (!deleted) {
      return NextResponse.json(
        { error: "Webhook not found or does not belong to this merchant" },
        { status: 404 }
      );
    }
    return NextResponse.json({ deleted: true, id });
  } catch {
    return NextResponse.json({ error: "Service unavailable" }, { status: 503 });
  }
}
