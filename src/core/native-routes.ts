import { Context } from "./context";
import { isDevEnv, isProdEnv, isDebugUafEnv } from "./env";
import { extractPeerIp } from "./proxy-ip";
import { matchWsRoute, type WebSocketRouteHandler } from "./ws-match";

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

function isTrulyZeroArg(fn: unknown): fn is (...args: any[]) => any {
  if (typeof fn !== 'function' || fn.length !== 0) return false;
  const src = fn.toString();
  return ZERO_ARG_RE.test(src) && !/\barguments\b/.test(src);
}

function isPureStaticStringFn(fn: unknown): fn is () => string {
  return typeof fn === 'function' && fn.length === 0 && PURE_STATIC_STR_RE.test(fn.toString());
}

function toZeroArgResponse(out: any): Response {
  if (out instanceof Response) return out;
  if (typeof out === 'string') return new Response(out);
  return Response.json(out ?? null);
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
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };

    const skippedMethods = new Set<string>();
    for (const route of host.routes) {
      const rawH = route.handlers[0] as any;
      const eligible =
        route.method !== 'ALL' &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        route.handlers.length === 1 &&
        !rawH?.__idempotencyCommit &&
        !rawH?.__isDerive &&
        !rawH?.__isCors &&
        !matchWsRoute(host.wsRoutes, normStatic(route.path));
      if (!eligible) skippedMethods.add(route.method);
    }

    let count = 0;
    for (const route of host.routes) {
      if (route.method === 'ALL') continue;
      if (route.path.includes('*') || route.path.includes('?') || route.path.includes('(') || route.path.includes('{')) continue;
      if (route.handlers.length !== 1) continue;

      const rawHandler = route.handlers[0] as any;
      if (rawHandler?.__idempotencyCommit || rawHandler?.__isDerive || rawHandler?.__isCors) continue;

      const normPath = normStatic(route.path);
      if (matchWsRoute(host.wsRoutes, normPath)) continue;
      if (skippedMethods.has('ALL')) continue;
      if (normPath.includes(':') && skippedMethods.has(route.method)) continue;

      let methodMap = routes[normPath];
      if (!methodMap) {
        methodMap = {};
        routes[normPath] = methodMap;
      }

      if (isProd && isPureStaticStringFn(rawHandler)) {
        const res = new Response(rawHandler());
        methodMap[route.method] = route.method === 'HEAD'
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
        if (route.method === 'GET' && !methodMap['HEAD']) {
          methodMap['HEAD'] = new Response(null, { status: res.status, headers: res.headers });
        }
        count++;
        continue;
      }

      if (isProd && isTrulyZeroArg(rawHandler)) {
        const isAsync = rawHandler.constructor?.name === 'AsyncFunction';
        const isHead = route.method === 'HEAD';
        const toZeroRes = isHead
          ? (out: any) => {
              const r = toZeroArgResponse(out);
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
        count++;
        continue;
      }

      const compiledFn = host.compileHandler([rawHandler], false);
      const hasParams = normPath.includes(':');
      const isHeadRoute = route.method === 'HEAD';
      methodMap[route.method] = (req: any, server?: any) => {
        let ctx: Context;
        if (poolState.top > 0) {
          const slot = --poolState.top;
          ctx = pool[slot]!;
          pool[slot] = undefined;
        } else {
          ctx = new Context(false);
        }
        ctx.req = req;
        ctx._peerIp = extractPeerIp(req, server);
        if (hasParams) ctx.params = req.params;
        const finishRes = (v: Response) => isHeadRoute
          ? new Response(null, { status: v.status, statusText: v.statusText, headers: v.headers })
          : v;
        try {
          const out = compiledFn(ctx);
          if (out && typeof out.then === 'function') {
            return out.then(
              (v: Response) => {
                const finalV = finishRes(v);
                const dp = ctx._defers ? ctx._runDefers() : undefined;
                if (!ctx._detached && !ctx._poolDetached) {
                  ctx.reset(undefined as any);
                  if (poolState.top < maxPool) pool[poolState.top++] = ctx;
                }
                return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => finalV) : finalV;
              },
              (e: any) => {
                const dp = ctx._defers ? ctx._runDefers() : undefined;
                if (!ctx._detached && !ctx._poolDetached) {
                  ctx.reset(undefined as any);
                  if (poolState.top < maxPool) pool[poolState.top++] = ctx;
                }
                const errRes = zeroArgErrorRes(e);
                return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => errRes) : errRes;
              }
            );
          }
          const finalOut = finishRes(out);
          const dp = ctx._defers ? ctx._runDefers() : undefined;
          if (!ctx._detached && !ctx._poolDetached) {
            ctx.reset(undefined as any);
            if (poolState.top < maxPool) pool[poolState.top++] = ctx;
          }
          return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => finalOut) : finalOut;
        } catch (e) {
          const dp = ctx._defers ? ctx._runDefers() : undefined;
          if (!ctx._detached && !ctx._poolDetached) {
            ctx.reset(undefined as any);
            if (poolState.top < maxPool) pool[poolState.top++] = ctx;
          }
          const errRes = zeroArgErrorRes(e);
          return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => errRes) : errRes;
        }
      };
      count++;
    }

    return count > 0 ? routes : undefined;
}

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
      host.wsRoutes.size > 0 ||
      host.routes.length === 0
    ) {
      return undefined;
    }

    const uwsRoutes: Array<{
      method: string;
      path: string;
      paramNames: string[];
      rawHandler: Function;
      isPureStaticString: boolean;
      isTrulyZeroArg: boolean;
    }> = [];
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };

    const skippedMethods = new Set<string>();
    for (const route of host.routes) {
      const rawH = route.handlers[0] as any;
      const eligible =
        (route.method === 'GET' || route.method === 'HEAD' || route.method === 'DELETE' || route.method === 'OPTIONS') &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        route.handlers.length === 1 &&
        !rawH?.__idempotencyCommit &&
        !rawH?.__isDerive &&
        !rawH?.__isCors;
      if (!eligible) skippedMethods.add(route.method);
    }

    for (const route of host.routes) {
      if (route.method !== 'GET' && route.method !== 'HEAD' && route.method !== 'DELETE' && route.method !== 'OPTIONS') continue;
      if (route.path.includes('*') || route.path.includes('?') || route.path.includes('(') || route.path.includes('{')) continue;
      if (route.handlers.length !== 1) continue;

      const rawHandler = route.handlers[0] as any;
      if (rawHandler?.__idempotencyCommit || rawHandler?.__isDerive || rawHandler?.__isCors) continue;

      const normPath = normStatic(route.path);
      if (skippedMethods.has('ALL')) continue;
      if (normPath.includes(':') && skippedMethods.has(route.method)) continue;
      const paramNames: string[] = [];
      if (normPath.includes(':')) {
        const segs = normPath.split('/');
        for (let i = 0; i < segs.length; i++) {
          const seg = segs[i]!;
          if (seg.startsWith(':')) paramNames.push(seg.slice(1));
        }
      }

      uwsRoutes.push({
        method: route.method,
        path: normPath,
        paramNames,
        rawHandler,
        isPureStaticString: isPureStaticStringFn(rawHandler),
        isTrulyZeroArg: isTrulyZeroArg(rawHandler)
      });
    }

    return uwsRoutes.length > 0 ? uwsRoutes : undefined;

}
