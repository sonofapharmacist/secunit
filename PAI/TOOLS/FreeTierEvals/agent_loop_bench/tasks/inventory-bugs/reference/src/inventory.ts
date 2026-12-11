import type { Item, Order } from "./types";

export class Inventory {
  private items = new Map<string, Item>();

  add(item: Item): void {
    const existing = this.items.get(item.sku);
    if (existing) existing.qty += item.qty;
    else this.items.set(item.sku, { ...item });
  }

  get catalog(): Map<string, Item> {
    return this.items;
  }

  /** Reserve stock for an order. All-or-nothing: if any line is short, nothing changes. */
  fulfil(order: Order): boolean {
    for (const line of order.lines) {
      const item = this.items.get(line.sku);
      if (!item || item.qty < line.qty) return false;
    }
    for (const line of order.lines) this.items.get(line.sku)!.qty -= line.qty;
    return true;
  }

  lowStock(threshold: number): Item[] {
    return [...this.items.values()].filter((i) => i.qty < threshold);
  }
}
