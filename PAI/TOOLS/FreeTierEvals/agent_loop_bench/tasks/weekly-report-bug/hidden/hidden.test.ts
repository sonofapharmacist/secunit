import { test, expect } from "bun:test";
import { monthly, weekly, totalIn } from "../src/report";
import { monthRange, weekRange } from "../src/dates";

const s = (id: string, ts: string, amountCents = 100) => ({ id, ts, amountCents });

test("last day of month included", () => {
  expect(monthly([s("a", "2026-03-31T12:00:00Z")], 2026, 3)).toBe(100);
  expect(monthly([s("a", "2026-03-31T23:59:59Z")], 2026, 3)).toBe(100);
});

test("first of next month excluded", () => {
  expect(monthly([s("a", "2026-04-01T00:00:00Z")], 2026, 3)).toBe(0);
});

test("december rolls into next year", () => {
  const r = monthRange(2026, 12);
  expect(r.start.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  expect(r.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
});

test("ISO week Monday-Sunday", () => {
  const r = weekRange(new Date("2026-03-04T10:00:00Z"));
  expect(r.start.toISOString()).toBe("2026-03-02T00:00:00.000Z");
  expect(r.end.toISOString()).toBe("2026-03-09T00:00:00.000Z");
});

test("Sunday belongs to the week that started the previous Monday", () => {
  const r = weekRange(new Date("2026-03-08T18:00:00Z"));
  expect(r.start.toISOString()).toBe("2026-03-02T00:00:00.000Z");
});

test("Monday starts its own week", () => {
  const r = weekRange(new Date("2026-03-09T00:00:00Z"));
  expect(r.start.toISOString()).toBe("2026-03-09T00:00:00.000Z");
});

test("weekly includes Sunday 8th, excludes Sunday 1st", () => {
  const sales = [s("sun1", "2026-03-01T12:00:00Z", 1), s("wed", "2026-03-04T12:00:00Z", 10), s("sun8", "2026-03-08T12:00:00Z", 100)];
  expect(weekly(sales, new Date("2026-03-04T00:00:00Z"))).toBe(110);
});

test("offset timestamps are compared in UTC", () => {
  expect(monthly([s("9917", "2026-03-31T22:00:00-05:00")], 2026, 3)).toBe(0);
  expect(monthly([s("9917", "2026-03-31T22:00:00-05:00")], 2026, 4)).toBe(100);
  expect(monthly([s("x", "2026-04-01T01:00:00+02:00")], 2026, 3)).toBe(100);
});

test("time of day respected at range edges", () => {
  const r = { start: new Date("2026-03-10T12:00:00Z"), end: new Date("2026-03-10T13:00:00Z") };
  expect(totalIn([s("a", "2026-03-10T11:59:00Z"), s("b", "2026-03-10T12:30:00Z")], r)).toBe(100);
});
