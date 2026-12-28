import { checkLimits } from '../core/check-limit';
import type { Context, Middleware } from '../core/context';
import type { RateLimitStore } from './store';
import { clusterLink, sharedId, type ClusterLink } from '../core/cluster-link';
import { RateTable } from './rate-table';
import { ipKey } from '../core/proxy-ip';

/** Configuration and type contract for `RateLimitOptions`. */
export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
  message?: string;
  keyGenerator?: (ctx: Context) => string;
  maxEntries?: number;
  /** Optional external store (e.g. redisStore(client)). Without it, counts are kept in memory and shared by all workers of `listenCluster()`. */
  store?: RateLimitStore;
  /** Count in each worker of `listenCluster()` on its own (default: `false`). Faster, but `max` then holds per worker. */
  perWorker?: boolean;
  /** Limits with the same name share their counts between the workers of `listenCluster()`. Only needed for one that is created after the start. */
  name?: string;
}

/** Clients whose limit a worker remembers by itself, so that a flood of refused requests does not reach the main process. */
const MAX_REFUSED = 10_000;

/** BareJS exported `rateLimit`. */
export const rateLimit = (options: RateLimitOptions = {}): Middleware => {
  const windowMs = options.windowMs ?? 60_000;
  const max = options.max ?? 100;
  const message = options.message ?? 'Too many requests, please try again later.';
  const maxEntries = Math.max(1, options.maxEntries ?? 100_000);
  const keyGenerator = options.keyGenerator ?? ((ctx: Context) => ipKey(ctx.ip));
  const store = options.store;
  checkLimits('rateLimit()', { windowMs, max, maxEntries: options.maxEntries });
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
    const limitByStore: Middleware = async (ctx, next) => {
      const now = Date.now();
      const key = keyGenerator(ctx);
      const { count, resetAt } = await store.increment(key, windowMs);
      return finalizeBucket(ctx, count, resetAt, now, next);
    };
    (limitByStore as any).__rateLimit = true;
    return limitByStore;
  }

  const table = new RateTable(windowMs, max, maxEntries);
  const limit = ((ctx, next) => {
    const now = Date.now();
    const key = keyGenerator(ctx);
    const link = shareId === undefined ? undefined : clusterLink();
    if (link) return limitInCluster(link, ctx, next, now, key);
    const { count, resetAt } = table.hit(key, now);
    return finalizeBucket(ctx, count, resetAt, now, next);
  }) as Middleware;
  (limit as any).__rateLimit = true;

  const shareId = options.perWorker ? undefined : sharedId('rate', options.name, rateLimit, [windowMs, max, maxEntries]);
  /** Key -> when its limit ends. */
  const refused = new Map<string, number>();
  const limitInCluster = (link: ClusterLink, ctx: Context, next: any, now: number, key: string) => {
    const until = refused.get(key);
    if (until !== undefined) {
      if (now < until && until - now <= windowMs) return finalizeBucket(ctx, max + 1, until, now, next);
      refused.delete(key);
    }
    return link.call('rate', [shareId, key, windowMs, max, maxEntries]).then(([count, resetAt, isOwn]) => {
      if (count > max && isOwn) {
        if (refused.size >= MAX_REFUSED) refused.delete(refused.keys().next().value!);
        refused.set(key, resetAt);
      }
      return finalizeBucket(ctx, count, resetAt, now, next);
    });
  };
  return limit;
};
