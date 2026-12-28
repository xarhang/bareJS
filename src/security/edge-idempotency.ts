/**
 * Pure Web Crypto Idempotency middleware for `barejs/edge` — zero `node:*` imports.
 */
import { checkLimits } from '../core/check-limit';
import type { CachedIdempotentEntry, IdempotencyStore } from './store';
import { sha256Hex } from '../core/web-crypto';
import {
  type IdempotencyTags, IdempotencyMemory, REPLAY_HEADERS, callersOf, callerTag, discardLate, fitReplayHeaders, hasComparableBody, idempotencyLimits, idempotencyMismatch,
  isSafeMethod, ownBuffer, pickScopeCookies, rawQuery, readForReplay, takeChunkedBody, resultNotKept, tooManyKeys
} from './idempotency-guard';
import { isOneStep } from './idempotency-store';
import { encodeKey } from '../core/encode';

/** Configuration and type contract for `EdgeIdempotencyOptions`. */
export interface EdgeIdempotencyOptions {
  headerName?: string;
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
  store?: IdempotencyStore;
  keyScope?: (ctx: any) => string | undefined | Promise<string | undefined>;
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

const pickReplayHeaders = (res: Response): Record<string, string> | undefined => {
  let out: Record<string, string> | undefined;
  for (const h of REPLAY_HEADERS) {
    const v = res.headers.get(h);
    if (v !== null) (out ??= {})[h] = v;
  }
  return out;
};

const defaultKeyScope = (scopeCookies: string[] | undefined) => async (ctx: any): Promise<string> => {
  const a = ctx.req.headers.get('authorization') || '';
  const c = scopeCookies ? pickScopeCookies(ctx.req.headers.get('cookie') || '', scopeCookies) : '';
  const k = ctx.req.headers.get('x-api-key') || '';
  if (!a && !c && !k) return '';
  return sha256Hex(k ? `${a}\0${c}\0${k}` : `${a}\0${c}`);
};

const hashBody = async (ctx: any): Promise<string | undefined> => {
  const req: Request = ctx.req;
  if (!hasComparableBody(req)) return undefined;
  if (req.bodyUsed || typeof req.clone !== 'function') {
    return ctx.body === undefined ? undefined : sha256Hex(JSON.stringify(ctx.body) ?? '');
  }
  try {
    const bytes = await takeChunkedBody(ctx);
    if (bytes) return await sha256Hex(bytes as any);
    return await sha256Hex(new Uint8Array(await req.clone().arrayBuffer()));
  } catch (err: any) {
    if (err?.status === 413) throw err;
    return undefined; // unreadable body: the handler reports the real error
  }
};

/** Mixes the query string into the body hash, because the query is an input too but not part of the key. */
const tagQuery = async (bodyHash: string | undefined, url: string): Promise<string> => {
  const q = rawQuery(url);
  // A multipart body cannot be compared, but its query can
  if (bodyHash === undefined) return `query:${q && (await sha256Hex(q))}`;
  return q ? sha256Hex(`${bodyHash}\0${q}`) : bodyHash;
};

const buildReplayResponse = (existing: CachedIdempotentEntry, tags: IdempotencyTags): Response => {
  const mismatch = idempotencyMismatch(existing, tags);
  if (mismatch) return mismatch;
  if (existing.notKept) return resultNotKept();
  if (isNullBodyStatus(existing.status)) {
    return new Response(null, {
      status: existing.status,
      headers: { ...(existing.headers || {}), 'X-Idempotent-Replayed': 'true' }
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
    headers: { ...(existing.headers || {}), 'X-Idempotent-Replayed': 'true' }
  });
};

const inProgress = (): Response => Response.json(
  { status: 'error', code: 'IDEMPOTENT_IN_FLIGHT', message: 'A request with this Idempotency-Key is currently in progress' },
  { status: 409 }
);

/** BareJS exported `idempotency`. */
export const idempotency = (options: EdgeIdempotencyOptions = {}): ((ctx: any, next: any) => Promise<any>) => {
  const headerName = (options.headerName || 'idempotency-key').toLowerCase();
  const ttlMs = options.ttlMs ?? 300_000;
  const maxSize = options.maxSize ?? 10 * 1024 * 1024;
  checkLimits('idempotency()', { ttlMs, maxSize });
  const keyScope = options.keyScope ?? defaultKeyScope(options.scopeCookies);
  const checkCookies = !options.keyScope && !options.scopeCookies;
  const ignored = new Set(options.ignoreHeaders?.map((h) => h.toLowerCase()));
  const externalStore = options.store;

  const memCache = new IdempotencyMemory(idempotencyLimits(options));
  /** A handler that never ends must not hold its key for ever. */
  const inFlight = new Map<string, { expiresAt: number }>();

  return async (ctx: any, next: () => Promise<any> | any) => {
    // First, because `cache()` sees each header that is read
    if (isSafeMethod(ctx.req.method)) return next();
    const rawKey = ctx.req.headers.get(headerName)?.trim();
    if (!rawKey) return next();

    const rawUrl: string = ctx.req.url;
    const s = rawUrl.indexOf('/', 8);
    let path = '/';
    if (s !== -1) {
      let end = rawUrl.length;
      const q = rawUrl.indexOf('?', s);
      const h = rawUrl.indexOf('#', s);
      if (q !== -1 && q < end) end = q;
      if (h !== -1 && h < end) end = h;
      path = rawUrl.slice(s, end).replace(/\/+/g, '/');
      if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
      if (!path) path = '/';
    }
    const scope = (await keyScope(ctx)) || '';
    let key = `${encodeKey(ctx.req.method)}:${encodeKey(path).replace(/%2F/g, '/')}:${encodeKey(scope)}:${encodeKey(rawKey)}`;
    // Clients choose the length of the key, and it stays in memory
    if (!externalStore && key.length > 512) key = await sha256Hex(key);

    const caller = checkCookies ? callerTag(ctx.req, headerName, ignored) : '';
    const tags: IdempotencyTags = { cookieTag: caller ? await sha256Hex(caller) : '', bodyHash: await tagQuery(await hashBody(ctx), rawUrl) };

    /** Runs the handler, and then `store()` and `release()`, also when `timeout()` answers before the handler ends. */
    const run = async (store: (res: Response) => Promise<void>, release: () => Promise<void> | void): Promise<any> => {
      const late: { work?: Promise<any> } = {};
      ctx._late = late;
      let done!: () => void;
      // Otherwise a Worker stops after the 408, and the lock stays
      ctx.executionCtx?.waitUntil?.(new Promise<void>((resolve) => { done = resolve; }));
      const finish = async (work: Promise<any>) => {
        try {
          const res = await work;
          // This is the 408: the handler still runs
          if (late.work && late.work !== work) return;
          if (res instanceof Response && res.status >= 200 && res.status < 300 &&
            !(res.headers.get('content-type') || '').includes('text/event-stream') && (res as any)[Symbol.for('barejs.streaming')] !== true) {
            try {
              await store(res);
            } catch {
              // Best-effort cache write: handler already executed; never turn a 2xx response into a 500
            }
          }
          discardLate(res, ctx);
        } finally {
          const next = late.work !== work ? late.work : undefined;
          if (next) {
            finish(next).catch(() => {});
          } else {
            try {
              await release();
            } catch {
              // Best-effort lock release: do not mask handler response or error
            }
            done?.();
          }
        }
      };
      const work = (async () => next())();
      await finish(work);
      return work;
    };
    const replayHeaders = (res: Response, bytes: Uint8Array) => fitReplayHeaders(res, bytes, pickReplayHeaders(res));

    const callers = callersOf(scope, ctx);
    if (externalStore) {
      const begun = isOneStep(externalStore) ? await externalStore.begin(key, ttlMs, callers) : undefined;
      const existing = begun ? begun.entry : await externalStore.get(key);
      if (existing && Date.now() < existing.expiresAt) return buildReplayResponse(existing, tags);
      if (begun?.wait) return tooManyKeys(begun.wait);
      const lockedAt = Date.now();
      let lockToken = begun?.token;
      if (begun) {
        if (!lockToken) return inProgress();
      } else if (typeof externalStore.acquireToken === 'function') {
        const token = await externalStore.acquireToken(key, ttlMs);
        if (!token) return inProgress();
        lockToken = token;
      } else if (!(await externalStore.acquire(key, ttlMs))) {
        return inProgress();
      }
      let keepLock = false;
      const release = async () => {
        // Without a token, a lock that has expired may belong to the next request by now
        if (!keepLock && (lockToken !== undefined || Date.now() < lockedAt + ttlMs)) await externalStore.release(key, lockToken);
      };
      try {
        const raced = begun ? undefined : await externalStore.get(key);
        if (raced && Date.now() < raced.expiresAt) {
          await release().catch(() => {});
          return buildReplayResponse(raced, tags);
        }
      } catch (err) {
        await release().catch(() => {});
        throw err;
      }
      return run(async (res) => {
        // The handler has run. If its result cannot be stored, the lock stays until it expires, so a retry gets 409
        // instead of running the handler again.
        const save = async (entry: Pick<CachedIdempotentEntry, 'body' | 'rawBody' | 'contentType' | 'headers'>) => {
          keepLock = true;
          await externalStore.set(key, { ...tags, status: res.status, ...entry, expiresAt: Date.now() + ttlMs }, ttlMs);
          keepLock = false;
        };
        if (isNullBodyStatus(res.status)) return save({ body: null, headers: pickReplayHeaders(res) });
        if (res.bodyUsed) return;
        const bytes = await readForReplay(res.clone() as any, maxSize, ctx);
        if (!bytes) keepLock = true;
        else await save({ rawBody: ownBuffer(bytes), contentType: res.headers.get('content-type') || 'application/json', headers: replayHeaders(res, bytes) });
      }, release);
    }

    const existing = memCache.get(key);
    if (existing) return buildReplayResponse(existing, tags);

    const now = Date.now();
    if (now < (inFlight.get(key)?.expiresAt ?? 0)) return inProgress();
    const wait = memCache.waitFor(callers);
    if (wait) return tooManyKeys(wait);
    const lock = { expiresAt: now + ttlMs };
    inFlight.set(key, lock);
    return run(async (res) => {
      const save = (entry: Partial<CachedIdempotentEntry>) => memCache.set(key, { ...tags, status: res.status, ...entry, expiresAt: Date.now() + ttlMs }, callers);
      if (isNullBodyStatus(res.status)) return save({ headers: pickReplayHeaders(res) });
      if (res.bodyUsed) return;
      const bytes = await readForReplay(res.clone() as any, maxSize, ctx);
      save(bytes
        ? { rawBody: ownBuffer(bytes), contentType: res.headers.get('content-type') || 'application/json', headers: replayHeaders(res, bytes) }
        // The handler has run, so a result that cannot be stored must not lead to a second run
        : { notKept: true });
    }, () => {
      if (inFlight.get(key) === lock) inFlight.delete(key);
    });
  };
};
