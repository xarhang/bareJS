import { checkLimits } from '../core/check-limit';
import { createHash } from 'node:crypto';
import type { Context, Middleware, Next } from '../core/context';
import { isPipelineNext } from '../core/pipeline';
import { isRawBody, rawBodyResponse } from '../core/raw-body';
import type { CachedIdempotentEntry, IdempotencyStore } from './store';
import { clusterLink, sharedId, type ClusterLink } from '../core/cluster-link';
import { clusterIdempotencyStore, isOneStep } from './idempotency-store';
import {
  type IdempotencyLimits, type IdempotencyTags, IdempotencyMemory, REPLAY_HEADERS, callersOf, callerTag, fitReplayHeaders, hasComparableBody, idempotencyLimits, idempotencyMismatch,
  discardLate, isSafeMethod, ownBuffer, pickScopeCookies, rawQuery, readForReplay, takeChunkedBody, resultNotKept, tooManyKeys
} from './idempotency-guard';
import { encodeKey } from '../core/encode';

/** Configuration and type contract for `IdempotencyOptions`. */
export interface IdempotencyOptions {
  /** Header name (default: 'idempotency-key') */
  headerName?: string;
  /** Cache TTL in milliseconds (default: 300_000 = 5 minutes) */
  ttlMs?: number;
  /** Replies kept for a replay (default: 10_000). A retry after an older one gets `409` instead of running again. */
  maxKeys?: number;
  /**
   * Keys known until they expire, without `store` (default: 1_000_000, about 300 bytes each). When they are full, new keys
   * get `503`, because forgetting an old one could run its request twice. One caller, and one address, can use half of them.
   */
  maxKnownKeys?: number;
  /**
   * Memory for stored responses in bytes, without `store` (default: 64MB). When it is full, the oldest responses are
   * dropped, and a retry of those requests gets `409` instead of running again.
   */
  maxBytes?: number;
  /** Largest response in bytes that is stored (default: 10MB). A retry after a larger one gets `409`. */
  maxSize?: number;
  /** Optional external store (e.g. redisStore(client)). Without it, results are kept in memory and shared by all workers of `listenCluster()`. */
  store?: IdempotencyStore;
  /** Instances with the same name share their results between the workers of `listenCluster()`. Only needed for one that is created after the start. */
  name?: string;
  /**
   * Scope string mixed into the cache key so one caller can never replay another caller's response.
   * Default: SHA-256 of the Authorization and X-API-Key headers and `scopeCookies`. Without `scopeCookies`, a key reused with
   * different cookies or other headers that may identify the caller is answered with `409` (never replayed, never executed again).
   */
  keyScope?: (ctx: Context) => string | undefined;
  /**
   * Names of the cookies that identify the caller (e.g. `['session']`). Only these are mixed into the default scope,
   * so other cookies may change between retries. Ignored when `keyScope` is set.
   */
  scopeCookies?: string[];
  /**
   * Request headers of the client's own that may change between retries and do not identify the caller, such as
   * `['x-attempt']`. Any other header that is not a common one may be a login, so a retry must send the same value.
   */
  ignoreHeaders?: string[];
}

const isNullBodyStatus = (status: number) => status === 204 || status === 205 || status === 304;
const _idemEncoder = new TextEncoder();
const MAX_KEY_LENGTH = 512;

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
  const k = ctx.req.headers.get('x-api-key') || '';
  if (!a && !c && !k) return '';
  return createHash('sha256').update(k ? `${a}\0${c}\0${k}` : `${a}\0${c}`).digest('hex');
};

const hashCaller = (ctx: Context, headerName: string, ignored: ReadonlySet<string>): string => {
  const c = callerTag(ctx.req, headerName, ignored);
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
      const bytes = await takeChunkedBody(ctx);
      if (bytes) return createHash('sha256').update(bytes).digest('hex');
      const reader = req.clone().body!.getReader();
      const hash = createHash('sha256');
      while (true) {
        const { done, value } = await reader.read();
        if (done) return hash.digest('hex');
        hash.update(value);
      }
    } catch (err: any) {
      if (err?.status === 413) throw err;
      return undefined; // unreadable body: the handler reports the real error
    }
  })();
};

/** Mixes the query string into the body hash, because the query is an input too but not part of the key. */
const tagQuery = (bodyHash: string | undefined, url: string): string => {
  const q = rawQuery(url);
  // A multipart body cannot be compared, but its query can
  if (bodyHash === undefined) return `query:${q && createHash('sha256').update(q).digest('hex')}`;
  return q ? createHash('sha256').update(`${bodyHash}\0${q}`).digest('hex') : bodyHash;
};

const timedOut = (): Response =>
  Response.json({ status: 'error', code: 'REQUEST_TIMEOUT', message: 'Request Timeout' }, { status: 408 });

const buildReplayResponse = (existing: CachedIdempotentEntry, tags: IdempotencyTags): Response => {
  const mismatch = idempotencyMismatch(existing, tags);
  if (mismatch) return mismatch;
  if (existing.notKept) return resultNotKept();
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

const extractIdemKey = (ctx: Context, headerName: string, keyScope: (ctx: Context) => string | undefined): { key: string; callers: string[] } | undefined => {
  // First, because `cache()` sees each header that is read
  if (isSafeMethod(ctx.req.method)) return undefined;
  const rawKey = ctx.req.headers.get(headerName)?.trim();
  if (!rawKey) return undefined;
  const path = normalizeIdemPath(ctx.req.url);
  const scope = keyScope(ctx) || '';
  const key = `${encodeKey(ctx.req.method)}:${encodeKey(path).replace(/%2F/g, '/')}:${encodeKey(scope)}:${encodeKey(rawKey)}`;
  return { key, callers: callersOf(scope, ctx) };
};

/** Runs a `next` of the app, such as `() => pay(ctx)`, and stores what it returns. The `next` of the pipeline does nothing. */
const withNext = (mw: Middleware): Middleware => {
  let warned = false;
  const finish = (ctx: Context, out: any): any => {
    const key = (ctx as any)._idempotencyKey;
    if (!key) return out;
    if (ctx._inPipeline) {
      // The pipeline goes on, and stores the reply of the handler
      if (!(out instanceof Response)) return out;
    } else if (out === undefined) {
      if (!warned) {
        warned = true;
        console.warn(
          '[BareJS] idempotency() was called inside a handler and cannot see its reply, so a retry runs the handler again. ' +
          'Use it as middleware of the route, or pass the work as `next`: return idem(ctx, () => pay(ctx))'
        );
      }
      return out;
    }
    if (isRawBody(out)) out = rawBodyResponse(out, ctx._status || 200, ctx._headers);
    const saved = ctx._idemCommit!(ctx, out, out instanceof Response ? out.status : ctx._status || 200);
    return typeof saved?.then === 'function' ? saved.then(() => out) : out;
  };
  const goOn = (ctx: Context, next: Next, early: any): any => {
    if (early !== undefined) return early;
    const out: any = next();
    return typeof out?.then === 'function' ? out.then((v: any) => finish(ctx, v)) : finish(ctx, out);
  };
  const run = (ctx: Context, next: Next): any => {
    const early: any = mw(ctx, next);
    if (isPipelineNext(next)) return early;
    return typeof early?.then === 'function' ? early.then((v: any) => goOn(ctx, next, v)) : goOn(ctx, next, early);
  };
  return Object.assign(run, mw);
};

/** Uses `local`, and in a worker of `listenCluster()` the same middleware with the state in the main process. */
const sharedInCluster = (local: Middleware, create: (link: ClusterLink) => Middleware): Middleware => {
  let shared: any;
  const pick = (): any => {
    const link = clusterLink();
    return link ? (shared ??= create(link)) : local;
  };
  const mw: any = (ctx: Context, next: any) => pick()(ctx, next);
  mw.__idempotencyCommit = (ctx: Context, resVal: any, status: number) => pick().__idempotencyCommit(ctx, resVal, status);
  mw.__idempotencyRelease = (ctx: Context) => pick().__idempotencyRelease(ctx);
  return mw;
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
  const ignored = new Set(options.ignoreHeaders?.map((h) => h.toLowerCase()));
  const limits = idempotencyLimits(options);
  const maxSize = options.maxSize ?? 10 * 1024 * 1024;
  checkLimits('idempotency()', { ttlMs, maxSize });
  const externalStore = options.store;

  if (externalStore) {
    const hasAcquireToken = typeof externalStore.acquireToken === 'function';
    const oneStep = isOneStep(externalStore) ? externalStore : undefined;
    /** Without a token, a lock that has expired may belong to the next request by now. */
    const release = async (ctx: Context, key: string, token: string | undefined): Promise<void> => {
      if (token !== undefined || Date.now() < (ctx as any)._idemExpiresAt) await externalStore.release(key, token);
    };
    const mw: Middleware = async (ctx: Context) => {
      // Also on the app: the first one holds the key already
      if ((ctx as any)._idempotencyKey) return undefined;
      const found = extractIdemKey(ctx, headerName, keyScope);
      if (!found) {
        (ctx as any)._idempotencyKey = undefined;
        return undefined;
      }
      const { key, callers } = found;

      const tags: IdempotencyTags = { cookieTag: checkCookies ? hashCaller(ctx, headerName, ignored) : '', bodyHash: tagQuery(await hashBody(ctx), ctx.req.url) };
      if ((ctx as any)._detached) {
        (ctx as any)._idempotencyKey = undefined;
        return timedOut();
      }

      const lockedAt = Date.now();
      const begun = oneStep && (await oneStep.begin(key, ttlMs, callers));
      const existing = begun ? begun.entry : await externalStore.get(key);
      if (existing && Date.now() < existing.expiresAt) {
        (ctx as any)._idempotencyKey = undefined;
        return buildReplayResponse(existing, tags);
      }
      if (begun?.wait) {
        (ctx as any)._idempotencyKey = undefined;
        return tooManyKeys(begun.wait);
      }

      let acquired = begun?.token !== undefined;
      let lockToken = begun?.token;
      if (begun) {
        // Done above
      } else if (hasAcquireToken) {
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

      // Already answered with 408: the handler must not start
      if ((ctx as any)._detached) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        return timedOut();
      }

      let recheck: CachedIdempotentEntry | undefined;
      try {
        if (!begun) recheck = await externalStore.get(key);
      } catch (err) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        throw err;
      }

      // Already answered with 408: the handler must not start
      if ((ctx as any)._detached) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        return timedOut();
      }

      if (recheck && Date.now() < recheck.expiresAt) {
        (ctx as any)._idempotencyKey = undefined;
        await externalStore.release(key, lockToken);
        return buildReplayResponse(recheck, tags);
      }

      (ctx as any)._idempotencyKey = key;
      ctx._idemCommit = (mw as any).__idempotencyCommit;
      ctx._idemRelease = (mw as any).__idempotencyRelease;
      (ctx as any)._idemTags = tags;
      (ctx as any)._idemExtToken = lockToken;
      (ctx as any)._idemReleasePromise = undefined;
      (ctx as any)._idemExpiresAt = lockedAt + ttlMs;
      (ctx as any)._idemInFlight = hasAcquireToken
        ? {
            delete: (k: string) => {
              const tok = (ctx as any)._idemExtToken;
              (ctx as any)._idemExtToken = undefined;
              release(ctx, k, tok).catch(() => {});
            }
          }
        : { delete: (k: string) => { release(ctx, k, undefined).catch(() => {}); } };
      if (typeof ctx.defer === 'function') {
        ctx.defer(() => {
          const k = (ctx as any)._idempotencyKey;
          if (k === key) {
            const tok = (ctx as any)._idemExtToken;
            (ctx as any)._idempotencyKey = undefined;
            (ctx as any)._idemExtToken = undefined;
            (ctx as any)._idemInFlight = undefined;
            (ctx as any)._idemReleasePromise = undefined;
            return release(ctx, k, tok);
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
      // The app could change its object while the store works, so the store and the reply get a copy from now
      let copy: any;
      if (!isStream && !nullBody && !isResp && status >= 200 && status < 300 && resVal !== null && typeof resVal === 'object') {
        try { copy = JSON.parse(JSON.stringify(resVal)); } catch { /* not plain JSON */ }
      }
      // The handler has run. If its result cannot be stored, the lock stays until it expires, so a retry gets 409
      // instead of running the handler again.
      let keepLock = false;
      let isUnlocked = false;
      const save = async (entry: CachedIdempotentEntry) => {
        keepLock = true;
        await externalStore.set(key, entry, ttlMs);
        keepLock = false;
        isUnlocked = oneStep !== undefined;
      };
      return (async () => {
        try {
          // Also after `timeout()` has answered: the retry needs the result
          if (!isStream && status >= 200 && status < 300) {
            if (isResp) {
              if (nullBody) {
                await save({ ...tags, status, body: null, headers: respHdrs, expiresAt: Date.now() + ttlMs });
              } else if (clonedRes) {
                const bytes = await readForReplay(clonedRes, maxSize, ctx);
                if (!bytes) {
                  keepLock = true;
                } else {
                  const headers = fitReplayHeaders(resVal, bytes, mergeReplayHeaders(ctx, clonedRes));
                  await save({ ...tags, status, rawBody: ownBuffer(bytes), contentType: ct, headers, expiresAt: Date.now() + ttlMs });
                }
              }
            } else if (nullBody) {
              await save({ ...tags, status, body: null, headers: ctxHdrs, expiresAt: Date.now() + ttlMs });
            } else if (typeof resVal === 'string') {
              const rawBuf = _idemEncoder.encode(resVal).buffer;
              await save({ ...tags, status, rawBody: rawBuf, contentType: ctxCt || 'text/plain; charset=utf-8', headers: ctxHdrs, expiresAt: Date.now() + ttlMs });
            } else {
              await save({ ...tags, status, body: copy ?? resVal ?? null, headers: ctxHdrs, expiresAt: Date.now() + ttlMs });
            }
          }
        } catch {
          // Best-effort cache write
        } finally {
          discardLate(resVal, ctx);
          const extToken = (ctx as any)._idemExtToken;
          const alreadyReleased = !(ctx as any)._idempotencyKey;
          (ctx as any)._idempotencyKey = undefined;
          (ctx as any)._idemExtToken = undefined;
          (ctx as any)._idemInFlight = undefined;
          (ctx as any)._idemReleasePromise = undefined;
          if (!alreadyReleased && !keepLock && !isUnlocked) {
            // A store that is down must not turn the reply into an error: the lock expires on its own
            await release(ctx, key, extToken).catch(() => {});
          }
        }
        return copy;
      })();
    };

    (mw as any).__idempotencyRelease = (ctx: Context) => {
      const key = (ctx as any)._idempotencyKey;
      if (key) {
        const extToken = (ctx as any)._idemExtToken;
        (ctx as any)._idempotencyKey = undefined;
        (ctx as any)._idemExtToken = undefined;
        (ctx as any)._idemInFlight = undefined;
        const rel = release(ctx, key, extToken);
        (ctx as any)._idemReleasePromise = rel;
        rel.catch(() => {});
      }
    };

    return withNext(mw);
  }

  const cache = new IdempotencyMemory(limits);
  const inFlight = new Map<string, { token: string; expiresAt: number }>();

  const mw: Middleware = (ctx: Context) => {
    // Also on the app: the first one holds the key already
    if ((ctx as any)._idempotencyKey) return undefined;
    const found = extractIdemKey(ctx, headerName, keyScope);
    (ctx as any)._idempotencyKey = undefined;
    if (!found) return undefined;
    const { callers } = found;
    let { key } = found;
    // Clients choose the length of the key, and it stays in memory
    if (key.length > MAX_KEY_LENGTH) key = createHash('sha256').update(key).digest('hex');
    const cookieTag = checkCookies ? hashCaller(ctx, headerName, ignored) : '';
    const bodyHash = hashBody(ctx);
    if (bodyHash !== undefined && typeof bodyHash !== 'string') {
      const k = key;
      return bodyHash.then((h) => ((ctx as any)._detached ? timedOut() : begin(ctx, k, callers, { cookieTag, bodyHash: tagQuery(h, ctx.req.url) })));
    }
    return begin(ctx, key, callers, { cookieTag, bodyHash: tagQuery(bodyHash, ctx.req.url) });
  };

  // Synchronous from lookup to lock, so concurrent duplicates cannot both pass.
  const begin = (ctx: Context, key: string, callers: string[], tags: IdempotencyTags): Response | undefined => {
    const now = Date.now();
    const existing = cache.get(key);
    if (existing) {
      (ctx as any)._idempotencyKey = undefined;
      return buildReplayResponse(existing, tags);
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
    const wait = cache.waitFor(callers);
    if (wait) {
      (ctx as any)._idempotencyKey = undefined;
      return tooManyKeys(wait);
    }

    const token = crypto.randomUUID();
    inFlight.set(key, { token, expiresAt: now + ttlMs });
    (ctx as any)._idempotencyKey = key;
    ctx._idemCommit = (mw as any).__idempotencyCommit;
    ctx._idemRelease = (mw as any).__idempotencyRelease;
    (ctx as any)._idemToken = token;
    (ctx as any)._idemTags = tags;
    (ctx as any)._idemCallers = callers;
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
    const callers: string[] = (ctx as any)._idemCallers;
    const isResp = resVal instanceof Response;
    const isGenerator = resVal !== null && typeof resVal === 'object' && typeof resVal.next === 'function';
    const isStream = isGenerator || (isResp && ((resVal.headers.get('content-type') || '').includes('text/event-stream') || (resVal as any)[Symbol.for('barejs.streaming')] === true));
    const nullBody = isNullBodyStatus(status);
    // Also after `timeout()` has answered: the retry needs the result
    if (!isStream && status >= 200 && status < 300) {
      const save = (entry: Omit<CachedIdempotentEntry, 'expiresAt'>) =>
        cache.set(key, { ...tags, ...entry, status, expiresAt: Date.now() + ttlMs }, callers);
      const saveBytes = (bytes: Uint8Array | undefined, contentType: string, headers?: Record<string, string>) =>
        // The handler has run, so a result that cannot be stored must not lead to a second run
        save(bytes && bytes.byteLength <= maxSize ? { status, rawBody: ownBuffer(bytes), contentType, headers } : { status, notKept: true });
      if (isResp) {
        if (nullBody) {
          save({ status, headers: mergeReplayHeaders(ctx, resVal) });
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
          return readForReplay(cloned, maxSize, ctx).then((bytes) => {
            saveBytes(bytes, ct, bytes && fitReplayHeaders(resVal, bytes, hdrs));
          }).catch(() => {}).finally(() => {
            discardLate(resVal, ctx);
            releaseOwned(ctx, key);
          });
        }
        releaseOwned(ctx, key);
        return;
      }
      const ctxHdrs = pickReplayHeadersFromCtx(ctx);
      if (nullBody) {
        save({ status, headers: ctxHdrs });
      } else if (typeof resVal === 'string') {
        saveBytes(_idemEncoder.encode(resVal), ctx._headers?.['content-type'] || 'text/plain; charset=utf-8', ctxHdrs);
      } else {
        // Stored as text: an object would keep an unknown amount of memory, and the app could still change it
        let bytes: Uint8Array | undefined;
        try { bytes = _idemEncoder.encode(JSON.stringify(resVal ?? null) ?? 'null'); } catch { /* not plain JSON */ }
        saveBytes(bytes, 'application/json', ctxHdrs);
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

  const id = sharedId('idempotency', options.name, idempotency, [headerName, ttlMs, ...Object.values(limits)]);
  return withNext(sharedInCluster(mw, (link) => idempotency({ ...options, store: clusterIdempotencyStore(link, id, limits, maxSize) })));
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
