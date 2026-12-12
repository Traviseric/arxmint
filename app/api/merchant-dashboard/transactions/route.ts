import { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-error";
import { checkRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { requireMerchantDashboardAccess } from "@/lib/merchant-dashboard-auth";

import { merchantReceipts, fetchBtcPrice, satsToUsd, validReceiptDates } from "@/lib/merchant-receipts";

export interface TransactionRow {
  id: string;
  amountSats: number;
  amountUsd: number;
  memo: string | null;
  status: "paid" | "pending" | "expired";
  time: number; // unix timestamp
  date: string; // ISO string
}

export async function GET(request: NextRequest) {
  // Rate limit by IP
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const rl = checkRateLimit(`rl:merchant-txns:ip:${ip}`, RATE_LIMITS.public);
  if (!rl.allowed) {
    return apiError(429, "RATE_LIMITED", `Too many requests. Retry after ${rl.retryAfter} seconds.`);
  }

  const { searchParams } = new URL(request.url);
  const merchantId = searchParams.get("merchantId");
  const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10));
  const limit = Math.min(50, Math.max(1, parseInt(searchParams.get("limit") ?? "10", 10)));
  const fromParam = searchParams.get("from");
  const toParam = searchParams.get("to");

  if (!merchantId) {
    return apiError(400, "MISSING_MERCHANT_ID", "merchantId query param is required.");
  }

  const authError = await requireMerchantDashboardAccess(request, merchantId, "read");
  if (authError) return authError;

  if (!validReceiptDates(fromParam, toParam)) return apiError(400, "INVALID_DATES", "Check the requested dates.");
  if (!Number.isSafeInteger(page * limit)) return apiError(400, "INVALID_PAGE", "Invalid page or limit.");
  try {
    const [{ rows, total }, btcPriceUsd] = await Promise.all([
      merchantReceipts(merchantId, { from: fromParam, to: toParam, offset: (page - 1) * limit, limit }),
      fetchBtcPrice(),
    ]);
    const transactions: TransactionRow[] = rows.map(p => ({
      id: p.id, amountSats: p.amount_sats, amountUsd: satsToUsd(p.amount_sats, btcPriceUsd),
      memo: p.memo, status: "paid", time: Math.floor(Date.parse(p.paid_at) / 1000), date: p.paid_at,
    }));
    return NextResponse.json({
      transactions, total, page, pages: Math.max(1, Math.ceil(total / limit)), btcPriceUsd, lnbitsAvailable: true,
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    logger.warn("merchant_transactions_fetch_error", { merchantId });
    return apiError(503, "PAYMENTS_UNAVAILABLE", "Transaction history unavailable.");
  }
}
