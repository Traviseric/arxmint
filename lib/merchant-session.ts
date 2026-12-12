// ============================================================
// ArxMint — Merchant Session Authentication (Email Magic Link)
// ============================================================
// Provides magic link token generation/verification and
// HMAC-signed merchant session tokens for cookie-based auth.
//
// Login links are single-use. Only their SHA-256 digests are stored.
import { randomBytes, createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { logger } from "@/lib/logger";

const MAGIC_LINK_TTL_MIN = 15;
const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const MERCHANT_SESSION_COOKIE = "arxmint-merchant-session";

// Dev-only fallback — regenerated on each server start.
const _DEV_EPHEMERAL_SECRET = `merchant-dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

function getMerchantSessionSecret(): string {
  const secret = process.env.MERCHANT_SESSION_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "[ArxMint] FATAL: MERCHANT_SESSION_SECRET is not set. " +
          "Generate one with: openssl rand -hex 32"
      );
    }
    logger.warn("merchant_auth_dev_secret", {
      action: "merchant_auth_dev_secret",
      message:
        "[ArxMint] DEV: MERCHANT_SESSION_SECRET is not set. " +
        "Using ephemeral key — sessions will not survive server restarts.",
    });
    return _DEV_EPHEMERAL_SECRET;
  }
  return secret;
}

/**
 * Generate a random magic link token, store it in Supabase, return the token string.
 * Token expires in 15 minutes.
 */
export async function createMagicLinkToken(
  email: string,
  merchantId: string
): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(
    Date.now() + MAGIC_LINK_TTL_MIN * 60 * 1000
  ).toISOString();

  const { supabase } = await import("@/lib/supabase");
  const { error } = await supabase.from("arxmint_login_tokens").insert({
    token_hash: createHash("sha256").update(token).digest("hex"),
    email: email.toLowerCase(),
    merchant_id: merchantId,
    expires_at: expiresAt,
  });

  if (error) {
    logger.warn("magic_link_insert_failed", {
      merchantId,
    });
    throw new Error("Failed to create magic link token");
  }

  logger.info("magic_link_created", { merchantId });
  return token;
}

/**
 * Verify a magic link token: check existence, expiry and owner approval.
 * Deletes the token and returns its owner atomically.
 * Returns merchant info on success, null on failure.
 */
export async function verifyMagicLinkToken(
  token: string
): Promise<{ merchantId: string; email: string } | null> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    return null;
  }

  const { supabase } = await import("@/lib/supabase");

  const { data, error } = await supabase
    .from("arxmint_login_tokens")
    .delete()
    .eq("token_hash", createHash("sha256").update(token).digest("hex"))
    .gt("expires_at", new Date().toISOString())
    .select("merchant_id, email")
    .maybeSingle();
  if (error || !data) return null;
  const { data: owner, error: lookupError } = await supabase.from("merchant_pledges")
    .select("id").eq("id", data.merchant_id).eq("approved", true)
    .eq("email", data.email).maybeSingle();
  if (lookupError || !owner) return null;

  logger.info("magic_link_verified", {
    merchantId: data.merchant_id,
  });

  return { merchantId: data.merchant_id, email: data.email };
}

/**
 * Create an HMAC-SHA256 signed session token for a merchant.
 * Format: merchantId.expUnixSec.hmacHex
 * Valid for 7 days.
 */
export function createMerchantSession(merchantId: string): string {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const sig = createHmac("sha256", getMerchantSessionSecret())
    .update(`${merchantId}.${exp}`)
    .digest("hex");
  return `${merchantId}.${exp}.${sig}`;
}

/**
 * Verify and decode a merchant session token.
 * Returns { merchantId } on success, null on failure.
 */
export function verifyMerchantSession(
  token: string
): { merchantId: string } | null {
  if (!token) return null;

  const dotCount = (token.match(/\./g) ?? []).length;
  if (dotCount !== 2) return null;

  const lastDot = token.lastIndexOf(".");
  const secondLastDot = token.lastIndexOf(".", lastDot - 1);

  const merchantId = token.substring(0, secondLastDot);
  const expStr = token.substring(secondLastDot + 1, lastDot);
  const sig = token.substring(lastDot + 1);

  if (!merchantId || !/^\d+$/.test(expStr) || !/^[a-f0-9]{64}$/.test(sig)) return null;
  const exp = Number(expStr);
  if (isNaN(exp) || exp < Math.floor(Date.now() / 1000)) return null;

  const expectedSig = createHmac("sha256", getMerchantSessionSecret())
    .update(`${merchantId}.${exp}`)
    .digest("hex");

  try {
    if (
      !timingSafeEqual(
        Buffer.from(sig, "hex"),
        Buffer.from(expectedSig, "hex")
      )
    ) {
      return null;
    }
  } catch {
    return null;
  }

  return { merchantId };
}

/**
 * Extract merchant identity from a request via the session cookie.
 * Returns { merchantId } if valid, null otherwise.
 */
export function getMerchantFromRequest(
  request: NextRequest
): { merchantId: string } | null {
  const cookie = request.cookies.get(MERCHANT_SESSION_COOKIE);
  if (!cookie?.value) return null;
  return verifyMerchantSession(cookie.value);
}

/** The cookie name used for merchant sessions */
export { MERCHANT_SESSION_COOKIE };
