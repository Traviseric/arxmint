// ============================================================
// ArxMint — Checkout API
// POST /api/checkout — create a Lightning invoice for a merchant
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { validateAmount } from "@/lib/validation";
import { checkRateLimit } from "@/lib/rate-limit";
import { withIdempotency } from "@/lib/idempotency";
import { apiError } from "@/lib/api-error";
import { getAuthPubkey, getCallerFromRequest } from "@/lib/auth-middleware";
import { db } from "@/lib/db";
import { priceMerchOrder } from "@/lib/merch/lightning-order";
import { pooledCheckout } from "@/lib/checkout-confirmation";
import { isAllowedFulfillmentTarget, getFulfillmentSecret } from "@/lib/fulfillment-target";
import { emitInvoiceStateChanged } from "@/lib/invoice-events";
import { buildInvoicePaymentLink } from "@/lib/invoices";

const INVOICE_TTL_MS = 10 * 60 * 1000; // 10 minutes
// Demo mode: only in development or when DEMO_MODE=true explicitly set.
// Never auto-enabled in production — production failures return 503, not fake invoices.
const DEMO_MODE = process.env.DEMO_MODE === "true" || process.env.NODE_ENV === "development";

export async function POST(request: NextRequest) {
  // Rate limit: 60 per minute per IP. The previous bucket (10/hour) tripped on
  // any moderately busy merchant — a shared NAT (cafe wifi, corporate VPN) would
  // hit the ceiling after the 11th customer of the hour and start returning 429.
  // 60/min keeps real abuse out while letting legitimate retail traffic through.
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const rl = checkRateLimit(`checkout:${ip}`, { windowMs: 60_000, maxRequests: 60 });
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Try again later." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfter ?? 60) } }
    );
  }

  return withIdempotency(request, async () => {
    try {
      const body = await request.json();
      const { merchantId: rawMerchantId, memo, shipping, metadata: suppliedMetadata, invoiceId, privacyLevel: rawPrivacyLevel, paymentRail: rawPaymentRail, customerEmail: rawCustomerEmail, fulfillmentUrl: rawFulfillmentUrl } = body;
      const fulfillmentUrl = typeof rawFulfillmentUrl === "string" ? rawFulfillmentUrl.trim() || null : null;
      const privacyLevel: "standard" | "maximum" =
        rawPrivacyLevel === "maximum" ? "maximum" : "standard";
      const paymentRail: "lightning" | "cashu" | "onchain" =
        rawPaymentRail === "cashu" ? "cashu" : rawPaymentRail === "onchain" ? "onchain" : "lightning";
      const customerEmail: string | null =
        typeof rawCustomerEmail === "string" && rawCustomerEmail.trim().length > 0
          ? rawCustomerEmail.trim().slice(0, 254)
          : null;
      let merchantId =
        typeof rawMerchantId === "string" && rawMerchantId.trim().length > 0
          ? rawMerchantId.trim()
          : undefined;
      let invoiceRecord:
        | {
            id: string;
            invoiceNumber: string;
            merchantId: string | null;
            currency: "BTC" | "USD";
            status: "draft" | "sent" | "paid" | "overdue" | "void";
            totalMinor: number;
            paymentRail: "lightning" | "cashu" | "stripe";
          }
        | null = null;

      if (invoiceId !== undefined) {
        if (typeof invoiceId !== "string" || invoiceId.trim().length === 0) {
          return apiError(400, "MISSING_FIELD", "invoiceId must be a non-empty string");
        }

        invoiceRecord = await db.invoice.findUnique({
          where: { id: invoiceId.trim() },
          select: {
            id: true,
            invoiceNumber: true,
            merchantId: true,
            currency: true,
            status: true,
            totalMinor: true,
            paymentRail: true,
          },
        });

        if (!invoiceRecord) {
          return apiError(404, "INVOICE_NOT_FOUND", "Invoice not found");
        }

        // USD invoices or stripe-rail invoices → redirect to Stripe checkout
        if (invoiceRecord.currency === "USD" || invoiceRecord.paymentRail === "stripe") {
          const origin = new URL(request.url).origin;
          return NextResponse.json({
            redirect: "stripe",
            checkoutUrl: `${origin}/api/checkout/stripe`,
            message: "This invoice requires payment via credit card. POST to /api/checkout/stripe with { invoiceId }.",
            invoiceId: invoiceRecord.id,
            invoiceNumber: invoiceRecord.invoiceNumber,
            currency: invoiceRecord.currency,
            paymentRail: invoiceRecord.paymentRail,
          }, { status: 303 });
        }

        if (invoiceRecord.status === "paid") {
          return apiError(409, "INVOICE_ALREADY_PAID", "Invoice is already paid");
        }

        if (invoiceRecord.status === "void") {
          return apiError(409, "INVOICE_VOID", "Void invoices cannot be paid");
        }

        if (
          merchantId &&
          invoiceRecord.merchantId &&
          merchantId !== invoiceRecord.merchantId
        ) {
          return apiError(403, "INVOICE_MERCHANT_MISMATCH", "Invoice does not belong to this merchant");
        }

        merchantId = merchantId ?? invoiceRecord.merchantId ?? undefined;
      }

      if (!merchantId) {
        return apiError(400, "MISSING_FIELD", "merchantId is required");
      }

      if (fulfillmentUrl && !isAllowedFulfillmentTarget(merchantId, fulfillmentUrl)) {
        return apiError(400, "INVALID_FULFILLMENT_TARGET", "No matching fulfillment destination.");
      }

      const amountSats = invoiceRecord
        ? invoiceRecord.totalMinor
        : validateAmount(body.amountSats);
      if (!DEMO_MODE && (
        (fulfillmentUrl && !getFulfillmentSecret(merchantId)) ||
        (merchantId === "arxmint-store" && !process.env.ARXMINT_WEBHOOK_SECRET)
      )) return apiError(503, "FULFILLMENT_UNAVAILABLE", "Store fulfillment unavailable.");

      let metadata = suppliedMetadata && typeof suppliedMetadata === "object" && !Array.isArray(suppliedMetadata)
        ? { ...suppliedMetadata } : null;
      if (metadata) {
        delete metadata.arxmintReview;
        delete metadata.printful_items;
        delete metadata.needs_dropship;
        if (metadata.skipAutoForward && getCallerFromRequest(request) !== "marketplace-system") {
          return apiError(403, "PRIVATE_OPTION", "This payment option requires a marketplace login.");
        }
      }
      if (merchantId === "arxmint-merch") {
        const order = priceMerchOrder(body.items);
        if (!order || order.totalSats !== amountSats || !shipping?.email || !shipping?.fullName || !shipping?.street) {
          return apiError(400, "INVALID_ORDER", "A valid merch order and shipping details are required.");
        }
        metadata = { source: "arxmint-merch-lightning", needs_dropship: "true", printful_items: JSON.stringify(order.printfulItems) };
      }
      const sanitizedMemo = memo
        ? String(memo).trim().slice(0, 200)
        : invoiceRecord
          ? `Invoice ${invoiceRecord.invoiceNumber}`
          : undefined;

      // Look up merchant
      let merchant: { id: string; businessName: string; checkout_enabled: boolean } | null = null;

      try {
        const { supabase } = await import("@/lib/supabase");
        const { data, error } = await supabase
          .from("merchant_pledges")
          .select("id, business_name, approved, checkout_enabled")
          .eq("id", merchantId)
          .maybeSingle();

        if (error && !DEMO_MODE) return apiError(503, "MERCHANT_UNAVAILABLE", "Merchant lookup unavailable");
        if (!error && data) {
          merchant = {
            id: data.id,
            businessName: data.business_name,
            checkout_enabled: data.checkout_enabled && data.approved,
          };
        }
      } catch {
        if (!DEMO_MODE) return apiError(503, "MERCHANT_UNAVAILABLE", "Merchant lookup unavailable");
      }

      // These storefronts predate merchant pledges. Never override a disabled record.
      if (!merchant && merchantId === "seed-glacier") {
        merchant = { id: "seed-glacier", businessName: "The Ice Cream Parlor by Glacier", checkout_enabled: true };
      }
      if (!merchant && merchantId === "seed-teneo") {
        merchant = { id: "seed-teneo", businessName: "Teneo", checkout_enabled: true };
      }
      if (!merchant && merchantId === "arxmint-store") {
        merchant = { id: "arxmint-store", businessName: "ArxMint Store", checkout_enabled: true };
      }
      if (DEMO_MODE && !merchant && merchantId === "seed-black-bear") {
        merchant = { id: "seed-black-bear", businessName: "Black Bear Window Cleaning", checkout_enabled: true };
      }
      if (!merchant && merchantId === "arxmint-merch") {
        merchant = { id: "arxmint-merch", businessName: "ArxMint Merch", checkout_enabled: true };
      }

      if (!merchant) {
        return apiError(404, "MERCHANT_NOT_FOUND", "Merchant not found");
      }
      if (!merchant.checkout_enabled) {
        return apiError(403, "CHECKOUT_DISABLED", "Checkout not enabled for this merchant");
      }

      // Only Lightning has a server-side settlement verifier in production.
      const availableRails: ("lightning" | "cashu" | "onchain")[] = ["lightning"];
      if (DEMO_MODE) availableRails.push("cashu", "onchain");

      // Validate requested rail is available
      if (paymentRail !== "lightning" && !availableRails.includes(paymentRail)) {
        return apiError(
          400,
          "RAIL_NOT_CONFIGURED",
          `Payment rail '${paymentRail}' is not configured for this merchant`
        );
      }

      const sessionId = randomBytes(16).toString("hex");
      const expiresAt = new Date(Date.now() + INVOICE_TTL_MS);
      let invoice: string;
      let rHash: string | null = null;
      let demoMode = false;

      if (!DEMO_MODE) {
        // Validate payment backend is configured before attempting invoice creation.
        // Fail loudly here rather than silently falling through to a confusing L402/503 chain.
        if (paymentRail === "lightning" && (!process.env.LNBITS_URL || !process.env.LNBITS_INVOICE_KEY)) {
          return apiError(
            503,
            "LNBITS_NOT_CONFIGURED",
            "Payment backend is not configured. Set LNBITS_URL and LNBITS_INVOICE_KEY environment variables."
          );
        }

        // Wallet isolation: only the explicitly pooled storefronts use the
        // default key. A wallet lookup failure must never select another wallet.
        const { createLNbitsInvoice, getMerchantInvoiceKey } = await import("@/lib/lnbits");
        const merchantKey = await getMerchantInvoiceKey(merchantId, true);
        if (!merchantKey && !pooledCheckout(merchantId)) {
          return apiError(503, "WALLET_UNAVAILABLE", "Merchant wallet unavailable.");
        }
        const lnbitsResult = await createLNbitsInvoice({
          amount: amountSats,
          memo: sanitizedMemo || `Payment to ${merchant.businessName}`,
          walletInvoiceKey: merchantKey ?? undefined,
        });
        if (!lnbitsResult?.paymentRequest || !/^[a-f0-9]{64}$/.test(lnbitsResult.paymentHash)) {
          return apiError(503, "PAYMENT_BACKEND_UNAVAILABLE", "Payment backend temporarily unavailable.");
        }
        invoice = lnbitsResult.paymentRequest;
        rHash = lnbitsResult.paymentHash;
      } else {
        // Demo mode: generate a realistic-looking placeholder URI for the selected rail
        if (paymentRail === "cashu") {
          invoice = buildCashuPaymentUri("https://demo.arxmint.com/mint", amountSats);
        } else if (paymentRail === "onchain") {
          // bc1q... — well-known signet/demo address (unpayable on mainnet)
          invoice = buildBip21Uri("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", amountSats);
        } else {
          invoice = generateDemoInvoice(amountSats);
        }
        demoMode = true;
      }

      // Extract identity signals now so they can be stored on the session
      // and reused by the payment webhook if linking hasn't fired yet.
      let nostrPubkeySignal: string | null = null;
      let teneoUserIdSignal: string | null = null;
      try {
        nostrPubkeySignal = getAuthPubkey(request) || null;
        const teneoHeader = request.headers.get("X-Teneo-Auth");
        if (teneoHeader) {
          const { parseTeneoAuthUserId } = await import("@/lib/identity");
          teneoUserIdSignal = parseTeneoAuthUserId(teneoHeader);
        }
      } catch {
        // Non-fatal — signals remain null
      }

      // Store session in Supabase
      try {
        const { supabase } = await import("@/lib/supabase");
        const { error } = await supabase.from("checkout_sessions").insert({
          id: sessionId,
          merchant_id: merchantId,
          amount_sats: amountSats,
          memo: sanitizedMemo || `Payment to ${merchant.businessName}`,
          invoice,
          r_hash: rHash,
          status: "pending",
          demo_mode: demoMode,
          expires_at: expiresAt.toISOString(),
          privacy_level: privacyLevel,
          payment_rail: paymentRail,
          ...(nostrPubkeySignal && { nostr_pubkey: nostrPubkeySignal }),
          ...(teneoUserIdSignal && { teneo_user_id: teneoUserIdSignal }),
          ...(shipping && { shipping_data: shipping }),
          ...(customerEmail && { customer_email: customerEmail }),
          ...(metadata && { metadata }),
          ...(fulfillmentUrl && { fulfillment_url: fulfillmentUrl }),
        });
        if (error) throw error;
      } catch {
        return apiError(503, "CHECKOUT_UNAVAILABLE", "Checkout could not be saved.");
      }

      if (invoiceRecord) {
        const invoicePaymentLink = buildInvoicePaymentLink(
          {
            id: invoiceRecord.id,
            merchantId,
            paymentRail: invoiceRecord.paymentRail,
          },
          new URL(request.url).origin
        );

        const updatedInvoice = await db.invoice.update({
          where: { id: invoiceRecord.id },
          data: {
            paymentSessionId: sessionId,
            paymentLink: invoicePaymentLink,
            ...(invoiceRecord.status === "draft"
              ? { status: "sent", sentAt: new Date() }
              : {}),
          },
          include: {
            lineItems: {
              orderBy: { sortOrder: "asc" },
            },
          },
        });

        if (invoiceRecord.status === "draft") {
          await emitInvoiceStateChanged({
            invoice: updatedInvoice,
            previousStatus: "draft",
            lineItems: updatedInvoice.lineItems,
          });
        }
      }

      // Best-effort cross-auth identity linking.
      // Skipped when privacyLevel === 'maximum' (customer has opted out of cross-auth tracking).
      // Uses signals extracted above — no duplicate header reads.
      // Fire-and-forget; checkout never fails due to identity linking.
      if (privacyLevel !== "maximum" && nostrPubkeySignal && teneoUserIdSignal) {
        try {
          const { autoLinkCheckoutIdentity } = await import("@/lib/identity");
          await autoLinkCheckoutIdentity(nostrPubkeySignal, teneoUserIdSignal);
          // Mark session as identity-linked (best-effort — ignore if DB update fails)
          try {
            const { supabase } = await import("@/lib/supabase");
            const { error } = await supabase
              .from("checkout_sessions")
              .update({ identity_linked: true })
              .eq("id", sessionId);
            if (error) throw error;
          } catch { /* ignore */ }
        } catch {
          // Silent — identity linking must never affect checkout outcome
        }
      }

      return NextResponse.json({
        sessionId,
        invoice,      // backward compat — always the primary payment URI for the selected rail
        paymentUri: invoice,
        paymentRail,
        availableRails,
        expiresAt: expiresAt.toISOString(),
        demoMode,
        merchantName: merchant.businessName,
        amountSats,
        ...(invoiceRecord
          ? {
              invoiceId: invoiceRecord.id,
              invoiceNumber: invoiceRecord.invoiceNumber,
            }
          : {}),
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Something went wrong";
      return apiError(400, "BAD_REQUEST", message);
    }
  });
}

function generateDemoInvoice(amountSats: number): string {
  // Generate a realistic-looking but unpayable BOLT11 string for demo/dev
  const rand = randomBytes(32).toString("hex");
  return `lnbc${amountSats}n1demo${rand.slice(0, 52)}`;
}

/** Build a Cashu payment URI pointing to the merchant's Cashu mint */
function buildCashuPaymentUri(mintUrl: string, amountSats: number): string {
  // cashu:// scheme allows Cashu wallets to open and pay to a specific mint.
  // Format: cashu://mint?mint=<encoded-url>&amount=<sats>&unit=sat
  // Full NUT-24 ecash payment support (receive ecash tokens directly) is Phase 3.
  const encoded = encodeURIComponent(mintUrl);
  return `cashu://pay?mint=${encoded}&amount=${amountSats}&unit=sat`;
}

/** Build a BIP21 Bitcoin payment URI */
function buildBip21Uri(address: string, amountSats: number): string {
  // BIP21: bitcoin:<address>?amount=<BTC>
  const btcAmount = (amountSats / 100_000_000).toFixed(8);
  return `bitcoin:${address}?amount=${btcAmount}`;
}
