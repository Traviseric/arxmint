// BOLT 11 encodes the amount before the last "1" separator. Match exactly
// in pico-bitcoin, including invoices expressed in a non-default unit.
// LNbits independently validates the signature and checksum before paying.
export function matchesForwardAmount(invoice: unknown, sats: number): boolean {
  if (typeof invoice !== "string" || !Number.isSafeInteger(sats) || sats <= 0) return false;
  const separator = invoice.lastIndexOf("1");
  if (separator < 5 || separator === invoice.length - 1) return false;
  const match = /^lnbc([1-9][0-9]{0,19})([munp]?)$/.exec(invoice.slice(0, separator).toLowerCase());
  if (!match) return false;
  const multiplier: Record<string, number> = {
    "": 1_000_000_000_000, m: 1_000_000_000, u: 1_000_000, n: 1_000, p: 1,
  };
  return BigInt(match[1]) * BigInt(multiplier[match[2]]) === BigInt(sats) * BigInt(10_000);
}
