export interface Item {
  sku: string;
  name: string;
  unitPriceCents: number;
  qty: number;
  category: "tools" | "garden" | "kitchen";
}

export interface Order {
  id: string;
  lines: { sku: string; qty: number }[];
  couponPct?: number; // whole-order percentage discount, 0-100
}
