import type { Context, Middleware } from '../core/context';
import type { RateLimitStore } from './store';
import { parseIpv6Groups } from '../core/proxy-ip';

/** Configuration and type contract for `RateLimitOptions`. */
export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
  message?: string;
  keyGenerator?: (ctx: Context) => string;
  maxEntries?: number;
  /** Optional external store (e.g. redisStore(client)). Uses in-memory Map fast path when omitted. */
  store?: RateLimitStore;
}

/** One IPv6 client usually controls a whole /64, so every address in it shares a key. */
const ipKey = (ip: string): string => {
  if (ip.indexOf(':') === -1) return ip;
  const g = parseIpv6Groups(ip.split('%', 1)[0]!);
  if (!g) return ip;
  if (g[5] === 0xffff && !g[0] && !g[1] && !g[2] && !g[3] && !g[4]) {
    return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  }
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
};

/** How many of the oldest buckets to look at for one that may be evicted when the table is full. */
const EVICTION_SCAN = 32;

interface RateBucket {
  count: number;
  resetAt: number;
}

/** BareJS exported `rateLimit`. */
export const rateLimit = (options: RateLimitOptions = {}): Middleware => {
  const windowMs = options.windowMs ?? 60_000;
  const max = options.max ?? 100;
  const message = options.message ?? 'Too many requests, please try again later.';
  const maxEntries = Math.max(1, options.maxEntries ?? 10_000);
  const keyGenerator = options.keyGenerator ?? ((ctx: Context) => ipKey(ctx.ip));
  const store = options.store;
  const maxStr = String(max);

  const finalizeBucket = (ctx: Context, count: number, resetAt: number, now: number, next: any) => {
    const remaining = Math.max(0, max - count);
    const resetSec = String(Math.ceil(resetAt / 1000));
    ctx.setHeader('X-RateLimit-Limit', maxStr);
    ctx.setHeader('X-RateLimit-Remaining', String(remaining));
    ctx.setHeader('X-RateLimit-Reset', resetSec);

    if (count > max) {
      const retryAfter = Math.max(1, Math.ceil((resetAt - now) / 1000));
      return Response.json(
        { status: 'error', code: 'RATE_LIMITED', message },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': maxStr,
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': resetSec
          }
        }
      );
    }

    return next?.();
  };

  if (store) {
    return async (ctx, next) => {
      const now = Date.now();
      const key = keyGenerator(ctx);
      const { count, resetAt } = await store.increment(key, windowMs);
      return finalizeBucket(ctx, count, resetAt, now, next);
    };
  }

  const buckets = new Map<string, RateBucket>();
  let lastSweepAt = 0;
  const sweepCooldownMs = Math.min(1000, Math.max(50, windowMs >> 2));

  return (ctx, next) => {
    const now = Date.now();
    const key = keyGenerator(ctx);
    let bucket = buckets.get(key);

    if (!bucket || now >= bucket.resetAt) {
      // Prevent unbounded memory growth under key-flooding DoS (throttled sweep)
      if (buckets.size >= maxEntries && now - lastSweepAt >= sweepCooldownMs) {
        lastSweepAt = now;
        for (const [k, v] of buckets) {
          if (now >= v.resetAt) buckets.delete(k);
          if (buckets.size < maxEntries) break;
        }
      }
      let storeKey = key;
      if (buckets.size >= maxEntries && !buckets.has(key)) {
        // Table is full of live buckets. Drop the oldest one that is not being limited, so new clients
        // keep working and a limited client stays limited. Share one bucket only if there is none.
        let scanned = 0;
        for (const [k, v] of buckets) {
          if (v.count < max) {
            buckets.delete(k);
            break;
          }
          if (++scanned === EVICTION_SCAN) break;
        }
        if (buckets.size >= maxEntries) {
          storeKey = '\0__overflow__';
          const ob = buckets.get(storeKey);
          if (ob && now < ob.resetAt) {
            ob.count++;
            return finalizeBucket(ctx, ob.count, ob.resetAt, now, next);
          }
        }
      }
      bucket = { count: 1, resetAt: now + windowMs };
      buckets.set(storeKey, bucket);
    } else {
      bucket.count++;
    }

    return finalizeBucket(ctx, bucket.count, bucket.resetAt, now, next);
  };
};
