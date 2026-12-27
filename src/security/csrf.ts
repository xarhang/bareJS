import type { Context, Middleware, Next } from '../core/context';
import { isTrustedProxyIp, isValidHostHeader } from '../core/proxy-ip';
import { timingSafeEqualStr } from '../core/web-crypto';

/** Configuration and type contract for `CsrfOptions`. */
export interface CsrfOptions {
  /** Allowed origins for state-changing requests (defaults to same-origin matching request Host) */
  allowedOrigins?: string[];
  /** HTTP methods exempt from CSRF checks (default: ['GET', 'HEAD', 'OPTIONS']) */
  ignoreMethods?: string[];
  /** Optional cookie + header double-submit check */
  cookieName?: string;
  headerName?: string;
  requireToken?: boolean;
  /** Allow requests that omit both Origin and Referer headers (default: false) */
  allowMissingOrigin?: boolean;
}

const DEFAULT_IGNORE = new Set(['GET', 'HEAD', 'OPTIONS']);
const GRPC_GATE_KEY = Symbol.for('barejs.grpcGate');

const resolveRequestOrigin = (ctx: Context): string => {
  try {
    const parsed = new URL(ctx.req.url);
    const rawHost = ctx.req.headers.get('host')?.trim();
    const host = rawHost && isValidHostHeader(rawHost) ? rawHost : undefined;
    if (isTrustedProxyIp(ctx._peerIp, ctx._trustProxy)) {
      const rawFwdHost = ctx.req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
      const fwdHost = rawFwdHost && isValidHostHeader(rawFwdHost) ? rawFwdHost : undefined;
      const fwdProto = ctx.req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
      const effectiveHost = fwdHost || host || parsed.host;
      if (effectiveHost) {
        const proto = fwdProto && /^(?:https?):?$/i.test(fwdProto)
          ? `${fwdProto.replace(/:$/, '').toLowerCase()}:`
          : parsed.protocol;
        return new URL(`${proto}//${effectiveHost}`).origin;
      }
    }
    if (host) {
      return new URL(`${parsed.protocol}//${host}`).origin;
    }
    return parsed.origin;
  } catch {
    return '';
  }
};

/** BareJS exported `csrf`. */
export const csrf = (options: CsrfOptions = {}): Middleware => {
  const ignore = options.ignoreMethods ? new Set(options.ignoreMethods.map((m) => m.toUpperCase())) : DEFAULT_IGNORE;
  const allowed = options.allowedOrigins ? new Set(options.allowedOrigins) : null;
  const cookieName = options.cookieName || 'csrf_token';
  const headerName = (options.headerName || 'x-csrf-token').toLowerCase();
  const requireToken = options.requireToken === true;
  const allowMissingOrigin = options.allowMissingOrigin === true;

  return (ctx: Context, next: Next) => {
    const method = ctx.req.method.toUpperCase();
    if (ignore.has(method)) return next?.();
    // gRPC clients do not send Origin/Referer headers; this Symbol is set only by the internal gRPC gate
    if (ctx.store?.get(GRPC_GATE_KEY as any) === true) return next?.();

    const secFetchSite = ctx.req.headers.get('sec-fetch-site');
    const origin = ctx.req.headers.get('origin');
    const referer = ctx.req.headers.get('referer');

    // 1. Sec-Fetch-Site check (modern browsers)
    if (secFetchSite === 'cross-site') {
      if (!allowed || !origin || !allowed.has(origin)) {
        return Response.json(
          { status: 'error', code: 'CSRF_FORBIDDEN', message: 'Cross-site request blocked' },
          { status: 403 }
        );
      }
    }

    // 2. Origin / Referer check
    let sourceOrigin = origin;
    if (!sourceOrigin && referer) {
      try {
        sourceOrigin = new URL(referer).origin;
      } catch {
        return Response.json(
          { status: 'error', code: 'CSRF_FORBIDDEN', message: 'Invalid Referer header' },
          { status: 403 }
        );
      }
    }

    if (sourceOrigin) {
      const reqOrigin = resolveRequestOrigin(ctx);
      const isAllowed = (reqOrigin !== '' && sourceOrigin === reqOrigin) || (allowed !== null && allowed.has(sourceOrigin));
      if (!isAllowed) {
        return Response.json(
          { status: 'error', code: 'CSRF_FORBIDDEN', message: 'Origin mismatch' },
          { status: 403 }
        );
      }
    } else if (!allowMissingOrigin && secFetchSite !== 'same-origin') {
      return Response.json(
        { status: 'error', code: 'CSRF_FORBIDDEN', message: 'Missing Origin or Referer header' },
        { status: 403 }
      );
    }

    // 3. Optional double-submit token check
    if (requireToken) {
      const cookieToken = ctx.cookies[cookieName];
      const headerToken = ctx.req.headers.get(headerName);
      const tokensMatch = Boolean(cookieToken && headerToken && timingSafeEqualStr(cookieToken, headerToken));
      if (!tokensMatch) {
        return Response.json(
          { status: 'error', code: 'CSRF_TOKEN_INVALID', message: 'Invalid or missing CSRF token' },
          { status: 403 }
        );
      }
    }

    return next();
  };
};
