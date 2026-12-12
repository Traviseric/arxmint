// A wallet can settle more than one merchant's invoices. Only a checkout
// recorded for this merchant can appear in their sales or receipt export.
export interface MerchantReceipt {
  id: string;
  memo: string | null;
  amount_sats: number;
  paid_at: string;
}

export function validReceiptDates(from: string | null, to: string | null) {
  for (const value of [from, to]) {
    if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value)) return false;
  }
  return !(from && to && from > to);
}

export async function merchantReceipts(
  merchantId: string, options: { from?: string | null; to?: string | null; offset?: number; limit?: number } = {}
): Promise<{ rows: MerchantReceipt[]; total: number }> {
  const { supabase } = await import("@/lib/supabase");
  const rows: MerchantReceipt[] = [];
  const { from, to, offset = 0, limit = Infinity } = options;
  for (;;) {
    let query = supabase.from("checkout_sessions")
      .select("id,amount_sats,memo,paid_at", { count: "exact" })
      .eq("merchant_id", merchantId).eq("status", "paid").eq("demo_mode", false)
      .not("paid_at", "is", null).order("paid_at", { ascending: false }).order("id");
    if (from) query = query.gte("paid_at", from + "T00:00:00Z");
    if (to) query = query.lt("paid_at", new Date(Date.parse(to) + 86400000).toISOString());
    const start = offset + rows.length;
    const { data, error, count } = await query.range(start, start + Math.min(limit - rows.length, 500) - 1);
    if (error || count == null || !data) throw new Error("Could not read merchant receipts");
    rows.push(...data);
    if (!data.length || offset + rows.length >= count || rows.length >= limit) return { rows, total: count };
  }
}

export async function fetchBtcPrice(): Promise<number> {
  try {
    const res = await fetch("https://mempool.space/api/v1/prices", {
      next: { revalidate: 300 }, signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return 0;
    const data = await res.json();
    return typeof data.USD === "number" ? data.USD : 0;
  } catch {
    return 0;
  }
}

export function satsToUsd(sats: number, btcPrice: number): number {
  return Math.round((sats / 100_000_000) * btcPrice * 100) / 100;
}

export function csvMemo(memo: string): string {
  const safe = /^\s*[=+@-]/.test(memo) ? "'" + memo : memo;
  return '"' + safe.replace(/"/g, '""') + '"';
}
