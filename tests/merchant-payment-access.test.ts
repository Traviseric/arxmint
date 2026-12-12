import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { register } from "node:module";
import { test } from "node:test";
import type { NextRequest as RequestType } from "next/server";

register(new URL("./helpers/ts-resolver.mjs", import.meta.url));
process.env.MERCHANT_SESSION_SECRET = randomBytes(32).toString("hex");
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-only";

const { NextRequest } = await import("next/server.js");
const { createMerchantSession, MERCHANT_SESSION_COOKIE: cookieName, verifyMerchantSession,
  createMagicLinkToken, verifyMagicLinkToken } = await import("../lib/merchant-session.ts");
const { requireMerchantDashboardAccess, resolveMerchantPrincipal } = await import("../lib/merchant-dashboard-auth.ts");
const { generateMerchantKey, merchantKeyDigest, lookupMerchantKey, persistMerchantKey, revokeMerchantKey } =
  await import("../lib/merchant-auth.ts");

const origin = "https://store.invalid";
function request(session?: string, otherOrigin?: string, key?: string): RequestType {
  const headers = new Headers();
  if (session) headers.set("cookie", cookieName + "=" + session);
  if (key) headers.set("authorization", "Bearer " + key);
  if (otherOrigin) headers.set("origin", otherOrigin);
  return new NextRequest(origin + "/account", { method: "POST", headers });
}

test("private wallet and key operations require their owner, including origin on writes", async () => {
  const cookie = createMerchantSession("fixture-owner");
  assert.equal(verifyMerchantSession(cookie.replace("fixture-owner", "other")), null);
  assert.equal(verifyMerchantSession(cookie + "00"), null);
  assert.equal((await requireMerchantDashboardAccess(request(), "fixture-owner"))?.status, 401);
  assert.equal((await requireMerchantDashboardAccess(request(undefined, origin, "arbitrary"), "fixture-owner", "write"))?.status, 401);
  assert.equal((await requireMerchantDashboardAccess(request(cookie), "different"))?.status, 403);
  const crossOrigin = request(cookie, "https://elsewhere.invalid");
  assert.equal((await requireMerchantDashboardAccess(crossOrigin, "fixture-owner", "write"))?.status, 403);
  assert.equal(await resolveMerchantPrincipal(crossOrigin), null);
  assert.equal(await requireMerchantDashboardAccess(request(cookie, origin), "fixture-owner", "write"), null);
  assert.equal(await resolveMerchantPrincipal(request(cookie)), "fixture-owner");
});

test("merchant key issuance refuses unsigned callers and failed writes, and never trusts memory", async () => {
  const { POST, GET, DELETE } = await import("../app/api/merchant-keys/route.ts");
  const url = origin + "/keys?merchantId=fixture-owner";
  const body = JSON.stringify({ merchantId: "fixture-owner", scope: "live" });
  const malformed = new NextRequest(url, { method: "POST", body: "{" });
  assert.equal((await POST(malformed)).status, 400);
  const req = new NextRequest(url, { method: "POST", body });
  assert.equal((await POST(req)).status, 401);
  assert.equal((await GET(new NextRequest(url))).status, 401);
  assert.equal((await DELETE(new NextRequest(url, { method: "DELETE" }))).status, 401);

  const prev = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ message: "write rejected" }, { status: 403 });
  try {
    const headers = { cookie: cookieName + "=" + createMerchantSession("fixture-owner") };
    const response = await POST(new NextRequest(url, { method: "POST", body, headers }));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).key, undefined);
    const key = generateMerchantKey("fixture-owner", "live");
    await assert.rejects(persistMerchantKey(key), /unavailable/);
    assert.equal(await lookupMerchantKey(key.key), null);
  } finally { globalThis.fetch = prev; }
});

test("persisted keys use a digest, match the issued scope, expire, and stop working upon revocation", async () => {
  const prev = globalThis.fetch;
  const record = generateMerchantKey("fixture-owner", "live", 60);
  let stored: Record<string, unknown> | undefined;
  let wrongOrigin = false;
  const id = "unit-row";
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "https://db.invalid") wrongOrigin = true;
    if (init?.method === "POST") {
      stored = JSON.parse(String(init.body));
      return Response.json({ id });
    }
    if (init?.method === "DELETE") {
      const match = url.searchParams.get("merchant_id") === "eq.fixture-owner" &&
        url.searchParams.get("id") === "eq." + id;
      if (match) stored = undefined;
      return Response.json(match ? { id } : null);
    }
    return Response.json(stored && url.searchParams.get("key_hash") === "eq." + stored.key_hash ? [stored] : []);
  };
  try {
    assert.equal(await persistMerchantKey(record), id);
    assert.equal(wrongOrigin, false);
    assert.ok(stored);
    assert.equal(stored.key_hash, merchantKeyDigest(record.key));
    assert.equal(JSON.stringify(stored).includes(record.key), false);
    assert.equal((await lookupMerchantKey(record.key))?.merchantId, "fixture-owner");
    assert.equal(await resolveMerchantPrincipal(request(undefined, undefined, record.key)), "fixture-owner");
    assert.equal((await requireMerchantDashboardAccess(request(undefined, undefined, record.key), "fixture-owner", "write"))?.status, 401);
    stored.scope = "pub";
    assert.equal(await lookupMerchantKey(record.key), null);
    stored.scope = "live";
    stored.expires_at = Date.now() - 100;
    assert.equal(await lookupMerchantKey(record.key), null);
    stored.expires_at = null;
    assert.equal(await revokeMerchantKey(id, "someone-else"), false);
    assert.ok(await lookupMerchantKey(record.key));
    assert.equal(await revokeMerchantKey(id, "fixture-owner"), true);
    assert.equal(await lookupMerchantKey(record.key), null);
  } finally { globalThis.fetch = prev; }
});

test("login link writes match the schema, store only a digest, and can be consumed once", async () => {
  const prev = globalThis.fetch;
  let tokenRow: Record<string, string> | undefined;
  let consumed = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/merchant_pledges")) {
      const valid = url.searchParams.get("approved") === "eq.true" && url.searchParams.get("email") === "eq.owner@example.invalid";
      return Response.json(valid ? [{ id: "fixture-owner" }] : []);
    }
    if (init?.method === "POST") {
      tokenRow = JSON.parse(String(init.body));
      return new Response(null, { status: 201 });
    }
    if (!tokenRow || consumed || init?.method !== "DELETE" ||
        url.searchParams.get("token_hash") !== "eq." + tokenRow.token_hash ||
        !url.searchParams.get("expires_at")?.startsWith("gt.")) return Response.json(null);
    consumed = true;
    return Response.json({ merchant_id: tokenRow.merchant_id, email: tokenRow.email });
  };
  try {
    const token = await createMagicLinkToken("owner@example.invalid", "fixture-owner");
    assert.ok(tokenRow);
    assert.deepEqual(Object.keys(tokenRow).sort(), ["email", "expires_at", "merchant_id", "token_hash"]);
    assert.equal(tokenRow.token_hash, merchantKeyDigest(token));
    assert.equal((await verifyMagicLinkToken(token))?.merchantId, "fixture-owner");
    assert.equal(await verifyMagicLinkToken(token), null);
  } finally { globalThis.fetch = prev; }
});
