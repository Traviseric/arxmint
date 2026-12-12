// ============================================================
// ArxMint — LNbits Client
// Creates invoices and checks payment status via LNbits API.
// Used by the checkout flow for merchant payments.
// ============================================================

import { randomBytes } from "node:crypto";
import { logger } from "./logger";
import { matchesForwardAmount } from "./forward-amount";

/**
 * Look up a merchant's LNbits invoice key from the merchant_wallets table.
 * Returns null if the merchant doesn't have a wallet configured yet.
 */
export async function getMerchantInvoiceKey(
  merchantId: string, strict = false
): Promise<string | null> {
  try {
    const { supabase } = await import("@/lib/supabase");
    const { data, error } = await supabase
      .from("merchant_wallets")
      .select("lnbits_invoice_key")
      .eq("merchant_id", merchantId)
      .maybeSingle();
    if (error) throw new Error("Merchant wallet unavailable");
    return data?.lnbits_invoice_key ?? null;
  } catch {
    if (strict) throw new Error("Merchant wallet unavailable");
    return null;
  }
}

export interface LNbitsInvoice {
  paymentHash: string;
  paymentRequest: string;
  checkingId: string;
}

export interface LNbitsPaymentStatus {
  paid: boolean;
  preimage: string | null;
}

/**
 * Create a Lightning invoice via LNbits.
 * Uses the invoice/read key for the merchant's wallet.
 */
export async function createLNbitsInvoice(params: {
  amount: number;
  memo: string;
  walletInvoiceKey?: string;
}): Promise<LNbitsInvoice | null> {
  const baseUrl = process.env.LNBITS_URL;
  const invoiceKey = params.walletInvoiceKey || process.env.LNBITS_INVOICE_KEY;

  if (!baseUrl || !invoiceKey || (process.env.NODE_ENV === "production" && !baseUrl.startsWith("https://"))) {
    logger.warn("lnbits_not_configured", {
      hasUrl: !!baseUrl,
      hasKey: !!invoiceKey,
    });
    return null;
  }

  try {
    const res = await fetch(`${baseUrl}/api/v1/payments`, {
      method: "POST", redirect: "error",
      headers: {
        "X-Api-Key": invoiceKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        out: false,
        amount: params.amount,
        memo: params.memo,
      }),
    });

    if (!res.ok) {
      logger.warn("lnbits_create_invoice_failed", {
        status: res.status,
      });
      return null;
    }

    const data = await res.json();
    return {
      paymentHash: data.payment_hash,
      paymentRequest: data.payment_request,
      checkingId: data.checking_id,
    };
  } catch (error) {
    logger.warn("lnbits_create_invoice_error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export interface LNbitsWalletCredentials {
  walletId: string;
  invoiceKey: string;
  adminKey: string;
}

/**
 * Provision a new LNbits wallet for a merchant.
 * Called at merchant creation time for zero-touch onboarding.
 * Returns null (graceful fallback) if LNbits is unavailable.
 */
export async function provisionMerchantWallet(params: {
  merchantId: string;
  merchantName: string;
}): Promise<LNbitsWalletCredentials | null> {
  const baseUrl = process.env.LNBITS_URL;
  const adminKey = process.env.LNBITS_ADMIN_KEY;

  if (!baseUrl || !adminKey || (process.env.NODE_ENV === "production" && !baseUrl.startsWith("https://"))) {
    logger.warn("lnbits_provision_not_configured", {
      hasUrl: !!baseUrl,
      hasAdminKey: !!adminKey,
      merchantId: params.merchantId,
    });
    return null;
  }

  try {
    // LNbits: POST /api/v1/account with super-user key creates a new user + wallet.
    // The username is the merchant ID (unique), password is auto-generated.
    const merchantPassword = randomBytes(32).toString("hex");
    const res = await fetch(`${baseUrl}/api/v1/account`, {
      method: "POST", redirect: "error",
      headers: {
        "X-Api-Key": adminKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        username: params.merchantId,
        password: merchantPassword,
      }),
    });

    if (!res.ok) {
      logger.warn("lnbits_provision_wallet_failed", {
        status: res.status,
        merchantId: params.merchantId,
      });
      return null;
    }

    const data = await res.json();
    return {
      walletId: data.id,
      invoiceKey: data.inkey,
      adminKey: data.adminkey,
    };
  } catch (error) {
    logger.warn("lnbits_provision_wallet_error", {
      error: error instanceof Error ? error.message : String(error),
      merchantId: params.merchantId,
    });
    return null;
  }
}

/**
 * Auto-forward payment to merchant's Lightning Address.
 * Called after payment confirmation to implement "hot potato" custody.
 * Uses the merchant's LNbits admin key to pay out.
 */
export async function forwardPaymentToMerchant(params: {
  amountSats: number;
  lightningAddress: string;
  walletAdminKey: string;
  memo?: string;
}): Promise<{ success: boolean; error?: string }> {
  const baseUrl = process.env.LNBITS_URL;
  if (!baseUrl || !baseUrl.startsWith("https://")) return { success: false, error: "Secure LNbits connection required" };

  try {
    // Step 1: Resolve Lightning Address to LNURL pay endpoint
    const [user, domain] = params.lightningAddress.split("@");
    if (!/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(params.lightningAddress)) {
      return { success: false, error: "Invalid Lightning Address format" };
    }

    const lnurlRes = await fetch(`https://${domain}/.well-known/lnurlp/${user}`, {
      headers: { Accept: "application/json" }, redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!lnurlRes.ok) {
      return { success: false, error: `LNURL resolve failed: ${lnurlRes.status}` };
    }

    const lnurlData = await lnurlRes.json();
    const callback = lnurlData.callback;
    if (typeof callback !== "string" || !callback.startsWith("https://")) {
      return { success: false, error: "No callback in LNURL response" };
    }

    // Step 2: Request invoice from merchant's LNURL endpoint
    const amountMsat = params.amountSats * 1000;
    const sep = callback.includes("?") ? "&" : "?";
    const invoiceRes = await fetch(`${callback}${sep}amount=${amountMsat}`, {
      headers: { Accept: "application/json" }, redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!invoiceRes.ok) {
      return { success: false, error: `Invoice request failed: ${invoiceRes.status}` };
    }

    const invoiceData = await invoiceRes.json();
    const bolt11 = invoiceData.pr;
    if (!matchesForwardAmount(bolt11, params.amountSats)) {
      return { success: false, error: "Payout invoice amount mismatch" };
    }

    // Step 3: Pay the invoice via LNbits using merchant's admin key
    const payRes = await fetch(`${baseUrl}/api/v1/payments`, {
      method: "POST", redirect: "error",
      headers: {
        "X-Api-Key": params.walletAdminKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        out: true,
        bolt11,
        memo: params.memo || "ArxMint auto-forward",
      }),
    });

    if (!payRes.ok) {
      logger.warn("lnbits_forward_payment_failed", {
        status: payRes.status,
      });
      return { success: false, error: `LNbits pay failed: ${payRes.status}` };
    }

    logger.info("lnbits_payment_forwarded", {
      amountSats: params.amountSats,
    });
    return { success: true };
  } catch (error) {
    logger.warn("lnbits_forward_payment_error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Forward a payment to a merchant's BOLT12 offer (lno1...).
 *
 * Single-call against Phoenixd's `POST /payoffer` — Phoenixd is the actual
 * Lightning backend funding lnbits.arxmint.com, and it has native BOLT12
 * support. No LND tunnel, no fetchinvoice round-trip — Phoenixd does the
 * offer-decode and onion-message dance internally.
 *
 * Prerequisites (already configured on Vercel as of 2026-05-19):
 *   - PHOENIXD_URL: authenticated TLS endpoint
 *   - PHOENIXD_API_PASSWORD: HTTP Basic password (username is empty)
 *
 * Returns `unsupported: true` only if env vars are missing — caller treats
 * that as "skip silently, capture-only mode" rather than a failure.
 */
export async function forwardPaymentToBolt12Offer(params: {
  amountSats: number;
  offer: string;
  memo?: string;
}): Promise<{ success: boolean; unsupported?: boolean; error?: string }> {
  const phoenixdUrl = process.env.PHOENIXD_URL?.replace(/\/$/, "");
  const phoenixdPassword = process.env.PHOENIXD_API_PASSWORD;
  if (!phoenixdUrl?.startsWith("https://") || !phoenixdPassword) {
    return { success: false, unsupported: true, error: "Secure Phoenixd access is unavailable" };
  }

  try {
    // Phoenixd /payoffer expects form-urlencoded body.
    // Auth is HTTP Basic with empty username and password=PHOENIXD_API_PASSWORD.
    const auth = Buffer.from(`:${phoenixdPassword}`).toString("base64");
    const formBody = new URLSearchParams({
      offer: params.offer,
      amountSat: String(params.amountSats),
      ...(params.memo ? { message: params.memo.slice(0, 200) } : {}),
    });
    const res = await fetch(`${phoenixdUrl}/payoffer`, {
      method: "POST", redirect: "error",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody.toString(),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      // Common failure modes worth surfacing distinctly so logs are actionable:
      //   402 Payment Required → insufficient outbound liquidity
      //   400 → bad offer / amount mismatch
      //   504 / network errors → onion message to recipient timed out
      return { success: false, error: `Phoenixd /payoffer failed: ${res.status}` };
    }
    const data = (await res.json()) as {
      paymentId?: string;
      paymentHash?: string;
      recipientAmountSat?: number;
      routingFeeSat?: number;
    };

    logger.info("bolt12_payment_forwarded_phoenixd", {
      amountSats: params.amountSats,
      offerPrefix: params.offer.slice(0, 32),
      paymentHash: data.paymentHash,
      routingFeeSat: data.routingFeeSat,
    });
    return { success: true };
  } catch (error) {
    logger.warn("bolt12_forward_payment_error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check if a Lightning invoice has been paid via Phoenixd directly.
 * Handles fee-credit payments that LNbits can't detect.
 */
export async function checkPhoenixdPayment(paymentHash: string): Promise<boolean> {
  const baseUrl = process.env.LNBITS_URL;
  if (!baseUrl) return false;

  // Derive Phoenixd URL from LNbits URL (same host, port 9740)
  const phoenixdPassword = process.env.PHOENIXD_API_PASSWORD;
  const phoenixdUrl = process.env.PHOENIXD_URL;
  if (!phoenixdPassword || !phoenixdUrl?.startsWith("https://")) return false;

  try {
    const res = await fetch(`${phoenixdUrl}/payments/incoming/${paymentHash}`, {
      redirect: "error",
      headers: {
        Authorization: `Basic ${Buffer.from(`:${phoenixdPassword}`).toString("base64")}`,
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data.isPaid === true;
  } catch {
    return false;
  }
}

/**
 * Check if a Lightning invoice has been paid via LNbits.
 */
export async function checkLNbitsPayment(params: {
  paymentHash: string;
  walletInvoiceKey?: string;
}): Promise<LNbitsPaymentStatus> {
  const baseUrl = process.env.LNBITS_URL;
  const invoiceKey = params.walletInvoiceKey || process.env.LNBITS_INVOICE_KEY;

  if (!baseUrl || !invoiceKey || (process.env.NODE_ENV === "production" && !baseUrl.startsWith("https://"))) {
    return { paid: false, preimage: null };
  }

  try {
    const res = await fetch(
      `${baseUrl}/api/v1/payments/${params.paymentHash}`,
      {
        headers: { "X-Api-Key": invoiceKey }, redirect: "error",
      }
    );

    if (!res.ok) return { paid: false, preimage: null };

    const data = await res.json();
    return {
      paid: data.paid === true,
      preimage: data.preimage || null,
    };
  } catch {
    return { paid: false, preimage: null };
  }
}
