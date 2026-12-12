import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./helpers/ts-resolver.mjs", import.meta.url));

test("the retired public callback cannot touch sessions or call fulfillment", async () => {
  const src = readFileSync(new URL("../app/api/checkout/webhook/route.ts", import.meta.url), "utf8");
  assert.equal(/checkout_sessions|sendPayment|autoForward|fulfillPaidCheckout/.test(src), false);
  const { POST } = await import("../app/api/checkout/webhook/route.ts");
  const response = await POST();
  assert.equal(response.status, 410);
  assert.equal((await response.json()).error.code, "CALLBACK_RETIRED");
});

const preimage = "12".repeat(32);
const hash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
const session = {
  id: "unit-test", merchant_id: "fixture", amount_sats: 125, invoice: "lnbc-test-invoice", r_hash: hash,
  status: "pending", demo_mode: false, payment_rail: "lightning", expires_at: "2027-04-10T10:10:00Z",
  created_at: "2027-04-10T10:00:00Z", paid_at: null,
};
const receipt = {
  paid: true, preimage,
  details: { status: "success", payment_hash: hash, amount: 125000, bolt11: session.invoice },
};
const now = Date.parse("2027-04-10T10:01:00Z");

test("only a settled inbound receipt for this invoice, amount and payment hash can be used", async () => {
  const { matchesLightningReceipt } = await import("../lib/checkout-confirmation.ts");
  assert.equal(matchesLightningReceipt(session, receipt), true);
  for (const bad of [
    null, {}, { paid: true }, { ...receipt, paid: false }, { ...receipt, preimage: null },
    { ...receipt, preimage: "34".repeat(32) }, { ...receipt, preimage: preimage + "xx" },
    ...[{ status: "pending" }, { status: "failed" }, { amount: -125000 }, { amount: 124999 },
      { amount: "125000" }, { payment_hash: "00".repeat(32) }, { bolt11: "other" }].map(change =>
        ({ ...receipt, details: { ...receipt.details, ...change } })),
  ]) assert.equal(matchesLightningReceipt(session, bad), false);
});

test("unpaid, unverified, demo, expired, already processed and malformed sessions never dispatch", async () => {
  const { confirmOnce } = await import("../lib/checkout-confirmation.ts");
  let claims = 0;
  for (const change of [
    { status: "paid" }, { status: "expired" }, { demo_mode: true }, { payment_rail: "cashu" },
    { merchant_id: "" }, { amount_sats: 0 }, { r_hash: null }, { expires_at: "invalid" },
    { expires_at: new Date(now).toISOString() },
  ]) {
    await confirmOnce({ ...session, ...change }, {
      now: () => now,
      receipt: async () => assert.fail("unexpected provider call"),
      claim: async () => { claims++; return null; },
      fulfill: async () => assert.fail("unexpected side effect"),
    });
  }
  for (const rejected of [null, { ...receipt, paid: false }]) {
    await confirmOnce(session, {
      now: () => now, receipt: async () => rejected,
      claim: async () => { claims++; return null; },
      fulfill: async () => assert.fail("unexpected side effect"),
    });
  }
  assert.equal(claims, 0);
});

test("parallel pollers dispatch once and failed database claims never dispatch", async () => {
  const { confirmOnce } = await import("../lib/checkout-confirmation.ts");
  let won = false;
  let effects = 0;
  const deps = {
    now: () => now, receipt: async () => receipt,
    claim: async () => {
      if (won) return null;
      won = true;
      return { ...session, status: "paid", paid_at: new Date(now).toISOString() };
    },
    fulfill: async () => { effects++; },
  };
  const results = await Promise.all(Array.from({ length: 12 }, () => confirmOnce(session, deps)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(effects, 1);
  await assert.rejects(confirmOnce(session, { ...deps, claim: async () => { throw new Error("db down"); } }), /db down/);
  assert.equal(effects, 1);
});

test("a receipt fetched after the invoice deadline cannot dispatch", async () => {
  const { confirmOnce } = await import("../lib/checkout-confirmation.ts");
  let time = now;
  assert.equal(await confirmOnce(session, {
    now: () => time, receipt: async () => { time = Date.parse(session.expires_at); return receipt; },
    claim: async () => assert.fail("late claim"),
    fulfill: async () => assert.fail("late delivery"),
  }), null);
});

test("merchant ownership includes the fulfillment destination and the pooled wallet setting", async () => {
  const { isAllowedFulfillmentTarget } = await import("../lib/fulfillment-target.ts");
  const { pooledCheckout } = await import("../lib/checkout-confirmation.ts");
  const url = "https://example.invalid/payment";
  const previous = process.env.ARXMINT_FULFILLMENT_TARGETS;
  try {
    process.env.ARXMINT_FULFILLMENT_TARGETS = JSON.stringify({ listed: [url] });
    assert.ok(isAllowedFulfillmentTarget("listed", url));
    assert.equal(isAllowedFulfillmentTarget("other", url), false);
    for (const bad of ["http://example.invalid/payment", url + "?extra=1", url + "#test", "https://user@example.invalid/payment"]) {
      assert.equal(isAllowedFulfillmentTarget("listed", bad), false);
    }
    assert.equal(isAllowedFulfillmentTarget("constructor", url), false);
    process.env.ARXMINT_FULFILLMENT_TARGETS = "{";
    assert.equal(isAllowedFulfillmentTarget("listed", url), false);
    assert.equal(pooledCheckout("seed-teneo"), true);
    assert.equal(pooledCheckout("ordinary-merchant"), false);
  } finally {
    if (previous === undefined) delete process.env.ARXMINT_FULFILLMENT_TARGETS;
    else process.env.ARXMINT_FULFILLMENT_TARGETS = previous;
  }
});

test("an external payout invoice cannot change the authorized sat amount", async () => {
  const { matchesForwardAmount } = await import("../lib/forward-amount.ts");
  for (const prefix of ["lnbc25u", "lnbc25000n", "lnbc25000000p"]) {
    assert.ok(matchesForwardAmount(prefix + "1abc", 2500));
    assert.equal(matchesForwardAmount(prefix + "1abc", 2499), false);
  }
  assert.ok(matchesForwardAmount("lnbc1m1abc", 100000));
  assert.ok(matchesForwardAmount("lnbc11abc", 100000000));
  for (const bad of [null, "lnbc1abc", "lntb25u1abc", "lnbc0u1abc", "lnbc-25u1abc", "lnbc25000001p1abc"]) {
    assert.equal(matchesForwardAmount(bad, 2500), false);
  }
});

test("receipt dates and spreadsheet cells use the merchant's requested range and literal text", async () => {
  const { validReceiptDates, csvMemo } = await import("../lib/merchant-receipts.ts");
  assert.equal(validReceiptDates("2026-08-31", "2026-09-01"), true);
  assert.equal(validReceiptDates("2026-02-31", null), false);
  assert.equal(validReceiptDates("2026-01-02", "2026-01-01"), false);
  assert.equal(csvMemo("=1+2"), '"\'=1+2"');
  assert.equal(csvMemo('a,"b"'), '"a,""b"""');
});
