import type { Middleware } from '../core/context';
import { keepFetched } from '../core/fetched';
import { requestOf } from '../core/head-request';

/** Configuration and type contract for `CorsOptions`. */
export interface CorsOptions {
  origin?: string | string[] | RegExp | ((origin: string) => boolean);
  methods?: string | string[];
  credentials?: boolean;
  allowedHeaders?: string | string[];
  exposedHeaders?: string | string[];
  /** Preflight cache duration in seconds (`Access-Control-Max-Age`). */
  maxAge?: number;
}

const appendVaryOrigin = (headers: Headers) => {
  const existing = headers.get('Vary');
  if (!existing) {
    headers.set('Vary', 'Origin');
  } else if (!existing.toLowerCase().split(',').some((v) => v.trim() === 'origin')) {
    headers.set('Vary', `${existing}, Origin`);
  }
};

const mutateResponseHeaders = (r: Response, apply: (h: Headers) => void): Response => {
  try {
    apply(r.headers);
    return r;
  } catch (err) {
    if (err instanceof TypeError) {
      const headers = new Headers(r.headers);
      apply(headers);
      const isNullBody = r.status === 204 || r.status === 205 || r.status === 304;
      return keepFetched(r, new Response(isNullBody ? null : r.body, {
        status: r.status,
        statusText: r.statusText,
        headers
      }));
    }
    throw err;
  }
};

/** BareJS exported `cors`. */
export const cors = (options: CorsOptions = {}): ((ctx: any, next: any) => Promise<any> | any) => {
  const originOpt = options.origin ?? '*';
  const methods = Array.isArray(options.methods)
    ? options.methods.join(',')
    : (options.methods || 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  const allowHeaders = Array.isArray(options.allowedHeaders)
    ? options.allowedHeaders.join(', ')
    : (options.allowedHeaders || 'Content-Type, Authorization');
  const exposeHeaders = Array.isArray(options.exposedHeaders)
    ? options.exposedHeaders.join(', ')
    : options.exposedHeaders;
  const maxAgeStr = typeof options.maxAge === 'number' && Number.isFinite(options.maxAge) && options.maxAge >= 0
    ? String(Math.floor(options.maxAge))
    : undefined;
  const credentials = options.credentials === true;

  const ensureCtxVaryOrigin = (ctx: any) => {
    const existing = ctx._headers?.['vary'];
    if (existing === 'Origin') return;
    if (!existing) {
      ctx.setHeader('Vary', 'Origin');
    } else if (!existing.toLowerCase().split(',').map((s: string) => s.trim()).includes('origin')) {
      ctx.setHeader('Vary', `${existing}, Origin`);
    }
  };

  // Fast-path for static string origin
  if (typeof originOpt === 'string') {
    if (originOpt === '') {
      const mw: Middleware = (ctx, next) => {
        if (requestOf(ctx).method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'Vary': 'Origin' } });
        }
        ctx.setHeader('Vary', 'Origin');
        const res = next?.();
        if (res && typeof (res as any).then === 'function') {
          return (res as Promise<any>).then((r) => {
            if (r instanceof Response) return mutateResponseHeaders(r, appendVaryOrigin);
            ensureCtxVaryOrigin(ctx);
            return r;
          });
        }
        if (res instanceof Response) return mutateResponseHeaders(res, appendVaryOrigin);
        ensureCtxVaryOrigin(ctx);
        return res;
      };
      (mw as any).__isCors = true;
      return mw;
    }
    const allowCreds = credentials && originOpt !== '*';
    const preflightHeaders: Record<string, string> = {
      'Access-Control-Allow-Origin': originOpt,
      'Access-Control-Allow-Methods': methods,
      'Access-Control-Allow-Headers': allowHeaders
    };
    if (originOpt !== '*') preflightHeaders['Vary'] = 'Origin';
    if (allowCreds) preflightHeaders['Access-Control-Allow-Credentials'] = 'true';
    if (maxAgeStr !== undefined) preflightHeaders['Access-Control-Max-Age'] = maxAgeStr;
    const preflightInit = { status: 204, headers: preflightHeaders };

    const applyStaticHeaders = (h: Headers) => {
      h.set('Access-Control-Allow-Origin', originOpt);
      h.set('Access-Control-Allow-Methods', methods);
      if (originOpt !== '*') appendVaryOrigin(h);
      if (allowCreds) h.set('Access-Control-Allow-Credentials', 'true');
      if (exposeHeaders) h.set('Access-Control-Expose-Headers', exposeHeaders);
    };

    const mw: Middleware = (ctx, next) => {
      if (requestOf(ctx).method === 'OPTIONS') {
        return new Response(null, preflightInit);
      }
      ctx.setHeader('Access-Control-Allow-Origin', originOpt);
      ctx.setHeader('Access-Control-Allow-Methods', methods);
      if (originOpt !== '*') ctx.setHeader('Vary', 'Origin');
      if (allowCreds) ctx.setHeader('Access-Control-Allow-Credentials', 'true');
      if (exposeHeaders) ctx.setHeader('Access-Control-Expose-Headers', exposeHeaders);

      const res = next?.();
      if (res && typeof (res as any).then === 'function') {
        return (res as Promise<any>).then((r) => {
          if (r instanceof Response) {
            return mutateResponseHeaders(r, applyStaticHeaders);
          } else if (originOpt !== '*') {
            ensureCtxVaryOrigin(ctx);
          }
          return r;
        });
      }
      if (res instanceof Response) {
        return mutateResponseHeaders(res, applyStaticHeaders);
      } else if (originOpt !== '*') {
        ensureCtxVaryOrigin(ctx);
      }
      return res;
    };
    (mw as any).__isCors = true;
    return mw;
  }

  // Dynamic origin (array, RegExp, or function)
  const allowedSet = Array.isArray(originOpt) ? new Set(originOpt) : null;
  const originRegex = originOpt instanceof RegExp ? originOpt : null;
  const resolveOrigin = (reqOrigin: string | null): string | null => {
    if (!reqOrigin) return null;
    if (allowedSet) return allowedSet.has(reqOrigin) ? reqOrigin : null;
    if (originRegex) {
      originRegex.lastIndex = 0;
      return originRegex.test(reqOrigin) ? reqOrigin : null;
    }
    const ok: unknown = (originOpt as (o: string) => boolean)(reqOrigin);
    if (ok && typeof (ok as any).then === 'function') {
      // A pending promise is truthy: treating it as a match would allow every origin.
      (ok as Promise<unknown>).then(undefined, () => {});
      throw new TypeError('[BareJS] cors({ origin }) must return a boolean, not a Promise');
    }
    return ok ? reqOrigin : null;
  };

  const mw: Middleware = (ctx, next) => {
    const matched = resolveOrigin(requestOf(ctx).headers.get('origin'));
    if (requestOf(ctx).method === 'OPTIONS') {
      const h: Record<string, string> = {
        'Access-Control-Allow-Methods': methods,
        'Access-Control-Allow-Headers': allowHeaders,
        'Vary': 'Origin'
      };
      if (matched) h['Access-Control-Allow-Origin'] = matched;
      if (credentials && matched) h['Access-Control-Allow-Credentials'] = 'true';
      if (maxAgeStr !== undefined) h['Access-Control-Max-Age'] = maxAgeStr;
      return new Response(null, { status: 204, headers: h });
    }

    ctx.setHeader('Vary', 'Origin');
    ctx.setHeader('Access-Control-Allow-Methods', methods);
    if (matched) {
      ctx.setHeader('Access-Control-Allow-Origin', matched);
      if (credentials) ctx.setHeader('Access-Control-Allow-Credentials', 'true');
    } else if (ctx._headers) {
      const nextHeaders = Object.assign(Object.create(null), ctx._headers);
      for (const k of Object.keys(nextHeaders)) {
        const lower = k.toLowerCase();
        if (lower === 'access-control-allow-origin' || lower === 'access-control-allow-credentials') {
          delete nextHeaders[k];
        }
      }
      ctx._headers = nextHeaders;
    }
    if (exposeHeaders) ctx.setHeader('Access-Control-Expose-Headers', exposeHeaders);

    const applyDynamicHeaders = (h: Headers) => {
      appendVaryOrigin(h);
      h.set('Access-Control-Allow-Methods', methods);
      if (matched) {
        h.set('Access-Control-Allow-Origin', matched);
        if (credentials) h.set('Access-Control-Allow-Credentials', 'true');
      } else {
        h.delete('Access-Control-Allow-Origin');
        h.delete('Access-Control-Allow-Credentials');
      }
      if (exposeHeaders) h.set('Access-Control-Expose-Headers', exposeHeaders);
    };

    const res = next?.();
    if (res && typeof (res as any).then === 'function') {
      return (res as Promise<any>).then((r) => {
        if (r instanceof Response) {
          return mutateResponseHeaders(r, applyDynamicHeaders);
        }
        ensureCtxVaryOrigin(ctx);
        return r;
      });
    }
    if (res instanceof Response) {
      return mutateResponseHeaders(res, applyDynamicHeaders);
    }
    ensureCtxVaryOrigin(ctx);
    return res;
  };
  (mw as any).__isCors = true;
  return mw;
};