import { callSink, jsonLine } from '../core/log-sink';
import type { Context, Middleware } from '../core/context';

/** Configuration and type contract for `LogEntry`. */
export interface LogEntry {
  timestamp: string;
  method: string;
  path: string;
  requestId?: string;
  ip?: string;
}

/** Configuration and type contract for `LoggerOptions`. */
export interface LoggerOptions {
  /** Output format: 'pretty' (default) or 'json' */
  format?: 'pretty' | 'json';
  /** Attach X-Request-Id response header from ctx.requestId (default: true) */
  requestId?: boolean;
  /** Skip logging for matching requests */
  skip?: (ctx: Context, path: string) => boolean;
  /** Custom log sink (defaults to console.log) */
  onLog?: (entry: LogEntry) => void;
}

const getPath = (rawUrl: string): string => {
  const s = rawUrl.indexOf('/', 8);
  if (s === -1) return '/';
  const q = rawUrl.indexOf('?', s);
  return q === -1 ? rawUrl.slice(s) : rawUrl.slice(s, q);
};

const stripControls = (s: string): string => s.replace(/[\x00-\x1f\x7f-\x9f]/g, '');

/**
 * Lightweight structured/pretty request logger & X-Request-Id middleware.
 */
export const logger = (options: LoggerOptions = {}): Middleware => {
  const format = options.format ?? 'pretty';
  const attachId = options.requestId ?? true;
  const skip = options.skip;
  const sink = options.onLog;

  return (ctx: Context, next) => {
    const path = getPath(ctx.req.url);
    if (skip?.(ctx, path)) return next?.();

    const reqId = attachId ? ctx.requestId : undefined;
    if (reqId) {
      ctx.setHeader('x-request-id', reqId);
    }

    if (!sink && format !== 'json') {
      const safePath = stripControls(path);
      const safeId = reqId ? stripControls(reqId).slice(0, 8) : '';
      const idPart = safeId ? ` [${safeId}]` : '';
      console.log(`[${new Date().toISOString()}] ${stripControls(ctx.req.method)} ${safePath}${idPart}`);
      return next?.();
    }

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      method: ctx.req.method,
      path,
      ...(reqId ? { requestId: reqId } : {}),
      ip: ctx.ip
    };

    if (sink) {
      callSink(sink, entry);
    } else {
      console.log(jsonLine(entry));
    }

    return next?.();
  };
};
