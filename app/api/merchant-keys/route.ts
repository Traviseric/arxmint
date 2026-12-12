import { NextRequest, NextResponse } from "next/server";
import { requireMerchantDashboardAccess } from "@/lib/merchant-dashboard-auth";
import {
  generateMerchantKey, persistMerchantKey, listMerchantKeys, revokeMerchantKey,
  type MerchantKeyScope,
} from "@/lib/merchant-auth";

const SCOPES: MerchantKeyScope[] = ["live", "pub", "test"];

function error(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function GET(request: NextRequest) {
  const merchantId = request.nextUrl.searchParams.get("merchantId");
  if (!merchantId) return error("merchantId is required");
  const denied = await requireMerchantDashboardAccess(request, merchantId);
  if (denied) return denied;
  try {
    const keys = await listMerchantKeys(merchantId);
    return NextResponse.json({ merchantId, keys, count: keys.length }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return error("Key storage unavailable", 503);
  }
}

export async function POST(request: NextRequest) {
  let body;
  try {
    body = await request.json();
  } catch {
    return error("Request body must be valid JSON");
  }
  if (!body || typeof body.merchantId !== "string" || !body.merchantId) {
    return error("merchantId is required");
  }
  const { merchantId, scope, ttlSeconds } = body;
  const denied = await requireMerchantDashboardAccess(request, merchantId, "write");
  if (denied) return denied;
  if (!SCOPES.includes(scope)) return error("Invalid key scope");
  if (ttlSeconds !== undefined &&
      (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0 ||
        !Number.isSafeInteger(Date.now() + ttlSeconds * 1000))) return error("Invalid lifetime");

  try {
    const record = generateMerchantKey(merchantId, scope, ttlSeconds);
    const id = await persistMerchantKey(record);
    return NextResponse.json({ ...record, id }, {
      status: 201, headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return error("Key storage unavailable", 503);
  }
}

export async function DELETE(request: NextRequest) {
  const merchantId = request.nextUrl.searchParams.get("merchantId");
  if (!merchantId) return error("merchantId is required");
  const denied = await requireMerchantDashboardAccess(request, merchantId, "write");
  if (denied) return denied;
  const id = request.nextUrl.searchParams.get("id");
  if (!id || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
    return error("The key ID is required");
  }
  try {
    if (!await revokeMerchantKey(id, merchantId)) return error("Key not found", 404);
    return NextResponse.json({ revoked: true, id });
  } catch {
    return error("Key storage unavailable", 503);
  }
}
