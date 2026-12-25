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

    // Detach the Context so that long-lived SSE streams can safely read ctx.signal / ctx.params
    ctx.detach();
    const encoder = _sharedTextEncoder;
    const formatDataLines = (raw: string): string =>
      raw.split(/\r\n|\r|\n/).map((line) => `data: ${line}`).join('\n') + '\n\n';
    const formatChunk = (chunk: any): Uint8Array => {
      if (typeof chunk === 'string') {
        return encoder.encode(formatDataLines(chunk));
      }
      if (chunk !== null && typeof chunk === 'object' && !Array.isArray(chunk)) {
        const keys = Object.keys(chunk);
        let isEnvelope = keys.length > 0;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          if (k !== 'data' && k !== 'event' && k !== 'id' && k !== 'retry') {
            isEnvelope = false;
            break;
          }
        }
        if (isEnvelope) {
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
          try {
            const send = (data: any, event?: string, id?: string) => {
              if (closed) return;
              if (controller.desiredSize !== null && controller.desiredSize < -MAX_BACKLOG_BYTES) {
                safeError(new Error('SSE client is too slow'));
                return;
              }
              let encoded: Uint8Array;
              try {
                encoded = formatChunk({ data, event, id });
              } catch (err) {
                safeError(err);
                return;
              }
              try {
                controller.enqueue(encoded);
              } catch {
                closed = true;
              }
            };
            const maybePromise = source(send, safeClose);
            if (maybePromise && typeof (maybePromise as any).then === 'function') {
              await maybePromise;
              safeClose();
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
          const encoded = formatChunk(step.value);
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
    const status = init?.status ?? (ctx._status || 200);
    const sseRes = ctx._applyCookies(new Response(stream, { status, headers }));
    (sseRes as any)[Symbol.for('barejs.streaming')] = true;
    return sseRes;
}
