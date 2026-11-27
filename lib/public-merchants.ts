// Pure public merchant directory contract (`arxmint-merchants/v1`) shared by
// `/api/public/merchants` and cross-system consumers (FortListOS `/map` + Connection Missions).
// Public metadata only: no owner emails, keys, or payment volume.

export const ARXMINT_MERCHANTS_SCHEMA = "arxmint-merchants/v1" as const;

export interface PublicArxmintMerchant {
  id: string;
  slug: string;
  name: string;
  city: string;
  address: string;
  latitude: number;
  longitude: number;
  pay_url: string;
  methods: Array<"lightning" | "cashu">;
  nfc_enabled: boolean;
  zero_fee: true;
  non_custodial: true;
  fortlist_stop_ids: string[];
}

export interface PublicMerchantFeed {
  ok: true;
  schema: typeof ARXMINT_MERCHANTS_SCHEMA;
  source: "database" | "pilot_seed";
  generated_at: string;
  merchants: PublicArxmintMerchant[];
}

export const PILOT_SEED_MERCHANTS: PublicArxmintMerchant[] = [
  {
    id: "seed-glacier",
    slug: "seed-glacier",
    name: "Glacier Ice Cream & Gelato",
    city: "fort-collins",
    address: "223 Linden St, Fort Collins, CO",
    latitude: 40.5886549,
    longitude: -105.0751357,
    pay_url: "https://arxmint.com/pay/seed-glacier",
    methods: ["lightning", "cashu"],
    nfc_enabled: false,
    zero_fee: true,
    non_custodial: true,
    fortlist_stop_ids: ["glacier-ice-cream-gelato"],
  },
];

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export interface RawMerchantRow {
  id: string;
  name: string;
  lightningAddress?: string | null;
  cashuAddress?: string | null;
  metadata?: Record<string, unknown> | null;
}

export function projectPublicMerchants(
  rows: RawMerchantRow[],
  options: { cityFilter?: string; origin?: string; now?: Date } = {}
): PublicMerchantFeed {
  const cityFilter = (options.cityFilter || "").trim().toLowerCase();
  const origin = (options.origin || "https://arxmint.com").replace(/\/$/, "");
  const now = options.now ?? new Date();

  const mapped: PublicArxmintMerchant[] = [];
  for (const row of rows) {
    const meta = row.metadata ?? {};
    const lat = typeof meta.latitude === "number" ? meta.latitude : null;
    const lng = typeof meta.longitude === "number" ? meta.longitude : null;
    const address = typeof meta.address === "string" ? meta.address.trim() : "";
    const city = typeof meta.city === "string" ? meta.city.trim().toLowerCase() : "fort-collins";
    if (lat === null || !Number.isFinite(lat) || Math.abs(lat) > 90 ||
        lng === null || !Number.isFinite(lng) || Math.abs(lng) > 180 || !address) continue;
    if (cityFilter && city !== cityFilter) continue;

    const methods: Array<"lightning" | "cashu"> = [];
    if (row.lightningAddress || meta.lightningEnabled === true) methods.push("lightning");
    if (row.cashuAddress || meta.cashuEnabled === true) methods.push("cashu");
    if (methods.length === 0) continue;

    const slug =
      typeof meta.slug === "string" && /^[a-z0-9][a-z0-9-]*$/.test(meta.slug)
        ? meta.slug
        : slugify(row.id || row.name);
    if (!slug) continue;

    const stopIds = Array.isArray(meta.fortlistStopIds)
      ? meta.fortlistStopIds
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .slice(0, 20)
      : [];

    mapped.push({
      id: row.id,
      slug,
      name: row.name,
      city,
      address,
      latitude: lat,
      longitude: lng,
      pay_url: `${origin}/pay/${encodeURIComponent(row.id)}`,
      methods,
      nfc_enabled: meta.nfcEnabled === true,
      zero_fee: true,
      non_custodial: true,
      fortlist_stop_ids: stopIds,
    });
  }

  if (mapped.length > 0) {
    return {
      ok: true,
      schema: ARXMINT_MERCHANTS_SCHEMA,
      source: "database",
      generated_at: now.toISOString(),
      merchants: mapped,
    };
  }

  const seeded = (cityFilter
    ? PILOT_SEED_MERCHANTS.filter((m) => m.city === cityFilter)
    : PILOT_SEED_MERCHANTS
  ).map((m) => ({
    ...m,
    pay_url: `${origin}/pay/${encodeURIComponent(m.slug)}`,
    methods: [...m.methods],
    fortlist_stop_ids: [...m.fortlist_stop_ids],
  }));

  return {
    ok: true,
    schema: ARXMINT_MERCHANTS_SCHEMA,
    source: "pilot_seed",
    generated_at: now.toISOString(),
    merchants: seeded,
  };
}
