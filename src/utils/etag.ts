/**
 * Dynamic weak/strong ETag middleware with `304 Not Modified` support.
 *
 * @module
 */

import type { Context, Middleware, Next } from '../core/context';
import { keepTextType } from '../core/content-type';

/** Configuration and type contract for `EtagOptions`. */
export interface EtagOptions {
  /** Emit weak ETags `W/"..."` (default: `true`, fast zero-async FNV-1a 64-bit) */
  weak?: boolean;
  /** Retain these headers on 304 Not Modified responses */
  retainedHeaders?: string[];
  /** Maximum response body size in bytes to buffer for ETag hashing (default: 10MB). Larger responses pass through without an ETag. */
  maxSize?: number;
}

const DEFAULT_RETAINED = [
  'cache-control',
  'content-location',
  'date',
  'etag',
  'expires',
  'vary',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-expose-headers'
];

const _bunHash: ((data: Uint8Array) => number | bigint) | undefined = (globalThis as any).Bun?.hash;

/** Fast 64-bit hash (uses native Bun.hash when available, zero-async FNV-1a pair elsewhere) */
const fastHashHex = (bytes: Uint8Array): string => {
  if (_bunHash) {
    return `${bytes.length.toString(16)}-${_bunHash(bytes).toString(16)}`;
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= b ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${bytes.length.toString(16)}-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
};

const strongSha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const buf = await crypto.subtle.digest('SHA-256', bytes as any);
  const arr = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < 16; i++) hex += arr[i]!.toString(16).padStart(2, '0');
  return hex;
};

const stripWeak = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2) : tag);

const ETAG_304_BRAND = Symbol.for('barejs.etag304');

const matchesIfNoneMatch = (ifNoneMatch: string, etag: string): boolean => {
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const target = stripWeak(etag);
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i <= trimmed.length; i++) {
    const ch = i < trimmed.length ? trimmed[i] : ',';
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      const token = trimmed.slice(start, i).trim();
      if (token && stripWeak(token) === target) return true;
      start = i + 1;
    }
  }
  return false;
};

/**
 * Dynamic API ETag middleware (`304 Not Modified` support).
 * Edge-safe, zero dependencies, skips streaming/SSE and non-200 responses.
 */
export const etag = (options: EtagOptions = {}): Middleware => {
  const weak = options.weak ?? true;
  const retained = options.retainedHeaders ?? DEFAULT_RETAINED;
  const maxSize = options.maxSize ?? 10 * 1024 * 1024;

  const STREAMING_BRAND = Symbol.for('barejs.streaming');

  const make304 = (sourceHeaders: Headers, tag: string): Response => {
    const h = new Headers();
    for (let i = 0; i < retained.length; i++) {
      const k = retained[i]!;
      const v = sourceHeaders.get(k);
      if (v !== null) h.set(k, v);
    }
    h.set('etag', tag);
    const res304 = new Response(null, { status: 304, headers: h });
    (res304 as any)[ETAG_304_BRAND] = true;
    return res304;
  };

  const applyEtag = (ctx: Context, res: any): any => {
    const method = ctx.req.method;
    if (method !== 'GET' && method !== 'HEAD') return res;

    let response: Response;
    if (res instanceof Response) {
      response = res;
    } else if (typeof res === 'string') {
      const hdrs = ctx._headers ? { 'content-type': 'text/plain; charset=utf-8', ...ctx._headers } : { 'content-type': 'text/plain; charset=utf-8' };
      response = new Response(res, {
        status: ctx._status || 200,
        headers: hdrs
      });
    } else if (res !== undefined && res !== null) {
      if (
        typeof res === 'object' &&
        (typeof res.next === 'function' || typeof res[Symbol.asyncIterator] === 'function')
      ) {
        return res;
      }
      response = Response.json(res, {
        status: ctx._status || 200,
        headers: ctx._headers
      });
    } else {
      return res;
    }

    if (response.status !== 200) return response;

    const existingTag = response.headers.get('etag');
    if (existingTag) {
      const inm = ctx.req.headers.get('if-none-match');
      if (inm && matchesIfNoneMatch(inm, existingTag)) {
        try { response.body?.cancel?.().catch?.(() => {}); } catch {}
        return make304(response.headers, existingTag);
      }
      return response;
    }

    if ((response as any)[STREAMING_BRAND] === true) return response;
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream') || ct.includes('application/x-ndjson')) return response;
    const te = (response.headers.get('transfer-encoding') || '').toLowerCase();
    if (te.includes('chunked')) return response;
    const cc = (response.headers.get('cache-control') || '').toLowerCase();
    if (cc.includes('no-transform')) return response;

    const clHeader = response.headers.get('content-length');
    if (clHeader !== null) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxSize) return response;
    }

    if (method === 'HEAD' && !response.body) return response;

    return (async () => {
      let bytes: Uint8Array;
      if (response.body) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            received += value.byteLength;
            if (received > maxSize) {
              if (method === 'HEAD') {
                reader.cancel().catch(() => {});
                return new Response(null, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers
                });
              }
              const passthrough = new ReadableStream<Uint8Array>({
                start(controller) {
                  for (let i = 0; i < chunks.length; i++) {
                    controller.enqueue(chunks[i]!);
                  }
                  chunks.length = 0;
                },
                async pull(controller) {
                  try {
                    const nextChunk = await reader.read();
                    if (nextChunk.done) {
                      controller.close();
                    } else if (nextChunk.value) {
                      controller.enqueue(nextChunk.value);
                    }
                  } catch (err) {
                    controller.error(err);
                  }
                },
                cancel(reason) {
                  return reader.cancel(reason);
                }
              });
              return new Response(passthrough, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers
              });
            }
          }
        }
        if (chunks.length === 0) {
          bytes = new Uint8Array(0);
        } else if (chunks.length === 1) {
          bytes = chunks[0]!;
        } else {
          bytes = new Uint8Array(received);
          let offset = 0;
          for (let i = 0; i < chunks.length; i++) {
            const c = chunks[i]!;
            bytes.set(c, offset);
            offset += c.byteLength;
          }
        }
      } else {
        bytes = new Uint8Array(0);
      }

      const digest = weak ? fastHashHex(bytes) : await strongSha256Hex(bytes);
      const tag = weak ? `W/"${digest}"` : `"${digest}"`;

      const inm = ctx.req.headers.get('if-none-match');
      if (inm && matchesIfNoneMatch(inm, tag)) {
        return make304(response.headers, tag);
      }

      const outHeaders = new Headers(response.headers);
      keepTextType(outHeaders, bytes);
      outHeaders.set('etag', tag);
      return new Response(method === 'HEAD' ? null : (bytes as any), {
        status: response.status,
        headers: outHeaders
      });
    })();
  };

  const mw: Middleware = (ctx: Context, next?: Next) => {
    const res = next ? next() : undefined;
    if (res && typeof res.then === 'function') {
      return res.then((r: any) => applyEtag(ctx, r));
    }
    return applyEtag(ctx, res);
  };
  (mw as any).__postResponse = applyEtag;
  return mw;
};
