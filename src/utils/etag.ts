import type { Context, Middleware, Next } from '../core/context';

export interface EtagOptions {
  /** Emit weak ETags `W/"..."` (default: `true`, fast zero-async FNV-1a 64-bit) */
  weak?: boolean;
  /** Retain these headers on 304 Not Modified responses */
  retainedHeaders?: string[];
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

const matchesIfNoneMatch = (ifNoneMatch: string, etag: string): boolean => {
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const target = stripWeak(etag);
  const parts = trimmed.split(',');
  for (let i = 0; i < parts.length; i++) {
    if (stripWeak(parts[i]!.trim()) === target) return true;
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

  const applyEtag = (ctx: Context, res: any): any => {
    const method = ctx.req.method;
    if (method !== 'GET' && method !== 'HEAD') return res;

    let response: Response;
    if (res instanceof Response) {
      response = res;
    } else if (typeof res === 'string') {
      response = new Response(res, {
        status: ctx._status || 200,
        headers: ctx._headers || { 'content-type': 'text/plain; charset=utf-8' }
      });
    } else if (res !== undefined && res !== null) {
      response = Response.json(res, {
        status: ctx._status || 200,
        headers: ctx._headers
      });
    } else {
      return res;
    }

    if (response.status !== 200) return response;
    if (response.headers.has('etag')) return response;
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream')) return response;

    return (async () => {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0) {
        return new Response(bytes, { status: response.status, headers: response.headers });
      }

      const digest = weak ? fastHashHex(bytes) : await strongSha256Hex(bytes);
      const tag = weak ? `W/"${digest}"` : `"${digest}"`;

      const inm = ctx.req.headers.get('if-none-match');
      if (inm && matchesIfNoneMatch(inm, tag)) {
        const h = new Headers();
        for (let i = 0; i < retained.length; i++) {
          const k = retained[i]!;
          const v = response.headers.get(k);
          if (v !== null) h.set(k, v);
        }
        h.set('etag', tag);
        return new Response(null, { status: 304, headers: h });
      }

      const outHeaders = new Headers(response.headers);
      outHeaders.set('etag', tag);
      return new Response(method === 'HEAD' ? null : bytes, {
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
