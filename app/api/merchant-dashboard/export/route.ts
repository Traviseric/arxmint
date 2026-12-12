import { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-error";
import { checkRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { requireMerchantDashboardAccess } from "@/lib/merchant-dashboard-auth";

import { merchantReceipts, fetchBtcPrice, satsToUsd, validReceiptDates, csvMemo } from "@/lib/merchant-receipts";

export async function GET(request: NextRequest) {
  // Rate limit by IP
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const rl = checkRateLimit(`rl:merchant-export:ip:${ip}`, RATE_LIMITS.payment);
  if (!rl.allowed) {
    return apiError(429, "RATE_LIMITED", `Too many requests. Retry after ${rl.retryAfter} seconds.`);
  }

  const { searchParams } = new URL(request.url);
  const merchantId = searchParams.get("merchantId");
  const fromParam = searchParams.get("from");
  const toParam = searchParams.get("to");

  if (!merchantId) {
    return apiError(400, "MISSING_MERCHANT_ID", "merchantId query param is required.");
  }

  const authError = await requireMerchantDashboardAccess(request, merchantId, "read");
  if (authError) return authError;

  if (!validReceiptDates(fromParam, toParam)) return apiError(400, "INVALID_DATES", "Check the requested dates.");
  try {
    const [receipts, btcPriceUsd] = await Promise.all([
      merchantReceipts(merchantId, { from: fromParam, to: toParam }), fetchBtcPrice(),
    ]);
    if (!btcPriceUsd && receipts.total) return apiError(503, "PRICE_UNAVAILABLE", "USD price unavailable.");
    const rows: string[] = ["Date,Description,Credit (USD),Debit (USD)"];
    for (const p of receipts.rows.reverse()) {
      const date = new Date(p.paid_at).toISOString().split("T")[0];
      const usd = satsToUsd(p.amount_sats, btcPriceUsd).toFixed(2);
      const description = csvMemo(p.memo || `Lightning payment (${p.amount_sats} sats)`);
      rows.push(`${date},${description},${usd},`);
    }

    const csv = rows.join("\n");
    const fromLabel = fromParam || "all";
    const toLabel = toParam || "now";
    const filename = `arxmint-receipts-${merchantId}-${fromLabel}-${toLabel}.csv`;

    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    logger.warn("merchant_export_error", {
      error: error instanceof Error ? error.message : String(error),
      merchantId,
    });
    return apiError(500, "EXPORT_FAILED", "Failed to generate export.");
  }
}
