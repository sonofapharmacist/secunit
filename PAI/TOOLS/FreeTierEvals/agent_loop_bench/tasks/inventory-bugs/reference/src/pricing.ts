import type { Item, Order } from "./types";
export const CATEGORY_DISCOUNT_PCT: Record<Item["category"], number> = { tools: 10, garden: 0, kitchen: 5 };
export function lineTotalCents(item: Item, qty: number): number {
  return applyPct(item.unitPriceCents * qty, CATEGORY_DISCOUNT_PCT[item.category]);
}
export function applyPct(cents: number, pct: number): number {
  return Math.round(cents * (100 - pct) / 100);
}
export function orderTotalCents(order: Order, catalog: Map<string, Item>): number {
  let subtotal = 0;
  for (const line of order.lines) {
    const item = catalog.get(line.sku);
    if (!item) throw new Error(`unknown sku ${line.sku}`);
    subtotal += lineTotalCents(item, line.qty);
  }
  if (order.couponPct) subtotal = applyPct(subtotal, order.couponPct);
  return subtotal;
}
