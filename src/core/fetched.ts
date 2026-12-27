/**
 * Responses from `fetch()` that a handler returns as its own. `fetch()` decompresses the body but keeps the
 * `Content-Encoding` and `Content-Length` of the compressed one, so clients could not read such a reply.
 * Zero `node:*` imports.
 */
import { resumeBody } from './read-body';

const ON_BUN = typeof (globalThis as any).Bun !== 'undefined';
const ON_DENO = typeof (globalThis as any).Deno !== 'undefined';
/** Set on a copy of a `fetch()` response, because a copy has no `url`. */
const FETCHED = Symbol.for('barejs.fetched');
const CODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br', 'zstd']);

/** True for a `fetch()` response, and for a copy that went through `keepFetched()`. */
export const isFetched = (res: Response): boolean => res.url !== '' && res.url !== undefined || (res as any)[FETCHED] === true;

/** Call after copying a response with `new Response(res.body, …)`. */
export const keepFetched = (from: Response, copy: Response): Response => {
  if (isFetched(from)) (copy as any)[FETCHED] = true;
  return copy;
};

/** A copy with other headers, for a response whose own cannot be changed. On Workers it keeps the socket of an accepted WebSocket. */
export const withHeaders = (res: Response, headers: Headers): Response => {
  const init: ResponseInit & { webSocket?: unknown } = { status: res.status, statusText: res.statusText, headers };
  const { webSocket } = res as { webSocket?: unknown };
  if (webSocket) init.webSocket = webSocket;
  return keepFetched(res, new Response(res.body, init));
};

/**
 * Brotli and deflate without a zlib header have no magic number, so this decodes the start of the body. Plain text and
 * other formats fail at once. `undefined`: no error yet, but too few bytes to tell.
 */
const canDecode = (method: 'brotliDecompressSync' | 'inflateRawSync', start: Uint8Array): boolean | undefined => {
  // Not an import, because this file is also part of the edge entry points
  const zlib = (globalThis as any).process?.getBuiltinModule?.('zlib');
  if (!zlib) return false;
  try {
    const out = zlib[method](start.subarray(0, 64 * 1024), {
      finishFlush: method === 'inflateRawSync' ? zlib.constants.Z_SYNC_FLUSH : zlib.constants.BROTLI_OPERATION_FLUSH,
      maxOutputLength: 1024 * 1024
    });
    return out.byteLength > 0 || undefined;
  } catch (err: any) {
    return err?.code === 'ERR_BUFFER_TOO_LARGE';
  }
};

/** `undefined` when `start` is only the first part of `magic`. */
const startsWith = (start: Uint8Array, magic: number[]): boolean | undefined => {
  const n = Math.min(start.byteLength, magic.length);
  for (let i = 0; i < n; i++) if (start[i] !== magic[i]) return false;
  return n === magic.length || undefined;
};

/**
 * True when a `fetch()` response still has its compressed bytes: `decompress: false` on Bun, or a coding this
 * runtime does not know. Deno decodes only a single `gzip` or `br`. `undefined` when `start` is too short to tell.
 */
export const isStillEncoded = (encoding: string, start: Uint8Array | undefined): boolean | undefined => {
  const codings = encoding.toLowerCase().split(',').map((c) => c.trim()).filter(Boolean);
  if (!codings.every((c) => CODINGS.has(c))) return true;
  // Always decompressed
  if (ON_DENO ? codings.length === 1 && (codings[0] === 'gzip' || codings[0] === 'br') : !ON_BUN && !codings.includes('zstd')) return false;
  if (!start?.byteLength) return false;
  switch (codings[codings.length - 1]) {
    case 'gzip':
    case 'x-gzip': return startsWith(start, [0x1f, 0x8b]);
    case 'zstd': return startsWith(start, [0x28, 0xb5, 0x2f, 0xfd]);
    case 'deflate': {
      const isRaw = ON_DENO && canDecode('inflateRawSync', start);
      if (isRaw !== false) return isRaw;
      if ((start[0]! & 0x0f) !== 8) return false;
      return start.byteLength < 2 ? undefined : ((start[0]! << 8) | start[1]!) % 31 === 0;
    }
    default: return canDecode('brotliDecompressSync', start);
  }
};

/** A strong `ETag` promises the same bytes, and these are not the compressed ones any more. */
export const toWeakTag = (etag: string): string => (etag.startsWith('W/') ? etag : `W/${etag}`);

/** Removes the headers that describe the compressed body. */
const dropEncoding = (headers: Headers): void => {
  headers.delete('content-encoding');
  headers.delete('content-length');
  const etag = headers.get('etag');
  if (etag) headers.set('etag', toWeakTag(etag));
};

const repair = async (res: Response, encoding: string): Promise<Response> => {
  const reader = res.body!.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let start: Uint8Array = new Uint8Array(0);
  let encoded: boolean | undefined;
  try {
    // The first chunk can be as short as one byte. Text is known by its first few bytes, so a live stream does not wait.
    // Brotli can start with tables of a few hundred bytes, and gives no text before their end.
    while (encoded === undefined && start.byteLength < 1024) {
      const read = await reader.read();
      if (read.done) break;
      if (!read.value.byteLength) continue;
      chunks.push(read.value);
      if (start.byteLength) {
        const joined = new Uint8Array(start.byteLength + read.value.byteLength);
        joined.set(start);
        joined.set(read.value, start.byteLength);
        start = joined;
      } else start = read.value;
      encoded = isStillEncoded(encoding, start);
    }
  } catch {
    // The upstream sent something that is not in its own encoding
    return Response.json({ status: 502, message: 'Bad Gateway' }, { status: 502 });
  }
  const headers = new Headers(res.headers);
  if (!encoded) dropEncoding(headers);
  return new Response(resumeBody({ chunks, reader }), { status: res.status, statusText: res.statusText, headers });
};

/** Makes the headers of a returned `fetch()` response fit its body. Anything else comes back untouched. */
export const finishFetched = (res: any): any => {
  try {
    if (!(res instanceof Response) || !isFetched(res)) return res;
    const encoding = res.headers.get('content-encoding');
    if (!encoding || !res.body || res.bodyUsed || res.body.locked) return res;
    return repair(res, encoding);
  } catch {
    return res; // Not a real `Response`, only something that inherits from it. Sending it gives the error
  }
};

/** `finishFetched()` for the last step of `BareEdge`. Cloudflare and Vercel pass an untouched `fetch()` reply on as it came, or compress it again. */
export const finishFetchedOnEdge: (res: any) => any = typeof (globalThis as any).EdgeRuntime === 'string' ||
  (globalThis as any).navigator?.userAgent === 'Cloudflare-Workers' ? (res) => res : finishFetched;
