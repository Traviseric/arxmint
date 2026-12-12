// GET /api/payouts — list payout history for the authenticated merchant
import { NextRequest, NextResponse } from "next/server";
import { requireMerchantDashboardAccess } from "@/lib/merchant-dashboard-auth";
import { listPayouts } from "@/lib/payouts";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const merchantId = searchParams.get("merchantId");
  if (!merchantId) {
    return NextResponse.json({ error: "merchantId query param is required" }, { status: 400 });
  }

  const denied = await requireMerchantDashboardAccess(request, merchantId);
  if (denied) return denied;

  const limitParam = searchParams.get("limit");
  const limit = limitParam ? Math.min(parseInt(limitParam, 10) || 20, 100) : 20;
  const cursor = searchParams.get("cursor") ?? undefined;

  const { payouts, nextCursor } = await listPayouts(merchantId, { limit, cursor });

  return NextResponse.json({
    payouts: payouts.map((p) => ({
      ...p,
      amountSats: p.amountSats.toString(),
    })),
    nextCursor,
    count: payouts.length,
  });
}
