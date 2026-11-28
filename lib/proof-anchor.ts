import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Sovereign Proof-Anchor Rail (M5: ArxMint <-> FinForensics <-> FortListOS).
 *
 * Accepts any 64-hex SHA-256 verification bundleHash (from FortListOS Best Of
 * awards or FinForensics Assay bundles) and anchors it either:
 *   1. Against OpenTimestamps Bitcoin calendar servers (`status: 'ots_submitted'`), or
 *   2. As an honest, deterministically hashed (and optionally HMAC-signed) local
 *      commitment receipt (`status: 'local_signed_commitment'`) when offline or
 *      before external OTS calendars are configured.
 *
 * Never fabricates Bitcoin confirmations or calendar receipts.
 */

export const PROOF_ANCHOR_SCHEMA = 'proof-anchor/v1' as const;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const SAFE_SUBJECT = /^[A-Za-z0-9._:/-]{2,128}$/;

export type ProofAnchorStatus = 'ots_submitted' | 'btc_confirmed' | 'local_signed_commitment' | 'local_commitment';

export interface OtsCalendarSubmission {
  calendar: string;
  receiptBase64: string;
}

export interface ProofAnchorReceipt {
  schema: typeof PROOF_ANCHOR_SCHEMA;
  bundleHash: string;
  subject: string;
  status: ProofAnchorStatus;
  anchoredAt: string;
  commitmentHash: string;
  calendarSubmissions: OtsCalendarSubmission[];
  btcBlockHeight: number | null;
  btcTxId: string | null;
  signature: string | null;
  note: string;
}

export interface AnchorProofOptions {
  calendars?: string[];
  secret?: string;
  now?: Date;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

function canonicalCommitmentInput(parts: {
  schema: typeof PROOF_ANCHOR_SCHEMA;
  bundleHash: string;
  subject: string;
  status: ProofAnchorStatus;
  anchoredAt: string;
  calendarSubmissions: OtsCalendarSubmission[];
  btcBlockHeight: number | null;
  btcTxId: string | null;
}): string {
  const sortedCalendars = [...parts.calendarSubmissions]
    .sort((a, b) => a.calendar.localeCompare(b.calendar))
    .map((c) => `${c.calendar}=${c.receiptBase64}`)
    .join(',');
  return [
    parts.schema,
    parts.bundleHash,
    parts.subject,
    parts.status,
    parts.anchoredAt,
    sortedCalendars,
    parts.btcBlockHeight === null ? 'null' : String(parts.btcBlockHeight),
    parts.btcTxId ?? 'null',
  ].join('|');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function signCommitment(commitmentHash: string, secret: string): string {
  return createHmac('sha256', secret).update(commitmentHash, 'utf8').digest('hex');
}

export function parseConfiguredCalendars(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._/-]*$/.test(item));
}

async function submitDigestToOtsCalendar(
  calendarUrl: string,
  digestBytes: Uint8Array,
  timeoutMs: number,
  fetcher: typeof fetch,
): Promise<OtsCalendarSubmission | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetcher(calendarUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/vnd.opentimestamps.v1',
      },
      body: Buffer.from(digestBytes),
      signal: controller.signal,
      redirect: 'error',
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length === 0 || raw.length > 65536) return null;
    return {
      calendar: calendarUrl,
      receiptBase64: raw.toString('base64'),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function anchorProofDigest(
  input: { bundleHash: string; subject: string },
  options: AnchorProofOptions = {},
): Promise<ProofAnchorReceipt> {
  const bundleHash = typeof input.bundleHash === 'string' ? input.bundleHash.trim().toLowerCase() : '';
  if (!SHA256_HEX.test(bundleHash)) {
    throw new Error('bundleHash must be a 64-character SHA-256 hex digest.');
  }
  const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
  if (!SAFE_SUBJECT.test(subject)) {
    throw new Error('subject must be a safe schema/identifier string (2-128 chars).');
  }

  const anchoredAt = (options.now ?? new Date()).toISOString();
  const calendars = (options.calendars ?? []).filter((url) =>
    /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._/-]*$/.test(url),
  );
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2500;
  const digestBytes = Buffer.from(bundleHash, 'hex');

  const submissions: OtsCalendarSubmission[] = [];
  if (calendars.length > 0) {
    const settled = await Promise.all(
      calendars.map((url) => submitDigestToOtsCalendar(url, digestBytes, timeoutMs, fetcher)),
    );
    for (const item of settled) {
      if (item) submissions.push(item);
    }
  }

  submissions.sort((a, b) => a.calendar.localeCompare(b.calendar));
  const secret = options.secret?.trim() || '';
  const status: ProofAnchorStatus = submissions.length > 0
    ? 'ots_submitted'
    : secret ? 'local_signed_commitment' : 'local_commitment';
  const commitmentHash = sha256Hex(
    canonicalCommitmentInput({
      schema: PROOF_ANCHOR_SCHEMA,
      bundleHash,
      subject,
      status,
      anchoredAt,
      calendarSubmissions: submissions,
      btcBlockHeight: null,
      btcTxId: null,
    }),
  );

  const signature = secret ? signCommitment(commitmentHash, secret) : null;

  const note =
    status === 'ots_submitted'
      ? `Submitted 32-byte SHA-256 digest to ${submissions.length} OpenTimestamps Bitcoin calendar(s); awaiting block upgrade.`
      : calendars.length > 0
        ? 'Configured OpenTimestamps calendars were unreachable; recorded a verifiable local commitment receipt instead.'
        : 'Recorded a verifiable local commitment receipt (configure ARXMINT_OTS_CALENDARS to submit to public Bitcoin OpenTimestamps calendars).';

  return {
    schema: PROOF_ANCHOR_SCHEMA,
    bundleHash,
    subject,
    status,
    anchoredAt,
    commitmentHash,
    calendarSubmissions: submissions,
    btcBlockHeight: null,
    btcTxId: null,
    signature,
    note,
  };
}

export function verifyProofAnchorReceipt(
  receipt: Partial<ProofAnchorReceipt> | null | undefined,
  options: { expectedBundleHash?: string; secret?: string } = {},
): { ok: true } | { ok: false; reason: string } {
  if (!receipt || receipt.schema !== PROOF_ANCHOR_SCHEMA) {
    return { ok: false, reason: 'invalid_schema' };
  }
  if (typeof receipt.bundleHash !== 'string' || !SHA256_HEX.test(receipt.bundleHash)) {
    return { ok: false, reason: 'invalid_bundle_hash' };
  }
  const normalizedHash = receipt.bundleHash.toLowerCase();
  if (options.expectedBundleHash && normalizedHash !== options.expectedBundleHash.trim().toLowerCase()) {
    return { ok: false, reason: 'bundle_hash_mismatch' };
  }
  if (typeof receipt.subject !== 'string' || !SAFE_SUBJECT.test(receipt.subject)) {
    return { ok: false, reason: 'invalid_subject' };
  }
  if (
    receipt.status !== 'ots_submitted' &&
    receipt.status !== 'btc_confirmed' &&
    receipt.status !== 'local_signed_commitment' &&
    receipt.status !== 'local_commitment'
  ) {
    return { ok: false, reason: 'invalid_status' };
  }
  if (typeof receipt.anchoredAt !== 'string' || Number.isNaN(Date.parse(receipt.anchoredAt))) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  if (!Array.isArray(receipt.calendarSubmissions)) {
    return { ok: false, reason: 'invalid_calendar_submissions' };
  }
  if (receipt.status === 'ots_submitted' && receipt.calendarSubmissions.length === 0) {
    return { ok: false, reason: 'missing_ots_submissions' };
  }
  for (const sub of receipt.calendarSubmissions) {
    if (!sub || typeof sub.calendar !== 'string' || typeof sub.receiptBase64 !== 'string' || !sub.receiptBase64.trim()) {
      return { ok: false, reason: 'malformed_ots_submission' };
    }
  }

  const expectedCommitment = sha256Hex(
    canonicalCommitmentInput({
      schema: PROOF_ANCHOR_SCHEMA,
      bundleHash: normalizedHash,
      subject: receipt.subject,
      status: receipt.status,
      anchoredAt: receipt.anchoredAt,
      calendarSubmissions: receipt.calendarSubmissions,
      btcBlockHeight: receipt.btcBlockHeight ?? null,
      btcTxId: receipt.btcTxId ?? null,
    }),
  );
  if (receipt.commitmentHash !== expectedCommitment) {
    return { ok: false, reason: 'commitment_hash_mismatch' };
  }

  const secret = options.secret?.trim() || '';
  if (secret) {
    if (typeof receipt.signature !== 'string' || !SHA256_HEX.test(receipt.signature)) {
      return { ok: false, reason: 'missing_signature' };
    }
    const expectedSig = signCommitment(expectedCommitment, secret);
    const actualBuf = Buffer.from(receipt.signature.toLowerCase(), 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return { ok: false, reason: 'signature_mismatch' };
    }
  }

  return { ok: true };
}
