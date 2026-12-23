import { Context } from './context';
import type { RadixNode } from './radix';
import { extractPeerIp } from './proxy-ip';

/** Configuration and type contract for `InterpretedFetchDeps`. */
export interface InterpretedFetchDeps {
  tree: RadixNode;
  trustProxyBox: { val: boolean | string[] };
  isLog: boolean;
  emitStructuredLog?: (method: string, rawUrl: string, status: number, durationMs: number, peerIp?: unknown) => void;
  runGlobalOptions?: (ctx: Context) => Promise<Response | undefined>;
  runStatic?: (ctx: Context) => Promise<Response | undefined>;
  hNotFound: (ctx?: any) => any;
  formatNotFound?: (val: any, ctx: Context) => Response;
  hError: (err: any, ctx: Context) => Response | Promise<Response>;
  applyCtxHeaders: (res: Response, ctx: Context) => Response;
  apply404Cors?: (res: Response, ctx: Context) => Response;
}

/**
 * Interpreted (No-JIT) request dispatcher used automatically when dynamic code evaluation
 * (`new Function`) is disallowed by CSP or V8 flags (`--disallow-code-generation-from-strings`).
 */
export function createInterpretedFetch(deps: InterpretedFetchDeps): (req: Request, peerIp?: any) => Promise<Response> {
  const {
    tree,
    trustProxyBox,
    isLog,
    emitStructuredLog,
    runGlobalOptions,
    runStatic,
    hNotFound,
    formatNotFound,
    hError,
    applyCtxHeaders,
    apply404Cors
  } = deps;

  const defaultFormatNotFound = (val: any, ctx: Context): Response => {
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
  const fmtNf = formatNotFound ?? defaultFormatNotFound;

  return async (req: Request, peerIp?: any): Promise<Response> => {
    const url = req.url;
    const s = url.indexOf('/', 8);
    const q = s === -1 ? -1 : url.indexOf('?', s);
    const rawSlice = s === -1 ? '/' : (q === -1 ? url.slice(s) : url.slice(s, q));
    const collapsed = rawSlice.indexOf('//') !== -1 ? rawSlice.replace(/\/+/g, '/') : rawSlice;
    const rawPath = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
    const ctx = new Context(trustProxyBox.val);
    ctx.req = req;
    ctx._peerSource = peerIp;
    const start = isLog ? performance.now() : 0;
    const doLog = isLog
      ? emitStructuredLog
        ? (status: number) => emitStructuredLog(req.method, url, status, performance.now() - start, ctx._peerIp ?? extractPeerIp(req, peerIp))
        : (status: number) => {
            const duration = (performance.now() - start).toFixed(3);
            console.log(
              ` \x1b[90m${new Date().toLocaleTimeString()}\x1b[0m ` +
              `\x1b[1m\x1b[38;5;117m${req.method.padEnd(7)}\x1b[0m ` +
              `\x1b[38;5;250m${rawPath}\x1b[0m ` +
              `${status >= 400 ? '\x1b[33m' : '\x1b[32m'}${status}\x1b[0m ` +
              `\x1b[90m(${duration}ms)\x1b[0m`
            );
          }
      : undefined;

    try {
      const matched = tree.lookup(req.method, rawPath, 0, ctx);
      if (matched) {
        return await matched(ctx, doLog);
      }
      if (req.method === 'OPTIONS' && runGlobalOptions) {
        const optRes = await runGlobalOptions(ctx);
        if (optRes instanceof Response) {
          if (doLog) doLog(optRes.status);
          return optRes;
        }
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && runStatic) {
        const stRes = await runStatic(ctx);
        if (stRes instanceof Response) {
          if (doLog) doLog(stRes.status);
          return stRes;
        }
      }
      const nfOut = await hNotFound(ctx);
      const nfRes = fmtNf(nfOut, ctx);
      if (doLog) doLog(nfRes.status);
      return nfRes;
    } catch (e: any) {
      const errRes = await hError(e, ctx);
      if (doLog) doLog(errRes.status);
      return errRes;
    } finally {
      if (ctx._defers) await ctx._runDefers();
    }
  };
}
