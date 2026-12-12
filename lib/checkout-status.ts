import type { PaymentStatus } from "./types";
import { confirmOnce, pooledCheckout, type CheckoutSnapshot } from "./checkout-confirmation";
import type { SettledCheckout } from "./checkout-fulfillment";
import { logger } from "./logger";

const FIELDS = "id, merchant_id, status, demo_mode, created_at, expires_at, paid_at, amount_sats, r_hash, invoice, payment_rail";

async function readReceipt(session: CheckoutSnapshot & { r_hash: string }): Promise<unknown> {
  const { supabase } = await import("@/lib/supabase");
  const { data, error } = await supabase.from("merchant_wallets")
    .select("lnbits_invoice_key").eq("merchant_id", session.merchant_id).maybeSingle();
  if (error) throw new Error("Wallet lookup unavailable");
  const key = data?.lnbits_invoice_key || (pooledCheckout(session.merchant_id) && process.env.LNBITS_INVOICE_KEY);
  const base = process.env.LNBITS_URL?.replace(/\/$/, "");
  if (!key || !base || (process.env.NODE_ENV === "production" && !base.startsWith("https://"))) {
    throw new Error("Payment provider unavailable");
  }
  const response = await fetch(base + "/api/v1/payments/" + session.r_hash, {
    headers: { "X-Api-Key": key }, cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Payment provider lookup failed");
  return response.json();
}

async function claimPayment(
  session: CheckoutSnapshot & { r_hash: string }, paidAt: string
): Promise<SettledCheckout | null> {
  const { supabase } = await import("@/lib/supabase");
  // Compare-and-set against the exact session whose invoice was verified.
  const { data, error } = await supabase.from("checkout_sessions")
    .update({ status: "paid", paid_at: paidAt })
    .eq("id", session.id).eq("status", "pending").eq("demo_mode", false)
    .eq("payment_rail", "lightning").eq("merchant_id", session.merchant_id)
    .eq("amount_sats", session.amount_sats).eq("r_hash", session.r_hash)
    .eq("invoice", session.invoice).gt("expires_at", paidAt)
    .select("*").maybeSingle();
  if (error) throw new Error("Payment claim failed");
  return data as SettledCheckout | null;
}

function snapshot(row: CheckoutSnapshot) {
  return {
    id: row.id,
    status: row.status as PaymentStatus,
    amountSats: row.amount_sats,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    paidAt: row.paid_at || undefined,
    demoMode: row.demo_mode === true,
  };
}

export type SessionSnapshot = ReturnType<typeof snapshot>;

/** JSON polling and both event streams share one verification and settlement path. */
export async function resolveSession(id: string): Promise<SessionSnapshot | null> {
  const { supabase } = await import("@/lib/supabase");
  async function readSession(): Promise<CheckoutSnapshot | null> {
    const { data, error } = await supabase.from("checkout_sessions")
      .select(FIELDS).eq("id", id).maybeSingle();
    if (error) throw new Error("Checkout lookup failed");
    return data as CheckoutSnapshot | null;
  }
  const session = await readSession();
  if (!session) return null;
  if (session.status !== "pending") return snapshot(session);

  if (session.demo_mode === false && Date.parse(session.expires_at) > Date.now()) {
    const { data: merchant, error } = await supabase.from("merchant_pledges")
      .select("approved,checkout_enabled").eq("id", session.merchant_id).maybeSingle();
    if (error) throw new Error("Merchant lookup unavailable");
    if (merchant && (!merchant.approved || !merchant.checkout_enabled)) return snapshot(session);
  }

  const now = Date.now();
  const expired = Date.parse(session.expires_at) <= now;
  const localDemo = process.env.NODE_ENV === "development" && session.demo_mode &&
    now - Date.parse(session.created_at) > 5000;
  if (expired || localDemo) {
    // A simulated checkout never runs real notification, fulfillment or payout code.
    const changes = expired ? { status: "expired" } : { status: "paid", paid_at: new Date(now).toISOString() };
    const { data, error } = await supabase.from("checkout_sessions").update(changes)
      .eq("id", id).eq("status", "pending").eq("demo_mode", session.demo_mode)
      .select(FIELDS).maybeSingle();
    if (error) throw new Error("Checkout status update failed");
    const current = data ?? await readSession();
    return current ? snapshot(current) : null;
  }

  try {
    const claimed = await confirmOnce(session, {
      now: Date.now, receipt: readReceipt, claim: claimPayment,
      fulfill: async (row) => {
        const { fulfillPaidCheckout } = await import("./checkout-fulfillment");
        await fulfillPaidCheckout(row);
      },
    });
    if (claimed) return snapshot(claimed);
  } catch {
    // Do not promote a failed lookup. The next poll can retry verification.
    logger.warn("checkout_verification_unavailable", { reference: id.slice(0, 8) });
  }
  return snapshot(session);
}
