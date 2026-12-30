import type { Context, Middleware, Next } from '../core/context';
import { withHeaders } from '../core/fetched';
import { isLater, joinPipeline } from '../core/pipeline';
import { unshareResponse } from '../core/raw-body';

/** Configuration and type contract for `TracingSpan`. */
export interface TracingSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceparent: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
}

/** Configuration and type contract for `TracingOptions`. */
export interface TracingOptions {
  /** Metric name emitted in `Server-Timing` header (default: `'app'`). Set `false` to omit. */
  serverTiming?: string | false;
  /** Echo W3C `traceparent` response header (default: `true`) */
  exposeTraceparent?: boolean;
  /** Optional span callback for forwarding to OTLP / APM / structured logger */
  onSpan?: (span: TracingSpan) => void;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

const randomHex = (byteLen: number): string => {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < byteLen; i++) out += HEX[bytes[i]!]!;
  return out;
};

/**
 * Zero-dependency W3C `traceparent` + `Server-Timing` middleware.
 * Tree-shakeable and Edge-safe (uses Web Crypto `crypto.getRandomValues` + `performance.now()`).
 */
export const tracing = (options: TracingOptions = {}): Middleware => {
  const metricName = options.serverTiming === false ? null : (options.serverTiming || 'app').replace(/[^a-zA-Z0-9_.-]/g, '');
  const exposeTp = options.exposeTraceparent ?? true;
  const onSpan = options.onSpan;

  const wrapTracing = async (ctx: Context, next: Next) => {
    const t0 = performance.now();
    const existingTraceId = ctx.get('traceId');
    const existingSpanId = ctx.get('spanId');
    const existingTp = ctx.get('traceparent');
    const hasExistingTrace = typeof existingTraceId === 'string' && typeof existingSpanId === 'string' && typeof existingTp === 'string';

    let traceId: string;
    let parentSpanId: string | undefined;
    let spanId: string;
    let traceparent: string;
    if (hasExistingTrace) {
      traceId = existingTraceId;
      spanId = existingSpanId;
      parentSpanId = ctx.get('parentSpanId');
      traceparent = existingTp;
    } else {
      const incoming = ctx.req.headers.get('traceparent')?.trim().toLowerCase();
      const rawMatch = incoming ? TRACEPARENT_RE.exec(incoming) : null;
      const m =
        rawMatch &&
        rawMatch[1] !== 'ff' &&
        rawMatch[2] !== '00000000000000000000000000000000' &&
        rawMatch[3] !== '0000000000000000'
          ? rawMatch
          : null;

      traceId = m ? m[2]! : randomHex(16);
      parentSpanId = m ? m[3]! : undefined;
      const flags = m ? m[4]! : '01';
      spanId = randomHex(8);
      traceparent = `00-${traceId}-${spanId}-${flags}`;

      ctx.set('traceId', traceId);
      ctx.set('spanId', spanId);
      if (parentSpanId) ctx.set('parentSpanId', parentSpanId);
      ctx.set('traceparent', traceparent);
    }
    if (exposeTp) ctx.setHeader('traceparent', traceparent);

    let res: any;
    let thrownErr: unknown;
    let didThrow = false;
    try {
      res = await next();
    } catch (err) {
      if (isLater(err)) throw err;
      didThrow = true;
      thrownErr = err;
    }
    const durationMs = performance.now() - t0;

    if (!didThrow && metricName) {
      const timingVal = `${metricName};dur=${durationMs.toFixed(2)}`;
      if (res instanceof Response) {
        // An app can return the same empty response for every request: this one must not get the times of all of them
        res = unshareResponse(res, ctx.req);
        try {
          res.headers.append('Server-Timing', timingVal);
        } catch {
          const h = new Headers(res.headers);
          h.append('Server-Timing', timingVal);
          res = withHeaders(res, h);
        }
      } else {
        ctx.setHeader('Server-Timing', timingVal);
      }
    }

    // Not for the second run that `cache()` makes in development
    if (onSpan && !(ctx as any)._shadow) {
      const url = ctx.req.url;
      const slash = url.indexOf('/', 8);
      const q = slash === -1 ? -1 : url.indexOf('?', slash);
      const path = slash === -1 ? '/' : (q === -1 ? url.slice(slash) : url.slice(slash, q));
      const errStatus = didThrow && typeof (thrownErr as any)?.status === 'number' ? (thrownErr as any).status : 500;
      const status = didThrow ? errStatus : (res instanceof Response ? res.status : (ctx._status || 200));
      try {
        const ret: any = onSpan({ traceId, spanId, parentSpanId, traceparent, method: ctx.req.method, path, status, durationMs });
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      } catch {}
    }

    if (didThrow) throw thrownErr;
    return res;
  };
  const mw = joinPipeline(wrapTracing);
  (mw as any).__wrapHandler = wrapTracing;
  return mw;
};

/** BareJS exported `serverTiming`. */
export const serverTiming = (metricName = 'app'): Middleware =>
  tracing({ serverTiming: metricName, exposeTraceparent: false });
