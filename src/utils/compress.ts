import type { Context, Middleware, Next } from '../core/context';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { runtime } from '../runtime';
import { keepTextType } from '../core/content-type';

/** Type definition for `CompressionEncoding`. */
export type CompressionEncoding = 'zstd' | 'br' | 'gzip';

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|x-javascript|wasm)|image\/svg\+xml)|\+(?:json|xml)(?:;|$)/i;

/** Configuration and type contract for `CompressOptions`. */
export interface CompressOptions {
  /** Minimum response size in bytes before compression is applied (default: 1024) */
  minSize?: number;
  /** Maximum response size in bytes for buffered compression (default: 10MB). Larger responses pass through uncompressed. */
  maxSize?: number;
  /** Gzip compression level 0-9 (default: 6) */
  level?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  /** Preferred compression encodings in priority order (default: ['zstd', 'br', 'gzip']) */
  encodings?: CompressionEncoding[];
}

/**
 * Zero-dependency response compression middleware supporting zstd, brotli (br), and gzip.
 * Negotiates encoding from Accept-Encoding, and skips streaming SSE, binary/already-compressed MIME types, 204/304, already-encoded, and small payloads.
 */
export const compress = (options: CompressOptions = {}): Middleware => {
  const minSize = options.minSize ?? 1024;
  const maxSize = options.maxSize ?? 10 * 1024 * 1024;
  const level = options.level ?? 6;
  const encodings: CompressionEncoding[] = options.encodings ?? ['zstd', 'br', 'gzip'];
  const hasZstd = typeof runtime.zstd === 'function';
  const negotiateCache = new Map<string, CompressionEncoding | null>();

  const negotiate = (accept: string): CompressionEncoding | null => {
    const cached = negotiateCache.get(accept);
    if (cached !== undefined) return cached;

    const lower = accept.toLowerCase();
    const parts = lower.split(',');
    const qMap = new Map<string, number>();
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!.trim();
      if (!part) continue;
      const semi = part.indexOf(';');
      const name = (semi === -1 ? part : part.slice(0, semi)).trim();
      let qVal = 1;
      if (semi !== -1) {
        const qMatch = part.slice(semi + 1).match(/q\s*=\s*([0-9.]+)/);
        if (qMatch) {
          const parsed = parseFloat(qMatch[1]!);
          if (Number.isFinite(parsed)) qVal = parsed;
        }
      }
      qMap.set(name, qVal);
    }

    const wildcardQ = qMap.get('*');
    let bestEnc: CompressionEncoding | null = null;
    let bestQ = 0;
    for (let i = 0; i < encodings.length; i++) {
      const enc = encodings[i]!;
      if (enc === 'zstd' && !hasZstd) continue;
      const q = qMap.has(enc) ? qMap.get(enc)! : (wildcardQ ?? 0);
      if (q > bestQ) {
        bestQ = q;
        bestEnc = enc;
      }
    }
    if (negotiateCache.size < 64) negotiateCache.set(accept, bestEnc);
    return bestEnc;
  };

  const encode = (raw: Uint8Array, encoding: CompressionEncoding): Uint8Array => {
    if (encoding === 'zstd') return runtime.zstd!(raw);
    if (encoding === 'br') {
      return brotliCompressSync(raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: Math.min(11, Math.max(1, level)) }
      });
    }
    return runtime.gzip(raw, level);
  };

  const compressedResponse = (res: Response, raw: Uint8Array, encoding: CompressionEncoding): Response => {
    const headers = new Headers(res.headers);
    keepTextType(headers, raw);
    const etag = headers.get('etag');
    if (etag && !etag.startsWith('W/')) headers.set('ETag', `W/${etag}`);
    headers.set('Content-Encoding', encoding);
    const existingVary = headers.get('Vary');
    if (!existingVary) {
      headers.set('Vary', 'Accept-Encoding');
    } else if (!existingVary.toLowerCase().split(',').some((v) => v.trim() === 'accept-encoding')) {
      headers.set('Vary', `${existingVary}, Accept-Encoding`);
    }
    headers.delete('Content-Length');
    return new Response(encode(raw, encoding) as any, { status: res.status, headers });
  };

  const STREAMING_BRAND = Symbol.for('barejs.streaming');

  const applyCompress = (ctx: Context, res: any): any => {
    if (ctx.req.method === 'HEAD') return res;
    const accept = ctx.req.headers.get('accept-encoding');
    if (!accept) return res;
    const chosen = negotiate(accept);
    if (!chosen) return res;
    if (!(res instanceof Response)) return res;
    if ((res as any)[STREAMING_BRAND] === true) return res;
    if (res.status === 204 || res.status === 206 || res.status === 304) return res;
    if (res.headers.has('content-encoding')) return res;

    const cc = res.headers.get('cache-control');
    if (cc && cc.toLowerCase().includes('no-transform')) return res;

    const ct = res.headers.get('content-type') || '';
    const ctLower = ct.toLowerCase();
    if (ctLower.includes('text/event-stream')) return res;
    if (ct && !COMPRESSIBLE_RE.test(ctLower)) return res;

    const clHeader = res.headers.get('content-length');
    if (clHeader !== null) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && (cl < minSize || cl > maxSize)) return res;
    }

    // ctx.json() on this route kept the serialized body, so there is no need to read the Response back
    const kept = ctx._rawJson;
    if (kept !== undefined && kept.res === res && !res.bodyUsed) {
      const raw = Buffer.from(kept.text);
      return raw.byteLength < minSize || raw.byteLength > maxSize ? res : compressedResponse(res, raw, chosen);
    }

    return (async () => {
      let raw: Uint8Array;
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            received += value.byteLength;
            if (received > maxSize) {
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
                status: res.status,
                statusText: res.statusText,
                headers: res.headers
              });
            }
          }
        }
        if (chunks.length === 0) {
          raw = new Uint8Array(0);
        } else if (chunks.length === 1) {
          raw = chunks[0]!;
        } else {
          raw = new Uint8Array(received);
          let offset = 0;
          for (let i = 0; i < chunks.length; i++) {
            const c = chunks[i]!;
            raw.set(c, offset);
            offset += c.byteLength;
          }
        }
      } else {
        raw = new Uint8Array(await res.arrayBuffer());
      }

      if (raw.byteLength < minSize || raw.byteLength > maxSize) {
        return new Response(raw as any, { status: res.status, statusText: res.statusText, headers: res.headers });
      }

      return compressedResponse(res, raw, chosen);
    })();
  };

  const compressRaw = (
    accept: string | null,
    raw: Uint8Array,
    contentType: string
  ): { encoding: CompressionEncoding; data: Uint8Array } | null => {
    if (!accept) return null;
    if (raw.byteLength < minSize || raw.byteLength > maxSize) return null;
    if (contentType && !COMPRESSIBLE_RE.test(contentType)) return null;
    const chosen = negotiate(accept);
    if (!chosen) return null;
    return { encoding: chosen, data: encode(raw, chosen) };
  };

  const mw: Middleware = (ctx: Context, next?: Next) => {
    const res = next ? next() : undefined;
    if (res && typeof res.then === 'function') {
      return res.then((r: any) => applyCompress(ctx, r));
    }
    return applyCompress(ctx, res);
  };
  (mw as any).__compress = applyCompress;
  (mw as any).__compressRaw = compressRaw;
  return mw;
};
