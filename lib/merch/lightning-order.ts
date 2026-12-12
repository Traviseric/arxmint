import { getProduct, getVariant } from "./products";

// Price the cart on the server. Client-supplied fulfillment metadata never
// determines what we order, where we send it, or how many items we buy.
export function priceMerchOrder(items: unknown) {
  if (!Array.isArray(items) || !items.length) return null;
  let totalSats = 0;
  const printfulItems = [];
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) return null;
    const product = getProduct(item.productId);
    const variant = getVariant(item.productId, item.variantId);
    if (!product || !variant || variant.printfulVariantId <= 0) return null;
    totalSats += variant.priceSats * item.quantity;
    if (!Number.isSafeInteger(totalSats) || totalSats <= 0) return null;
    printfulItems.push({
      sync_variant_id: variant.printfulVariantId, quantity: item.quantity,
      name: product.name + " - " + variant.label,
    });
  }
  return { totalSats, printfulItems };
}
