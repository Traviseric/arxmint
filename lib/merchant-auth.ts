// ============================================================
// ArxMint — Merchant API Key System
// Scoped keys for merchant SDK integration (Phase 5, T08)
//
// Key format: arx_{scope}_{base58_random_32_bytes}
//   arx_live_* — full payment authority (production)
//   arx_pub_*  — read-only (safe to embed in client-side JS)
//   arx_test_* — testnet only, cannot move real funds
//
// Persist only digests. Never authenticate with cached or uncommitted credentials.
// ============================================================

import { randomBytes, createHash, createHmac, timingSafeEqual } from "crypto";
import { logger } from "./logger.ts";

export type MerchantKeyScope = "live" | "pub" | "test";

export interface MerchantApiKey {
  /** Full key string: arx_{scope}_{base58token} */
  key: string;
  scope: MerchantKeyScope;
  merchantId: string;
  createdAt: number;
  expiresAt?: number;
}

// ---- Base58 encoding (Bitcoin alphabet, no external deps) ----

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function toBase58(buf: Buffer): string {
  // Convert buffer to digit array (base 256)
  const digits: number[] = [0];
  for (let i = 0; i < buf.length; i++) {
    let carry = buf[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  // Leading zero bytes → leading '1's
  let result = "";
  for (let i = 0; i < buf.length && buf[i] === 0; i++) {
    result += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) {
    result += BASE58_ALPHABET[digits[i]];
  }
  return result;
}

export function merchantKeyDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

// ---- Key generation ----

/**
 * Generate a new scoped merchant API key.
 * Returns the MerchantApiKey — persist via persistMerchantKey() if needed.
 */
export function generateMerchantKey(
  merchantId: string,
  scope: MerchantKeyScope,
  ttlSeconds?: number
): MerchantApiKey {
  const token = toBase58(randomBytes(32));
  const key = `arx_${scope}_${token}`;
  const now = Date.now();
  const record: MerchantApiKey = {
    key,
    scope,
    merchantId,
    createdAt: now,
    ...(ttlSeconds !== undefined ? { expiresAt: now + ttlSeconds * 1000 } : {}),
  };
  return record;
}

// ---- Key parsing ----

/**
 * Parse an arx_* key into scope and token parts.
 * Returns null if the key does not match the expected format.
 */
export function parseMerchantKey(
  key: string
): { scope: MerchantKeyScope; token: string } | null {
  if (!key) return null;
  const match = key.match(/^arx_(live|pub|test)_([1-9A-HJ-NP-Za-km-z]+)$/);
  if (!match) return null;
  return { scope: match[1] as MerchantKeyScope, token: match[2] };
}

/**
 * Extract an arx_* merchant API key from an Authorization header.
 * Accepts: "Bearer arx_live_..." or raw "arx_live_..." value.
 * Returns null if the header is absent or does not contain an arx_* key.
 *
 * Server-safe — lives here (not in lightning-agent.ts, which is "use client"
 * because of the LNC-Web WASM dep). API routes import from here directly.
 */
export function extractMerchantKey(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const candidate = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : authHeader.trim();
  return candidate.startsWith("arx_") ? candidate : null;
}

/** Read the authoritative record on every request so revocation takes effect
 * on every instance. The token prefix alone grants no access. */
export async function lookupMerchantKey(key: string): Promise<MerchantApiKey | null> {
  const parsed = parseMerchantKey(key);
  if (!parsed || !scopeAllowedInProduction(parsed.scope)) return null;
  try {
    const { supabase } = await import("@/lib/supabase");
    const { data, error } = await supabase.from("arxmint_merchant_keys")
      .select("scope,merchant_id,created_at,expires_at")
      .eq("key_hash", merchantKeyDigest(key)).maybeSingle();
    if (error || !data || !data.merchant_id || data.scope !== parsed.scope) return null;
    if (data.expires_at != null &&
        (!Number.isSafeInteger(data.expires_at) || data.expires_at <= Date.now())) return null;
    return {
      key, scope: parsed.scope, merchantId: data.merchant_id,
      createdAt: data.created_at, expiresAt: data.expires_at ?? undefined,
    };
  } catch {
    logger.warn("merchant_key_lookup_unavailable");
    return null;
  }
}

export async function verifyMerchantKey(
  key: string, merchantId: string
): Promise<MerchantApiKey | null> {
  const record = await lookupMerchantKey(key);
  return record?.merchantId === merchantId ? record : null;
}

// ---- Scope enforcement helpers ----

/**
 * Returns true if the key scope allows payment initiation.
 * arx_pub_* keys are read-only and cannot initiate payments.
 */
export function scopeAllowsPayments(scope: MerchantKeyScope): boolean {
  return scope === "live" || scope === "test";
}

/**
 * Returns true if the key scope is allowed in production payment paths.
 * arx_test_* keys must only be used against testnet — reject them in production.
 */
export function scopeAllowedInProduction(scope: MerchantKeyScope): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  return scope === "live" || scope === "pub";
}

// ---- Persistence helpers ----

export async function persistMerchantKey(record: MerchantApiKey): Promise<string> {
  const { supabase } = await import("@/lib/supabase");
  const { data, error } = await supabase.from("arxmint_merchant_keys").insert({
    key_hash: merchantKeyDigest(record.key),
    key_preview: record.key.slice(0, 16) + "...",
    scope: record.scope,
    merchant_id: record.merchantId,
    created_at: record.createdAt,
    expires_at: record.expiresAt ?? null,
  }).select("id").single();
  if (error || !data?.id) throw new Error("Key storage unavailable");
  return data.id;
}

export async function revokeMerchantKey(id: string, merchantId: string): Promise<boolean> {
  const { supabase } = await import("@/lib/supabase");
  const { data, error } = await supabase.from("arxmint_merchant_keys").delete()
    .eq("id", id).eq("merchant_id", merchantId).select("id").maybeSingle();
  if (error) throw new Error("Key storage unavailable");
  return data?.id === id;
}

export async function listMerchantKeys(merchantId: string) {
  const { supabase } = await import("@/lib/supabase");
  const { data, error } = await supabase.from("arxmint_merchant_keys")
    .select("id,key_preview,scope,merchant_id,created_at,expires_at")
    .eq("merchant_id", merchantId);
  if (error) throw new Error("Key storage unavailable");
  return (data ?? []).map(row => ({
    id: row.id, keyPreview: row.key_preview, scope: row.scope, merchantId: row.merchant_id,
    createdAt: row.created_at, expiresAt: row.expires_at ?? undefined,
  }));
}

// ---- HMAC signing helper for webhooks (used by task 158) ----

/**
 * Sign a webhook payload with a merchant key's token (HMAC-SHA256).
 * Used to authenticate outbound webhook calls to merchant endpoints.
 */
export function signWebhookPayload(merchantKey: string, payload: string): string {
  const parsed = parseMerchantKey(merchantKey);
  if (!parsed) throw new Error("Invalid merchant key format");
  return createHmac("sha256", parsed.token).update(payload).digest("hex");
}

/**
 * Verify a webhook signature from ArxMint using HMAC-SHA256.
 */
export function verifyWebhookSignature(
  merchantKey: string,
  payload: string,
  signature: string
): boolean {
  try {
    const expected = signWebhookPayload(merchantKey, payload);
    return timingSafeEqual(
      Buffer.from(expected, "hex"),
      Buffer.from(signature, "hex")
    );
  } catch {
    return false;
  }
}
