# Token-bucket rate limiter

Implement `src/limiter.ts` exporting:

```ts
export interface Clock { now(): number } // milliseconds
export class RateLimiter {
  constructor(opts: { capacity: number; refillPerSec: number; clock?: Clock });
  tryTake(key: string, cost?: number): boolean;   // cost defaults to 1
  remaining(key: string): number;                   // whole tokens currently available, floored
  retryAfterMs(key: string, cost?: number): number; // 0 if tryTake would succeed now
}
```

Rules:

1. Each key has its own bucket, starting full at `capacity`.
2. Tokens refill continuously at `refillPerSec` (fractional tokens accumulate), never above `capacity`.
3. `tryTake` succeeds only if the bucket holds at least `cost` tokens, then subtracts `cost`.
   A failed `tryTake` takes nothing.
4. `cost` greater than `capacity` throws a `RangeError`. `cost <= 0` throws a `RangeError`.
5. `retryAfterMs` returns the smallest whole number of ms after which `tryTake(key, cost)` would
   succeed (rounded up). Calling it does not consume tokens.
6. The constructor throws `RangeError` if `capacity <= 0` or `refillPerSec <= 0`.
7. Default clock is `Date.now`. The clock may be injected for tests.
8. Keys that have been full for more than 60 seconds may be evicted to bound memory; eviction
   must be invisible to callers (an evicted key behaves as a full bucket).
