import { test, expect } from "bun:test";
import { evaluate } from "../src/expr";

test("basics", () => {
  expect(evaluate("1 + 2 * 3")).toBe(7);
});
