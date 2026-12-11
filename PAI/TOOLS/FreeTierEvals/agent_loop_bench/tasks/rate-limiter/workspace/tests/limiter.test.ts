import { test, expect } from "bun:test";
import { RateLimiter } from "../src/limiter";

test("starts full", () => {
  let t = 0;
  const rl = new RateLimiter({ capacity: 3, refillPerSec: 1, clock: { now: () => t } });
  expect(rl.remaining("a")).toBe(3);
  expect(rl.tryTake("a")).toBe(true);
  expect(rl.remaining("a")).toBe(2);
});
