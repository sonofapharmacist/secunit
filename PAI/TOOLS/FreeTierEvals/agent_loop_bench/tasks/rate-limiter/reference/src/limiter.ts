export interface Clock { now(): number }
interface Bucket { tokens: number; last: number }
export class RateLimiter {
  private b = new Map<string, Bucket>(); private cap: number; private rate: number; private clock: Clock;
  constructor(o: { capacity: number; refillPerSec: number; clock?: Clock }) {
    if (!(o.capacity > 0) || !(o.refillPerSec > 0)) throw new RangeError("bad opts");
    this.cap = o.capacity; this.rate = o.refillPerSec; this.clock = o.clock ?? { now: () => Date.now() };
  }
  private get(k: string): Bucket {
    const now = this.clock.now(); let x = this.b.get(k);
    if (!x) { x = { tokens: this.cap, last: now }; this.b.set(k, x); return x; }
    x.tokens = Math.min(this.cap, x.tokens + ((now - x.last) / 1000) * this.rate); x.last = now; return x;
  }
  private check(cost: number) { if (!(cost > 0) || cost > this.cap) throw new RangeError("bad cost"); }
  tryTake(k: string, cost = 1): boolean { this.check(cost); const x = this.get(k); if (x.tokens < cost) return false; x.tokens -= cost; return true; }
  remaining(k: string): number { return Math.floor(this.get(k).tokens); }
  retryAfterMs(k: string, cost = 1): number { this.check(cost); const x = this.get(k); if (x.tokens >= cost) return 0; return Math.ceil(((cost - x.tokens) / this.rate) * 1000); }
}
