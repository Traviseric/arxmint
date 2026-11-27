import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ARXMINT_MERCHANTS_SCHEMA, projectPublicMerchants } from "../lib/public-merchants.ts";

describe("ArxMint public merchant directory feed (arxmint-merchants/v1)", () => {
  it("falls back honestly to pilot_seed for fort-collins with Glacier founding merchant", () => {
    const feed = projectPublicMerchants([], {
      cityFilter: "fort-collins",
      origin: "https://arxmint.com",
      now: new Date("2026-11-27T19:00:00.000Z"),
    });

    assert.equal(feed.ok, true);
    assert.equal(feed.schema, ARXMINT_MERCHANTS_SCHEMA);
    assert.equal(feed.source, "pilot_seed");
    assert.equal(feed.merchants.length, 1);
    assert.equal(feed.merchants[0].id, "seed-glacier");
    assert.equal(feed.merchants[0].pay_url, "https://arxmint.com/pay/seed-glacier");
    assert.deepEqual(feed.merchants[0].fortlist_stop_ids, ["glacier-ice-cream-gelato"]);
  });

  it("projects live database merchants and strips private/unlocated entries", () => {
    const feed = projectPublicMerchants(
      [
        {
          id: "m-1",
          name: "Old Town Roasters",
          lightningAddress: "roasters@arxmint.com",
          cashuAddress: "cashu@arxmint.com",
          metadata: {
            slug: "old-town-roasters",
            city: "fort-collins",
            address: "100 Walnut St, Fort Collins, CO",
            latitude: 40.5881,
            longitude: -105.0752,
            nfcEnabled: true,
            fortlistStopIds: ["old-town-roasters"],
            ownerEmail: "private@example.com",
          },
        },
        {
          id: "m-unlocated",
          name: "Missing Coords Shop",
          metadata: { city: "fort-collins" },
        },
      ],
      { cityFilter: "fort-collins", origin: "https://arxmint.com" }
    );

    assert.equal(feed.source, "database");
    assert.equal(feed.merchants.length, 1);
    assert.equal(feed.merchants[0].slug, "old-town-roasters");
    assert.equal(feed.merchants[0].pay_url, "https://arxmint.com/pay/m-1");
    assert.equal(feed.merchants[0].nfc_enabled, true);
    assert.deepEqual(feed.merchants[0].methods, ["lightning", "cashu"]);
    assert.equal("ownerEmail" in feed.merchants[0], false);
  });
});
