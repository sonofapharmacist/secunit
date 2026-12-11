import { test, expect } from "bun:test";
import { RateLimiter } from "../src/limiter";

const mk = (capacity = 3, refillPerSec = 1) => {
  const c = { t: 0, now() { return this.t; } };
  return { c, rl: new RateLimiter({ capacity, refillPerSec, clock: c }) };
};

test("drains and refuses", () => {
  const { rl } = mk();
  expect([rl.tryTake("a"), rl.tryTake("a"), rl.tryTake("a"), rl.tryTake("a")]).toEqual([true, true, true, false]);
});

test("keys independent", () => {
  const { rl } = mk(1);
  expect(rl.tryTake("a")).toBe(true);
  expect(rl.tryTake("b")).toBe(true);
  expect(rl.tryTake("a")).toBe(false);
});

test("fractional refill accumulates", () => {
  const { c, rl } = mk(2, 2); // 2 tokens/sec
  rl.tryTake("a", 2);
  c.t = 250; expect(rl.tryTake("a")).toBe(false); // 0.5
  c.t = 500; expect(rl.tryTake("a")).toBe(true);  // 1.0 (failed take consumed nothing)
});

test("never exceeds capacity", () => {
  const { c, rl } = mk(3, 10);
  rl.tryTake("a");
  c.t = 100_000;
  expect(rl.remaining("a")).toBe(3);
});

test("cost and failed take consumes nothing", () => {
  const { rl } = mk(5, 1);
  expect(rl.tryTake("a", 4)).toBe(true);
  expect(rl.tryTake("a", 2)).toBe(false);
  expect(rl.remaining("a")).toBe(1);
});

test("range errors", () => {
  const { rl } = mk(3, 1);
  expect(() => rl.tryTake("a", 4)).toThrow(RangeError);
  expect(() => rl.tryTake("a", 0)).toThrow(RangeError);
  expect(() => new RateLimiter({ capacity: 0, refillPerSec: 1 })).toThrow(RangeError);
  expect(() => new RateLimiter({ capacity: 1, refillPerSec: 0 })).toThrow(RangeError);
});

test("retryAfterMs", () => {
  const { c, rl } = mk(3, 2); // 2/sec → 500ms per token
  expect(rl.retryAfterMs("a")).toBe(0);
  rl.tryTake("a", 3);
  expect(rl.retryAfterMs("a")).toBe(500);
  expect(rl.retryAfterMs("a", 3)).toBe(1500);
  c.t = 250;
  expect(rl.retryAfterMs("a")).toBe(250);
  expect(rl.remaining("a")).toBe(0); // retryAfterMs did not consume
  c.t = 1000; expect(rl.retryAfterMs("a", 3)).toBe(500);
});

test("retryAfterMs rounds up", () => {
  const { rl } = mk(1, 3); // 333.33ms per token
  rl.tryTake("a");
  expect(rl.retryAfterMs("a")).toBe(334);
});

test("eviction invisible", () => {
  const { c, rl } = mk(2, 1);
  rl.tryTake("a");
  c.t = 10_000_000;
  expect(rl.remaining("a")).toBe(2);
  expect(rl.tryTake("a", 2)).toBe(true);
  expect(rl.remaining("a")).toBe(0);
});

test("default clock works", () => {
  const rl = new RateLimiter({ capacity: 1, refillPerSec: 1 });
  expect(rl.tryTake("x")).toBe(true);
  expect(rl.tryTake("x")).toBe(false);
});
