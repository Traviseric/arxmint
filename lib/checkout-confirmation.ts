import { createHash } from "node:crypto";

export interface CheckoutSnapshot {
  id: string;
  merchant_id: string;
  status: string;
  amount_sats: number;
  r_hash: string | null;
  invoice: string;
  demo_mode: boolean;
  payment_rail: string;
  created_at: string;
  expires_at: string;
  paid_at: string | null;
}

const HEX_32 = /^[a-f0-9]{64}$/i;

function isCandidate(session: CheckoutSnapshot): session is CheckoutSnapshot & { r_hash: string } {
  return session.status === "pending" && session.demo_mode === false &&
    session.payment_rail === "lightning" && !!session.merchant_id && !!session.invoice &&
    Number.isSafeInteger(session.amount_sats * 1000) && Number.isInteger(session.amount_sats) &&
    session.amount_sats > 0 && typeof session.r_hash === "string" && HEX_32.test(session.r_hash);
}

/** LNbits returns details only for the wallet owning this payment. Never accept a
 * bare paid flag, an outgoing payment or a proof for a different invoice. */
export function matchesLightningReceipt(session: CheckoutSnapshot, raw: unknown): boolean {
  if (!isCandidate(session) || !raw || typeof raw !== "object") return false;
  const receipt = raw as {paid?: unknown; preimage?: unknown; details?: Record<string, unknown>};
  const d = receipt.details;
  if (receipt.paid !== true || d?.status !== "success" ||
      d.payment_hash !== session.r_hash || d.amount !== session.amount_sats * 1000 ||
      d.bolt11 !== session.invoice || typeof receipt.preimage !== "string" ||
      !HEX_32.test(receipt.preimage)) return false;

  return createHash("sha256").update(Buffer.from(receipt.preimage, "hex")).digest("hex") ===
    session.r_hash.toLowerCase();
}

interface Dependencies<T extends CheckoutSnapshot> {
  now: () => number;
  receipt: (session: CheckoutSnapshot & { r_hash: string }) => Promise<unknown>;
  claim: (session: CheckoutSnapshot & { r_hash: string }, paidAt: string) => Promise<T | null>;
  fulfill: (claimed: T) => Promise<void>;
}

/** The database is the arbiter across all processes and both status transports.
 * Only the successful pending -> paid transition can release side effects. */
export async function confirmOnce<T extends CheckoutSnapshot>(
  session: CheckoutSnapshot, deps: Dependencies<T>
): Promise<T | null> {
  const expiry = Date.parse(session.expires_at);
  if (!isCandidate(session) || !Number.isFinite(expiry) || deps.now() >= expiry) return null;
  if (!matchesLightningReceipt(session, await deps.receipt(session))) return null;
  const now = deps.now();
  if (now >= expiry) return null;
  const winner = await deps.claim(session, new Date(now).toISOString());
  if (!winner) return null;
  await deps.fulfill(winner);
  return winner;
}

export function pooledCheckout(merchantId: string): boolean {
  return ["seed-teneo", "arxmint-store", "arxmint-merch"].includes(merchantId);
}
