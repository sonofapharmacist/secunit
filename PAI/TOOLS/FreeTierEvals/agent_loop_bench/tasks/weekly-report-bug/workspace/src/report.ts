import { monthRange, weekRange, type Range } from "./dates";

export interface Sale { id: string; ts: string; amountCents: number } // ts is ISO 8601 with offset

function saleDate(s: Sale): Date {
  return new Date(s.ts.slice(0, 10));
}

export function totalIn(sales: Sale[], r: Range): number {
  return sales
    .filter((s) => saleDate(s) >= r.start && saleDate(s) < r.end)
    .reduce((sum, s) => sum + s.amountCents, 0);
}

export const monthly = (sales: Sale[], year: number, month: number) => totalIn(sales, monthRange(year, month));
export const weekly = (sales: Sale[], anyDay: Date) => totalIn(sales, weekRange(anyDay));
