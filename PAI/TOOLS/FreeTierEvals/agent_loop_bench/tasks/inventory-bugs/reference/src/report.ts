import type { Item } from "./types";

/** Stock value per category, highest value first. Value = unitPriceCents * qty. */
export function valueByCategory(items: Iterable<Item>): { category: string; valueCents: number }[] {
  const totals = new Map<string, number>();
  for (const i of items) totals.set(i.category, (totals.get(i.category) ?? 0) + i.unitPriceCents * i.qty);
  return [...totals.entries()]
    .map(([category, valueCents]) => ({ category, valueCents }))
    .sort((a, b) => b.valueCents - a.valueCents);
}
