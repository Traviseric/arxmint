import type { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { getMerchantFromRequest } from "@/lib/merchant-session";
import { extractMerchantKey, lookupMerchantKey } from "@/lib/merchant-auth";

// Wallet settings, keys and the owner dashboard are private to the merchant
// authenticated by their email link. A general login or API credential cannot
// change ownership or payout instructions.
export async function requireMerchantDashboardAccess(
  request: NextRequest, merchantId: string, permission: "read" | "write" = "read"
): Promise<Response | null> {
  const session = getMerchantFromRequest(request);
  if (!session) return apiError(401, "MERCHANT_AUTH_REQUIRED", "Merchant login is required.");
  if (session.merchantId !== merchantId) {
    return apiError(403, "FORBIDDEN_MERCHANT", "Sign in to the requested merchant account.");
  }
  const origin = request.headers.get("origin");
  if (permission === "write" && origin && origin !== new URL(request.url).origin) {
    return apiError(403, "ORIGIN_MISMATCH", "Use the merchant dashboard to make changes.");
  }
  return null;
}

/** Identity for private integration endpoints. Only a live, persisted key
 * or a matching merchant session can authorize a production request. */
export async function resolveMerchantPrincipal(request: NextRequest): Promise<string | null> {
  const session = getMerchantFromRequest(request);
  if (session) {
    const origin = request.headers.get("origin");
    if (request.method !== "GET" && origin && origin !== new URL(request.url).origin) return null;
    return session.merchantId;
  }
  const key = extractMerchantKey(request.headers.get("authorization"));
  if (!key) return null;
  const record = await lookupMerchantKey(key);
  if (!record || record.scope === "pub") return null;
  return record.merchantId;
}
