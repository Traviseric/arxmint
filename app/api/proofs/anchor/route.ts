import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import {
  anchorProofDigest,
  parseConfiguredCalendars,
} from '@/lib/proof-anchor';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/proofs/anchor
 *
 * Sovereign Bitcoin / OpenTimestamps proof-anchoring endpoint (M5).
 * Accepts `{ bundleHash, subject }` from FortListOS Best Of award bundles or
 * FinForensics Assay verification bundles and returns a verifiable
 * `proof-anchor/v1` receipt. Never persists PII or raw payloads — only hashes.
 */
export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { error: 'Request body must be a JSON object with bundleHash and subject.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const payload = body as { bundleHash?: unknown; subject?: unknown };
  const calendars = parseConfiguredCalendars(process.env.ARXMINT_OTS_CALENDARS);
  const secret = process.env.ARXMINT_ANCHOR_SECRET?.trim() || undefined;

  try {
    const receipt = await anchorProofDigest(
      {
        bundleHash: typeof payload.bundleHash === 'string' ? payload.bundleHash : '',
        subject: typeof payload.subject === 'string' ? payload.subject : '',
      },
      { calendars, secret },
    );

    logger.info('proof_anchor_issued', {
      subject: receipt.subject,
      status: receipt.status,
      calendarsSubmitted: receipt.calendarSubmissions.length,
      signed: Boolean(receipt.signature),
    });

    return NextResponse.json(receipt, {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    logger.warn('proof_anchor_rejected', {
      reason: error instanceof Error ? error.message : 'invalid_input',
    });
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Invalid proof anchor request.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
