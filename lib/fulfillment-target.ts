// Only an operator-configured merchant/destination pair can receive signed events.
// A customer cannot redirect a signed fulfillment callback to another host.
export function isAllowedFulfillmentTarget(merchant: string, url: string): boolean {
  try {
    const target = new URL(url);
    if (target.protocol !== "https:" || target.username || target.password || target.hash) {
      return false;
    }
    const targets = JSON.parse(process.env.ARXMINT_FULFILLMENT_TARGETS ?? "{}");
    return Object.hasOwn(targets, merchant) && Array.isArray(targets[merchant]) &&
      targets[merchant].includes(target.href);
  } catch {
    return false;
  }
}

/**
 * Pick the HMAC secret used to sign fulfillment webhooks based on merchant.
 * Each integration gets its own secret so we can rotate them independently
 * without affecting the others. ARXMINT_WEBHOOK_SECRET is the global fallback
 * for new merchants that haven't been given a dedicated secret yet.
 */
export function getFulfillmentSecret(merchantId: string): string | null {
    if (merchantId === "seed-teneo") {
        return (
            process.env.ARXMINT_TENEO_WEBHOOK_SECRET ||
            process.env.ARXMINT_WEBHOOK_SECRET ||
            null
        );
    }
    // arxmint-store / Bazaar / catch-all
    return (
        process.env.ARXMINT_BAZAAR_WEBHOOK_SECRET ||
        process.env.ARXMINT_WEBHOOK_SECRET ||
        null
    );
}
