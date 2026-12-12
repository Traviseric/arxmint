import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { priceMerchOrder } from "@/lib/merch/lightning-order";
import { POST as checkout } from "@/app/api/checkout/route";

interface LightningMerchRequest {
  items: Array<{ productId: string; variantId: string; quantity: number }>;
  shipping: {
    email: string;
    fullName: string;
    street: string;
    city: string;
    state: string;
    zip: string;
  };
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as LightningMerchRequest;
    const { items, shipping } = body;

    if (!items?.length) {
      return NextResponse.json({ error: "No items" }, { status: 400 });
    }

    if (!shipping?.email || !shipping?.fullName || !shipping?.street) {
      return NextResponse.json({ error: "Shipping address required" }, { status: 400 });
    }

    const order = priceMerchOrder(items);
    if (!order) {
      return NextResponse.json({ error: "Items unavailable or invalid quantity" }, { status: 400 });
    }
    const { totalSats, printfulItems } = order;
    const memo = `ArxMint Merch: ${printfulItems.map(i => i.name).join(", ")}`;
    const checkoutRes = await checkout(new NextRequest(new URL("/api/checkout", request.url), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": request.headers.get("x-forwarded-for") || "unknown",
      },
      body: JSON.stringify({ merchantId: "arxmint-merch", amountSats: totalSats, memo, shipping, items }),
    }));

    if (!checkoutRes.ok) {
      const err = await checkoutRes.json().catch(() => ({ error: "Checkout API error" }));
      return NextResponse.json(err, { status: checkoutRes.status });
    }

    const data = await checkoutRes.json();

    return NextResponse.json({
      invoice: data.invoice,
      sessionId: data.sessionId,
      totalSats,
      demoMode: data.demoMode,
    });
  } catch {
    logger.warn("merch_lightning_checkout_failed");
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
