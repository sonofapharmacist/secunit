import { test, expect } from "bun:test";
import { monthly } from "../src/report";

test("mid-month sale counted", () => {
  expect(monthly([{ id: "1", ts: "2026-03-15T12:00:00Z", amountCents: 500 }], 2026, 3)).toBe(500);
});
