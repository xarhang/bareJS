import { callSink, jsonLine, logPath } from "./log-sink";
import { fixRequestUrl } from './route-path';
import { openHeadRequest } from './head-request';
import { Context, TRUSTED_FRAMING } from "./context";
import { RadixNode } from "./radix";
import { isDevEnv } from "./env";
import { readsFormOf } from "../utils/form-params";
import { readsWholeBodyOf } from "./whole-body";
import type { WebSocketRouteHandler, WsMatchResult, WsUpgradeResult } from "./ws-match";
import { wrapDenoWsFetch } from "./ws-adapter";
import { createInterpretedFetch } from "./interpreted-fetch";
import { extractPeerIp } from "./proxy-ip";
import type { UseLogEntry, NotFoundResponse } from "./bare";
import { unshareResponse } from "./raw-body";
import { finishFetched, keepFetched } from "./fetched";
import { LazyContext, LazyReply, LazyRequest, ON_NODE } from "./lazy-request";

/** Configuration and type contract for `BareCompilerHost`. */
export interface BareCompilerHost {
  tree: RadixNode;
  routes: Array<{ method: string; path: string; handlers: any[] }>;
  groupMiddleware: any[];
  wsRoutes: Map<string, WebSocketRouteHandler>;
  _authorizeWs(matched: WsMatchResult, req: Request, peerIp?: any, runRequestHooks?: boolean): WsUpgradeResult | Promise<WsUpgradeResult>;
  requestHooks: Array<(...args: any[]) => any>;
  responseHooks: Array<(...args: any[]) => any>;
  _useLog: boolean;
  _logFormat: "pretty" | "json";
  _logSink?: (entry: UseLogEntry) => void;
  notFoundHandler: (ctx?: any) => NotFoundResponse;
  errorHandler: ((err: any, ctx: Context) => any) | null;
  _trustProxyBox: { val: boolean | string[] };
  hotFetch: ((req: Request, peerIp?: any) => any) | null;
  /** `hotFetch`, when it also takes a `LazyRequest`. */
  lazyFetch: ((req: any, peerIp?: any) => any) | null;
  compiled: boolean;
  fetch: (req: Request, peerIp?: any) => any;
  compileHandler(handlers: any[], ...args: any[]): any;
}

const ON_BUN = typeof (globalThis as any).Bun !== 'undefined';

let _canUseJit: boolean | undefined;
/** BareJS `canUseJit` helper function. */
export function canUseJit(): boolean {
  if (_canUseJit !== undefined) return _canUseJit;
  try {
    new Function('');
    _canUseJit = true;
  } catch {
    _canUseJit = false;
  }
  return _canUseJit;
}

/** BareJS `compileBareApp` helper function. */
export function compileBareApp(host: BareCompilerHost): void {

    const isLog = host._useLog;
    host.tree = new RadixNode();
    const explicitOptionsPaths = new Set<string>();
    const staticRoutesList: Array<{ path: string; method: string; fn: Function }> = [];
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };
    for (const route of host.routes) {
      if (route.method === 'OPTIONS') explicitOptionsPaths.add(route.path);
      const compiledFn = host.compileHandler(route.handlers, isLog);
      host.tree.insert(route.path, route.method, compiledFn);
      if (!route.path.includes(':') && !route.path.includes('*')) {
        staticRoutesList.push({ path: normStatic(route.path), method: route.method, fn: compiledFn });
      }
    }
    for (const route of host.routes) {
      if (route.method === 'OPTIONS' || explicitOptionsPaths.has(route.path)) continue;
      let lastCorsIdx = -1;
      for (let i = route.handlers.length - 1; i >= 0; i--) {
        if ((route.handlers[i] as any)?.__isCors && !host.groupMiddleware.includes(route.handlers[i])) {
          lastCorsIdx = i;
          break;
        }
      }
      if (lastCorsIdx !== -1) {
        explicitOptionsPaths.add(route.path);
        const preflightPipeline = [
          ...route.handlers.slice(0, lastCorsIdx + 1).filter((h: any, idx: number) => idx === lastCorsIdx || !h?.__isCors),
          () => new Response(null, { status: 204 })
        ];
        const preflightFn = host.compileHandler(preflightPipeline, isLog);
        host.tree.insert(route.path, 'OPTIONS', preflightFn);
        if (!route.path.includes(':') && !route.path.includes('*')) {
          staticRoutesList.push({ path: normStatic(route.path), method: 'OPTIONS', fn: preflightFn });
        }
      }
    }

    const tree = host.tree;
    const hNotFound = host.notFoundHandler;
    const customError = host.errorHandler;
    const applyCtxHeaders = (res: Response, ctx: Context): Response => {
      if (!ctx._headers && !ctx._setCookies) return res;
      if (LazyReply.adopt(res, ctx._headers, ctx._setCookies)) return res;
      res = unshareResponse(res, ON_BUN ? ctx.req : undefined);
      const applyTo = (headers: Headers, strict: boolean) => {
        if (ctx._headers) {
          for (const k in ctx._headers) {
            const val = ctx._headers[k];
            if (val === undefined) continue;
            if (!headers.has(k)) {
              if (strict) headers.set(k, val);
              else { try { headers.set(k, val); } catch { /* ignore invalid header values on error path */ } }
            } else if (k.toLowerCase() === 'vary') {
              const existing = headers.get('vary') || '';
              const parts = existing.toLowerCase().split(',').map((v) => v.trim());
              const toAdd = val.split(',').map((v) => v.trim()).filter((v) => v && !parts.includes(v.toLowerCase()));
              if (toAdd.length > 0) {
                const nextVary = existing ? `${existing}, ${toAdd.join(', ')}` : toAdd.join(', ');
                if (strict) headers.set('vary', nextVary);
                else { try { headers.set('vary', nextVary); } catch { /* ignore */ } }
              }
            }
          }
        }
        if (ctx._setCookies) {
          for (let i = 0; i < ctx._setCookies.length; i++) {
            if (strict) headers.append('Set-Cookie', ctx._setCookies[i]!);
            else { try { headers.append('Set-Cookie', ctx._setCookies[i]!); } catch { /* ignore */ } }
          }
        }
      };
      try {
        applyTo(res.headers, true);
        return res;
      } catch (err) {
        if (err instanceof TypeError) {
          const headers = new Headers(res.headers);
          applyTo(headers, false);
          const isNullBody = res.status === 204 || res.status === 205 || res.status === 304;
          return keepFetched(res, new Response(isNullBody ? null : res.body, {
            status: res.status,
            statusText: res.statusText,
            headers
          }));
        }
        return res;
      }
    };

    const formatCustomError = (res: any, ctx: Context, err: any): Response => {
      if (res instanceof Response) return applyCtxHeaders(res, ctx);
      const status = ctx._status >= 400 ? ctx._status : err?.status >= 400 && err.status < 600 ? err.status : 500;
      if (typeof res === 'string') return applyCtxHeaders(new Response(res, { status }), ctx);
      return applyCtxHeaders(Response.json(res ?? null, { status }), ctx);
    };

    const defaultErrorRes = (err: any, ctx: Context): Response => {
      if (err?.status >= 400 && err?.status < 500) {
        return applyCtxHeaders(Response.json({
          status: err.status,
          message: err.message || 'Bad Request'
        }, { status: err.status }), ctx);
      }
      const dev = isDevEnv();
      return applyCtxHeaders(Response.json({
        status: 500,
        message: dev ? (err?.message || "Internal Server Error") : "Internal Server Error",
        stack: dev ? err?.stack : undefined
      }, { status: 500 }), ctx);
    };

    const hError = (err: any, ctx: Context): Response | Promise<Response> => {
      if (customError) {
        try {
          // The `response` schema of the route is for the reply of its handler
          ctx._rFilter = undefined;
          const res = customError(err, ctx);
          if (res && typeof res.then === 'function') {
            return Promise.resolve(res).then((resolved: any) => formatCustomError(resolved, ctx, err)).catch((handlerErr: any) => defaultErrorRes(handlerErr, ctx));
          }
          return formatCustomError(res, ctx, err);
        } catch (handlerErr) {
          return defaultErrorRes(handlerErr, ctx);
        }
      }
      return defaultErrorRes(err, ctx);
    };

    const hoistedHandlers: Function[] = [];
    const handlerToName = new Map<Function, string>();
    const register = (h: Function) => {
      const existing = handlerToName.get(h);
      if (existing) return existing;
      const name = `h${hoistedHandlers.length}`;
      hoistedHandlers.push(h);
      handlerToName.set(h, name);
      return name;
    };

    const EMPTY_PARAMS = Object.freeze({});

    const hasIdem = host.routes.some((r: any) => r.handlers.some((h: any) => h?.__idempotencyCommit)) ||
      host.groupMiddleware.some((m: any) => m?.__idempotencyCommit);
    const idemCleanup = hasIdem
      ? `if (ctx._idempotencyKey) { if (ctx._idemInFlight) ctx._idemInFlight.delete(ctx._idempotencyKey); ctx._idempotencyKey = undefined; ctx._idemInFlight = undefined; }`
      : '';
    // A `Context` is never reused: code that still holds it after the reply must not touch another request
    const recycleBody = `
      ${idemCleanup ? `if (!ctx._detached && !ctx._poolDetached) { ${idemCleanup} }` : ''}
    `;

    const callSuffix = isLog ? '(ctx, doLog)' : '(ctx)';
    const useCompactEmit = host.routes.length > 16;
    const errArgs = `e, ctx${isLog ? ', doLog' : ''}`;
    const emitReleaseReturn = (resExpr: string) =>
      useCompactEmit
        ? `return _relRet(${resExpr}, ctx);`
        : `if (ctx._defers) {
          const _dp = ctx._runDefers();
          if (_dp && _dp.then) {
            const _done = () => { _recycle(ctx); return ${resExpr}; };
            return _dp.then(_done, _done);
          }
        }
        ${recycleBody}
        return ${resExpr};`;

    const handleErrCode = `const errRes = hError(e, ctx);
      if (errRes && errRes.then) return errRes.then((r) => { ${isLog ? 'doLog(r.status || 500);' : ''} ${emitReleaseReturn('r')} });
      ${isLog ? 'doLog(errRes.status || 500);' : ''}
      ${emitReleaseReturn('errRes')}`;

    const emitInvoke = (hName: string) =>
      useCompactEmit
        ? `out = ${hName}${callSuffix};
       if (out && out.then) return out.then((v) => _relRet(v, ctx), (e) => _onErr(${errArgs}));
       return _relRet(out, ctx);`
        : `out = ${hName}${callSuffix};
       if (out && out.then) return out.then((v) => { ${emitReleaseReturn('v')} }, (e) => { ${handleErrCode} });
       ${emitReleaseReturn('out')}`;

    const routerCode = tree.jitCompile(register, 0, 'url', 's', [], emitInvoke);

    let staticFastPathCode = '';
    if (staticRoutesList.length > 0) {
      const grouped = new Map<string, Map<string, string>>();
      for (const entry of staticRoutesList) {
        const hName = handlerToName.get(entry.fn);
        if (!hName) continue;
        let mMap = grouped.get(entry.path);
        if (!mMap) {
          mMap = new Map<string, string>();
          grouped.set(entry.path, mMap);
        }
        mMap.set(entry.method, hName);
      }
      if (grouped.size > 0) {
        let cases = '';
        for (const [p, mMap] of grouped) {
          let mCases = '';
          let allHandler: string | undefined;
          for (const [m, hName] of mMap) {
            if (m === 'ALL') {
              allHandler = hName;
            } else {
              mCases += `case ${JSON.stringify(m)}: ${emitInvoke(hName)}\n`;
            }
          }
          if (allHandler) {
            mCases += `default: ${emitInvoke(allHandler)}\n`;
          }
          cases += `case ${JSON.stringify(p)}:\n  switch (method) {\n  ${mCases}  }\n  break;\n`;
        }
        staticFastPathCode = `switch (rawPath) {\n${cases}}`;
      }
    }

    const hNames = hoistedHandlers.map((_, i) => `h${i}`);

    const hasGlobalMw = host.groupMiddleware.length > 0;
    const runGlobalOptions = hasGlobalMw
      ? async (ctx: Context) => {
          const mws = host.groupMiddleware;
          const dispatch = async (idx: number): Promise<Response | undefined> => {
            if (idx >= mws.length) return undefined;
            let nextCalled = false;
            let downstreamRes: Response | undefined;
            const r = await mws[idx](ctx, () => {
              nextCalled = true;
              return dispatch(idx + 1).then((res) => {
                downstreamRes = res;
                return res;
              });
            });
            if (r instanceof Response) return applyCtxHeaders(r, ctx);
            if (downstreamRes instanceof Response) return downstreamRes;
            if (!nextCalled) return dispatch(idx + 1);
            return undefined;
          };
          return dispatch(0);
        }
      : undefined;
    const optionsFallback = hasGlobalMw
      ? `if (method === 'OPTIONS') {
          out = runGlobalOptions(ctx);
          if (out && out.then) {
            return out.then((v) => {
              if (v instanceof Response) { ${isLog ? 'doLog(v.status);' : ''} ${emitReleaseReturn('v')} }
              const nfOut = hNotFound(ctx);
              if (nfOut && nfOut.then) {
                return nfOut.then(
                  (nv) => {
                    const nfRes = formatNotFound(nv, ctx);
                    ${isLog ? 'doLog(nfRes.status);' : ''}
                    ${emitReleaseReturn('nfRes')}
                  },
                  (e) => { ${handleErrCode} }
                );
              }
              const nfRes = formatNotFound(nfOut, ctx);
              ${isLog ? 'doLog(nfRes.status);' : ''}
              ${emitReleaseReturn('nfRes')}
            }, (e) => {
              ${handleErrCode}
            });
          }
        }`
      : '';

    const hasStaticMw = host.groupMiddleware.some((m: any) => m.__isStatic);
    const runStatic = hasStaticMw
      ? async (ctx: Context) => {
          (ctx as any)._isStaticFallback = true;
          const mws = host.groupMiddleware;
          const dispatch = async (idx: number): Promise<Response | undefined> => {
            if (idx >= mws.length) return undefined;
            let nextCalled = false;
            let downstreamRes: Response | undefined;
            const r = await mws[idx](ctx, () => {
              nextCalled = true;
              return dispatch(idx + 1).then((res) => {
                downstreamRes = res;
                return res;
              });
            });
            if (r instanceof Response) return applyCtxHeaders(r, ctx);
            if (downstreamRes instanceof Response) return downstreamRes;
            if (!nextCalled) return dispatch(idx + 1);
            return undefined;
          };
          try {
            return await dispatch(0);
          } finally {
            (ctx as any)._isStaticFallback = false;
          }
        }
      : undefined;

    const staticFallback = hasStaticMw
      ? `if (method === 'GET' || method === 'HEAD') {
          out = runStatic(ctx);
          if (out && out.then) {
            return out.then((v) => {
              if (v instanceof Response) { ${isLog ? 'doLog(v.status);' : ''} ${emitReleaseReturn('v')} }
              const nfOut = hNotFound(ctx);
              if (nfOut && nfOut.then) {
                return nfOut.then(
                  (nv) => {
                    const nfRes = formatNotFound(nv, ctx);
                    ${isLog ? 'doLog(nfRes.status);' : ''}
                    ${emitReleaseReturn('nfRes')}
                  },
                  (e) => { ${handleErrCode} }
                );
              }
              const nfRes = formatNotFound(nfOut, ctx);
              ${isLog ? 'doLog(nfRes.status);' : ''}
              ${emitReleaseReturn('nfRes')}
            }, (e) => {
              ${handleErrCode}
            });
          }
        }`
      : '';

    const globalCorsMws = host.groupMiddleware.filter((m: any) => m?.__isCors || m?.__isSecurityHeaders);
    const apply404Cors = globalCorsMws.length > 0
      ? (res: Response, ctx: Context): Response => {
          for (let i = 0; i < globalCorsMws.length; i++) {
            try { globalCorsMws[i](ctx, () => res); } catch {}
          }
          return applyCtxHeaders(res, ctx);
        }
      : undefined;
    const formatNotFound = (val: any, ctx: Context): Response => {
      let rawNf: Response;
      if (val instanceof Response) {
        rawNf = val;
      } else if (typeof val === 'string') {
        const st = ctx._status !== 200 ? ctx._status : 404;
        rawNf = new Response(val, { status: st, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      } else {
        const st =
          val && typeof val === 'object' && typeof val.status === 'number' && val.status >= 100 && val.status <= 599
            ? val.status
            : (ctx._status !== 200 ? ctx._status : 404);
        rawNf = Response.json(val ?? { status: st, message: 'Not Found' }, { status: st });
      }
      return apply404Cors ? apply404Cors(rawNf, ctx) : applyCtxHeaders(rawNf, ctx);
    };

    const trustProxyBox = host._trustProxyBox;
    const emitStructuredLog = isLog && (host._logFormat === 'json' || host._logSink !== undefined)
      ? (method: string, rawUrl: string, status: number, durationMs: number, peerIp?: unknown) => {
          const idx = rawUrl.indexOf('/', 8);
          const qIdx = idx === -1 ? -1 : rawUrl.indexOf('?', idx);
          const path = idx === -1 ? '/' : (qIdx === -1 ? rawUrl.slice(idx) : rawUrl.slice(idx, qIdx));
          const ip = typeof peerIp === 'string' && peerIp ? peerIp : undefined;
          const entry: UseLogEntry = {
            level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
            timestamp: new Date().toISOString(),
            method,
            path,
            status,
            durationMs: Number(durationMs.toFixed(3)),
            ...(ip ? { ip } : {})
          };
          if (host._logSink) callSink(host._logSink, entry);
          else console.log(jsonLine(entry));
        }
      : undefined;
    const args = ['Context', ...(ON_NODE ? ['LazyContext', 'LazyRequest'] : []), 'hNotFound', 'formatNotFound', 'hError', 'applyCtxHeaders', 'EMPTY_PARAMS', 'trustProxyBox', 'extractPeerIp', ...(emitStructuredLog ? ['emitStructuredLog'] : isLog ? ['logPath'] : []), ...(hasGlobalMw ? ['runGlobalOptions'] : []), ...(hasStaticMw ? ['runStatic'] : []), ...(apply404Cors ? ['apply404Cors'] : []), ...hNames];
    const values = [Context, ...(ON_NODE ? [LazyContext, LazyRequest] : []), hNotFound, formatNotFound, hError, applyCtxHeaders, EMPTY_PARAMS, trustProxyBox, extractPeerIp, ...(emitStructuredLog ? [emitStructuredLog] : isLog ? [logPath] : []), ...(hasGlobalMw ? [runGlobalOptions] : []), ...(hasStaticMw ? [runStatic] : []), ...(apply404Cors ? [apply404Cors] : []), ...hoistedHandlers];

    const logInit = isLog
      ? emitStructuredLog
        ? `
    const start = performance.now();
    const doLog = (status) => emitStructuredLog(method, req.url, status, performance.now() - start, extractPeerIp(req, peerIp));`
        : `
    const start = performance.now();
    const doLog = (status) => {
      const duration = (performance.now() - start).toFixed(3);
      console.log(
        \` \\x1b[90m\${new Date().toLocaleTimeString()}\\x1b[0m \` +
        \`\\x1b[1m\\x1b[38;5;117m\${method.padEnd(7)}\\x1b[0m \` +
        \`\\x1b[38;5;250m\${logPath(req.url)}\\x1b[0m \` +
        \`\${status >= 400 ? '\\x1b[33m' : '\\x1b[32m'}\${status}\\x1b[0m \` +
        \`\\x1b[90m(\${duration}ms)\\x1b[0m\`
      );
    };`
      : '';

    const compactHelpers = `
  const _recycle = (ctx) => { ${recycleBody} };${
      useCompactEmit
        ? `
  const _relRet = (v, ctx) => {
    if (ctx._defers) {
      const _dp = ctx._runDefers();
      if (_dp && _dp.then) {
        const _done = () => { _recycle(ctx); return v; };
        return _dp.then(_done, _done);
      }
    }
    _recycle(ctx);
    return v;
  };
  const _onErr = (${errArgs}) => { ${handleErrCode} };`
        : ''
    }`;
    const fnBody = `${compactHelpers}
  return function(req, peerIp) {
    const url = req.url;
    let s = url.indexOf('/', 8);
    const q = s === -1 ? -1 : url.indexOf('?', s);
    let urlLen = q === -1 ? url.length : q;
    if (s !== -1 && urlLen > s + 1 && url.charCodeAt(urlLen - 1) === 47) urlLen--;
    ${staticFastPathCode ? "const rawPath = s === -1 ? '/' : url.slice(s, urlLen);" : ''}
    if (s !== -1) s++;
    else s = urlLen;

    const method = req.method;
    const ctx = ${ON_NODE ? 'req instanceof LazyRequest ? new LazyContext(trustProxyBox.val, req) : ' : ''}new Context(trustProxyBox.val);
    let out;
    ${logInit}

    try {
      ${ON_NODE ? 'if (ctx._lazy === undefined) ' : ''}ctx.req = req;
      ctx._peerSource = peerIp;

      ${staticFastPathCode}

      ${routerCode}

      ${optionsFallback}

      ${staticFallback}

      const nfOut = hNotFound(ctx);
      if (nfOut && nfOut.then) {
        return nfOut.then(
          (nv) => {
            const nfRes = formatNotFound(nv, ctx);
            ${isLog ? 'doLog(nfRes.status);' : ''}
            ${emitReleaseReturn('nfRes')}
          },
          (e) => { ${handleErrCode} }
        );
      }
      const nfRes = formatNotFound(nfOut, ctx);
      ${isLog ? 'doLog(nfRes.status);' : ''}
      ${emitReleaseReturn('nfRes')}

    } catch (e) {
      ${handleErrCode}
    }
  };
`;

    const compiledFetch = canUseJit()
      ? new Function(...args, fnBody)(...values)
      : createInterpretedFetch({
          tree: host.tree,
          trustProxyBox: host._trustProxyBox,
          isLog,
          emitStructuredLog,
          runGlobalOptions,
          runStatic,
          hNotFound,
          formatNotFound,
          hError,
          applyCtxHeaders,
          apply404Cors
        });
    const denoUpgrade = (globalThis as any).Deno?.upgradeWebSocket;
    host.hotFetch = host.wsRoutes.size > 0 && typeof denoUpgrade === 'function'
      ? wrapDenoWsFetch(host.wsRoutes, denoUpgrade, compiledFetch, (m, req, peerIp) => host._authorizeWs(m, req, peerIp, false))
      : compiledFetch;
    if (host.routes.some((r) => r.method === 'GET' || r.method === 'HEAD' || r.method === 'ALL')) {
      const baseHotFetch = host.hotFetch!;
      const hasAnyHeadRoute = host.routes.some((r) => r.method === 'HEAD' || r.method === 'ALL');
      const hasAnyGetRoute = host.routes.some((r) => r.method === 'GET');
      const probeCtx = { params: {} } as unknown as Context;
      const strip = (r: Response) => {
        try { r.body?.cancel?.().catch?.(() => {}); } catch {}
        return new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
      };
      host.hotFetch = (req: Request, peerIp?: any) => {
        if (req.method !== 'HEAD') return baseHotFetch(req, peerIp);
        const onBunServer = ON_BUN && (req as any)[TRUSTED_FRAMING] === true;
        let asGet = false;
        if (hasAnyGetRoute) {
          const url = req.url;
          const s = url.indexOf('/', 8);
          const q = s === -1 ? -1 : url.indexOf('?', s);
          const rawPath = s === -1 ? '/' : (q === -1 ? url.slice(s) : url.slice(s, q));
          const hasExplicitHead = hasAnyHeadRoute && (
            tree.lookup('HEAD', rawPath, 0, probeCtx) !== null ||
            tree.lookup('ALL', rawPath, 0, probeCtx) !== null
          );
          if (!hasExplicitHead && tree.lookup('GET', rawPath, 0, probeCtx) !== null) {
            asGet = true;
            // Bun only knows the address of the request it created, not of this copy
            peerIp = extractPeerIp(req, peerIp);
          }
        }
        const head = openHeadRequest(req, asGet);
        const finish = (r: Response) => {
          if (onBunServer) {
            // Bun leaves out the body itself, and sends the length that it has. Without one it would say 0.
            setTimeout(head.end);
            return r;
          }
          const reply = strip(r);
          head.end();
          return reply;
        };
        const out = baseHotFetch(head.req, peerIp);
        return out && typeof (out as any).then === 'function' ? (out as Promise<Response>).then(finish) : finish(out);
      };
    }
    if (host.requestHooks.length > 0 || host.responseHooks.length > 0) {
      const innerFetch = host.hotFetch!;
      const reqHooks = host.requestHooks.slice();
      const resHooks = host.responseHooks.slice();
      const hasResHooks = resHooks.length > 0;
      const safeHookError = async (err: any, req: Request, ip?: string): Promise<Response> => {
        const errCtx = new Context(trustProxyBox.val);
        errCtx.req = req;
        errCtx._peerIp = ip;
        try {
          return await hError(err, errCtx);
        } catch {
          return new Response(JSON.stringify({ status: 500, message: 'Internal Server Error' }), {
            status: 500,
            headers: { 'content-type': 'application/json' }
          });
        }
      };
      const runResponseHooks = async (req: Request, res: Response, start: number, ip?: string): Promise<Response> => {
        if (!hasResHooks) return res;
        const durationMs = performance.now() - start;
        let cur = res;
        try {
          for (let i = 0; i < resHooks.length; i++) {
            const updated = await resHooks[i]!(req, cur, durationMs);
            if (updated instanceof Response) cur = updated;
          }
          return cur;
        } catch (err) {
          return safeHookError(err, req, ip);
        }
      };
      host.hotFetch = async (req: Request, peerIp?: any) => {
        const ip = extractPeerIp(req, peerIp);
        const start = hasResHooks ? performance.now() : 0;
        let res: Response | undefined;
        try {
          for (let i = 0; i < reqHooks.length; i++) {
            const maybeRes = await reqHooks[i]!(req, ip);
            if (maybeRes instanceof Response) {
              res = maybeRes;
              break;
            }
          }
        } catch (err) {
          res = await safeHookError(err, req, ip);
        }
        const finalRes: Response = res ?? await innerFetch(req, ip);
        return runResponseHooks(req, finalRes, start, ip);
      };
    }
    const dispatch = host.hotFetch!;
    /** The scheme and host, with the slash after it, of an earlier request whose url was valid. */
    let knownOrigin = '\n';
    host.hotFetch = (req: Request, peerIp?: any) => {
      const { url } = req;
      if (!url.startsWith(knownOrigin) || url.indexOf('//', 8) !== -1) knownOrigin = fixRequestUrl(req) ?? knownOrigin;
      readsFormOf(req);
      readsWholeBodyOf(req);
      const out: any = dispatch(req, peerIp);
      return out !== undefined && typeof out.then === 'function' ? out.then(finishFetched) : finishFetched(out);
    };
    // Hooks get the request object itself, and `HEAD` needs a changed copy
    host.lazyFetch = ON_NODE && canUseJit() && host.requestHooks.length === 0 && host.responseHooks.length === 0 ? host.hotFetch : null;
    host.compiled = true;
    host.fetch = host.hotFetch;
}
