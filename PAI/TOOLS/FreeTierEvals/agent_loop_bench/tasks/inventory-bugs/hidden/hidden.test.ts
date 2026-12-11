import { test, expect } from "bun:test";
import { Inventory } from "../src/inventory";
import { orderTotalCents, applyPct } from "../src/pricing";
import { valueByCategory } from "../src/report";

const seed = () => {
  const inv = new Inventory();
  inv.add({ sku: "H1", name: "Hammer", unitPriceCents: 2000, qty: 5, category: "tools" });
  inv.add({ sku: "P1", name: "Pot", unitPriceCents: 1500, qty: 2, category: "kitchen" });
  inv.add({ sku: "S1", name: "Seeds", unitPriceCents: 300, qty: 100, category: "garden" });
  return inv;
};

test("single category discount, not double", () => {
  const inv = seed();
  expect(orderTotalCents({ id: "o", lines: [{ sku: "H1", qty: 2 }] }, inv.catalog)).toBe(3600);
  expect(orderTotalCents({ id: "o", lines: [{ sku: "P1", qty: 1 }] }, inv.catalog)).toBe(1425);
});

test("coupon applies after category discounts", () => {
  const inv = seed();
  // 3600 + 300 = 3900, 15% coupon = 3315
  expect(orderTotalCents({ id: "o", lines: [{ sku: "H1", qty: 2 }, { sku: "S1", qty: 1 }], couponPct: 15 }, inv.catalog)).toBe(3315);
});

test("applyPct rounds half up", () => {
  expect(applyPct(1005, 50)).toBe(503); // 502.5 -> 503
  expect(applyPct(999, 10)).toBe(899); // 899.1 -> 899
  expect(applyPct(1, 50)).toBe(1); // 0.5 -> 1
});

test("fulfil is all-or-nothing", () => {
  const inv = seed();
  const ok = inv.fulfil({ id: "o", lines: [{ sku: "H1", qty: 3 }, { sku: "P1", qty: 5 }] });
  expect(ok).toBe(false);
  expect(inv.catalog.get("H1")!.qty).toBe(5);
  expect(inv.catalog.get("P1")!.qty).toBe(2);
});

test("fulfil succeeds and decrements", () => {
  const inv = seed();
  expect(inv.fulfil({ id: "o", lines: [{ sku: "H1", qty: 3 }, { sku: "P1", qty: 2 }] })).toBe(true);
  expect(inv.catalog.get("H1")!.qty).toBe(2);
  expect(inv.catalog.get("P1")!.qty).toBe(0);
});

test("fulfil with unknown sku changes nothing", () => {
  const inv = seed();
  expect(inv.fulfil({ id: "o", lines: [{ sku: "H1", qty: 1 }, { sku: "ZZ", qty: 1 }] })).toBe(false);
  expect(inv.catalog.get("H1")!.qty).toBe(5);
});

test("report highest first", () => {
  const inv = seed();
  expect(valueByCategory(inv.catalog.values())).toEqual([
    { category: "garden", valueCents: 30000 },
    { category: "tools", valueCents: 10000 },
    { category: "kitchen", valueCents: 3000 },
  ]);
});

test("unknown sku in order throws", () => {
  const inv = seed();
  expect(() => orderTotalCents({ id: "o", lines: [{ sku: "nope", qty: 1 }] }, inv.catalog)).toThrow();
});
