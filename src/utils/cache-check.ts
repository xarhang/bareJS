/**
 * Development check for `cache()`. It sees what a handler reads from `ctx`, but not a user kept in an `AsyncLocalStorage`,
 * a module variable or a `WeakMap`. So a hit also runs the handler, and a different reply gives a warning.
 */
import type { Context } from '../core/context';
import { getNodeEnv } from '../core/env';
import { readBody } from '../core/read-body';

/** Runs the handler, and the middleware after `cache()`, with another context. `route` is the same object for each request to a route. */
export type Rerun = ((shadow: Context) => any) & { route?: object };

const MAX_BYTES = 1024 * 1024;
const MAX_MS = 2000;
const MAX_PER_SECOND = 5;
/** Replies with a time are still equal a few milliseconds later, so the last comparison waits until the next second. */
const CONFIRM_MS = 1100;
/** Differences to remember per route, for a user in a variable that the end of the request clears. */
const MAX_SEEN = 16;

/** Workers and Lambda often have no `NODE_ENV` in production, and look the same there as on a developer's machine. */
export const isCheckEnv = (): boolean => {
  const g = globalThis as any;
  if (typeof g.process?.env !== 'object' || typeof g.EdgeRuntime === 'string' || g.navigator?.userAgent === 'Cloudflare-Workers') return false;
  try {
    const env = getNodeEnv();
    return (!env || env === 'development') && !g.process.env.AWS_LAMBDA_FUNCTION_NAME && !g.process.env.DENO_DEPLOYMENT_ID;
  } catch {
    // Deno without the permission to read it
    return false;
  }
};

/** Has a side effect of its own on each run, or is about the client and not about the reply. */
export const isPolicy = (fn: any): boolean =>
  Boolean(fn && (fn.__trackReads || fn.__timeout || fn.__circuitBreaker || fn.__idempotencyCommit || fn.__rateLimit));

/** A copy of `ctx`, so that nothing that the handler does to it reaches the real reply. */
const shadowOf = (ctx: any, signal: AbortSignal): any => {
  const shadow = Object.create(Object.getPrototypeOf(ctx));
  for (const key of Object.getOwnPropertyNames(ctx)) {
    if (key === '_readLog') continue;
    Object.defineProperty(shadow, key, { value: ctx[key], writable: true, enumerable: true, configurable: true });
  }
  const copy = (value: any) => (value ? Object.assign(Object.create(Object.getPrototypeOf(value)), value) : value);
  shadow._store = ctx._store ? new Map(ctx._store) : ctx._store;
  shadow._headers = copy(ctx._headers);
  shadow._query = copy(ctx._query);
  shadow._cookies = copy(ctx._cookies);
  shadow.params = copy(ctx.params);
  shadow._setCookies = ctx._setCookies?.slice();
  shadow._defers = undefined;
  shadow._mountedHooks = undefined;
  shadow._shadow = true;
  Object.defineProperty(shadow, 'signal', { value: signal, configurable: true });
  return shadow;
};

interface Reply {
  status: number;
  type: string;
  body: string;
}

/** Length and hash. Two replies that only look the same do not matter here. */
const digest = (bytes: Uint8Array): string => {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i]!, 0x01000193);
    b = Math.imul(b ^ bytes[i]! ^ (i & 0xff), 0x01000193);
  }
  return `${bytes.length}:${a >>> 0}:${b >>> 0}`;
};

const discard = (body: ReadableStream | null | undefined): void => {
  if (body && !body.locked) body.cancel().catch(() => {});
};

/** `undefined`: too large, too slow, a live stream, or a status that depends on the request or on the moment. */
const readReply = async (res: Response, waitMs: number): Promise<Reply | undefined> => {
  const { status } = res;
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  if (status >= 500 || [206, 304, 408, 412, 416, 425, 429].includes(status) || type.includes('text/event-stream')) {
    discard(res.body);
    return undefined;
  }
  if (!res.body) return { status, type, body: digest(new Uint8Array(0)) };
  const read = await readBody(res.body, MAX_BYTES, { waitMs });
  if ('reader' in read) read.reader.cancel().catch(() => {});
  return 'bytes' in read ? { status, type, body: digest(read.bytes) } : undefined;
};

/** Bun does not store the content type that it gives to text by itself. */
const isSame = (a: Reply, b: Reply): boolean =>
  a.status === b.status && a.body === b.body && (a.type === b.type || !a.type || !b.type);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer: any = setTimeout(resolve, ms);
  timer.unref?.();
});

interface RouteState {
  busy: boolean;
  /** Warned already, or its handler does not end. */
  done: boolean;
  nextAt: number;
  /** Replies that differed from the cached one, and when they were first seen. */
  seen: Map<string, number>;
}

/** Makes the check for one `cache()`. Call it with the cached reply before that is returned. It never throws. */
export const createCacheCheck = (): ((ctx: Context, hit: Response, rerun: Rerun) => void) => {
  const routes = new WeakMap<object, RouteState>();
  let windowStart = 0;
  let inWindow = 0;

  return (ctx, hit, rerun) => {
    const now = performance.now();
    const route = rerun.route ?? rerun;
    let state = routes.get(route);
    if (!state) routes.set(route, (state = { busy: false, done: false, nextAt: 0, seen: new Map() }));
    if (state.busy || state.done || now < state.nextAt) return;
    if (now - windowStart >= 1000) {
      windowStart = now;
      inWindow = 0;
    }
    if (inWindow >= MAX_PER_SECOND) return;
    inWindow++;

    const { method, url } = ctx.req;
    const st = state;
    /** Reads what it needs from `ctx` before the first `await`, because the real request ends soon. */
    const run = (base: any): Promise<Reply | undefined> => {
      const gone = new AbortController();
      const shadow = shadowOf(base, gone.signal);
      const work = (async (): Promise<Reply | undefined> => {
        try {
          const res = await rerun(shadow);
          if (!(res instanceof Response)) return undefined;
          if (gone.signal.aborted) {
            discard(res.body);
            return undefined;
          }
          return await readReply(res, MAX_MS);
        } catch (err: any) {
          // A login check often throws. Any other error says nothing about the cached reply.
          const status = err?.status;
          return status === 401 || status === 403 || status === 404 ? { status, type: '', body: '' } : undefined;
        } finally {
          try { await shadow._runDefers?.(); } catch { /* the app's cleanup failed */ }
        }
      })();
      const timer: any = setTimeout(() => {
        st.done = true;
        gone.abort();
      }, MAX_MS);
      timer.unref?.();
      // A second one, because `work` may never settle
      const limit = new Promise<undefined>((resolve) => gone.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
      return Promise.race([work, limit]).finally(() => clearTimeout(timer));
    };

    state.busy = true;
    try {
      const cachedCopy = hit.clone();
      const base = shadowOf(ctx, (ctx as any).req.signal);
      // Starts now, while a variable that middleware set for this request still has its value
      const first = run(base);
      // A handler that gives two replies at the same moment differs by itself, not by user
      const twin = st.seen.size ? run(base) : undefined;
      // The handler may be slow and block. It gets a small part of the time at most.
      const took = performance.now() - now;
      state.nextAt = now + took * 20;
      const confirm = async (): Promise<void> => {
        const [cached, fresh] = await Promise.all([readReply(cachedCopy as Response, MAX_MS), first]);
        if (!cached || !fresh || isSame(cached, fresh)) return;
        if (twin) {
          const other = await twin;
          if (!other || !isSame(other, fresh)) return;
        }
        const name = `${fresh.status} ${fresh.body}`;
        const seenAt = st.seen.get(name);
        if (seenAt === undefined || performance.now() - seenAt < CONFIRM_MS) {
          if (seenAt === undefined) {
            if (st.seen.size >= MAX_SEEN) st.seen.delete(st.seen.keys().next().value!);
            st.seen.set(name, performance.now());
          }
          for (const wait of [5, CONFIRM_MS]) {
            await sleep(wait);
            const again = await run(base);
            if (!again || !isSame(again, fresh)) return;
          }
        }
        st.done = true;
        console.warn(
          `[BareJS] cache() answered ${method} ${pathOf(url)} from the cache, but its handler gives a different reply to this request. ` +
          'Either the data has just changed, or the reply depends on something that cache() cannot see, such as a user in an ' +
          'AsyncLocalStorage, a module variable or a WeakMap. Then one caller gets the reply of another. ' +
          'Put that value on `ctx` (`ctx.set()`), or in `keyGenerator`. This check runs only in development, and warns once per route.'
        );
      };
      confirm().catch(() => {}).finally(() => { st.busy = false; });
    } catch {
      state.busy = false;
    }
  };
};

/** Without the query, which may hold a secret, and without what a client could use to write into the terminal. */
const pathOf = (url: string): string => {
  const start = url.indexOf('/', 8);
  return start === -1 ? '/' : url.slice(start).split(/[?#]/, 1)[0]!.slice(0, 200).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
};
