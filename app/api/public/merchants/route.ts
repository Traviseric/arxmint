// ============================================================
// ArxMint — Public Opted-In Merchant Directory Feed
// GET /api/public/merchants?city=fort-collins
// Schema: arxmint-merchants/v1 (consumed by FortListOS /map & Connection Missions)
// Public metadata only: no owner emails, keys, or payment volume.
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { projectPublicMerchants, type RawMerchantRow } from "@/lib/public-merchants";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const cityFilter = (searchParams.get("city") || "").trim().toLowerCase();
  const origin = (process.env.NEXT_PUBLIC_APP_URL || "https://arxmint.com").replace(/\/$/, "");

  try {
    const { supabase } = await import("@/lib/supabase");
    const { data: pledges, error } = await supabase.from("merchant_pledges")
      .select("id, business_name").eq("approved", true).eq("checkout_enabled", true);
    if (error) throw error;
    const publicNames = new Map<string, string>((pledges ?? []).map(p => [p.id, p.business_name]));
    const rows = await db.merchant.findMany({
      where: { id: { in: [...publicNames.keys()] } },
      select: { id: true, lightningAddress: true, cashuAddress: true, metadata: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    const feed = projectPublicMerchants(rows.map(row => ({ ...row, name: publicNames.get(row.id)! })) as RawMerchantRow[], { cityFilter, origin });
    return NextResponse.json(feed, { headers: { "Cache-Control": "public, max-age=120" } });
  } catch (error: unknown) {
    logger.warn("Public merchants feed falling back to pilot seed", {
      error: error instanceof Error ? error.message : String(error),
    });
    const feed = projectPublicMerchants([], { cityFilter, origin });
    return NextResponse.json(feed, { headers: { "Cache-Control": "public, max-age=120" } });
  }
}
