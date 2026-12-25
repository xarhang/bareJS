import type { Middleware } from '../core/context';
import { keepFetched } from '../core/fetched';

/** Configuration and type contract for `SecurityHeadersOptions`. */
export interface SecurityHeadersOptions {
  /**
   * Sets `Content-Security-Policy`. Opt-in by default so HTML/JSX pages and Scalar `/docs` are never broken.
   * Pass `'strict-api'` for a hardened JSON API policy (`"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"`), or any custom CSP string.
   */
  contentSecurityPolicy?: string | 'strict-api' | false;
  /** Sets `X-Frame-Options` (default: `'DENY'`). Pass `false` to disable. */
  frameOptions?: 'DENY' | 'SAMEORIGIN' | false;
  /** Sets `Strict-Transport-Security` (default: `'max-age=31536000; includeSubDomains'`). Pass `false` to disable. */
  hsts?: string | false;
  /** Sets `Referrer-Policy` (default: `'strict-origin-when-cross-origin'`). Pass `false` to disable. */
  referrerPolicy?: string | false;
  /** Sets `X-Content-Type-Options: nosniff` (default: `true`). */
  noSniff?: boolean;
  /** Sets `Permissions-Policy` (default: `'geolocation=(), microphone=(), camera=()'`). Pass `false` to disable. */
  permissionsPolicy?: string | false;
  /**
   * Sets `Cross-Origin-Opener-Policy` (default: `'same-origin-allow-popups'` — protects against tabnabbing without breaking OAuth/payment popups).
   * Pass `'same-origin'` for strict isolation or `false` to disable.
   */
  crossOriginOpenerPolicy?: 'same-origin' | 'same-origin-allow-popups' | 'unsafe-none' | false;
  /**
   * Sets `Cross-Origin-Resource-Policy` (opt-in; omitted by default so cross-origin images/static assets are never unexpectedly blocked).
   * Pass `'same-origin'`, `'same-site'`, or `'cross-origin'` as needed.
   */
  crossOriginResourcePolicy?: 'same-origin' | 'same-site' | 'cross-origin' | false;
}

const STRICT_API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** BareJS exported `securityHeaders`. */
export const securityHeaders = (options: SecurityHeadersOptions = {}): Middleware => {
  const headersToSet: [string, string][] = [];

  if (options.noSniff !== false) {
    headersToSet.push(['X-Content-Type-Options', 'nosniff']);
  }
  if (options.frameOptions !== false) {
    headersToSet.push(['X-Frame-Options', options.frameOptions ?? 'DENY']);
  }
  if (options.referrerPolicy !== false) {
    headersToSet.push(['Referrer-Policy', options.referrerPolicy ?? 'strict-origin-when-cross-origin']);
  }
  if (options.hsts !== false) {
    headersToSet.push(['Strict-Transport-Security', options.hsts ?? 'max-age=31536000; includeSubDomains']);
  }
  if (options.permissionsPolicy !== false) {
    headersToSet.push(['Permissions-Policy', options.permissionsPolicy ?? 'geolocation=(), microphone=(), camera=()']);
  }
  if (options.crossOriginOpenerPolicy !== false) {
    headersToSet.push(['Cross-Origin-Opener-Policy', options.crossOriginOpenerPolicy ?? 'same-origin-allow-popups']);
  }
  if (options.crossOriginResourcePolicy) {
    headersToSet.push(['Cross-Origin-Resource-Policy', options.crossOriginResourcePolicy]);
  }
  if (options.contentSecurityPolicy) {
    headersToSet.push([
      'Content-Security-Policy',
      options.contentSecurityPolicy === 'strict-api' ? STRICT_API_CSP : options.contentSecurityPolicy
    ]);
  }
  headersToSet.push(['X-XSS-Protection', '0']);

  const len = headersToSet.length;
  const headersObj: Record<string, string> = Object.freeze((() => {
    const o: Record<string, string> = {};
    for (let i = 0; i < len; i++) {
      const pair = headersToSet[i]!;
      o[pair[0].toLowerCase()] = pair[1];
    }
    return o;
  })());

  const applySecurityHeaders = (r: Response): Response => {
    try {
      for (let i = 0; i < len; i++) {
        const pair = headersToSet[i]!;
        if (!r.headers.has(pair[0])) r.headers.set(pair[0], pair[1]);
      }
      return r;
    } catch (err) {
      if (err instanceof TypeError) {
        const headers = new Headers(r.headers);
        for (let i = 0; i < len; i++) {
          const pair = headersToSet[i]!;
          if (!headers.has(pair[0])) headers.set(pair[0], pair[1]);
        }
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

  const mw: Middleware = (ctx, next) => {
    if (!ctx._headers) {
      ctx._headers = headersObj;
    } else {
      ctx._headers = { ...headersObj, ...ctx._headers };
    }

    const res = next?.();
    if (res && typeof (res as any).then === 'function') {
      return (res as Promise<any>).then((r) => {
        if (r instanceof Response) {
          return applySecurityHeaders(r);
        }
        return r;
      });
    }
    if (res instanceof Response) {
      return applySecurityHeaders(res);
    }
    return res;
  };
  (mw as any).__isSecurityHeaders = true;
  return mw;
};
