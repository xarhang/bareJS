import type { SseResponse } from "./context";
import { isHeadRequest } from "./head-request";

const _sharedTextEncoder = new TextEncoder();
/** Unsent bytes a callback stream may queue before a client that does not read is disconnected. */
const MAX_BACKLOG_BYTES = 16 * 1024 * 1024;

/** Configuration and type contract for `SseContextHost`. */
export interface SseContextHost {
  req: Request;
  _status: number;
  _headers?: Record<string, string>;
  _peerIp?: string;
  _requestId?: string;
  _rFilter?: { _chunk?: (val: any, status: number, event?: Record<string, unknown>) => any };
  _trustProxy: boolean | string[];
  detach(): any;
  _applyCookies(res: Response): Response;
}

/**
 * Server-Sent Events (SSE) Response builder with typed payload inference,
 * pull-based AsyncIterable support, and automatic Context detachment.
 */
export function createSseResponse<T = any>(
  ctx: SseContextHost,
  source:
    | ((send: (data: T, event?: string, id?: string) => void, close: () => void) => void | Promise<void>)
    | AsyncIterable<T>,
  init?: { status?: number; headers?: Record<string, string> }
): SseResponse<T> {

    const status = init?.status ?? (ctx._status || 200);
    const clean = ctx._rFilter?._chunk;
    // Detach the Context so that long-lived SSE streams can safely read ctx.signal / ctx.params
    ctx.detach();
    const encoder = _sharedTextEncoder;
    const formatDataLines = (raw: string): string =>
      raw.split(/\r\n|\r|\n/).map((line) => `data: ${line}`).join('\n') + '\n\n';
    /** Leaves out the fields that the `response` schema of the route does not name. */
    const formatClean = (chunk: any): Uint8Array | Promise<Uint8Array> => {
      if (clean === undefined || chunk === null || typeof chunk !== 'object') return formatChunk(chunk);
      const whole = isEnvelope(chunk);
      const { data, ...event } = whole ? chunk : { data: chunk };
      for (const k of Object.keys(event)) if (event[k] === undefined) delete event[k];
      const done = (val: any): Uint8Array => formatChunk(whole ? { ...event, data: val } : { data: val });
      const val = clean(data, status, event);
      return typeof val?.then === 'function' ? val.then(done) : done(val);
    };
    const isEnvelope = (chunk: any): boolean => {
      if (Array.isArray(chunk)) return false;
      const keys = Object.keys(chunk);
      return keys.length > 0 && keys.every((k) => k === 'data' || k === 'event' || k === 'id' || k === 'retry');
    };
    const formatChunk = (chunk: any): Uint8Array => {
      if (typeof chunk === 'string') {
        return encoder.encode(formatDataLines(chunk));
      }
      if (chunk !== null && typeof chunk === 'object') {
        if (isEnvelope(chunk)) {
          let out = '';
          if (chunk.id !== undefined) out += `id: ${String(chunk.id).replace(/[\r\n]/g, '')}\n`;
          if (chunk.event !== undefined) out += `event: ${String(chunk.event).replace(/[\r\n]/g, '')}\n`;
          if (chunk.retry !== undefined && Number.isFinite(chunk.retry)) out += `retry: ${Math.max(0, Math.floor(chunk.retry))}\n`;
          const payload = chunk.data === undefined
            ? ''
            : (typeof chunk.data === 'string' ? chunk.data : JSON.stringify(chunk.data));
          out += formatDataLines(payload);
          return encoder.encode(out);
        }
      }
      const rawPayload = chunk === undefined ? '' : JSON.stringify(chunk);
      return encoder.encode(formatDataLines(rawPayload));
    };

    let closed = false;
    let activeIter: AsyncIterator<any> | null = null;
    const cleanupIter = async () => {
      if (activeIter) {
        const it = activeIter;
        activeIter = null;
        try { await it.return?.(); } catch {}
      }
    };
    // Nobody reads the events of a HEAD reply
    const stream = isHeadRequest(ctx.req) ? new ReadableStream<Uint8Array>() : new ReadableStream<Uint8Array>({
      async start(controller) {
        const safeClose = () => {
          if (!closed) {
            closed = true;
            try { controller.close(); } catch { /* already closed */ }
          }
        };
        const safeError = (err: unknown) => {
          if (!closed) {
            closed = true;
            try { controller.error(err); } catch { /* already closed */ }
          }
        };
        if (typeof source === 'function') {
          // Events whose check is not ready yet, so that they are sent in order
          let waiting: Promise<void> | undefined;
          const close = () => {
            if (waiting) void waiting.then(safeClose);
            else safeClose();
          };
          try {
            const put = (encoded: Uint8Array) => {
              if (closed) return;
              try {
                controller.enqueue(encoded);
              } catch {
                closed = true;
              }
            };
            const send = (data: any, event?: string, id?: string) => {
              if (closed) return;
              if (controller.desiredSize !== null && controller.desiredSize < -MAX_BACKLOG_BYTES) {
                safeError(new Error('SSE client is too slow'));
                return;
              }
              try {
                const encoded = formatClean({ data, event, id });
                if (encoded instanceof Uint8Array && !waiting) put(encoded);
                else waiting = Promise.all([encoded, waiting]).then(([bytes]) => put(bytes)).catch(safeError);
              } catch (err) {
                safeError(err);
              }
            };
            const maybePromise = source(send, close);
            if (maybePromise && typeof (maybePromise as any).then === 'function') {
              await maybePromise;
              close();
            }
          } catch (err) {
            safeError(err);
          }
        } else {
          try {
            activeIter = source[Symbol.asyncIterator]();
          } catch (err) {
            safeError(err);
          }
        }
      },
      async pull(controller) {
        if (typeof source === 'function' || closed || !activeIter) return;
        try {
          const step = await activeIter.next();
          if (closed) {
            await cleanupIter();
            return;
          }
          if (step.done) {
            await cleanupIter();
            if (!closed) {
              closed = true;
              try { controller.close(); } catch { /* already closed */ }
            }
            return;
          }
          const encoded = await formatClean(step.value);
          try {
            controller.enqueue(encoded);
          } catch {
            closed = true;
            await cleanupIter();
          }
        } catch (err) {
          await cleanupIter();
          if (!closed) {
            closed = true;
            try { controller.error(err); } catch { /* already closed */ }
          }
        }
      },
      cancel() {
        closed = true;
        if (activeIter) {
          const it = activeIter;
          activeIter = null;
          try { Promise.resolve(it.return?.()).catch(() => {}); } catch {}
        }
      }
    }, { highWaterMark: 1, size: (chunk) => chunk!.byteLength });

    const headers: Record<string, string> = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      ...(ctx._headers || {})
    };
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (v !== undefined) {
          const safeK = k.replace(/[\r\n]+/g, '').toLowerCase();
          if (safeK) headers[safeK] = String(v).replace(/[\r\n]+/g, '');
        }
      }
    }
    const sseRes = ctx._applyCookies(new Response(stream, { status, headers }));
    (sseRes as any)[Symbol.for('barejs.streaming')] = true;
    return sseRes;
}
