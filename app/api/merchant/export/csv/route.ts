// ============================================================
// ArxMint — QuickBooks CSV Export
// GET /api/merchant/export/csv
// Query params: from (YYYY-MM-DD), to (YYYY-MM-DD)
// Returns QuickBooks-compatible 4-column CSV with historical USD rates
// ============================================================

import { NextRequest, NextResponse } from "next/server";

import { getMerchantFromRequest } from "@/lib/merchant-session";
import { merchantReceipts, validReceiptDates } from "@/lib/merchant-receipts";

async function fetchHistoricalBtcPrice(timestampSec: number): Promise<number> {
  try {
    const res = await fetch(
      `https://mempool.space/api/v1/historical-price?currency=USD&timestamp=${timestampSec}`,
      { next: { revalidate: 86400 } } // cache 24h — historical prices don't change
    );
    if (!res.ok) return 0;
    const data = (await res.json()) as { prices: Array<{ time: number; USD: number }> };
    return data.prices?.[0]?.USD ?? 0;
  } catch {
    return 0;
  }
}

export async function GET(request: NextRequest) {
  const owner = getMerchantFromRequest(request);
  if (!owner) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const fromParam = searchParams.get("from"); // YYYY-MM-DD
  const toParam = searchParams.get("to");     // YYYY-MM-DD

  if (!validReceiptDates(fromParam, toParam)) {
    return NextResponse.json({ error: "Invalid dates" }, { status: 400 });
  }
  // Default: last 30 days
  const toDate = toParam ? new Date(toParam + "T23:59:59Z") : new Date();
  const fromDate = fromParam
    ? new Date(fromParam + "T00:00:00Z")
    : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const receipts = await merchantReceipts(owner.merchantId, {
    from: fromDate.toISOString().slice(0, 10), to: toDate.toISOString().slice(0, 10),
  });
  const payments = receipts.rows.map(row => ({
    time: Math.floor(Date.parse(row.paid_at) / 1000), amount: row.amount_sats * 1000, id: row.id,
  }));

  // Sort ascending (oldest first — standard for accounting exports)
  payments.sort((a, b) => a.time - b.time);

  // Collect unique dates → noon-UTC timestamp for price lookup
  const dayTimestamps = new Map<string, number>(); // "YYYY-MM-DD" → noon unix sec
  for (const p of payments) {
    const key = new Date(p.time * 1000).toISOString().slice(0, 10);
    if (!dayTimestamps.has(key)) {
      dayTimestamps.set(key, Math.floor(new Date(key + "T12:00:00Z").getTime() / 1000));
    }
  }

  // Fetch historical BTC/USD prices in parallel (one request per unique day)
  const priceByDay = new Map<string, number>();
  await Promise.all(
    Array.from(dayTimestamps.entries()).map(async ([day, ts]) => {
      const price = await fetchHistoricalBtcPrice(ts);
      priceByDay.set(day, price);
    })
  );

  if (Array.from(priceByDay.values()).some(usd => !usd)) {
    return NextResponse.json({ error: "Historical USD price unavailable" }, { status: 503 });
  }
  // Build QuickBooks-compatible rows: Date, Description, Amount (USD), Memo
  const header = ["Date", "Description", "Amount (USD)", "Memo"];
  const dataRows = payments.map((p) => {
    const dt = new Date(p.time * 1000);
    const day = dt.toISOString().slice(0, 10);
    const amountSats = Math.floor(p.amount / 1000);
    const btcUsd = priceByDay.get(day) ?? 0;
    const amountUsd =
      btcUsd > 0
        ? ((amountSats / 100_000_000) * btcUsd).toFixed(2)
        : "0.00";

    const txRef = "Checkout #" + p.id.slice(0, 8);
    const rateNote = btcUsd > 0 ? ` | BTC/USD: $${btcUsd.toLocaleString("en-US")}` : "";

    return [
      dt.toLocaleDateString("en-US"),
      "ArxMint Lightning Payment",
      amountUsd,
      `${amountSats} sats${txRef ? " | " + txRef : ""}${rateNote}`,
    ];
  });

  const allRows = [header, ...dataRows];
  const csv = allRows
    .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
    .join("\n");

  const fromStr = fromDate.toISOString().slice(0, 10);
  const toStr = toDate.toISOString().slice(0, 10);

  return new Response(csv, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="arxmint-payments-${fromStr}-${toStr}.csv"`,
    },
  });
}
