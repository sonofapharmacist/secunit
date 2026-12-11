import { test, expect } from "bun:test";
import { evaluate, ExprError } from "../src/expr";

const errAt = (src: string, pos: number, vars?: Record<string, number>) => {
  let e: unknown;
  try { evaluate(src, vars); } catch (x) { e = x; }
  expect(e).toBeInstanceOf(ExprError);
  expect((e as ExprError).pos).toBe(pos);
};

test("precedence and associativity", () => {
  expect(evaluate("1 + 2 * 3 - 4 / 2")).toBe(5);
  expect(evaluate("10 - 3 - 2")).toBe(5);
  expect(evaluate("2 ^ 3 ^ 2")).toBe(512);
  expect(evaluate("(1 + 2) * 3")).toBe(9);
  expect(evaluate("7 % 3 * 2")).toBe(2);
  expect(evaluate("-7 % 3")).toBe(-1);
});

test("unary vs exponent", () => {
  expect(evaluate("-2^2")).toBe(-4);
  expect(evaluate("(-2)^2")).toBe(4);
  expect(evaluate("2^-1")).toBe(0.5);
  expect(evaluate("--3")).toBe(3);
  expect(evaluate("-+-3")).toBe(3);
  expect(evaluate("2*-3")).toBe(-6);
});

test("number literals", () => {
  expect(evaluate(".5 + 1e3")).toBe(1000.5);
  expect(evaluate("2.5E-2")).toBe(0.025);
});

test("variables and functions", () => {
  expect(evaluate("x * 2 + y_1", { x: 3, y_1: 4 })).toBe(10);
  expect(evaluate("max(1, x, 3) + min(4, 2)", { x: 9 })).toBe(11);
  expect(evaluate("abs(-3) + sqrt(16)")).toBe(7);
  expect(evaluate("max(2)")).toBe(2);
  expect(evaluate("sqrt(abs(-4)) ^ 2")).toBe(4);
});

test("error positions: variables and functions", () => {
  errAt("1 + foo", 4);
  errAt("2 * nope(1)", 4);
  errAt("abs(1, 2)", 0);
  errAt("1 + sqrt(-4)", 4);
  errAt("min()", 0);
});

test("error positions: arithmetic", () => {
  errAt("1 / 0", 2);
  errAt("4 + 5 % (2 - 2)", 6);
});

test("error positions: syntax", () => {
  errAt("", 0);
  errAt("1 +", 3);
  errAt("(1 + 2", 6);
  errAt("1 + 2)", 5);
  errAt("1 2", 2);
  errAt("3 * * 4", 4);
  errAt("1 + $", 4);
});

test("ExprError is an Error", () => {
  try { evaluate("1/0"); } catch (e) { expect(e).toBeInstanceOf(Error); }
});
