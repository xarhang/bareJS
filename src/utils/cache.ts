/**
 * Edge-safe GET/HEAD HTTP response caching middleware (`Cache-Control`, Web Cache API, LRU, `BareStore`).
 *
 * @module
 */

import type { Context, Middleware, Next } from '../core/context';

/** Configuration and type contract for `CacheLike`. */
export interface CacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
}

/** Configuration and type contract for `CacheOptions`. */
export interface CacheOptions {
  /** Cache name for Web Cache API (`caches.open(cacheName)`). Falls back to `caches.default` on Cloudflare Workers. */
  cacheName?: string;
  /** Optional custom `Cache`-compatible store (overrides `globalThis.caches`, useful for testing or custom stores). */
  cache?: CacheLike;
  /** `Cache-Control` header value applied to cacheable 200 OK responses (e.g. `'public, max-age=60, stale-while-revalidate=30'`). */
  cacheControl?: string;
  /** Optional `Vary` header(s) appended to responses (e.g. `'Accept-Encoding'` or `['Accept', 'Accept-Language']`). */
  vary?: string | string[];
  /** Custom cache key generator (defaults to `ctx.req.url`). */
  keyGenerator?: (ctx: Context) => string;
  /** Await `cache.put()` before returning the response (default: `false`; uses `executionCtx.waitUntil` when available). */
  wait?: boolean;
  /** HTTP status codes eligible for caching (default: `[200]`). */
  cacheableStatuses?: number[];
}

const resolveWebCache = async (cacheName?: string): Promise<CacheLike | null> => {
  const g = globalThis as any;
  const storage = g.caches;
  if (!storage) return null;
  if (cacheName && typeof storage.open === 'function') {
    return await storage.open(cacheName);
  }
  if (storage.default && typeof storage.default.match === 'function') {
    return storage.default as CacheLike;
  }
  if (typeof storage.open === 'function') {
    return await storage.open('barejs-default');
  }
  return null;
};

const mergeVary = (headers: Headers, vary: string | string[]) => {
  const incoming = Array.isArray(vary) ? vary : [vary];
  const existing = headers.get('vary');
  const set = new Set<string>(
    existing ? existing.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : []
  );
  const out = existing ? existing.split(',').map((s) => s.trim()).filter(Boolean) : [];
  for (let i = 0; i < incoming.length; i++) {
    const v = incoming[i]!.trim();
    if (!v) continue;
    const lower = v.toLowerCase();
    if (!set.has(lower)) {
      set.add(lower);
      out.push(v);
    }
  }
  if (out.length > 0) headers.set('vary', out.join(', '));
};

/**
 * Zero-dependency HTTP `Cache-Control` + Web Cache API (`caches.default` / `caches.open`) middleware.
 * Edge-safe (Cloudflare Workers, Deno Deploy, Bun, Node.js). Caches GET/HEAD responses only.
 */
export const cache = (options: CacheOptions = {}): Middleware => {
  const cacheName = options.cacheName;
  const customCache = options.cache;
  const cacheControl = options.cacheControl;
  const vary = options.vary;
  const keyGenerator = options.keyGenerator;
  const wait = options.wait ?? false;
  const allowedStatuses = new Set<number>(options.cacheableStatuses ?? [200]);

  const varyHeaders = vary
    ? Array.from(
        new Set(
          (Array.isArray(vary) ? vary : [vary])
            .flatMap((v) => v.split(','))
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean)
        )
      ).sort()
    : [];
  const varyStar = varyHeaders.includes('*');

  let cachedStorageRef: any = undefined;
  let cachedWebCache: CacheLike | null = null;
  const getWebCache = async (): Promise<CacheLike | null> => {
    if (customCache) return customCache;
    const storage = (globalThis as any).caches;
    if (!storage) return null;
    if (storage === cachedStorageRef) return cachedWebCache;
    cachedStorageRef = storage;
    cachedWebCache = await resolveWebCache(cacheName);
    return cachedWebCache;
  };

  const wrapCache = (ctx: Context, next: () => any): any => {
    const method = ctx.req.method;
    if (method !== 'GET' && method !== 'HEAD') {
      return next();
    }

    return (async () => {
      const hasAuthOrCookie = !keyGenerator && (ctx.req.headers.has('authorization') || ctx.req.headers.has('cookie'));
      const webCache = (hasAuthOrCookie || varyStar) ? null : await getWebCache();
      let cacheReq: Request | null = null;
      let effectiveVary: string[] = varyHeaders;

      if (webCache) {
        let cacheKey = keyGenerator ? keyGenerator(ctx) : ctx.req.url;
        const ctxVary = ctx._headers?.vary;
        const hasCtxOriginVary = Boolean(
          ctxVary &&
          !varyHeaders.includes('origin') &&
          ctxVary.toLowerCase().split(',').some((v) => v.trim() === 'origin')
        );
        effectiveVary = hasCtxOriginVary ? [...varyHeaders, 'origin'].sort() : varyHeaders;
        let reqHeaders: Headers | undefined;
        if (effectiveVary.length > 0) {
          reqHeaders = new Headers();
          const parts: string[] = [];
          for (let i = 0; i < effectiveVary.length; i++) {
            const hk = effectiveVary[i]!;
            const hv = (ctx.req.headers.get(hk) ?? '').trim();
            if (hv) reqHeaders.set(hk, hv);
            parts.push(`${encodeURIComponent(hk)}=${encodeURIComponent(hv)}`);
          }
          if (!keyGenerator) {
            const sep = cacheKey.includes('?') ? '&' : '?';
            cacheKey = `${cacheKey}${sep}__bare_vary=${encodeURIComponent(parts.join('&'))}`;
          }
        }
        cacheReq = new Request(cacheKey, reqHeaders ? { method: 'GET', headers: reqHeaders } : { method: 'GET' });
        const hit = await webCache.match(cacheReq);
        if (hit) {
          if (method === 'HEAD') {
            return new Response(null, { status: hit.status, headers: hit.headers });
          }
          return hit;
        }
      }

      const res = await next();
      if (!(res instanceof Response)) return res;

      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/event-stream')) return res;
      if (!allowedStatuses.has(res.status)) return res;

      let out = res;
      if (cacheControl || vary) {
        const apply = (headers: Headers) => {
          if (cacheControl && !headers.has('cache-control')) {
            headers.set('cache-control', cacheControl);
          }
          if (vary) mergeVary(headers, vary);
        };
        try {
          apply(res.headers);
        } catch {
          // Immutable headers, as on a response from fetch()
          const headers = new Headers(res.headers);
          apply(headers);
          out = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
        }
      }

      if (webCache && cacheReq && method === 'GET') {
        const cc = (out.headers.get('cache-control') || '').toLowerCase();
        const respVaryRaw = out.headers.get('vary');
        let varyUncacheable = false;
        if (respVaryRaw) {
          const respVaryList = respVaryRaw
            .split(',')
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean);
          for (let i = 0; i < respVaryList.length; i++) {
            const vh = respVaryList[i]!;
            if (vh === '*' || !effectiveVary.includes(vh)) {
              varyUncacheable = true;
              break;
            }
          }
        }
        const uncacheable =
          varyUncacheable ||
          out.headers.has('set-cookie') ||
          cc.includes('no-store') ||
          cc.includes('no-cache') ||
          cc.includes('private');
        if (!uncacheable) {
          const putPromise = webCache.put(cacheReq, out.clone() as any).catch(() => {});
          const execCtx = (ctx as any).executionCtx;
          if (wait) {
            await putPromise;
          } else if (execCtx && typeof execCtx.waitUntil === 'function') {
            execCtx.waitUntil(putPromise);
          }
        }
      }

      return out;
    })();
  };

  const mw: Middleware = (ctx: Context, next?: Next) => {
    return wrapCache(ctx, () => (next ? next() : undefined));
  };
  (mw as any).__wrapHandler = wrapCache;
  return mw;
};
