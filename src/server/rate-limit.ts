/**
 * Sliding-window rate limiter (exact log of hit times per key). In memory and per process:
 * exact on a single long-lived Node server, per instance (so looser) on serverless hosts. Kept
 * on globalThis so dev-server reloads do not reset the counters.
 */

export interface RateDecision {
  ok: boolean;
  limit: number;
  remaining: number;
  /** Epoch ms when the oldest counted hit leaves the window. */
  resetAt: number;
  /** Seconds until one more hit would be admitted (0 when ok). */
  retryAfterSec: number;
}

const MAX_KEYS = 20_000;

class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();
  private calls = 0;

  constructor(private readonly windowMs: number) {}

  private window(key: string, now: number): number[] {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  private decision(list: number[], limit: number, now: number, ok: boolean): RateDecision {
    const oldest = list[0] ?? now;
    const resetAt = oldest + this.windowMs;
    const blockedUntil = list.length >= limit ? list[list.length - limit] + this.windowMs : now;
    return {
      ok,
      limit,
      remaining: Math.max(0, limit - list.length),
      resetAt,
      retryAfterSec: ok ? 0 : Math.max(1, Math.ceil((blockedUntil - now) / 1000)),
    };
  }

  /** Counts one hit if the key is under its limit. */
  take(key: string, limit: number, now = Date.now()): RateDecision {
    this.maybeSweep(now);
    const list = this.window(key, now);
    if (list.length >= limit) return this.decision(list, limit, now, false);
    list.push(now);
    this.hits.delete(key); // re-insert so Map order tracks recency for eviction
    this.hits.set(key, list);
    return this.decision(list, limit, now, true);
  }

  /** Gives back the most recent hit (the request was admitted but could not be served). */
  refund(key: string): void {
    const list = this.hits.get(key);
    if (!list?.length) return;
    list.pop();
    if (!list.length) this.hits.delete(key);
  }

  peek(key: string, limit: number, now = Date.now()): RateDecision {
    const list = this.window(key, now);
    return this.decision(list, limit, now, list.length < limit);
  }

  private maybeSweep(now: number) {
    if (++this.calls % 500 === 0) for (const key of [...this.hits.keys()]) this.window(key, now);
    while (this.hits.size > MAX_KEYS) this.hits.delete(this.hits.keys().next().value!);
  }
}

const g = globalThis as unknown as { __schemapilotLimiters?: Map<string, SlidingWindowLimiter> };

/** A named limiter with a fixed window (all hourly limits share the default window). */
export function limiter(name: string, windowMs = 60 * 60_000): SlidingWindowLimiter {
  g.__schemapilotLimiters ??= new Map();
  let l = g.__schemapilotLimiters.get(name);
  if (!l) {
    l = new SlidingWindowLimiter(windowMs);
    g.__schemapilotLimiters.set(name, l);
  }
  return l;
}
