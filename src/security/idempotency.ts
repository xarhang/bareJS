import { createHash } from 'node:crypto';
import type { Context, Middleware } from '../core/context';
import type { CachedIdempotentEntry, IdempotencyStore } from './store';
import { type IdempotencyTags, hasComparableBody, idempotencyMismatch, pickScopeCookies } from './idempotency-guard';

/** Configuration and type contract for `IdempotencyOptions`. */
export interface IdempotencyOptions {
  /** Header name (default: 'idempotency-key') */
  headerName?: string;
  /** Cache TTL in milliseconds (default: 300_000 = 5 minutes) */
  ttlMs?: number;
  /** Maximum cached keys before LRU eviction (default: 10_000) */
  maxKeys?: number;
  /** Optional external store (e.g. redisStore(client)). Uses in-memory Map fast path when omitted. */
  store?: IdempotencyStore;
  /**
   * Scope string mixed into the cache key so one caller can never replay another caller's response.
   * Default: SHA-256 of the Authorization header and `scopeCookies`. Without `scopeCookies`, a key reused with
   * different cookies is answered with `409` (never replayed, never executed again).
   */
  keyScope?: (ctx: Context) => string | undefined;
  /**
   * Names of the cookies that identify the caller (e.g. `['session']`). Only these are mixed into the default scope,
   * so other cookies may change between retries. Ignored when `keyScope` is set.
   */
  scopeCookies?: string[];
}

const REPLAY_HEADERS = ['location', 'content-location', 'etag'];
const isNullBodyStatus = (status: number) => status === 204 || status === 205 || status === 304;
const _idemEncoder = new TextEncoder();

const pickReplayHeaders = (res: Response): Record<string, string> | undefined => {
  let out: Record<string, string> | undefined;
  for (const h of REPLAY_HEADERS) {
    const v = res.headers.get(h);
    if (v !== null) (out ??= {})[h] = v;
  }
  return out;
};

const pickReplayHeadersFromCtx = (ctx: Context): Record<string, string> | undefined => {
  const hdrs = ctx._headers;
  if (!hdrs) return undefined;
  let out: Record<string, string> | undefined;
  for (const h of REPLAY_HEADERS) {
    const v = hdrs[h];
    if (v !== undefined) (out ??= {})[h] = v;
  }
  return out;
};

const defaultKeyScope = (scopeCookies: string[] | undefined) => (ctx: Context): string => {
  const a = ctx.req.headers.get('authorization') || '';
  const c = scopeCookies ? pickScopeCookies(ctx.req.headers.get('cookie') || '', scopeCookies) : '';
  if (!a && !c) return '';
  return createHash('sha256').update(a).update('\0').update(c).digest('hex');
};

const hashCookies = (ctx: Context): string => {
  const c = ctx.req.headers.get('cookie');
  return c ? createHash('sha256').update(c).digest('hex') : '';
};

/** Hashes the request body through a clone, so the handler can still read it. */
const hashBody = (ctx: Context): string | undefined | Promise<string | undefined> => {
  const req = ctx.req;
  if (!hasComparableBody(req)) return undefined;
  if (req.bodyUsed || typeof req.clone !== 'function') {
    return ctx.body === undefined ? undefined : createHash('sha256').update(JSON.stringify(ctx.body) ?? '').digest('hex');
  }
  if (!req.body) return createHash('sha256').digest('hex');
  return (async () => {
    try {
      const reader = req.clone().body!.getReader();
      const hash = createHash('sha256');
      while (true) {
        const { done, value } = await reader.read();
        if (done) return hash.digest('hex');
        hash.update(value);
      }
    } catch {
      return undefined; // unreadable body: the handler reports the real error
    }
  })();
};

const timedOut = (): Response =>
  Response.json({ status: 'error', code: 'REQUEST_TIMEOUT', message: 'Request Timeout' }, { status: 408 });

const buildReplayResponse = (existing: CachedIdempotentEntry, tags: IdempotencyTags): Response => {
  const mismatch = idempotencyMismatch(existing, tags);
  if (mismatch) return mismatch;
  if (isNullBodyStatus(existing.status)) {
    return new Response(null, {
      status: existing.status,
      headers: {
        ...(existing.headers || {}),
        'X-Idempotent-Replayed': 'true'
      }
    });
  }
  if (existing.rawBody !== undefined) {
    return new Response(existing.rawBody, {
      status: existing.status,
      headers: {
        ...(existing.headers || {}),
        'content-type': existing.contentType || 'application/json',
        'X-Idempotent-Replayed': 'true'
      }
    });
  }
  return Response.json(existing.body ?? null, {
    status: existing.status,
    headers: {
      ...(existing.headers || {}),
      'X-Idempotent-Replayed': 'true'
    }
  });
};

const normalizeIdemPath = (rawUrl: string): string => {
  const s = rawUrl.indexOf('/', 8);
  if (s === -1) return '/';
  let end = rawUrl.length;
  const q = rawUrl.indexOf('?', s);
  const h = rawUrl.indexOf('#', s);
  if (q !== -1 && q < end) end = q;
  if (h !== -1 && h < end) end = h;
  let path = rawUrl.slice(s, end).replace(/\/+/g, '/');
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path || '/';
};

const mergeReplayHeaders = (ctx: Context, res: Response): Record<string, string> | undefined => {
  const c = pickReplayHeadersFromCtx(ctx);
  const r = pickReplayHeaders(res);
  if (!c) return r;
  if (!r) return c;
  return { ...c, ...r };
};

const extractIdemKey = (ctx: Context, headerName: string, keyScope: (ctx: Context) => string | undefined): string | undefined => {
  const rawKey = ctx.req.headers.get(headerName)?.trim();
  if (!rawKey) return undefined;
  const path = normalizeIdemPath(ctx.req.url);
  const scope = keyScope(ctx) || '';
  return `${encodeURIComponent(ctx.req.method)}:${encodeURIComponent(path).replace(/%2F/g, '/')}:${encodeURIComponent(scope)}:${encodeURIComponent(rawKey)}`;
};

/**
 * Payment & Order Double-Charge Protection Middleware (Idempotency-Key).
 * Prevents duplicate state-changing executions and concurrent race conditions.
 */
export const idempotency = (options: IdempotencyOptions = {}): Middleware => {
  const headerName = (options.headerName || 'idempotency-key').toLowerCase();
  const ttlMs = options.ttlMs ?? 300_000;
  const keyScope = options.keyScope ?? defaultKeyScope(options.scopeCookies);
  const checkCookies = !options.keyScope && !options.scopeCookies;
  const maxKeys = options.maxKeys ?? 10_000;
  const externalStore = options.store;

  if (externalStore) {
    const hasAcquireToken = typeof externalStore.acquireToken === 'function';
    const storeLockShim = { delete: (k: string) => { void externalStore.release(k); } };
    const mw: Middleware = async (ctx: Context) => {
      const key = extractIdemKey(ctx, headerName, keyScope);
      if (!key) {
        (ctx as any)._idempotencyKey = undefined;
        return undefined;
      }

      const tags: IdempotencyTags = { cookieTag: checkCookies ? hashCookies(ctx) : '', bodyHash: await hashBody(ctx) };
      if ((ctx as any)._detached) {
        (ctx as any)._idempotencyKey = undefined;
        return timedOut();
      }

      const existing = await externalStore.get(key);
      if (existing && Date.now() < existing.expiresAt) {
        (ctx as any)._idempotencyKey = undefined;
        return buildReplayResponse(existing, tags);
      }

      let acquired = false;
      let lockToken: string | undefined;
      if (hasAcquireToken) {
        const tok = await externalStore.acquireToken!(key, ttlMs);
        if (tok) {
          acquired = true;
          lockToken = tok;
        }
      } else {
        acquired = await externalStore.acquire(key, ttlMs);
      }

      if (!acquired) {
        (ctx as any)._idempotencyKey = undefined;
        return Response.json(
          { status: 'error', code: 'IDEMPOTENT_IN_FLIGHT', message: 'Duplicate request is currently in flight' },
          { status: 409 }
        );
      }

      if ((ctx as any)._detached) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        return undefined;
      }

      let recheck: CachedIdempotentEntry | undefined;
      try {
        recheck = await externalStore.get(key);
      } catch (err) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        throw err;
      }

      if ((ctx as any)._detached) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        return undefined;
      }

      if (recheck && Date.now() < recheck.expiresAt) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        return buildReplayResponse(recheck, tags);
      }

      (ctx as any)._idempotencyKey = key;
      (ctx as any)._idemTags = tags;
      (ctx as any)._idemExtToken = lockToken;
      (ctx as any)._idemReleasePromise = undefined;
      (ctx as any)._idemInFlight = hasAcquireToken
        ? {
            delete: (k: string) => {
              const tok = (ctx as any)._idemExtToken;
              (ctx as any)._idemExtToken = undefined;
              void externalStore.release(k, tok);
            }
          }
        : storeLockShim;
      if (typeof ctx.defer === 'function') {
        ctx.defer(() => {
          const k = (ctx as any)._idempotencyKey;
          if (k === key) {
            const tok = (ctx as any)._idemExtToken;
            (ctx as any)._idempotencyKey = undefined;
            (ctx as any)._idemExtToken = undefined;
            (ctx as any)._idemInFlight = undefined;
            (ctx as any)._idemReleasePromise = undefined;
            return externalStore.release(k, tok);
          }
          const pendingRel = (ctx as any)._idemReleasePromise;
          if (pendingRel) {
            (ctx as any)._idemReleasePromise = undefined;
            return pendingRel;
          }
        });
      }
      return undefined;
    };

    (mw as any).__idempotencyCommit = (ctx: Context, resVal: any, status: number) => {
      const key = (ctx as any)._idempotencyKey;
      if (!key) return;
      const tags: IdempotencyTags = (ctx as any)._idemTags;
      const isResp = resVal instanceof Response;
      const isGenerator = resVal !== null && typeof resVal === 'object' && typeof resVal.next === 'function';
      const isStream = isGenerator || (isResp && ((resVal.headers.get('content-type') || '').includes('text/event-stream') || (resVal as any)[Symbol.for('barejs.streaming')] === true));
      const nullBody = isNullBodyStatus(status);
      let clonedRes: any = null;
      if (!isStream && !nullBody && status >= 200 && status < 300 && isResp) {
        try { clonedRes = resVal.clone(); } catch { clonedRes = null; }
      }
      const ct = clonedRes ? (clonedRes.headers.get('content-type') || 'application/json') : undefined;
      const respHdrs = isResp && nullBody ? mergeReplayHeaders(ctx, resVal) : undefined;
      const ctxHdrs = !isResp ? pickReplayHeadersFromCtx(ctx) : undefined;
      const ctxCt = !isResp ? ctx._headers?.['content-type'] : undefined;
      return (async () => {
        try {
          if (!(ctx as any)._detached && !isStream && status >= 200 && status < 300) {
            if (isResp) {
              if (nullBody) {
                await externalStore.set(key, { ...tags, status, body: null, headers: respHdrs, expiresAt: Date.now() + ttlMs }, ttlMs);
              } else if (clonedRes) {
                const buf = await clonedRes.arrayBuffer();
                if (!(ctx as any)._detached) {
                  await externalStore.set(key, { ...tags, status, rawBody: buf, contentType: ct, headers: mergeReplayHeaders(ctx, clonedRes), expiresAt: Date.now() + ttlMs }, ttlMs);
                }
              }
            } else if (nullBody) {
              await externalStore.set(key, { ...tags, status, body: null, headers: ctxHdrs, expiresAt: Date.now() + ttlMs }, ttlMs);
            } else if (typeof resVal === 'string') {
              const rawBuf = _idemEncoder.encode(resVal).buffer;
              await externalStore.set(key, { ...tags, status, rawBody: rawBuf, contentType: ctxCt || 'text/plain; charset=utf-8', headers: ctxHdrs, expiresAt: Date.now() + ttlMs }, ttlMs);
            } else {
              await externalStore.set(key, { ...tags, status, body: resVal ?? null, headers: ctxHdrs, expiresAt: Date.now() + ttlMs }, ttlMs);
            }
          }
        } catch {
          // Best-effort cache write
        } finally {
          const extToken = (ctx as any)._idemExtToken;
          const alreadyReleased = Boolean((ctx as any)._detached) || !(ctx as any)._idempotencyKey;
          (ctx as any)._idempotencyKey = undefined;
          (ctx as any)._idemExtToken = undefined;
          (ctx as any)._idemInFlight = undefined;
          (ctx as any)._idemReleasePromise = undefined;
          if (!alreadyReleased) {
            await externalStore.release(key, extToken);
          }
        }
      })();
    };

    (mw as any).__idempotencyRelease = (ctx: Context) => {
      const key = (ctx as any)._idempotencyKey;
      if (key) {
        const extToken = (ctx as any)._idemExtToken;
        (ctx as any)._idempotencyKey = undefined;
        (ctx as any)._idemExtToken = undefined;
        (ctx as any)._idemInFlight = undefined;
        const rel = externalStore.release(key, extToken);
        if (rel && typeof (rel as any).then === 'function') {
          (ctx as any)._idemReleasePromise = rel;
          (rel as Promise<void>).catch(() => {});
        }
      }
    };

    return mw;
  }

  const cache = new Map<string, CachedIdempotentEntry>();
  const inFlight = new Map<string, { token: string; expiresAt: number }>();

  const evictIfNeeded = () => {
    if (cache.size >= maxKeys) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  const mw: Middleware = (ctx: Context) => {
    const key = extractIdemKey(ctx, headerName, keyScope);
    (ctx as any)._idempotencyKey = undefined;
    if (!key) return undefined;
    const cookieTag = checkCookies ? hashCookies(ctx) : '';
    const bodyHash = hashBody(ctx);
    if (bodyHash !== undefined && typeof bodyHash !== 'string') {
      return bodyHash.then((h) => ((ctx as any)._detached ? timedOut() : begin(ctx, key, { cookieTag, bodyHash: h })));
    }
    return begin(ctx, key, { cookieTag, bodyHash });
  };

  // Synchronous from lookup to lock, so concurrent duplicates cannot both pass.
  const begin = (ctx: Context, key: string, tags: IdempotencyTags): Response | undefined => {
    const now = Date.now();
    const existing = cache.get(key);
    if (existing) {
      if (now < existing.expiresAt) {
        cache.delete(key);
        cache.set(key, existing);
        (ctx as any)._idempotencyKey = undefined;
        return buildReplayResponse(existing, tags);
      }
      cache.delete(key);
    }

    const lockEntry = inFlight.get(key);
    if (lockEntry !== undefined) {
      if (now < lockEntry.expiresAt) {
        (ctx as any)._idempotencyKey = undefined;
        return Response.json(
          { status: 'error', code: 'IDEMPOTENT_IN_FLIGHT', message: 'Duplicate request is currently in flight' },
          { status: 409 }
        );
      }
      inFlight.delete(key);
    }

    const token = crypto.randomUUID();
    inFlight.set(key, { token, expiresAt: now + ttlMs });
    (ctx as any)._idempotencyKey = key;
    (ctx as any)._idemToken = token;
    (ctx as any)._idemTags = tags;
    (ctx as any)._idemInFlight = {
      delete: (k: string) => {
        const cur = inFlight.get(k);
        if (cur && cur.token === token) inFlight.delete(k);
      }
    };
    if (typeof ctx.defer === 'function') {
      ctx.defer(() => {
        if ((ctx as any)._idempotencyKey === key && (ctx as any)._idemToken === token) {
          releaseOwned(ctx, key);
        }
      });
    }
    return undefined;
  };

  const releaseOwned = (ctx: Context, key: string) => {
    const token = (ctx as any)._idemToken;
    (ctx as any)._idempotencyKey = undefined;
    (ctx as any)._idemToken = undefined;
    (ctx as any)._idemInFlight = undefined;
    const cur = inFlight.get(key);
    if (cur && (!token || cur.token === token)) {
      inFlight.delete(key);
    }
  };

  (mw as any).__idempotencyCommit = (ctx: Context, resVal: any, status: number) => {
    const key = (ctx as any)._idempotencyKey;
    if (!key) return;
    const tags: IdempotencyTags = (ctx as any)._idemTags;
    const isResp = resVal instanceof Response;
    const isGenerator = resVal !== null && typeof resVal === 'object' && typeof resVal.next === 'function';
    const isStream = isGenerator || (isResp && ((resVal.headers.get('content-type') || '').includes('text/event-stream') || (resVal as any)[Symbol.for('barejs.streaming')] === true));
    const nullBody = isNullBodyStatus(status);
    if (!(ctx as any)._detached && !isStream && status >= 200 && status < 300) {
      if (isResp) {
        if (nullBody) {
          evictIfNeeded();
          cache.set(key, {
            ...tags,
            status,
            body: null,
            headers: mergeReplayHeaders(ctx, resVal),
            expiresAt: Date.now() + ttlMs
          });
          releaseOwned(ctx, key);
          return;
        }
        let cloned: any = null;
        if (!resVal.bodyUsed) {
          try { cloned = resVal.clone(); } catch { cloned = null; }
        }
        if (cloned) {
          const ct = cloned.headers.get('content-type') || 'application/json';
          const hdrs = mergeReplayHeaders(ctx, cloned);
          return cloned.arrayBuffer().then((buf: ArrayBuffer) => {
            if ((ctx as any)._detached) return;
            evictIfNeeded();
            cache.set(key, {
              ...tags,
              status,
              rawBody: buf,
              contentType: ct,
              headers: hdrs,
              expiresAt: Date.now() + ttlMs
            });
          }).catch(() => {}).finally(() => {
            releaseOwned(ctx, key);
          });
        }
        releaseOwned(ctx, key);
        return;
      }
      const ctxHdrs = pickReplayHeadersFromCtx(ctx);
      evictIfNeeded();
      if (nullBody) {
        cache.set(key, { ...tags, status, body: null, headers: ctxHdrs, expiresAt: Date.now() + ttlMs });
      } else if (typeof resVal === 'string') {
        cache.set(key, {
          ...tags,
          status,
          rawBody: _idemEncoder.encode(resVal).buffer,
          contentType: ctx._headers?.['content-type'] || 'text/plain; charset=utf-8',
          headers: ctxHdrs,
          expiresAt: Date.now() + ttlMs
        });
      } else {
        cache.set(key, {
          ...tags,
          status,
          body: resVal ?? null,
          headers: ctxHdrs,
          expiresAt: Date.now() + ttlMs
        });
      }
    }
    releaseOwned(ctx, key);
  };

  (mw as any).__idempotencyRelease = (ctx: Context) => {
    const key = (ctx as any)._idempotencyKey;
    if (key) {
      releaseOwned(ctx, key);
    }
  };

  return mw;
};

/**
 * Singleflight Helper for Thundering-Herd / Cache-Stampede Protection.
 * Coalesces N concurrent identical async calls into 1 underlying execution.
 */
export interface Singleflight {
  <T>(key: string, fn: () => Promise<T>): Promise<{ data: T; shared: boolean }>;
  do<T>(key: string, fn: () => Promise<T>): Promise<T>;
  size(): number;
}

/** BareJS exported `createSingleflight`. */
export const createSingleflight = (): Singleflight => {
  const inFlight = new Map<string, Promise<any>>();

  const run = async <T>(key: string, fn: () => Promise<T>): Promise<{ data: T; shared: boolean }> => {
    const existing = inFlight.get(key);
    if (existing) {
      const data = await existing;
      return { data, shared: true };
    }
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, promise);
    const data = await promise;
    return { data, shared: false };
  };

  return Object.assign(run, {
    do<T>(key: string, fn: () => Promise<T>): Promise<T> {
      return run(key, fn).then((r) => r.data);
    },
    size(): number {
      return inFlight.size;
    }
  });
};
