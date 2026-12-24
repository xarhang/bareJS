import { isRawBody, rawBodyResponse } from './raw-body';
import { Context, TRUSTED_FRAMING } from "./context";
import { isDevEnv, isProdEnv, isDebugUafEnv } from "./env";
import { matchWsRoute, type WebSocketRouteHandler } from "./ws-match";

const isStaticSegment = (seg: string): boolean =>
  !seg.startsWith(':') &&
  !seg.includes('*') &&
  !seg.includes('?') &&
  !seg.includes('(') &&
  !seg.includes('{');

const splitNormPath = (p: string): string[] =>
  p === '/' ? [] : p.slice(1).split('/');

/**
 * Strictly fail-closed overlap check: returns `false` ONLY when `candidatePath`
 * and `skippedPath` are provably disjoint (cannot match the same URL).
 * Prevents promoted native routes (e.g. `/users/:id`) from shadowing or
 * bypassing middleware on skipped routes (e.g. `/users/admin`, `/users/*`, `/users/:id?`).
 */
export function couldShadowSkippedRoute(candidatePath: string, skippedPath: string): boolean {
  const candSegs = splitNormPath(candidatePath);
  const skipSegs = splitNormPath(skippedPath);
  const flexIdx = skipSegs.findIndex((seg) => seg.includes('*') || seg.includes('?'));
  if (flexIdx !== -1) {
    const limit = Math.min(flexIdx, candSegs.length);
    for (let i = 0; i < limit; i++) {
      const c = candSegs[i]!;
      const s = skipSegs[i]!;
      if (isStaticSegment(c) && isStaticSegment(s) && c !== s) {
        return false;
      }
    }
    return true;
  }
  if (candSegs.length !== skipSegs.length) return false;
  for (let i = 0; i < candSegs.length; i++) {
    const c = candSegs[i]!;
    const s = skipSegs[i]!;
    if (isStaticSegment(c) && isStaticSegment(s) && c !== s) {
      return false;
    }
  }
  return true;
}

function couldOverlapWsRoutes(
  wsRoutes: Map<string, WebSocketRouteHandler>,
  candidatePath: string,
  normStatic: (p: string) => string
): boolean {
  if (wsRoutes.size === 0) return false;
  if (matchWsRoute(wsRoutes, candidatePath)) return true;
  for (const wsPath of wsRoutes.keys()) {
    if (couldShadowSkippedRoute(candidatePath, normStatic(wsPath))) return true;
  }
  return false;
}

/** Configuration and type contract for `NativeRouteHost`. */
export interface NativeRouteHost {
  routes: Array<{ method: string; path: string; handlers: any[] }>;
  groupMiddleware: any[];
  wsRoutes: Map<string, WebSocketRouteHandler>;
  requestHooks: Array<(...args: any[]) => any>;
  responseHooks: Array<(...args: any[]) => any>;
  _useLog: boolean;
  _hasDerive: boolean;
  errorHandler: ((err: any, ctx: Context) => any) | null;
  pool: Array<Context | undefined>;
  _poolState: { top: number };
  maxPool: number;
  _trustProxyBox: { val: boolean | string[] };
  compileHandler(handlers: any[], ...args: any[]): any;
}

const ZERO_ARG_RE = /^\s*(?:async\s+)?(?:\(\s*\)|function\s*(?:\w+\s*)?\(\s*\))/;
const PURE_STATIC_STR_RE = /^\s*\(\s*\)\s*=>\s*(?:'[^'\\]*'|"[^"\\]*")\s*$/;
const _genEncoder = new TextEncoder();

function isTrulyZeroArg(fn: unknown): fn is (...args: any[]) => any {
  if (typeof fn !== 'function' || fn.length !== 0) return false;
  const ctorName = fn.constructor?.name;
  if (ctorName === 'GeneratorFunction' || ctorName === 'AsyncGeneratorFunction') return false;
  const src = fn.toString();
  return ZERO_ARG_RE.test(src) && !/\barguments\b/.test(src);
}

function isPureStaticStringFn(fn: unknown): fn is () => string {
  return typeof fn === 'function' && fn.length === 0 && PURE_STATIC_STR_RE.test(fn.toString());
}

function zeroArgGeneratorToResponse(gen: any): Response {
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const step = await gen.next();
          if (step.done) {
            controller.close();
            return;
          }
          const val = step.value;
          if (val === undefined || val === null) continue;
          if (val instanceof Uint8Array) {
            controller.enqueue(val);
          } else if (typeof val === 'string') {
            controller.enqueue(_genEncoder.encode(val));
          } else {
            controller.enqueue(_genEncoder.encode(JSON.stringify(val) + '\n'));
          }
          return;
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      try { gen.return?.(); } catch {}
    }
  });
  const streamRes = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' }
  });
  (streamRes as any)[Symbol.for('barejs.streaming')] = true;
  return streamRes;
}

function toZeroArgResponse(out: any): Response {
  if (out instanceof Response) return out;
  if (typeof out === 'string') return new Response(out);
  if (out !== null && typeof out === 'object' && typeof out.next === 'function') {
    return zeroArgGeneratorToResponse(out);
  }
  return isRawBody(out) ? rawBodyResponse(out) : Response.json(out ?? null);
}

function zeroArgErrorRes(err: any): Response {
  if (err?.status >= 400 && err?.status < 500) {
    return Response.json({
      status: err.status,
      message: err.message || 'Bad Request'
    }, { status: err.status });
  }
  const dev = isDevEnv();
  return Response.json({
    status: 500,
    message: dev ? (err?.message || "Internal Server Error") : "Internal Server Error",
    stack: dev ? err?.stack : undefined
  }, { status: 500 });
}

function stripHeadBody(v: Response): Response {
  try { v.body?.cancel?.().catch?.(() => {}); } catch {}
  return new Response(null, { status: v.status, statusText: v.statusText, headers: v.headers });
}

/** BareJS `buildBunRoutes` helper function. */
export function buildBunRoutes(host: NativeRouteHost): Record<string, any> | undefined {

    if (
      host._useLog ||
      host.groupMiddleware.length > 0 ||
      host.requestHooks.length > 0 ||
      host.responseHooks.length > 0 ||
      host.errorHandler !== undefined ||
      host._trustProxyBox.val ||
      host._hasDerive ||
      host.routes.length === 0
    ) {
      return undefined;
    }

    const routes: Record<string, Record<string, any>> = {};
    const pool = host.pool;
    const poolState = host._poolState;
    const maxPool = host.maxPool;
    const isProd = isProdEnv();
    const recycle = (ctx: Context): void => {
      if (!ctx._detached && !ctx._poolDetached) {
        ctx.reset(undefined as any);
        if (poolState.top < maxPool) pool[poolState.top++] = ctx;
      }
    };
    const finishAndRecycle = (ctx: Context, resVal: Response): Response | Promise<Response> => {
      if (ctx._defers) {
        const dp = ctx._runDefers();
        if (dp && typeof (dp as any).then === 'function') {
          const done = () => { recycle(ctx); return resVal; };
          return (dp as Promise<void>).then(done, done);
        }
      }
      recycle(ctx);
      return resVal;
    };
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };

    const skippedByMethod = new Map<string, string[]>();
    const recordSkipped = (method: string, normPath: string) => {
      let list = skippedByMethod.get(method);
      if (!list) {
        list = [];
        skippedByMethod.set(method, list);
      }
      list.push(normPath);
    };
    const isShadowed = (method: string, normPath: string): boolean => {
      const allList = skippedByMethod.get('ALL');
      if (allList) {
        for (let i = 0; i < allList.length; i++) {
          if (couldShadowSkippedRoute(normPath, allList[i]!)) return true;
        }
      }
      if (normPath.includes(':')) {
        const mList = skippedByMethod.get(method);
        if (mList) {
          for (let i = 0; i < mList.length; i++) {
            if (couldShadowSkippedRoute(normPath, mList[i]!)) return true;
          }
        }
      }
      return false;
    };

    const isEligibleHandlers = (handlers: Function[]): boolean => {
      if (handlers.length === 1) {
        const h = handlers[0] as any;
        return !h?.__idempotencyCommit && !h?.__isDerive && !h?.__isCors;
      }
      if (handlers.length === 2 && Boolean((handlers[0] as any)?.__routeSchemas)) {
        const h0 = handlers[0] as any;
        const h1 = handlers[1] as any;
        return (
          !h0?.__idempotencyCommit && !h0?.__isDerive && !h0?.__isCors &&
          !h1?.__idempotencyCommit && !h1?.__isDerive && !h1?.__isCors
        );
      }
      return false;
    };

    const explicitHeadPaths = new Set<string>();
    for (const route of host.routes) {
      const normPath = normStatic(route.path);
      if (route.method === 'HEAD' || route.method === 'ALL') {
        explicitHeadPaths.add(normPath);
      }
      const eligible =
        route.method !== 'ALL' &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        isEligibleHandlers(route.handlers) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic);
      if (!eligible) recordSkipped(route.method, normPath);
    }

    const autoHeadPaths = new Set<string>();
    const deleteStaleEntry = (normPath: string, method: string) => {
      const existing = routes[normPath];
      if (!existing) return;
      if (method === 'ALL') {
        delete routes[normPath];
        autoHeadPaths.delete(normPath);
        return;
      }
      if (method in existing) {
        delete existing[method];
      }
      if (method === 'GET' && autoHeadPaths.has(normPath)) {
        delete existing['HEAD'];
        autoHeadPaths.delete(normPath);
      }
      if (Object.keys(existing).length === 0) {
        delete routes[normPath];
      }
    };

    for (const route of host.routes) {
      const normPath = normStatic(route.path);
      const rawHandler = route.handlers[0] as any;
      const isSingle = route.handlers.length === 1;
      const isEligible =
        route.method !== 'ALL' &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        isEligibleHandlers(route.handlers) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic) &&
        !isShadowed(route.method, normPath);

      if (!isEligible) {
        deleteStaleEntry(normPath, route.method);
        continue;
      }

      let methodMap = routes[normPath];
      if (!methodMap) {
        methodMap = {};
        routes[normPath] = methodMap;
      }

      if (isSingle && isProd && isPureStaticStringFn(rawHandler)) {
        const res = new Response(rawHandler());
        methodMap[route.method] = route.method === 'HEAD'
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
        if (route.method === 'GET' && !methodMap['HEAD'] && !explicitHeadPaths.has(normPath)) {
          methodMap['HEAD'] = new Response(null, { status: res.status, headers: res.headers });
          autoHeadPaths.add(normPath);
        }
        continue;
      }

      if (route.method === 'GET' && autoHeadPaths.has(normPath)) {
        delete methodMap['HEAD'];
        autoHeadPaths.delete(normPath);
      }

      if (isSingle && isProd && isTrulyZeroArg(rawHandler)) {
        const isAsync = rawHandler.constructor?.name === 'AsyncFunction';
        const isHead = route.method === 'HEAD';
        const toZeroRes = isHead
          ? (out: any) => {
              const r = toZeroArgResponse(out);
              try { r.body?.cancel?.().catch?.(() => {}); } catch {}
              return new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
            }
          : toZeroArgResponse;
        methodMap[route.method] = isAsync
          ? () => {
              try {
                const out = rawHandler();
                if (out && typeof out.then === 'function') {
                  return out.then(toZeroRes, zeroArgErrorRes);
                }
                return toZeroRes(out);
              } catch (e) {
                return zeroArgErrorRes(e);
              }
            }
          : () => {
              try {
                const out = rawHandler();
                if (!isHead) {
                  if (typeof out === 'string') return new Response(out);
                  if (out instanceof Response) return out;
                }
                if (out && typeof out.then === 'function') {
                  return out.then(toZeroRes, zeroArgErrorRes);
                }
                return toZeroRes(out);
              } catch (e) {
                return zeroArgErrorRes(e);
              }
            };
        continue;
      }

      const compiledFn = host.compileHandler(route.handlers, false);
      const hasParams = normPath.includes(':');
      const isHeadRoute = route.method === 'HEAD';
      methodMap[route.method] = isHeadRoute
        ? (req: any, server?: any) => {
            (req as any)[TRUSTED_FRAMING] = true;
            let ctx: Context;
            if (poolState.top > 0) {
              const slot = --poolState.top;
              ctx = pool[slot]!;
              pool[slot] = undefined;
            } else {
              ctx = new Context(false);
            }
            ctx.req = req;
            ctx._peerSource = server;
            if (hasParams) ctx.params = req.params;
            try {
              const out = compiledFn(ctx);
              if (out && typeof out.then === 'function') {
                return out.then(
                  (v: Response) => finishAndRecycle(ctx, stripHeadBody(v)),
                  (e: any) => finishAndRecycle(ctx, zeroArgErrorRes(e))
                );
              }
              return finishAndRecycle(ctx, stripHeadBody(out));
            } catch (e) {
              return finishAndRecycle(ctx, zeroArgErrorRes(e));
            }
          }
        : (req: any, server?: any) => {
            (req as any)[TRUSTED_FRAMING] = true;
            let ctx: Context;
            if (poolState.top > 0) {
              const slot = --poolState.top;
              ctx = pool[slot]!;
              pool[slot] = undefined;
            } else {
              ctx = new Context(false);
            }
            ctx.req = req;
            ctx._peerSource = server;
            if (hasParams) ctx.params = req.params;
            try {
              const out = compiledFn(ctx);
              if (out && typeof out.then === 'function') {
                return out.then(
                  (v: Response) => finishAndRecycle(ctx, v),
                  (e: any) => finishAndRecycle(ctx, zeroArgErrorRes(e))
                );
              }
              return finishAndRecycle(ctx, out);
            } catch (e) {
              return finishAndRecycle(ctx, zeroArgErrorRes(e));
            }
          };
    }

    return Object.keys(routes).length > 0 ? routes : undefined;
}

/** `Context` members that `UwsContext` implements with the same behaviour. */
const UWS_CTX_MEMBERS = new Set([
  'req', 'params', 'query', 'ip', 'status', 'setHeader', 'getHeader', 'header',
  'json', 'text', 'html', 'bytes', 'redirect', 'rawBytes', 'rawText'
]);

/** BareJS `buildUwsRoutes` helper function. */
export function buildUwsRoutes(host: NativeRouteHost): Array<{
  method: string;
  path: string;
  paramNames: string[];
  rawHandler: Function;
  isPureStaticString: boolean;
  isTrulyZeroArg: boolean;
}> | undefined {

    if (
      host._useLog ||
      host.groupMiddleware.length > 0 ||
      host.requestHooks.length > 0 ||
      host.responseHooks.length > 0 ||
      host.errorHandler !== undefined ||
      host._trustProxyBox.val ||
      host._hasDerive ||
      host.routes.length === 0
    ) {
      return undefined;
    }

    type UwsRouteEntry = {
      method: string;
      path: string;
      paramNames: string[];
      rawHandler: Function;
      isPureStaticString: boolean;
      isTrulyZeroArg: boolean;
      usesIp?: boolean;
      usesHeaders?: boolean;
      usesReq?: boolean;
      compressRaw?: (acceptEncoding: string | null, raw: Uint8Array, contentType: string) => { encoding: string; data: Uint8Array } | null;
      compressResponse?: (ctx: any, res: Response) => Response | Promise<Response>;
    };
    const uwsMap = new Map<string, UwsRouteEntry>();
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };

    const skippedByMethod = new Map<string, string[]>();
    const recordSkipped = (method: string, normPath: string) => {
      let list = skippedByMethod.get(method);
      if (!list) {
        list = [];
        skippedByMethod.set(method, list);
      }
      list.push(normPath);
    };
    const isShadowed = (method: string, normPath: string): boolean => {
      const allList = skippedByMethod.get('ALL');
      if (allList) {
        for (let i = 0; i < allList.length; i++) {
          if (couldShadowSkippedRoute(normPath, allList[i]!)) return true;
        }
      }
      if (normPath.includes(':')) {
        const mList = skippedByMethod.get(method);
        if (mList) {
          for (let i = 0; i < mList.length; i++) {
            if (couldShadowSkippedRoute(normPath, mList[i]!)) return true;
          }
        }
      }
      return false;
    };

    const UNSUPPORTED_UWS_CTX_RE = /\b(?:cookies|setCookie|getSignedCookie|deleteCookie|send|problem|sse|defer|signal|onAbort|detach|requestId|getQuery|queryAll|user|jsonBody|upload|uploadStream|store)\b|\.(?:get|set)\s*\(/;
    const isUwsMethodEligible = (method: string): boolean =>
      method === 'GET' ||
      method === 'HEAD' ||
      method === 'DELETE' ||
      method === 'OPTIONS' ||
      method === 'POST' ||
      method === 'PUT' ||
      method === 'PATCH';
    const extractUwsHandlers = (route: any): { rawHandler: any; compressRaw?: UwsRouteEntry['compressRaw']; compressResponse?: UwsRouteEntry['compressResponse'] } | null => {
      if (route.handlers.length === 1) {
        return { rawHandler: route.handlers[0] };
      }
      if (route.handlers.length === 2 && typeof route.handlers[0]?.__compressRaw === 'function') {
        return { rawHandler: route.handlers[1], compressRaw: route.handlers[0].__compressRaw, compressResponse: route.handlers[0].__compress };
      }
      return null;
    };
    const isUwsCompatibleHandler = (rawH: any, method: string): boolean => {
      if (typeof rawH !== 'function') return false;
      if (isPureStaticStringFn(rawH) || isTrulyZeroArg(rawH)) return true;
      try {
        const src = Function.prototype.toString.call(rawH);
        if (UNSUPPORTED_UWS_CTX_RE.test(src)) return false;
        // A helper that receives ctx may use any Context API, and Tier 1 only implements some of them
        if (!usesOnlyUwsContextApi(src)) return false;
        // Body methods using ctx.req directly stay on Tier 2
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          if (/\breq\b/.test(src)) return false;
        }
        return true;
      } catch {
        return false;
      }
    };
    const usesOnlyUwsContextApi = (src: string): boolean => {
      const m = src.match(/^(?:async\s*)?(?:function\s*[\w$]*\s*)?\(\s*([a-zA-Z_$][\w$]*)\s*\)/)
        || src.match(/^(?:async\s*)?([a-zA-Z_$][\w$]*)\s*=>/);
      if (!m || /\barguments\b/.test(src)) return false;
      const escaped = m[1]!.replace(/\$/g, '\\$');
      const uses = src.slice(m[0].length).matchAll(new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${escaped}(?![\\w$])(?:\\s*\\??\\.\\s*([\\w$]+))?`, 'g'));
      for (const u of uses) {
        if (u[1] === undefined || !UWS_CTX_MEMBERS.has(u[1])) return false;
      }
      return true;
    };
    const analyzeHandlerFlags = (rawH: Function) => {
      try {
        const src = Function.prototype.toString.call(rawH);
        const passesCtxArg = (() => {
          const m = src.match(/^(?:async\s*)?(?:function\s*[\w$]*\s*)?\(\s*([a-zA-Z_$][\w$]*)/)
            || src.match(/^(?:async\s*)?([a-zA-Z_$][\w$]*)\s*=>/);
          if (!m) return true;
          const param = m[1]!;
          const bodyIdx = src.indexOf('=>') !== -1 ? src.indexOf('=>') + 2 : src.indexOf('{');
          if (bodyIdx < 0) return true;
          const body = src.slice(bodyIdx);
          const escaped = param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`[\\(,]\\s*${escaped}\\s*(?=[,)])`).test(body);
        })();
        const usesIp = passesCtxArg || /\bip\b/.test(src);
        const usesHeaders = passesCtxArg || /\b(?:headers|getHeader|header|_reqHeaders|req)\b/.test(src);
        const usesReq = passesCtxArg || /\breq\b/.test(src);
        return { usesIp, usesHeaders, usesReq, passesCtxArg };
      } catch {
        return { usesIp: true, usesHeaders: true, usesReq: true, passesCtxArg: true };
      }
    };

    for (const route of host.routes) {
      const normPath = normStatic(route.path);
      const extracted = extractUwsHandlers(route);
      const rawH = extracted?.rawHandler as any;
      const eligible =
        isUwsMethodEligible(route.method) &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        extracted !== null &&
        !rawH?.__idempotencyCommit &&
        !rawH?.__isDerive &&
        !rawH?.__isCors &&
        isUwsCompatibleHandler(rawH, route.method) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic);
      if (!eligible) recordSkipped(route.method, normPath);
    }

    for (const route of host.routes) {
      const normPath = normStatic(route.path);
      const extracted = extractUwsHandlers(route);
      const rawHandler = extracted?.rawHandler as any;
      const isEligible =
        isUwsMethodEligible(route.method) &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        extracted !== null &&
        !rawHandler?.__idempotencyCommit &&
        !rawHandler?.__isDerive &&
        !rawHandler?.__isCors &&
        isUwsCompatibleHandler(rawHandler, route.method) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic) &&
        !isShadowed(route.method, normPath);

      if (!isEligible) {
        if (route.method === 'ALL') {
          for (const [k, entry] of uwsMap) {
            if (entry.path === normPath) uwsMap.delete(k);
          }
        } else {
          uwsMap.delete(`${route.method}\0${normPath}`);
        }
        continue;
      }

      const paramNames: string[] = [];
      if (normPath.includes(':')) {
        const segs = normPath.split('/');
        for (let i = 0; i < segs.length; i++) {
          const seg = segs[i]!;
          if (seg.startsWith(':')) paramNames.push(seg.slice(1));
        }
      }

      const flags = analyzeHandlerFlags(rawHandler);
      uwsMap.set(`${route.method}\0${normPath}`, {
        method: route.method,
        path: normPath,
        paramNames,
        rawHandler,
        isPureStaticString: !extracted!.compressRaw && isPureStaticStringFn(rawHandler),
        isTrulyZeroArg: isTrulyZeroArg(rawHandler),
        usesIp: flags.usesIp,
        usesHeaders: flags.usesHeaders,
        usesReq: flags.usesReq,
        ...(extracted!.compressRaw ? { compressRaw: extracted!.compressRaw, compressResponse: extracted!.compressResponse } : {})
      });
    }

    const uwsRoutes = Array.from(uwsMap.values());
    return uwsRoutes.length > 0 ? uwsRoutes : undefined;

}
