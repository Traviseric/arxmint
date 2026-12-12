import type { CheckoutSnapshot } from "./checkout-confirmation";
import crypto from "crypto";
import { isAllowedFulfillmentTarget, getFulfillmentSecret } from "./fulfillment-target";
import { db } from "@/lib/db";
import { emitInvoiceStateChanged } from "@/lib/invoice-events";
import { logger } from "@/lib/logger";
import { triggerPaymentWebhooks, deliverWebhook } from "@/lib/webhook-engine";
import { sendTelegramNotification, formatPaymentMessage } from "@/lib/telegram-notify";
import { sendPaymentReceivedEmail, sendPaymentReceiptEmail } from "@/lib/email";
import { createDropshipOrder } from "@/lib/printful/client";
import type { PrintfulOrderPayload } from "@/lib/printful/types";

const OPENBAZAAR_FULFILL_URL = "https://openbazaar.ai/api/storefront/fulfill";

export interface SettledCheckout extends CheckoutSnapshot {
    memo: string | null;
    customer_email: string | null;
    shipping_data: Record<string, string> | null;
    fulfillment_url: string | null;
    metadata: Record<string, string | boolean> | null;
    identity_linked: boolean;
    privacy_level: string;
    nostr_pubkey: string | null;
    teneo_user_id: string | null;
}

// Only called for the row returned by the winning conditional database update.
export async function fulfillPaidCheckout(session: SettledCheckout): Promise<void> {
    if (session.status !== "paid" || !session.paid_at || session.demo_mode) {
        throw new Error("Unsettled checkout");
    }
    const sessionId = session.id;
    const { supabase } = await import("@/lib/supabase");
    const tasks: Promise<unknown>[] = [];
    try {
        // If this payment is for the ArxMint Store, trigger OpenBazaar fulfillment webhook
        if (session.merchant_id === "arxmint-store") {
            logger.info(`Triggering OpenBazaar fulfillment for session ${sessionId}`);

            // Attempt to extract productId from memo if it was passed there.
            // Default to "unknown" if not found so OpenBazaar knows to look at the invoice amount/memo manually.
            let productId = "unknown";
            if (session.memo) {
                // If the frontend passed product ID as part of memo or we just send the whole title
                productId = session.memo;
            }

            const shippingData = session.shipping_data || null;

            const payload = {
                sessionId: session.id,
                productId,
                paymentProvider: "arxmint",
                amountSats: session.amount_sats,
                paidAt: session.paid_at || new Date().toISOString(),
                customerEmail: shippingData?.email || "",
                ...(shippingData && {
                    shipping: {
                        fullName: shippingData.fullName,
                        street: shippingData.street,
                        city: shippingData.city,
                        state: shippingData.state,
                        zip: shippingData.zip,
                        country: "US",
                    },
                }),
            };

            const secret = process.env.ARXMINT_WEBHOOK_SECRET;
            if (!secret) throw new Error("Store fulfillment signing key unavailable");
            const hmac = crypto.createHmac("sha256", secret);
            hmac.update(JSON.stringify(payload));
            const signature = hmac.digest("hex");

            try {
                const fulfillRes = await fetch(OPENBAZAAR_FULFILL_URL, {
                    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
                    headers: {
                        "Content-Type": "application/json",
                        "X-ArxMint-Signature": signature,
                    },
                    body: JSON.stringify(payload),
                });

                if (!fulfillRes.ok) {
                    logger.error("store_fulfillment_failed", { sessionId, status: fulfillRes.status });
                }
            } catch (upstreamError: unknown) {
                logger.error("Failed to connect to OpenBazaar API", {
                    error: upstreamError instanceof Error ? upstreamError.message : String(upstreamError)
                });
                logger.error("store_fulfillment_unreachable", { sessionId });
            }
        }

        // If the session has a fulfillment_url, deliver a HMAC-signed webhook there.
        //    This is the generic path for Bazaar, Teneo, and any future storefront
        //    integrations — the receiver verifies ArxMint-Signature just like the
        //    webhook engine does. Secret is per-merchant so each integration can
        //    rotate independently; falls through to the global secret if no
        //    merchant-specific one is set.
        if (session.fulfillment_url) {
            const fulfillSecret = getFulfillmentSecret(session.merchant_id);
            if (!fulfillSecret || !isAllowedFulfillmentTarget(session.merchant_id, session.fulfillment_url)) {
                throw new Error("Fulfillment destination or signing key unavailable");
            }

            const fulfillPayload = {
                id: `wdlv_bazaar_${sessionId.slice(0, 8)}`,
                event: "payment.completed" as const,
                created: Math.floor(Date.now() / 1000),
                data: {
                    paymentId: sessionId,
                    amount: session.amount_sats ?? 0,
                    merchantId: session.merchant_id ?? "",
                    metadata: {
                        source: "bazaar",
                        memo: session.memo ?? null,
                    },
                },
            };

            const syntheticEndpoint = {
                id: `bazaar_fulfillment_${sessionId.slice(0, 8)}`,
                merchantId: session.merchant_id ?? "",
                url: session.fulfillment_url,
                secret: fulfillSecret,
                events: ["payment.completed" as const],
                active: true,
                createdAt: Date.now(),
            };

            tasks.push(deliverWebhook(syntheticEndpoint, fulfillPayload)
                .then((result) => {
                    if (result.success) {
                        logger.info("bazaar_fulfillment_delivered", {
                            sessionId,
                            attempts: result.attempts,
                        });
                    } else {
                        logger.warn("bazaar_fulfillment_failed", {
                            sessionId,
                            attempts: result.attempts,
                            error: result.error,
                        });
                    }
                }));
        }

        // If this payment is for ArxMint Merch (Lightning-paid), trigger Printful dropship
        if (session.merchant_id === "arxmint-merch") {
            const meta = session.metadata || {};
            if (meta.needs_dropship === "true" && typeof meta.printful_items === "string") {
                logger.info(`Triggering Printful fulfillment for merch session ${sessionId}`);
                try {
                    const printfulItems = JSON.parse(meta.printful_items) as Array<{
                        sync_variant_id: number;
                        quantity: number;
                        name: string;
                    }>;

                    const shippingData = session.shipping_data;
                    if (!shippingData) {
                        logger.error(`No shipping data for merch session ${sessionId}`);
                    } else {
                        const payload: PrintfulOrderPayload = {
                            external_id: sessionId,
                            recipient: {
                                name: shippingData.fullName || "Customer",
                                address1: shippingData.street || "",
                                city: shippingData.city || "",
                                state_code: shippingData.state || "",
                                country_code: "US",
                                zip: shippingData.zip || "",
                                email: shippingData.email || "",
                            },
                            items: printfulItems.map((item) => ({
                                sync_variant_id: item.sync_variant_id,
                                quantity: item.quantity,
                            })),
                        };

                        const result = await createDropshipOrder(payload, { confirm: true });
                        if (result.ok) {
                            logger.info(`Printful order created: ${result.data.id} for session ${sessionId}`);
                        } else {
                            logger.error(`Printful order failed for session ${sessionId}: ${result.error}`);
                        }
                    }
                } catch (err: unknown) {
                    logger.error("Printful fulfillment error", {
                        error: err instanceof Error ? err.message : String(err),
                    });
                }
            }
        }

        // Best-effort identity linking on payment confirmation.
        if (
          !session.identity_linked &&
          session.privacy_level !== "maximum" &&
          session.nostr_pubkey &&
          session.teneo_user_id
        ) {
          try {
            const { autoLinkCheckoutIdentity } = await import("@/lib/identity");
            await autoLinkCheckoutIdentity(session.nostr_pubkey, session.teneo_user_id);
            const { error } = await supabase
              .from("checkout_sessions")
              .update({ identity_linked: true })
              .eq("id", sessionId);
            if (error) throw error;
          } catch {
            logger.warn("checkout_link_failed", { sessionId });
          }
        }

        tasks.push(
            triggerPaymentWebhooks(session.merchant_id, sessionId, session.amount_sats, "payment.completed", { memo: session.memo }),
            sendTelegramNotificationForMerchant(session.merchant_id, session.amount_sats, session.memo),
            sendPaymentNotificationEmails(session.merchant_id, session.amount_sats, sessionId,
                session.paid_at, session.customer_email ?? session.shipping_data?.email ?? null),
            submitToBtcMapOnFirstPayment(supabase, session.merchant_id),
        );

        // Marketplace pool sales have a separate creator payout.
        if (!session.metadata?.skipAutoForward) {
            tasks.push(autoForwardToMerchant(supabase, session.merchant_id, session.amount_sats, sessionId));
        }

        const invoice = await db.invoice.findUnique({
            where: { paymentSessionId: sessionId },
            include: {
                lineItems: {
                    orderBy: { sortOrder: "asc" },
                },
            },
        });

        if (invoice && invoice.status !== "paid" && invoice.status !== "void" &&
            invoice.merchantId === session.merchant_id && Number(invoice.totalMinor) === session.amount_sats) {
            const previousStatus = invoice.status;
            const updatedInvoice = await db.invoice.update({
                where: { id: invoice.id, paymentSessionId: sessionId, status: previousStatus },
                data: {
                    status: "paid",
                    paidAt: new Date(),
                },
                include: {
                    lineItems: {
                        orderBy: { sortOrder: "asc" },
                    },
                },
            });

            await emitInvoiceStateChanged({
                invoice: updatedInvoice,
                previousStatus,
                lineItems: updatedInvoice.lineItems,
            });
        }

    } catch {
        // Never retry a transfer automatically after an ambiguous failure.
        logger.error("checkout_fulfillment_review_required", { sessionId });
    } finally {
        const results = await Promise.allSettled(tasks);
        if (results.some(result => result.status === "rejected")) {
            logger.error("checkout_delivery_review_required", { sessionId });
        }
    }
}

// ---- Fulfillment helpers ----

// ---- Telegram helpers ----

interface MerchantRow {
  business_name?: string;
  telegram_chat_id?: string | null;
}

/**
 * Look up merchant's Telegram chat ID and send a payment notification.
 * Tries Supabase first, falls back to seed-merchant names.
 * Always fire-and-forget — never throws.
 */
async function sendTelegramNotificationForMerchant(
    merchantId: string,
    amountSats: number,
    memo: string | null
): Promise<void> {
    let merchantName = merchantId;
    let telegramChatId: string | null = null;

    // Seed merchant display names
    const SEED_NAMES: Record<string, string> = {
        "seed-black-bear": "Black Bear Window Cleaning",
        "seed-glacier": "The Ice Cream Parlor by Glacier",
        "seed-teneo": "Teneo",
        "arxmint-store": "ArxMint Store",
    };
    if (SEED_NAMES[merchantId]) merchantName = SEED_NAMES[merchantId];

    // Try Supabase for name + telegram_chat_id
    try {
        const { supabase } = await import("@/lib/supabase");
        const { data } = await supabase
            .from("merchant_pledges")
            .select("business_name, telegram_chat_id")
            .eq("id", merchantId)
            .single();

        const row = data as MerchantRow | null;
        if (row) {
            if (row.business_name) merchantName = row.business_name;
            if (row.telegram_chat_id) telegramChatId = row.telegram_chat_id;
        }
    } catch {
        // DB unavailable — no Telegram chat ID
    }

    if (!telegramChatId) return;

    const message = await formatPaymentMessage(amountSats, merchantName, memo);
    await sendTelegramNotification(telegramChatId, message);
}

// ---- BTCMap auto-submit on first payment ----

/**
 * Check if this is the merchant's first paid checkout session.
 * If so, fire a BTCMap submission request (non-blocking).
 */
async function submitToBtcMapOnFirstPayment(
    _supabase: unknown,
    merchantId: string
): Promise<void> {
    // Re-import supabase to avoid deep type instantiation from chained generics
    const { supabase: sb } = await import("@/lib/supabase");

    // Count paid sessions for this merchant — if more than 1, it's not the first
    const { data: sessions, error } = await sb
        .from("checkout_sessions")
        .select("id")
        .eq("merchant_id", merchantId)
        .eq("status", "paid").eq("demo_mode", false)
        .limit(2);

    if (error || !sessions) return;

    // Only proceed on the first paid session.
    if (sessions.length !== 1) return;

    try {
        const origin = process.env.NEXT_PUBLIC_APP_URL || "https://arxmint.com";
        await fetch(`${origin}/api/btcmap/submit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ merchantId }),
        });
        logger.info("btcmap_first_payment_submit_triggered", { merchantId });
    } catch {
        // Silent — BTCMap submission is best-effort
    }
}

// ---- Payment notification email helpers ----

/**
 * Fetch BTC/USD price from mempool.space (best-effort).
 * Returns null on any failure — caller must handle gracefully.
 */
async function fetchBtcPriceUsd(): Promise<number | null> {
    try {
        const res = await fetch("https://mempool.space/api/v1/prices", {
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        const data = await res.json();
        return typeof data.USD === "number" ? data.USD : null;
    } catch {
        return null;
    }
}

/**
 * Look up merchant info and send payment notification emails.
 * - Send to the merchant when enabled.
 * - Sends receipt to customer only if customerEmail is provided.
 * Always fire-and-forget — never throws.
 */
async function sendPaymentNotificationEmails(
    merchantId: string,
    amountSats: number,
    sessionId: string,
    paidAt: string,
    customerEmail: string | null
): Promise<void> {
    // Seed merchant display names
    const SEED_MERCHANTS: Record<string, { name: string; email?: string }> = {
        "seed-black-bear": { name: "Black Bear Window Cleaning" },
        "seed-glacier": { name: "The Ice Cream Parlor by Glacier" },
        "seed-teneo": { name: "Teneo" },
        "arxmint-store": { name: "ArxMint Store" },
    };

    let merchantName = SEED_MERCHANTS[merchantId]?.name ?? merchantId;
    let merchantEmail: string | null = null;

    // Look up merchant from Supabase
    try {
        const { supabase } = await import("@/lib/supabase");
        const { data } = await supabase
            .from("merchant_pledges")
            .select("business_name, email")
            .eq("id", merchantId)
            .single();

        if (data) {
            if (data.business_name) merchantName = data.business_name;
            const { data: wallet, error } = await supabase.from("merchant_wallets")
                .select("email_notifications").eq("merchant_id", merchantId).maybeSingle();
            if (!error && wallet?.email_notifications !== false && data.email) merchantEmail = data.email;
        }
    } catch {
        // DB unavailable
    }

    if (!merchantEmail && !customerEmail) return;

    // Fetch BTC price for USD conversion
    const btcPrice = await fetchBtcPriceUsd();
    const amountUsd = btcPrice
        ? ((amountSats / 100_000_000) * btcPrice).toFixed(2)
        : null;

    const emailData = {
        merchantName,
        amountSats,
        amountUsd,
        sessionId,
        paidAt,
    };

    if (merchantEmail) {
        const sent = await sendPaymentReceivedEmail({ ...emailData, to: merchantEmail });
        if (!sent) logger.warn("merchant_receipt_failed", { sessionId });
    }

    // Send customer receipt (only if email available)
    if (customerEmail) {
        const sent = await sendPaymentReceiptEmail({ ...emailData, to: customerEmail });
        if (!sent) logger.warn("customer_receipt_failed", { sessionId });
    }
}

/**
 * Auto-forward payment to merchant's Lightning Address.
 * Implements "hot potato" custody — funds leave ArxMint in seconds.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function autoForwardToMerchant(supabase: any, merchantId: string, amountSats: number, sessionId: string) {
    if (!amountSats || amountSats < 1) return;

    // Look up merchant's wallet and payout address
    const { data: wallet } = await supabase
        .from("merchant_wallets")
        .select("lnbits_admin_key, payout_address, payout_type, auto_forward_enabled")
        .eq("merchant_id", merchantId)
        .single();

    // Only payout_address is universally required. lnbits_admin_key is needed
    // ONLY for the lightning_address (LNURL-pay) path — the bolt12_offer path
    // forwards via Phoenixd /payoffer and has no admin key (e.g. seed-teneo).
    // Requiring it here would skip every BOLT12 merchant's forward. Checked
    // in the lightning_address branch below instead.
    if (!wallet?.payout_address) {
        logger.info("auto_forward_skipped", { merchantId, reason: "no payout address" });
        return;
    }

    if (wallet.auto_forward_enabled !== true) {
        logger.info("auto_forward_skipped", { merchantId, reason: "auto_forward disabled" });
        return;
    }

    if (wallet.payout_type === "bolt12_offer") {
        const { forwardPaymentToBolt12Offer } = await import("@/lib/lnbits");
        const result = await forwardPaymentToBolt12Offer({
            amountSats,
            offer: wallet.payout_address,
            memo: `ArxMint forward — session ${sessionId.slice(0, 8)}`,
        });
        if (result.success) {
            logger.info("bolt12_auto_forward_success", { merchantId, amountSats, sessionId });
        } else if (result.unsupported) {
            // Expected state until tunnel + macaroon are configured. Logged
            // for manual reconciliation.
            logger.warn("bolt12_auto_forward_pending", {
                merchantId,
                amountSats,
                sessionId,
                reason: "LND REST not configured — capture only, manual drain required",
            });
        } else {
            logger.warn("bolt12_auto_forward_failed", {
                merchantId,
                amountSats,
                sessionId,
                error: result.error,
            });
        }
        return;
    }
    if (wallet.payout_type !== "lightning_address") {
        logger.info("auto_forward_skipped", { merchantId, reason: `payout_type=${wallet.payout_type}, only lightning_address supported` });
        return;
    }

    // LNURL-pay forwarding pulls funds from the merchant's LNbits wallet, which
    // needs the admin key. (BOLT12 above doesn't — it pays from Phoenixd.)
    if (!wallet.lnbits_admin_key) {
        logger.info("auto_forward_skipped", { merchantId, reason: "lightning_address payout requires lnbits_admin_key" });
        return;
    }

    const { forwardPaymentToMerchant } = await import("@/lib/lnbits");
    const result = await forwardPaymentToMerchant({
        amountSats,
        lightningAddress: wallet.payout_address,
        walletAdminKey: wallet.lnbits_admin_key,
        memo: `ArxMint forward — session ${sessionId.slice(0, 8)}`,
    });

    if (result.success) {
        logger.info("auto_forward_success", { merchantId, amountSats, sessionId });
    } else {
        logger.warn("auto_forward_failed", { merchantId, amountSats, error: result.error });
    }
}
