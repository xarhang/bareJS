import type { Context, Middleware, Next } from '../core/context';
import * as zlib from 'node:zlib';
import { runtime } from '../runtime';
import { keepTextType, withTextType } from '../core/content-type';
import { readBody, resumeBody } from '../core/read-body';
import { joinPipeline } from '../core/pipeline';

/** Type definition for `CompressionEncoding`. */
export type CompressionEncoding = 'zstd' | 'br' | 'gzip';

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|x-javascript|wasm)|image\/svg\+xml)|\+(?:json|xml)(?:;|$)/i;

/** A body that takes longer than this is a stream that somebody is waiting for: it is sent as it comes, uncompressed. */
const MAX_WAIT_MS = 1000;

/** Larger bodies are compressed on the zlib thread pool, so they do not block the event loop. */
const LARGE_BODY_BYTES = 256 * 1024;
// The thread pool (4 by default) also serves the file system, DNS and password hashing
const MAX_LARGE_RUNNING = 2;
const MAX_LARGE_WAITING = 16;
let largeRunning = 0;
const largeWaiting: Array<() => void> = [];

/** Resolves to `null` when too many large bodies wait already; the caller then sends the body as it is. */
const encodeLarge = async (raw: Uint8Array, encoding: CompressionEncoding, level: number): Promise<Uint8Array | null> => {
  if (largeRunning >= MAX_LARGE_RUNNING) {
    if (largeWaiting.length >= MAX_LARGE_WAITING) return null;
    await new Promise<void>((resolve) => largeWaiting.push(resolve));
  } else {
    largeRunning++;
  }
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const done = (err: Error | null, out: Uint8Array) => (err ? reject(err) : resolve(out));
      if (encoding === 'br') zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: Math.max(1, level) } }, done);
      else if (encoding === 'gzip') zlib.gzip(raw, { level }, done);
      else if (typeof (zlib as any).zstdCompress === 'function') (zlib as any).zstdCompress(raw, done);
      else resolve(runtime.zstd!(raw));
    });
  } finally {
    // Hand the slot to the next one in line
    const next = largeWaiting.shift();
    if (next) next();
    else largeRunning--;
  }
};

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

  const encode = (raw: Uint8Array, encoding: CompressionEncoding, level: number): Uint8Array => {
    if (encoding === 'zstd') return runtime.zstd!(raw);
    if (encoding === 'br') {
      return zlib.brotliCompressSync(raw, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: Math.min(11, Math.max(1, level)) }
      });
    }
    return runtime.gzip(raw, level);
  };

  const compressedResponse = (res: Response, raw: Uint8Array, encoding: CompressionEncoding): Response | Promise<Response> => {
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
    const build = (data: Uint8Array) => new Response(data as any, { status: res.status, headers });
    if (raw.byteLength < LARGE_BODY_BYTES) return build(encode(raw, encoding, level));
    return encodeLarge(raw, encoding, level).then((data) => {
      if (data) return build(data);
      headers.delete('Content-Encoding');
      return build(raw);
    });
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
        // `timeout()` has answered: this is its reply, or that of a handler that ended too late, which can be an endless stream
        const isLate = ctx._detached;
        const read = await readBody(res.body, maxSize, { signal: ctx.req.signal, isDetached: () => !isLate && ctx._detached, waitMs: MAX_WAIT_MS });
        if (isLate && 'reader' in read) read.reader.cancel().catch(() => {});
        if ('gone' in read || (isLate && 'reader' in read)) return new Response(null, { status: res.status, headers: res.headers });
        if ('reader' in read) {
          return new Response(resumeBody(read), {
            status: res.status,
            statusText: res.statusText,
            headers: withTextType(res.headers, read.chunks[0])
          });
        }
        raw = read.bytes;
      } else {
        raw = new Uint8Array(await res.arrayBuffer());
      }

      if (raw.byteLength < minSize || raw.byteLength > maxSize) {
        return new Response(raw as any, { status: res.status, statusText: res.statusText, headers: withTextType(res.headers, raw) });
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
    // This path has to answer at once, so a large body gets the fastest level
    return { encoding: chosen, data: encode(raw, chosen, raw.byteLength < LARGE_BODY_BYTES ? level : Math.min(level, 1)) };
  };

  const mw: Middleware = joinPipeline((ctx: Context, next?: Next) => {
    const res = next ? next() : undefined;
    if (res && typeof res.then === 'function') {
      return res.then((r: any) => applyCompress(ctx, r));
    }
    return applyCompress(ctx, res);
  });
  (mw as any).__compress = applyCompress;
  (mw as any).__compressRaw = compressRaw;
  return mw;
};
