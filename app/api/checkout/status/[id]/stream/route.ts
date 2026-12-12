import type { NextRequest } from "next/server";
import { streamCheckout } from "@/lib/checkout-stream";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (!id || id.length > 64) return new Response("Invalid session ID", { status: 400 });
  return streamCheckout(id, request.signal, false);
}
