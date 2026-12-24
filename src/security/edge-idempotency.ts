/**
 * Pure Web Crypto Idempotency middleware for `barejs/edge` — zero `node:*` imports.
 */
import type { CachedIdempotentEntry, IdempotencyStore } from './store';
import { sha256Hex } from '../core/web-crypto';
import { type IdempotencyTags, hasComparableBody, idempotencyMismatch, pickScopeCookies } from './idempotency-guard';

/** Configuration and type contract for `EdgeIdempotencyOptions`. */
export interface EdgeIdempotencyOptions {
  headerName?: string;
  ttlMs?: number;
  maxKeys?: number;
  store?: IdempotencyStore;
  keyScope?: (ctx: any) => string | undefined | Promise<string | undefined>;
  /**
   * Names of the cookies that identify the caller (e.g. `['session']`). Only these are mixed into the default scope,
   * so other cookies may change between retries. Ignored when `keyScope` is set.
   */
  scopeCookies?: string[];
}

const REPLAY_HEADERS = ['location', 'content-location', 'etag'];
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
  if (!a && !c) return '';
  return sha256Hex(`${a}\0${c}`);
};

const hashBody = async (ctx: any): Promise<string | undefined> => {
  const req: Request = ctx.req;
  if (!hasComparableBody(req)) return undefined;
  if (req.bodyUsed || typeof req.clone !== 'function') {
    return ctx.body === undefined ? undefined : sha256Hex(JSON.stringify(ctx.body) ?? '');
  }
  try {
    return await sha256Hex(new Uint8Array(await req.clone().arrayBuffer()));
  } catch {
    return undefined; // unreadable body: the handler reports the real error
  }
};

const buildReplayResponse = (existing: CachedIdempotentEntry, tags: IdempotencyTags): Response => {
  const mismatch = idempotencyMismatch(existing, tags);
  if (mismatch) return mismatch;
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

/** BareJS exported `idempotency`. */
export const idempotency = (options: EdgeIdempotencyOptions = {}): ((ctx: any, next: any) => Promise<any>) => {
  const headerName = (options.headerName || 'idempotency-key').toLowerCase();
  const ttlMs = options.ttlMs ?? 300_000;
  const maxKeys = options.maxKeys ?? 10_000;
  const keyScope = options.keyScope ?? defaultKeyScope(options.scopeCookies);
  const checkCookies = !options.keyScope && !options.scopeCookies;
  const externalStore = options.store;

  const memCache = new Map<string, CachedIdempotentEntry>();
  const inFlight = new Set<string>();

  const evictIfNeeded = () => {
    if (memCache.size < maxKeys) return;
    const now = Date.now();
    for (const [k, v] of memCache) {
      if (now >= v.expiresAt) memCache.delete(k);
    }
    if (memCache.size >= maxKeys) {
      const oldest = memCache.keys().next().value;
      if (oldest !== undefined) memCache.delete(oldest);
    }
  };

  return async (ctx: any, next: () => Promise<any> | any) => {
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
    const key = `${encodeURIComponent(ctx.req.method)}:${encodeURIComponent(path).replace(/%2F/g, '/')}:${encodeURIComponent(scope)}:${encodeURIComponent(rawKey)}`;

    const cookies = checkCookies ? ctx.req.headers.get('cookie') : null;
    const tags: IdempotencyTags = { cookieTag: cookies ? await sha256Hex(cookies) : '', bodyHash: await hashBody(ctx) };

    if (externalStore) {
      const existing = await externalStore.get(key);
      if (existing && Date.now() < existing.expiresAt) {
        return buildReplayResponse(existing, tags);
      }
      const hasAcquireToken = typeof externalStore.acquireToken === 'function';
      let lockToken: string | undefined;
      if (hasAcquireToken) {
        const t = await externalStore.acquireToken!(key, ttlMs);
        if (!t) {
          return Response.json(
            { status: 'error', code: 'IDEMPOTENT_IN_FLIGHT', message: 'A request with this Idempotency-Key is currently in progress' },
            { status: 409 }
          );
        }
        lockToken = t;
      } else {
        const ok = await externalStore.acquire(key, ttlMs);
        if (!ok) {
          return Response.json(
            { status: 'error', code: 'IDEMPOTENT_IN_FLIGHT', message: 'A request with this Idempotency-Key is currently in progress' },
            { status: 409 }
          );
        }
      }
      try {
        const raced = await externalStore.get(key);
        if (raced && Date.now() < raced.expiresAt) {
          return buildReplayResponse(raced, tags);
        }
        const res = await next();
        if (res instanceof Response && res.status >= 200 && res.status < 300) {
          const isStream = (res.headers.get('content-type') || '').includes('text/event-stream') || (res as any)[Symbol.for('barejs.streaming')] === true;
          if (!isStream) {
            try {
              if (isNullBodyStatus(res.status)) {
                await externalStore.set(key, { ...tags, status: res.status, body: null, headers: pickReplayHeaders(res), expiresAt: Date.now() + ttlMs }, ttlMs);
              } else if (!res.bodyUsed) {
                const buf = await res.clone().arrayBuffer();
                await externalStore.set(
                  key,
                  {
                    ...tags,
                    status: res.status,
                    rawBody: buf,
                    contentType: res.headers.get('content-type') || 'application/json',
                    headers: pickReplayHeaders(res),
                    expiresAt: Date.now() + ttlMs
                  },
                  ttlMs
                );
              }
            } catch {
              // Best-effort cache write: handler already executed; never turn a 2xx response into a 500
            }
          }
        }
        return res;
      } finally {
        try {
          await externalStore.release(key, lockToken);
        } catch {
          // Best-effort lock release: do not mask handler response or error
        }
      }
    }

    const existing = memCache.get(key);
    if (existing) {
      if (Date.now() < existing.expiresAt) {
        memCache.delete(key);
        memCache.set(key, existing);
        return buildReplayResponse(existing, tags);
      }
      memCache.delete(key);
    }

    if (inFlight.has(key)) {
      return Response.json(
        { status: 'error', code: 'IDEMPOTENT_IN_FLIGHT', message: 'A request with this Idempotency-Key is currently in progress' },
        { status: 409 }
      );
    }
    inFlight.add(key);

    try {
      const res = await next();
      if (res instanceof Response && res.status >= 200 && res.status < 300) {
        const isStream = (res.headers.get('content-type') || '').includes('text/event-stream') || (res as any)[Symbol.for('barejs.streaming')] === true;
        if (!isStream) {
          try {
            evictIfNeeded();
            if (isNullBodyStatus(res.status)) {
              memCache.set(key, { ...tags, status: res.status, body: null, headers: pickReplayHeaders(res), expiresAt: Date.now() + ttlMs });
            } else if (!res.bodyUsed) {
              const buf = await res.clone().arrayBuffer();
              memCache.set(key, {
                ...tags,
                status: res.status,
                rawBody: buf,
                contentType: res.headers.get('content-type') || 'application/json',
                headers: pickReplayHeaders(res),
                expiresAt: Date.now() + ttlMs
              });
            }
          } catch {
            // Best-effort cache write
          }
        }
      }
      return res;
    } finally {
      inFlight.delete(key);
    }
  };
};
