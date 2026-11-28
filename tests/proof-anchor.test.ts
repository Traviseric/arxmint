import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROOF_ANCHOR_SCHEMA,
  anchorProofDigest,
  parseConfiguredCalendars,
  verifyProofAnchorReceipt,
} from '../lib/proof-anchor.ts';

const SAMPLE_HASH = 'a'.repeat(64);
const SECRET = 'test-anchor-secret-0123456789abcdef';

test('an offline commitment without a signing key reports an unsigned receipt', async () => {
  const receipt = await anchorProofDigest({ bundleHash: SAMPLE_HASH, subject: 'fortlist-award-proof/v1' });
  assert.equal(receipt.status, 'local_commitment');
  assert.equal(receipt.signature, null);
  assert.deepEqual(verifyProofAnchorReceipt(receipt, { expectedBundleHash: SAMPLE_HASH }), { ok: true });
});

test('anchorProofDigest submits to configured OTS calendars and produces a verifiable receipt', async () => {
  const otsBytes = Buffer.from([0x00, 0x4f, 0x54, 0x53, 0x01, 0x02, 0x03]);
  const calls: Array<{ url: string; bytes: number }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const bodyBuf = Buffer.from(init?.body as Uint8Array);
    calls.push({ url, bytes: bodyBuf.length });
    return new Response(otsBytes, { status: 200 });
  };

  const receipt = await anchorProofDigest(
    { bundleHash: SAMPLE_HASH, subject: 'fortlist-award-proof/v1' },
    {
      calendars: ['https://a.pool.opentimestamps.org/digest'],
      secret: SECRET,
      now: new Date('2026-11-27T20:00:00Z'),
      fetcher: mockFetch,
    },
  );

  assert.equal(receipt.schema, PROOF_ANCHOR_SCHEMA);
  assert.equal(receipt.status, 'ots_submitted');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bytes, 32, 'OTS calendar expects raw 32-byte SHA-256 digest');
  assert.equal(receipt.calendarSubmissions.length, 1);
  assert.equal(receipt.calendarSubmissions[0].receiptBase64, otsBytes.toString('base64'));
  assert.ok(receipt.signature);

  assert.deepEqual(
    verifyProofAnchorReceipt(receipt, { expectedBundleHash: SAMPLE_HASH, secret: SECRET }),
    { ok: true },
  );

  // Tampering fails verification.
  const tampered = { ...receipt, bundleHash: 'b'.repeat(64) };
  assert.deepEqual(
    verifyProofAnchorReceipt(tampered, { secret: SECRET }),
    { ok: false, reason: 'commitment_hash_mismatch' },
  );
  assert.deepEqual(
    verifyProofAnchorReceipt(receipt, { secret: 'wrong-secret' }),
    { ok: false, reason: 'signature_mismatch' },
  );
});

test('anchorProofDigest falls back honestly to local_signed_commitment when offline or unconfigured', async () => {
  const failingFetch: typeof fetch = async () => {
    throw new Error('network down');
  };

  const receipt = await anchorProofDigest(
    { bundleHash: SAMPLE_HASH, subject: 'verification-bundle/v1' },
    {
      calendars: ['https://a.pool.opentimestamps.org/digest'],
      secret: SECRET,
      fetcher: failingFetch,
    },
  );

  assert.equal(receipt.status, 'local_signed_commitment');
  assert.equal(receipt.calendarSubmissions.length, 0);
  assert.deepEqual(
    verifyProofAnchorReceipt(receipt, { expectedBundleHash: SAMPLE_HASH, secret: SECRET }),
    { ok: true },
  );
  assert.deepEqual(parseConfiguredCalendars('https://a.pool.opentimestamps.org/digest, http://insecure.local/x'), [
    'https://a.pool.opentimestamps.org/digest',
  ]);
});
