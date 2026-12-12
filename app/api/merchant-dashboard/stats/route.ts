import { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-error";
import { checkRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { logger } from "@/lib/logger";
import { requireMerchantDashboardAccess } from "@/lib/merchant-dashboard-auth";

import { merchantReceipts, fetchBtcPrice, satsToUsd } from "@/lib/merchant-receipts";

async function dedicatedBalance(key?: string): Promise<number | null> {
  const base = process.env.LNBITS_URL;
  // The pooled wallet's balance is private, even for the default merchant.
  if (!base?.startsWith("https://") || !key || key === process.env.LNBITS_INVOICE_KEY) return null;
  try {
    const res = await fetch(base.replace(/\/$/, "") + "/api/v1/wallet", {
      headers: { "X-Api-Key": key }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
    });
    const info = res.ok ? await res.json() : null;
    return Number.isSafeInteger(info?.balance) ? Math.floor(info.balance / 1000) : null;
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  // Rate limit by IP
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const rl = checkRateLimit(`rl:merchant-stats:ip:${ip}`, RATE_LIMITS.public);
  if (!rl.allowed) {
    return apiError(429, "RATE_LIMITED", `Too many requests. Retry after ${rl.retryAfter} seconds.`);
  }

  const { searchParams } = new URL(request.url);
  const merchantId = searchParams.get("merchantId");

  if (!merchantId) {
    return apiError(400, "MISSING_MERCHANT_ID", "merchantId query param is required.");
  }

  const authError = await requireMerchantDashboardAccess(request, merchantId, "read");
  if (authError) return authError;

  try {
    const { supabase } = await import("@/lib/supabase");
    const [merchant, wallet, today, recent, btcPriceUsd] = await Promise.all([
      supabase.from("merchant_pledges").select("checkout_enabled").eq("id", merchantId).single(),
      supabase.from("merchant_wallets").select("auto_forward_enabled,payout_address,lnbits_invoice_key")
        .eq("merchant_id", merchantId).maybeSingle(),
      merchantReceipts(merchantId, { from: new Date().toISOString().slice(0, 10) }),
      merchantReceipts(merchantId, { limit: 5 }), fetchBtcPrice(),
    ]);
    if (merchant.error || wallet.error) throw new Error("Wallet lookup failed");
    const balance = await dedicatedBalance(wallet.data?.lnbits_invoice_key);
    const todayTotal = today.rows.reduce((sum, p) => sum + p.amount_sats, 0);
    const checkoutEnabled = merchant.data.checkout_enabled === true;
    return NextResponse.json({
      todayTotal, todayTotalUsd: satsToUsd(todayTotal, btcPriceUsd), todayCount: today.total,
      recentPayments: recent.rows.map(p => ({
        id: p.id, amount: p.amount_sats, amountUsd: satsToUsd(p.amount_sats, btcPriceUsd),
        memo: p.memo, time: Math.floor(Date.parse(p.paid_at) / 1000), date: p.paid_at,
      })),
      balance, balanceUsd: balance == null ? null : satsToUsd(balance, btcPriceUsd),
      checkoutEnabled,
      autoForwardEnabled: checkoutEnabled && wallet.data?.auto_forward_enabled === true && !!wallet.data?.payout_address,
      btcPriceUsd, lnbitsAvailable: !!wallet.data?.lnbits_invoice_key && !!process.env.LNBITS_URL,
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    logger.warn("merchant_stats_fetch_error", { merchantId });
    return apiError(503, "PAYMENTS_UNAVAILABLE", "Payment summary unavailable.");
  }
}
