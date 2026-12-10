import type { Middleware } from '../core/context';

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
        if (ctx.req.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: { 'Vary': 'Origin' } });
        }
        ctx.setHeader('Vary', 'Origin');
        const res = next?.();
        if (res && typeof (res as any).then === 'function') {
          return (res as Promise<any>).then((r) => {
            if (r instanceof Response) appendVaryOrigin(r.headers);
            else ensureCtxVaryOrigin(ctx);
            return r;
          });
        }
        if (res instanceof Response) appendVaryOrigin(res.headers);
        else ensureCtxVaryOrigin(ctx);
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

    const mw: Middleware = (ctx, next) => {
      if (ctx.req.method === 'OPTIONS') {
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
            r.headers.set('Access-Control-Allow-Origin', originOpt);
            r.headers.set('Access-Control-Allow-Methods', methods);
            if (originOpt !== '*') appendVaryOrigin(r.headers);
            if (allowCreds) r.headers.set('Access-Control-Allow-Credentials', 'true');
            if (exposeHeaders) r.headers.set('Access-Control-Expose-Headers', exposeHeaders);
          } else if (originOpt !== '*') {
            ensureCtxVaryOrigin(ctx);
          }
          return r;
        });
      }
      if (res instanceof Response) {
        res.headers.set('Access-Control-Allow-Origin', originOpt);
        res.headers.set('Access-Control-Allow-Methods', methods);
        if (originOpt !== '*') appendVaryOrigin(res.headers);
        if (allowCreds) res.headers.set('Access-Control-Allow-Credentials', 'true');
        if (exposeHeaders) res.headers.set('Access-Control-Expose-Headers', exposeHeaders);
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
    return (originOpt as (o: string) => boolean)(reqOrigin) ? reqOrigin : null;
  };

  const mw: Middleware = (ctx, next) => {
    const matched = resolveOrigin(ctx.req.headers.get('origin'));
    if (ctx.req.method === 'OPTIONS') {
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
    }
    if (exposeHeaders) ctx.setHeader('Access-Control-Expose-Headers', exposeHeaders);

    const res = next?.();
    if (res && typeof (res as any).then === 'function') {
      return (res as Promise<any>).then((r) => {
        if (r instanceof Response) {
          appendVaryOrigin(r.headers);
          r.headers.set('Access-Control-Allow-Methods', methods);
          if (matched) {
            r.headers.set('Access-Control-Allow-Origin', matched);
            if (credentials) r.headers.set('Access-Control-Allow-Credentials', 'true');
          } else {
            r.headers.delete('Access-Control-Allow-Origin');
            r.headers.delete('Access-Control-Allow-Credentials');
          }
          if (exposeHeaders) r.headers.set('Access-Control-Expose-Headers', exposeHeaders);
        } else {
          ensureCtxVaryOrigin(ctx);
        }
        return r;
      });
    }
    if (res instanceof Response) {
      appendVaryOrigin(res.headers);
      res.headers.set('Access-Control-Allow-Methods', methods);
      if (matched) {
        res.headers.set('Access-Control-Allow-Origin', matched);
        if (credentials) res.headers.set('Access-Control-Allow-Credentials', 'true');
      } else {
        res.headers.delete('Access-Control-Allow-Origin');
        res.headers.delete('Access-Control-Allow-Credentials');
      }
      if (exposeHeaders) res.headers.set('Access-Control-Expose-Headers', exposeHeaders);
    } else {
      ensureCtxVaryOrigin(ctx);
    }
    return res;
  };
  (mw as any).__isCors = true;
  return mw;
};