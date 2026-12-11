import { test, expect } from "bun:test";
import { Inventory } from "../src/inventory";
import { orderTotalCents } from "../src/pricing";
import { valueByCategory } from "../src/report";

const seed = () => {
  const inv = new Inventory();
  inv.add({ sku: "H1", name: "Hammer", unitPriceCents: 2000, qty: 5, category: "tools" });
  inv.add({ sku: "P1", name: "Pot", unitPriceCents: 1500, qty: 2, category: "kitchen" });
  inv.add({ sku: "S1", name: "Seeds", unitPriceCents: 300, qty: 100, category: "garden" });
  return inv;
};

test("tools get exactly 10% off", () => {
  const inv = seed();
  expect(orderTotalCents({ id: "o1", lines: [{ sku: "H1", qty: 1 }] }, inv.catalog)).toBe(1800);
});

test("report sorts highest value first", () => {
  const inv = seed();
  expect(valueByCategory(inv.catalog.values()).map((r) => r.category)).toEqual(["garden", "tools", "kitchen"]);
});
