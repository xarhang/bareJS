/**
 * Edge-safe GET/HEAD HTTP response caching middleware (`Cache-Control`, Web Cache API, LRU, `BareStore`).
 *
 * @module
 */

import { keepTextType, withTextType } from '../core/content-type';
import { ADDRESS_HEADERS, isHarmlessHeader, isNeutralHeader } from '../core/known-headers';
import { findRewrites, findValues, trackReads, trackValues, watchCopies, type ReadLog } from '../core/read-tracker';
import type { Context, Middleware, Next } from '../core/context';
import { finishFetched, keepFetched } from '../core/fetched';
import { joinPipeline } from '../core/pipeline';
import { readBody, resumeBody } from '../core/read-body';
import { createCacheCheck, isCheckEnv, type Rerun } from './cache-check';
import { encodeKey } from '../core/encode';

/** Configuration and type contract for `CacheLike`. */
export interface CacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  /** `reader.signal` aborts when the client leaves, so a store can stop reading an endless body. The Web Cache API ignores it. */
  put(request: Request | string, response: Response, reader?: { signal?: AbortSignal }): Promise<void>;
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
  /**
   * Request headers that do not change the response and do not identify the caller. A request with a header that
   * `cache()` does not know is not cached, because the header may be a login that a proxy added.
   */
  ignoreHeaders?: string[];
  /**
   * Names of values that middleware puts on `ctx` or in `ctx.store` and that are the same for every caller, such as
   * `['db']`. A response is not cached when its handler reads any other such value, because it may belong to one caller.
   */
  ignoreValues?: string[];
  /** Custom cache key generator (defaults to `ctx.req.url`). The key must tell callers apart if the response does. */
  keyGenerator?: (ctx: Context) => string;
  /** Await `cache.put()` before returning the response (default: `false`; uses `executionCtx.waitUntil` when available). */
  wait?: boolean;
  /** HTTP status codes eligible for caching (default: `[200]`). */
  cacheableStatuses?: number[];
}

/** The same lifetime for the client alone. */
const toPrivate = (cacheControl: string): string =>
  ['private', ...cacheControl.split(',').map((d) => d.trim()).filter((d) => d && !/^(?:public|private|s-maxage=.*)$/i.test(d))].join(', ');

/** The Web Cache API needs a URL, but any string can be a key. */
const toCacheUrl = (key: string): string => (/^https?:\/\/[^/]/i.test(key) ? key.replace(/\p{Surrogate}/gu, encodeKey) : `http://cache.local/${encodeKey(key)}`);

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

/** Read at most this much of a reply ahead of sending it. */
const MAX_AHEAD = 10 * 1024 * 1024;
/** A reply that ends shortly after its client left is still stored. */
const ABORT_GRACE_MS = 5000;
/** What a store needs to know when middleware before `cache()` set it. Its other headers are set again for each request. */
const KEPT_HEADERS = new Set(['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control', 'expires', 'vary', 'content-type', 'content-encoding']);

/** The body, and an error at its end when `isUnsafe()` says so then: a store must not keep a reply that it got in part. */
const guardBody = (body: ReadableStream<Uint8Array>, isUnsafe: () => boolean): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (!done) controller.enqueue(value);
      else if (isUnsafe()) controller.error(new Error('The response depends on more than its cache key'));
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason)
  });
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
  const ignored = new Set(options.ignoreHeaders?.map((h) => h.toLowerCase()));
  const ignoredValues = new Set(options.ignoreValues);
  let warned = false;
  const warnOnce = (what: string) => {
    if (warned) return;
    warned = true;
    console.warn(`[BareJS] cache() did not cache a response, because ${what}`);
  };
  const ADVICE = 'Add it to `vary` if the response depends on it, or to `ignoreHeaders` if it does not.';
  /** Headers that the response may depend on and that are not in its key. */
  const unkeyedReads = (log: ReadLog, effectiveVary: string[]): string[] => {
    const free = (h: string) => isNeutralHeader(h) || varyHeaders.includes(h) || effectiveVary.includes(h) || ignored.has(h) || log.keyed.has(h);
    return [
      // With a key of the app's own, a request with a login can be cached
      ...[...log.names].filter((h) => !free(h) && (keyGenerator || (isHarmlessHeader(h) && !ADDRESS_HEADERS.has(h)))),
      // A check of a login there is fine: what it found is on `ctx`, which is watched too
      ...[...log.before].filter((h) => !free(h) && isHarmlessHeader(h) && (keyGenerator || !ADDRESS_HEADERS.has(h)))
    ];
  };

  const check = isCheckEnv() ? createCacheCheck() : undefined;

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

  const wrapCache = (ctx: Context, next: () => any, rerun?: Rerun): any => {
    const method = ctx.req.method;
    if (method !== 'GET' && method !== 'HEAD') {
      return next();
    }

    return (async () => {
      // The router starts the watching ahead of a `cache()` that it knows
      const isLate = ctx._inPipeline && (ctx as any)._readLog === undefined;
      const log = trackReads(ctx);
      if (isLate) log.late = true;
      // Inside another `cache()`, which does not know this key. It leaves the storing to this one.
      const inner = log.phase === 'after';
      if (inner) {
        log.nested = true;
        log.keyed = new Set();
      }
      log.phase = 'off';
      const rewrites = findRewrites(ctx, log, !keyGenerator);
      let values = findValues(ctx, ignoredValues);
      const address: string[] = [];
      let hasCredentials = false;
      if (!keyGenerator) {
        hasCredentials = Boolean((ctx as any).user) || ctx.req.headers.has('authorization') || ctx.req.headers.has('cookie');
        if (!hasCredentials) {
          ctx.req.headers.forEach((_value, name) => {
            // A header in `vary` is part of the cache key
            if (ADDRESS_HEADERS.has(name) && !varyHeaders.includes(name)) address.push(name);
            if (hasCredentials || isHarmlessHeader(name) || varyHeaders.includes(name) || ignored.has(name)) return;
            hasCredentials = true;
            warnOnce(`the header ${JSON.stringify(name.slice(0, 80))} may identify the caller. ${ADVICE}`);
          });
        }
      }
      const webCache = (hasCredentials || varyStar || ctx.req.url.includes('__bare_vary=')) ? null : await getWebCache();
      let cacheReq: Request | null = null;
      let effectiveVary: string[] = varyHeaders;

      if (webCache) {
        let cacheKey = ctx.req.url;
        if (keyGenerator) {
          trackValues(ctx, log, ignoredValues, true);
          log.phase = 'key';
          try { cacheKey = toCacheUrl(keyGenerator(ctx)); } finally { log.phase = 'off'; }
          // The user comes from this header
          if (log.keyed.has('authorization')) log.keyed.add('ctx.user');
          values = values.filter((v) => !log.keyed.has(v));
        }
        // A request with a value must not get what was cached for one without it
        const ctxVary = ctx._headers?.vary;
        const hasCtxOriginVary = Boolean(
          ctxVary &&
          !varyHeaders.includes('origin') &&
          ctxVary.toLowerCase().split(',').some((v) => v.trim() === 'origin')
        );
        effectiveVary = hasCtxOriginVary ? [...varyHeaders, 'origin'].sort() : varyHeaders;
        if (address.length > 0) effectiveVary = [...effectiveVary, ...address].sort();
        let reqHeaders: Headers | undefined;
        if (effectiveVary.length > 0 || values.length > 0 || rewrites) {
          reqHeaders = new Headers();
          const parts: string[] = [];
          for (let i = 0; i < effectiveVary.length; i++) {
            const hk = effectiveVary[i]!;
            const hv = (ctx.req.headers.get(hk) ?? '').trim();
            if (hv) reqHeaders.set(hk, hv);
            parts.push(`${encodeKey(hk)}=${encodeKey(hv)}`);
          }
          if (values.length > 0) parts.push(`@ctx=${encodeKey(values.join())}`);
          if (rewrites) parts.push(`@changed=${encodeKey(rewrites)}`);
          const sep = cacheKey.includes('?') ? '&' : '?';
          cacheKey = `${cacheKey}${sep}__bare_vary=${encodeKey(parts.join('&'))}`;
        }
        cacheReq = new Request(cacheKey, reqHeaders ? { method: 'GET', headers: reqHeaders } : { method: 'GET' });
        // A store that is down counts as a miss
        let hit: Response | undefined;
        try { hit = await webCache.match(cacheReq); } catch { /* miss */ }
        if (hit) {
          if (method === 'HEAD') {
            return new Response(null, { status: hit.status, headers: hit.headers });
          }
          if (check && rerun) check(ctx, hit, rerun);
          return hit;
        }
      }

      if (!keyGenerator || !webCache) trackValues(ctx, log, ignoredValues, keyGenerator !== undefined);
      watchCopies(ctx.req, log);
      const earlier = webCache && ctx._headers ? { ...ctx._headers } : undefined;
      log.nested = false;
      log.phase = 'after';
      let res: any;
      let copy: Response | undefined;
      let ahead: Awaited<ReturnType<typeof readBody>> | undefined;
      let nested = false;
      const isUnsafe = () => {
        if (log.handed) log.all = true;
        return (log.all && !log.keyed.has('all')) || (log.ip && !log.keyed.has('ip')) ||
          [...log.values].some((v) => !log.keyed.has(v)) || unkeyedReads(log, effectiveVary).length > 0;
      };
      try {
        res = await next();
        // Before the copy: a store of the app keeps the headers as they are
        const fixed = finishFetched(res);
        if (fixed !== res) res = await fixed;
        nested = log.nested || log.late === true;
        // A generator, or a stream made by the handler, may read from the request after the handler has returned
        if (cacheReq && method === 'GET' && !nested && res instanceof Response && allowedStatuses.has(res.status) && !isUnsafe() &&
          !(res.headers.get('content-type') || '').toLowerCase().includes('text/event-stream')) {
          try {
            copy = res.clone() as Response;
            if (copy.body) ahead = await readBody(copy.body as any, MAX_AHEAD, { waitMs: 0 });
          } catch {
            // A body that fails, or that was read already, is not stored
            copy = undefined;
          }
        }
      } finally {
        if (log.handed) log.all = true;
        log.nested = inner;
        // The rest of a stream is still to come. Then a read by middleware ahead of `cache()` counts too.
        if (!ahead || !('reader' in ahead)) log.phase = 'off';
      }
      const dropCopy = () => {
        log.phase = 'off';
        if (ahead && 'reader' in ahead) ahead.reader.cancel().catch(() => {});
      };
      if (!(res instanceof Response)) return res;
      const unkeyed = nested ? [] : unkeyedReads(log, effectiveVary);
      const value = [...log.values].find((v) => !log.keyed.has(v));
      const ip = log.ip && !log.keyed.has('ip');
      const unsafe = isUnsafe();
      // Only this cache knows the key, so no other cache may give the response to someone else
      const perClient = nested || log.all || log.ip || log.values.size > 0 || [...log.names].some((h) =>
        !isHarmlessHeader(h) && !isNeutralHeader(h) && !varyHeaders.includes(h) && !ignored.has(h) && ctx.req.headers.has(h)) ||
        // The rest of a generator has not run yet
        ((res as any)[Symbol.for('barejs.generator')] === true && !(ahead && 'bytes' in ahead));
      let madePrivate = false;

      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/event-stream')) return res;
      if (!allowedStatuses.has(res.status)) return res;

      let out = res;
      if (cacheControl || vary || unkeyed.length > 0) {
        const apply = (headers: Headers) => {
          if (cacheControl && !headers.has('cache-control')) {
            madePrivate = perClient && !/\bprivate\b/i.test(cacheControl);
            headers.set('cache-control', perClient ? toPrivate(cacheControl) : cacheControl);
          }
          if (vary) mergeVary(headers, vary);
          // Caches between here and the client need to know it too
          if (unkeyed.length > 0) mergeVary(headers, unkeyed);
        };
        try {
          apply(res.headers);
        } catch {
          // Immutable headers, as on a response from fetch()
          const headers = new Headers(res.headers);
          apply(headers);
          out = keepFetched(res, new Response(res.body, { status: res.status, statusText: res.statusText, headers }));
        }
      }

      if (nested) {
        // Stored by the other one
      } else if (webCache && unsafe) {
        dropCopy();
        warnOnce(
          unkeyed.length > 0
            ? `its handler, or middleware before it, reads the header ${JSON.stringify(unkeyed[0])}, which is not in the key. ${ADVICE}`
            : value !== undefined
            ? `its handler reads \`${value}\`, which is not in the key. Add it to \`keyGenerator\`, or its name to \`ignoreValues\` if it is the same for every caller.`
            : `its handler reads ${ip ? '`ctx.ip`' : 'all request headers'}, which ${ip ? 'is' : 'are'} not in the key.`
        );
      } else if (webCache && cacheReq && method === 'GET' && (keyGenerator || !(ctx as any).user)) {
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
          (cc.includes('private') && !madePrivate);
        if (uncacheable || !copy || (ahead && 'gone' in ahead)) {
          dropCopy();
        } else {
          let headers = new Headers(out.headers);
          // Set for this caller by middleware ahead of `cache()`, which also sets them on a reply from the cache
          for (const name in earlier) {
            if (!KEPT_HEADERS.has(name) && headers.get(name) === earlier[name]) headers.delete(name);
          }
          const { signal } = ctx.req;
          const isLate = () => {
            const late = isUnsafe();
            log.phase = 'off';
            return late;
          };
          const put = async () => {
            // Text is there at once. What has to be waited for is a stream, and that has no type of its own.
            const isStream = ahead !== undefined && 'pending' in ahead && ahead.pending !== undefined;
            let body: Uint8Array | ReadableStream<Uint8Array> | null = null;
            if (ahead && 'bytes' in ahead) body = ahead.bytes;
            else if (ahead) {
              // The store gets nothing before it is known that the reply can be shared. One that keeps the response and
              // reads it later could not take it back.
              const read = await readBody(resumeBody(ahead as any), MAX_AHEAD, { signal, graceMs: ABORT_GRACE_MS });
              if ('gone' in read) return void (log.phase = 'off');
              if ('bytes' in read) {
                if (isLate()) return;
                body = read.bytes;
              } else {
                if (!isStream) headers = withTextType(headers, read.chunks[0]);
                body = guardBody(resumeBody(read), isLate);
              }
            }
            if (body instanceof Uint8Array && !isStream) keepTextType(headers, body);
            const stored = keepFetched(out, new Response(body as any, { status: out.status, statusText: out.statusText, headers }));
            await webCache.put(cacheReq, stored, { signal });
          };
          const putPromise = put().catch(() => { if (ahead && 'reader' in ahead) log.phase = 'off'; });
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

  const mw = joinPipeline((ctx: Context, next?: Next, rerun?: Rerun) => {
    return wrapCache(ctx, () => (next ? next() : undefined), rerun);
  });
  (mw as any).__wrapHandler = wrapCache;
  // Lets the router watch the middleware that runs before this one
  (mw as any).__trackReads = trackReads;
  return mw;
};
