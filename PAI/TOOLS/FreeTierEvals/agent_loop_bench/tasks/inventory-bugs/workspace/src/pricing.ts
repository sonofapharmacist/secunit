import type { Item, Order } from "./types";

/** Category discounts applied per line before any coupon. */
export const CATEGORY_DISCOUNT_PCT: Record<Item["category"], number> = {
  tools: 10,
  garden: 0,
  kitchen: 5,
};

export function lineTotalCents(item: Item, qty: number): number {
  const gross = item.unitPriceCents * qty;
  const pct = CATEGORY_DISCOUNT_PCT[item.category];
  return applyPct(gross, pct);
}

/** Round half up to the nearest cent. */
export function applyPct(cents: number, pct: number): number {
  return Math.floor(cents * (100 - pct) / 100);
}

export function orderTotalCents(order: Order, catalog: Map<string, Item>): number {
  let subtotal = 0;
  for (const line of order.lines) {
    const item = catalog.get(line.sku);
    if (!item) throw new Error(`unknown sku ${line.sku}`);
    const lt = lineTotalCents(item, line.qty);
    subtotal += applyPct(lt, CATEGORY_DISCOUNT_PCT[item.category]);
  }
  if (order.couponPct) subtotal = applyPct(subtotal, order.couponPct);
  return subtotal;
}
