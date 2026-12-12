// ============================================================
// ArxMint — Webhook Endpoints CRUD
// GET    /api/v1/webhooks              — list endpoints
// POST   /api/v1/webhooks              — register endpoint
// DELETE /api/v1/webhooks?id=...       — remove endpoint
//
// Auth: session cookie OR arx_live_* API key in Authorization header
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { resolveMerchantPrincipal } from "@/lib/merchant-dashboard-auth";
import {
  registerWebhook,
  listWebhooks,
  deleteWebhook,
  type WebhookEvent,
} from "@/lib/webhook-engine";

const VALID_EVENTS: WebhookEvent[] = [
  "payment.completed",
  "payment.expired",
  "payment.failed",
];

/** GET /api/v1/webhooks?merchantId=... — list webhook endpoints */
export async function GET(request: NextRequest) {
  try {
    const merchantId = await resolveMerchantPrincipal(request);
    if (!merchantId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    if (searchParams.has("merchantId") && searchParams.get("merchantId") !== merchantId) {
      return NextResponse.json({ error: "Merchant mismatch" }, { status: 403 });
    }

    const endpoints = await listWebhooks(merchantId);
    return NextResponse.json({
      merchantId,
      endpoints: endpoints.map((e) => ({
        id: e.id,
        url: e.url,
        events: e.events,
        active: e.active,
        createdAt: e.createdAt,
        // secret omitted from listing — only returned on creation
      })),
      count: endpoints.length,
    });
  } catch (error: unknown) {
    // Belt-and-suspenders: an unhandled throw here was returning an empty
    // 500 (no Content-Type) which broke consumers parsing JSON. Always
    // return a structured error so callers can handle it.
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: "Internal server error", detail: message },
      { status: 500 }
    );
  }
}

/** POST /api/v1/webhooks — register a new webhook endpoint */
export async function POST(request: NextRequest) {
  const merchantId = await resolveMerchantPrincipal(request);
  if (!merchantId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: { merchantId?: string; url?: string; events?: string[] };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (body.merchantId !== undefined && body.merchantId !== merchantId) {
    return NextResponse.json({ error: "Merchant mismatch" }, { status: 403 });
  }
  const { url, events } = body;

  if (!url || typeof url !== "string") {
    return NextResponse.json({ error: "url is required" }, { status: 400 });
  }
  try {
    if (new URL(url).protocol !== "https:") throw new Error("HTTPS required");
  } catch {
    return NextResponse.json({ error: "url must be a valid URL" }, { status: 400 });
  }

  const resolvedEvents: WebhookEvent[] =
    Array.isArray(events) && events.length > 0
      ? (events.filter((e) => VALID_EVENTS.includes(e as WebhookEvent)) as WebhookEvent[])
      : [...VALID_EVENTS]; // default: subscribe to all events

  if (resolvedEvents.length === 0) {
    return NextResponse.json(
      { error: `events must include at least one of: ${VALID_EVENTS.join(", ")}` },
      { status: 400 }
    );
  }

  const endpoint = await registerWebhook(merchantId, url, resolvedEvents);

  return NextResponse.json(
    {
      id: endpoint.id,
      url: endpoint.url,
      events: endpoint.events,
      active: endpoint.active,
      createdAt: endpoint.createdAt,
      secret: endpoint.secret, // Only returned on creation — store it securely
      warning:
        "Store the secret securely. It will not be shown again. " +
        "Use it to verify ArxMint-Signature headers on incoming webhooks.",
    },
    { status: 201 }
  );
}

/** DELETE /api/v1/webhooks?id=...&merchantId=... — remove a webhook endpoint */
export async function DELETE(request: NextRequest) {
  const owner = await resolveMerchantPrincipal(request);
  if (!owner) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  const merchantId = searchParams.get("merchantId");

  if (!id || !merchantId) {
    return NextResponse.json(
      { error: "id and merchantId are required" },
      { status: 400 }
    );
  }

  if (merchantId !== owner) return NextResponse.json({ error: "Merchant mismatch" }, { status: 403 });
  const deleted = await deleteWebhook(id, merchantId);
  if (!deleted) {
    return NextResponse.json(
      { error: "Webhook not found or merchantId mismatch" },
      { status: 404 }
    );
  }

  return NextResponse.json({ deleted: true, id });
}
