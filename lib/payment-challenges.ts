import type { PaymentChallenge } from "@/lib/payment-sdk";

/** In-process challenge registry (process lifetime) */
export const _challenges = new Map<
  string,
  { challenge: PaymentChallenge; paidAt?: number; createdAt: number }
>();
