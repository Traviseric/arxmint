// ============================================================
// ArxMint — Checkout Status API
// GET /api/checkout/status/[id]              — JSON snapshot (legacy / non-SSE clients)
// GET /api/checkout/status/[id]              — SSE stream when Accept: text/event-stream
// GET /api/checkout/status/[id]/stream       — dedicated SSE route (kept for backwards compat)
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { resolveSession } from "@/lib/checkout-status";

import { streamCheckout } from "@/lib/checkout-stream";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  if (!id || typeof id !== "string" || id.length > 64) {
    return NextResponse.json({ error: "Invalid session ID" }, { status: 400 });
  }

  // SSE mode: EventSource automatically sends Accept: text/event-stream
  if ((request.headers.get("accept") ?? "").includes("text/event-stream")) {
    return streamCheckout(id, request.signal, true);
  }

  // JSON mode — backward compatible for non-SSE clients
  try {
    const session = await resolveSession(id);

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Clean response — no internal fields (no demo_mode, no merchant_id exposed)
    return NextResponse.json({
      id: session.id,
      status: session.status,
      amountSats: session.amountSats,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      ...(session.paidAt && { paidAt: session.paidAt }),
      ...(session.demoMode && { demoMode: true }),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Unable to check status" }, { status: 503 });
  }
}
