import { isRawBody, rawBodyResponse } from './raw-body';
import { finishFetched } from './fetched';
import { openHeadRequest } from './head-request';
import { Context, TRUSTED_FRAMING } from "./context";
import { isDevEnv } from "./env";
import { fixRequestUrl, isValidUrl } from "./route-path";
import { keepsContext } from "./keeps-context";
import { isOtherPath } from "../runtime/plain-target";
import { matchWsRoute, type WebSocketRouteHandler } from "./ws-match";

const isStaticSegment = (seg: string): boolean =>
  !seg.startsWith(':') &&
  !seg.includes('*') &&
  !seg.includes('?') &&
  !seg.includes('(') &&
  !seg.includes('{');

/** A path without the names of its parameters. */
const shapeOf = (path: string): string => path.replace(/:[^/]+/g, ':');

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
  _trustProxyBox: { val: boolean | string[] };
  compileHandler(handlers: any[], ...args: any[]): any;
  fetch(req: Request, peerIp?: any): any;
}

/** Bun reads a colon inside a segment (`/v1/users:export`) as a param, and rejects repeated param names. */
const isBunRoutablePath = (path: string): boolean => {
  if (/[^/]:|[^\x00-\x7F]/.test(path)) return false;
  const names = path.match(/:[^/]+/g);
  return !names || new Set(names).size === names.length;
};

const ZERO_ARG_RE = /^\s*(?:async\s+)?(?:\(\s*\)|function\s*(?:\w+\s*)?\(\s*\))/;
/** The source of a bound function shows neither its parameters nor its body. */
const NATIVE_SRC_RE = /\{\s*\[native code\]\s*\}\s*$/;
const PURE_STATIC_STR_RE = /^\s*\(\s*\)\s*=>\s*(?:'[^'\\]*'|"[^"\\]*")\s*$/;
const _genEncoder = new TextEncoder();

function isTrulyZeroArg(fn: unknown): fn is (...args: any[]) => any {
  if (typeof fn !== 'function' || fn.length !== 0) return false;
  const ctorName = fn.constructor?.name;
  if (ctorName === 'GeneratorFunction' || ctorName === 'AsyncGeneratorFunction') return false;
  const src = fn.toString();
  return ZERO_ARG_RE.test(src) && !NATIVE_SRC_RE.test(src) && !/\barguments\b/.test(src);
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

/** Keeps what the handler set before it threw, such as `Retry-After`. */
function ctxErrorRes(err: any, ctx: Context): Response {
  // A client can send a Host that leaves `req.url` unparsable. That is not an error of the server.
  if (!(err?.status >= 400 && err?.status < 500) && !isValidUrl(ctx.req.url)) {
    err = Object.assign(new Error('Bad Request'), { status: 400 });
  }
  const res = zeroArgErrorRes(err);
  for (const name in ctx._headers) {
    try { if (!res.headers.has(name)) res.headers.set(name, ctx._headers[name]!); } catch { /* invalid header */ }
  }
  for (const cookie of ctx._setCookies ?? []) {
    try { res.headers.append('Set-Cookie', cookie); } catch { /* invalid header */ }
  }
  return res;
}

/**
 * Answers a `HEAD` request with the response of `run`. Bun leaves out the body and keeps the length it has, but only the
 * signal tells a source that watches nothing else to stop.
 */
const toHeadHandler = (run: (req: any, server?: any) => any) => (req: any, server?: any): any => {
  const { end } = openHeadRequest(req, false);
  // After Bun has taken the response
  const later = () => { setTimeout(end); };
  const out = run(req, server);
  if (typeof out.then === 'function') out.then(later, later);
  else later();
  return out;
};

/** Whether a handler only uses members of `ctx` that every engine has on its fast path. `false` when it gives `ctx` away. */
const usesOnlyUwsContextApi = (src: string, params = /^(?:async\s*)?(?:function\s*[\w$]*\s*)?\(\s*([a-zA-Z_$][\w$]*)\s*\)/, members = UWS_CTX_MEMBERS): boolean => {
  const m = src.match(params)
    || src.match(/^(?:async\s*)?([a-zA-Z_$][\w$]*)\s*=>/);
  if (!m || /\barguments\b/.test(src)) return false;
  const escaped = m[1]!.replace(/\$/g, '\\$');
  const uses = src.slice(m[0].length).matchAll(new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${escaped}(?![\\w$])(?:\\s*\\??\\.\\s*([\\w$]+))?`, 'g'));
  for (const u of uses) {
    if (u[1] === undefined || !members.has(u[1])) return false;
  }
  return keepsContext(src.slice(m[0].length), m[1]!, members);
};

const CTX_AND_NEXT_RE = /^(?:async\s*)?(?:function\s*[\w$]*\s*)?\(\s*([a-zA-Z_$][\w$]*)\s*(?:,\s*[a-zA-Z_$][\w$]*\s*)?\)/;

/** Whether a handler can look at `ctx.req`, itself or in a helper that gets `ctx`. */
const readsRequest = (handler: Function): boolean => {
  // The validator of a route schema only reads headers, params, query and body
  if ((handler as any).__routeSchemas || isTrulyZeroArg(handler)) return false;
  const src = Function.prototype.toString.call(handler);
  return /\breq\b/.test(src) || !usesOnlyUwsContextApi(src, CTX_AND_NEXT_RE, NO_URL_CTX_MEMBERS);
};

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
    const runDefers = (ctx: Context, resVal: Response): Response | Promise<Response> => {
      if (ctx._defers) {
        const dp = ctx._runDefers();
        if (dp && typeof (dp as any).then === 'function') {
          const done = () => resVal;
          return (dp as Promise<void>).then(done, done);
        }
      }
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
        // Bun answers HEAD from a GET route too
        for (const m of method === 'GET' ? ['GET', 'HEAD'] : [method]) {
          const mList = skippedByMethod.get(m);
          if (mList) {
            for (let i = 0; i < mList.length; i++) {
              if (couldShadowSkippedRoute(normPath, mList[i]!)) return true;
            }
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

    const headPaths: string[] = [];
    for (const route of host.routes) {
      const normPath = normStatic(route.path);
      if (route.method === 'HEAD' || route.method === 'ALL') {
        headPaths.push(normPath);
      }
      const eligible =
        route.method !== 'ALL' &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        isBunRoutablePath(route.path) &&
        isEligibleHandlers(route.handlers) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic);
      if (!eligible) recordSkipped(route.method, normPath);
    }

    const deleteStaleEntry = (normPath: string, method: string) => {
      const existing = routes[normPath];
      if (!existing) return;
      if (method === 'ALL') {
        delete routes[normPath];
        return;
      }
      if (method in existing) {
        delete existing[method];
      }
      if (Object.keys(existing).length === 0) {
        delete routes[normPath];
      }
    };

    /** The path that a method has now, by the path without the names of its parameters. */
    const lastOfShape = new Map<string, string>();
    /** GET handlers that can look at the signal of the request. */
    const readsContext = new Set<Function>();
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
        isBunRoutablePath(route.path) &&
        isEligibleHandlers(route.handlers) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic) &&
        !isShadowed(route.method, normPath);

      if (!isEligible) {
        deleteStaleEntry(normPath, route.method);
        continue;
      }

      // The last of `/:id` and `/:name` wins, but Bun picks one of them by the order in which it got the paths
      if (normPath.includes(':')) {
        const shape = `${route.method} ${shapeOf(normPath)}`;
        const before = lastOfShape.get(shape);
        if (before !== undefined && before !== normPath) deleteStaleEntry(before, route.method);
        lastOfShape.set(shape, normPath);
      }

      let methodMap = routes[normPath];
      if (!methodMap) {
        methodMap = {};
        routes[normPath] = methodMap;
      }

      const paramNames = normPath.split('/').filter((part) => part.startsWith(':')).map((part) => part.slice(1));
      /** Whether the url of the request is not for this route: Bun matches the path as it was sent. */
      const hasOtherPath = (req: any): boolean => {
        const { params } = req;
        for (let i = 0; i < paramNames.length; i++) {
          if (isOtherPath(params[paramNames[i]!])) return true;
        }
        return false;
      };
      const viaFetch = (req: any, server?: any) => {
        req[TRUSTED_FRAMING] = true;
        return host.fetch(req, server);
      };
      const checked = (handle: () => any) => paramNames.length === 0 ? handle : (req: any, server?: any) => (hasOtherPath(req) ? viaFetch(req, server) : handle());

      if (isSingle && isPureStaticStringFn(rawHandler)) {
        const fixed = new Response(rawHandler());
        methodMap[route.method] = paramNames.length === 0 ? fixed : checked(() => fixed.clone());
        continue;
      }

      if (isSingle && isTrulyZeroArg(rawHandler)) {
        const isAsync = rawHandler.constructor?.name === 'AsyncFunction';
        const toFetchedRes = (out: any) => finishFetched(toZeroArgResponse(out));
        const settled = (out: any) => {
          try {
            return toFetchedRes(out);
          } catch (e) {
            return zeroArgErrorRes(e); // Not JSON, such as a BigInt
          }
        };
        methodMap[route.method] = checked(isAsync
          ? () => {
              try {
                const out = rawHandler();
                if (out && typeof out.then === 'function') {
                  return out.then(settled, zeroArgErrorRes);
                }
                return toFetchedRes(out);
              } catch (e) {
                return zeroArgErrorRes(e);
              }
            }
          : () => {
              try {
                const out = rawHandler();
                if (typeof out === 'string') return new Response(out);
                if (out instanceof Response) return finishFetched(out);
                if (out && typeof out.then === 'function') {
                  return out.then(settled, zeroArgErrorRes);
                }
                return toFetchedRes(out);
              } catch (e) {
                return zeroArgErrorRes(e);
              }
            });
        continue;
      }

      const compiledFn = host.compileHandler(route.handlers, false);
      const hasParams = paramNames.length > 0;
      const mayReadUrl = route.handlers.some((h: Function) => readsRequest(h));
      const errorRes = (e: any, ctx: Context) => {
        // The url was not looked at yet, and an invalid one would make this a 400 whatever `e` is
        if (!mayReadUrl && !isSingle) fixRequestUrl(ctx.req);
        return ctxErrorRes(e, ctx);
      };
      let knownOrigin = '\n';
      const run = (req: any, server?: any) => {
        if (hasParams && hasOtherPath(req)) return viaFetch(req, server);
        // Bun accepts a `Host` that leaves no valid url, such as an empty one or `%`
        if (mayReadUrl && !req.url.startsWith(knownOrigin)) knownOrigin = fixRequestUrl(req) ?? knownOrigin;
        (req as any)[TRUSTED_FRAMING] = true;
        const ctx = new Context(false, hasParams ? req.params : undefined);
        ctx.req = req;
        ctx._peerSource = server;
        try {
          const out = finishFetched(compiledFn(ctx));
          if (out && typeof out.then === 'function') {
            return out.then(
              (v: Response) => {
                const fixed = finishFetched(v);
                return fixed === v ? runDefers(ctx, v) : fixed.then((r: Response) => runDefers(ctx, r));
              },
              (e: any) => runDefers(ctx, errorRes(e, ctx))
            );
          }
          return runDefers(ctx, out);
        } catch (e) {
          return runDefers(ctx, errorRes(e, ctx));
        }
      };
      const steps = isSingle || route.method === 'GET' || route.method === 'HEAD' ? undefined : rawHandler.__bodySteps;
      if (steps && !rawHandler.__responseFilter) {
        const { maxBodySize, onBody, onUnreadable } = steps;
        const handle = host.compileHandler(route.handlers.slice(1), false);
        methodMap[route.method] = (req: any, server?: any) => {
          if (hasParams && hasOtherPath(req)) return viaFetch(req, server);
          const { headers } = req;
          const length = headers.get('content-length');
          // Only a plain JSON body whose length Bun enforces and the route allows. `run` knows what to do with all others.
          if (
            headers.get('content-type') !== 'application/json' ||
            length === null || !BODY_LENGTH_RE.test(length) || !(Number(length) <= maxBodySize) ||
            headers.get('transfer-encoding') !== null
          ) return run(req, server);
          if (mayReadUrl && !req.url.startsWith(knownOrigin)) knownOrigin = fixRequestUrl(req) ?? knownOrigin;
          req[TRUSTED_FRAMING] = true;
          const ctx = new Context(false, hasParams ? req.params : undefined);
          ctx.req = req;
          ctx._peerSource = server;
          return req.text().then((text: string) => {
            let body: any;
            try {
              body = (ctx as any)._parseAndSanitizeJson(text, maxBodySize);
            } catch (e) {
              return onUnreadable(e);
            }
            try {
              const out = finishFetched(onBody(ctx, body, () => handle(ctx)));
              if (typeof out.then === 'function') {
                return out.then(
                  (v: any) => {
                    const fixed = finishFetched(v);
                    return fixed === v ? runDefers(ctx, v) : fixed.then((r: Response) => runDefers(ctx, r));
                  },
                  (e: any) => runDefers(ctx, errorRes(e, ctx))
                );
              }
              return runDefers(ctx, out);
            } catch (e) {
              return runDefers(ctx, errorRes(e, ctx));
            }
          }, onUnreadable);
        };
        continue;
      }
      methodMap[route.method] = route.method === 'HEAD' ? toHeadHandler(run) : run;
      if (route.method === 'GET') readsContext.add(run);
    }

    for (const path in routes) {
      const methodMap = routes[path]!;
      if (!methodMap.GET || methodMap.HEAD) continue;
      // Without a HEAD entry Bun uses the GET one, but a HEAD route that matches goes first on every other engine
      if (headPaths.some((p) => couldShadowSkippedRoute(path, p))) {
        methodMap.HEAD = (req: any, server?: any) => {
          req[TRUSTED_FRAMING] = true;
          return host.fetch(req, server);
        };
      } else if (readsContext.has(methodMap.GET)) {
        methodMap.HEAD = toHeadHandler(methodMap.GET);
      }
    }

    return Object.keys(routes).length > 0 ? routes : undefined;
}

/** A `Content-Length` above 0 that needs no more checks than its size. */
const BODY_LENGTH_RE = /^[1-9][0-9]{0,14}$/;

/** `Context` members that `UwsContext` implements with the same behaviour. */
const UWS_CTX_MEMBERS = new Set([
  'req', 'params', 'query', 'queryAll', 'ip', 'status', 'setHeader', 'getHeader', 'header',
  'json', 'text', 'html', 'bytes', 'redirect', 'rawBytes', 'rawText'
]);
/** For `readsRequest()`: `ctx.body` is what the validator made of the body. */
const NO_URL_CTX_MEMBERS = new Set(['body', ...UWS_CTX_MEMBERS]);

/**
 * The one middleware that can run on the fast path: it only sets `ctx._headers`. Other middleware may use any part of
 * `ctx`, and its source does not show what the functions that it calls do with it.
 */
const isSecurityHeaders = (fn: any): boolean => fn?.__isSecurityHeaders === true;

/** After a body schema the body is parsed already, and reading it again as text fails on every engine. */
const UWS_CTX_MEMBERS_WITH_BODY = new Set(['body', ...UWS_CTX_MEMBERS].filter((name) => name !== 'rawBytes' && name !== 'rawText'));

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
      !host.groupMiddleware.every(isSecurityHeaders) ||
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
      validate?: Function;
      responseFilter?: Function;
      before?: Function[];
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
        // Bun answers HEAD from a GET route too
        for (const m of method === 'GET' ? ['GET', 'HEAD'] : [method]) {
          const mList = skippedByMethod.get(m);
          if (mList) {
            for (let i = 0; i < mList.length; i++) {
              if (couldShadowSkippedRoute(normPath, mList[i]!)) return true;
            }
          }
        }
      }
      return false;
    };

    const isUwsMethodEligible = (method: string): boolean =>
      method === 'GET' ||
      method === 'HEAD' ||
      method === 'DELETE' ||
      method === 'OPTIONS' ||
      method === 'POST' ||
      method === 'PUT' ||
      method === 'PATCH';
    type UwsHandlers = Pick<UwsRouteEntry, 'validate' | 'responseFilter' | 'before' | 'compressRaw' | 'compressResponse'> & { rawHandler: any };
    const extractUwsHandlers = (route: any): UwsHandlers | null => {
      const hasBody = route.method === 'POST' || route.method === 'PUT' || route.method === 'PATCH';
      if (route.handlers.length > 1 && isSecurityHeaders(route.handlers[0]) && (hasBody || route.method === 'GET')) {
        const count = route.handlers.findIndex((h: any) => !isSecurityHeaders(h));
        const rest = count === -1 ? null : extractUwsHandlers({ ...route, handlers: route.handlers.slice(count) });
        return rest && !rest.compressRaw ? { ...rest, before: route.handlers.slice(0, count) } : null;
      }
      if (route.handlers.length === 1) {
        return { rawHandler: route.handlers[0] };
      }
      if (route.handlers.length === 2 && typeof route.handlers[0]?.__compressRaw === 'function') {
        return { rawHandler: route.handlers[1], compressRaw: route.handlers[0].__compressRaw, compressResponse: route.handlers[0].__compress };
      }
      if (
        route.handlers.length === 2 &&
        (route.handlers[0]?.__bodyOnly === true ? hasBody : route.handlers[0]?.__responseOnly === true && (hasBody || route.method === 'GET'))
      ) {
        const [schemas, rawHandler] = route.handlers;
        return { rawHandler, validate: schemas.__bodyOnly ? schemas : undefined, responseFilter: schemas.__responseFilter };
      }
      return null;
    };
    const isUwsCompatibleHandler = (rawH: any, method: string, validate?: Function): boolean => {
      if (typeof rawH !== 'function') return false;
      if (isPureStaticStringFn(rawH) || isTrulyZeroArg(rawH)) return true;
      try {
        const src = Function.prototype.toString.call(rawH);
        // A helper that receives ctx may use any Context API, and Tier 1 only implements some of them
        if (!usesOnlyUwsContextApi(src, undefined, validate ? UWS_CTX_MEMBERS_WITH_BODY : UWS_CTX_MEMBERS)) return false;
        // Body methods using ctx.req directly stay on Tier 2
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          if (/\breq\b/.test(src)) return false;
        }
        // Tier 1 does not read a body for these methods, but the other engines do
        if ((method === 'DELETE' || method === 'OPTIONS') && /\b(?:req|rawBytes|rawText)\b/.test(src)) return false;
        return true;
      } catch {
        return false;
      }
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
        isUwsCompatibleHandler(rawH, route.method, extracted.validate) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic);
      if (!eligible) recordSkipped(route.method, normPath);
    }

    for (const route of host.routes) {
      const normPath = normStatic(route.path);
      const extracted = extractUwsHandlers(route);
      const rawHandler = extracted?.rawHandler as any;
      const shape = shapeOf(normPath);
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
        isUwsCompatibleHandler(rawHandler, route.method, extracted.validate) &&
        !couldOverlapWsRoutes(host.wsRoutes, normPath, normStatic) &&
        !isShadowed(route.method, normPath);

      if (!isEligible) {
        if (route.method === 'ALL') {
          for (const [k, entry] of uwsMap) {
            if (shapeOf(entry.path) === shape) uwsMap.delete(k);
          }
        } else {
          uwsMap.delete(`${route.method}\0${shape}`);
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
      // The last of `/:id` and `/:name` wins, also over one for all methods, so it goes to the end
      uwsMap.delete(`${route.method}\0${shape}`);
      uwsMap.set(`${route.method}\0${shape}`, {
        method: route.method,
        path: normPath,
        paramNames,
        rawHandler,
        isPureStaticString: !extracted!.compressRaw && isPureStaticStringFn(rawHandler),
        isTrulyZeroArg: isTrulyZeroArg(rawHandler),
        usesIp: flags.usesIp,
        usesHeaders: flags.usesHeaders,
        usesReq: flags.usesReq,
        ...(extracted!.validate ? { validate: extracted!.validate } : {}),
        ...(extracted!.responseFilter ? { responseFilter: extracted!.responseFilter } : {}),
        ...(extracted!.before ? { before: extracted!.before } : {}),
        ...(extracted!.compressRaw ? { compressRaw: extracted!.compressRaw, compressResponse: extracted!.compressResponse } : {})
      });
    }

    const uwsRoutes = Array.from(uwsMap.values());
    return uwsRoutes.length > 0 ? uwsRoutes : undefined;

}
