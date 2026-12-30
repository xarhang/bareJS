/**
 * Browser-only typed RPC client (`bareRpc`, `bareClient`, `bareTransformer`) with zero Node.js or server imports.
 *
 * @module
 */

import { parseSafeJson } from '../core/safe-json';
import { bareTransformer, type BareTransformer } from './transformer';
import type {
  BareClient,
  BareClientOptions,
  BareClientResult,
  BareRpcNode,
  BareSafeClient,
  BareTreatyNode,
  BareWsClient,
  ClientRequestOptions,
  RouteEndpoint,
  RouteSchema,
  RpcTree,
  TreatyTree
} from './types';
import { createInMemoryWsClient, createNetworkWsClient } from './ws';
import { encodeText } from '../core/encode';
import { escapePatterns } from '../core/route-path';

export { bareTransformer, type BareTransformer };
export type {
  BareClient,
  BareClientOptions,
  BareClientResult,
  BareRpcNode,
  BareSafeClient,
  BareTreatyNode,
  BareWsClient,
  ClientRequestOptions,
  RouteEndpoint,
  RouteSchema,
  RpcTree,
  TreatyTree
};

const encodePathSegment = (val: unknown): string => {
  const str = String(val);
  if (str === '.' || str === '..') {
    throw new Error('Invalid path segment: "." and ".." are not allowed');
  }
  if (str === '') {
    // `DELETE /users/:id` with an empty id would reach `DELETE /users`
    throw new Error('Invalid path segment: a path param must not be empty');
  }
  return encodeText(str);
};

/** `api.users[id]`: characters that would leave the segment are encoded, `:param` and `@name` stay as written. */
const encodeProxySegment = (prop: string): string => {
  if (prop === '.' || prop === '..') return encodePathSegment(prop);
  // URL parsers drop tabs, newlines and control characters at the end, so `.<tab>.` would become `..`
  return /[/\\?#%\s\x00-\x1f\x7f]/.test(prop) ? prop.replace(/[/\\?#%\s\x00-\x1f\x7f]/g, encodeURIComponent) : prop;
};

const REQUEST_OPTION_KEYS = new Set(['params', 'query', 'body', 'headers', 'signal']);

const isRouteParamObject = (arg: any): boolean => {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) return false;
  const keys = Object.keys(arg);
  if (keys.length === 0) return false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (REQUEST_OPTION_KEYS.has(k)) return false;
    const v = arg[k];
    if (typeof v !== 'string' && typeof v !== 'number') return false;
  }
  return true;
};

const findQueryStart = (p: string): number => {
  let segStart = 0;
  let braceDepth = 0;
  for (let i = 0; i < p.length; i++) {
    const ch = p.charCodeAt(i);
    if (ch === 123 /* '{' */) {
      braceDepth++;
    } else if (ch === 125 /* '}' */ && braceDepth > 0) {
      braceDepth--;
    } else if (braceDepth === 0) {
      if (ch === 47 /* '/' */) {
        segStart = i + 1;
      } else if (ch === 63 /* '?' */) {
        const inParamSeg = p.charCodeAt(segStart) === 58 /* ':' */;
        if (!inParamSeg) return i;
        const next = i + 1 < p.length ? p.charCodeAt(i + 1) : -1;
        if (next === 47 /* '/' */ || next === -1) continue;
        if (next === 63 /* '?' */) return i + 1;
        return i;
      }
    }
  }
  return -1;
};

const buildUrl = (baseUrl: string, path: string, options?: ClientRequestOptions): string => {
  let finalPath = path;
  if (finalPath.indexOf(':') !== -1) {
    const params = options?.params;
    const qIdx = findQueryStart(finalPath);
    const pathPart = qIdx === -1 ? finalPath : finalPath.slice(0, qIdx);
    const qsPart = qIdx === -1 ? '' : finalPath.slice(qIdx);
    const parts = escapePatterns(pathPart).split('/');
    const outParts: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!;
      if (seg.startsWith(':')) {
        const isOpt = seg.endsWith('?');
        const inner = isOpt ? seg.slice(1, -1) : seg.slice(1);
        const braceIdx = inner.indexOf('{');
        const key = braceIdx > 0 && inner.endsWith('}') ? inner.slice(0, braceIdx) : inner;
        if (key !== '') {
          if (params && Object.hasOwn(params, key) && params[key] !== undefined) {
            outParts.push(isOpt && params[key] === '' ? '' : encodePathSegment(params[key]));
          } else if (!isOpt) {
            outParts.push(seg);
          }
          continue;
        }
      }
      outParts.push(seg);
    }
    finalPath = (outParts.join('/') || '/') + qsPart;
  }
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  let normalizedPath = finalPath.startsWith('/') ? finalPath : `/${finalPath}`;
  if (!base) {
    normalizedPath = '/' + normalizedPath.replace(/^\/+/, '');
  }
  let url = `${base}${normalizedPath}`;

  if (options?.query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined) qs.set(k, String(v));
    }
    const str = qs.toString();
    if (str) url += (url.includes('?') ? '&' : '?') + str;
  }
  return url;
};

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

/** BareJS exported `bareClient`. */
export const bareClient = <AppOrRoutes = any>(
  baseUrlOrApp: string | ({ fetch: (req: Request) => any } & AppOrRoutes),
  clientOptions: BareClientOptions = {}
): BareClient<AppOrRoutes extends { __routes?: infer R extends RouteSchema } ? R : RouteSchema> => {
  const isApp = typeof baseUrlOrApp === 'object' && baseUrlOrApp !== null && typeof baseUrlOrApp.fetch === 'function';
  const baseUrl = isApp ? 'http://localhost' : (baseUrlOrApp as string);
  const fetchImpl = clientOptions.fetch ?? (isApp
    ? ((input: any, init?: RequestInit) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          return Promise.reject(sig.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        }
        const req = new Request(String(input), init);
        const resPromise = Promise.resolve(baseUrlOrApp.fetch(req));
        if (!sig) return resPromise;
        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => reject(sig.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
          sig.addEventListener('abort', onAbort, { once: true });
          resPromise.then(
            (r) => { sig.removeEventListener('abort', onAbort); resolve(r); },
            (e) => { sig.removeEventListener('abort', onAbort); reject(e); }
          );
        });
      }) as any
    : fetch);
  const defaultHeaders = clientOptions.headers ?? {};
  const transformer = clientOptions.transformer;

  const parseSseStream = (body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncIterable<any> => ({
    async *[Symbol.asyncIterator]() {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      // The frame being received, in pieces: joining or searching it again on every chunk would take quadratic time
      let pending: string[] = [];
      let tail = '';
      let afterCr = false;
      // A line ends with \n, \r\n or \r. A \r at the end of a chunk ends it at once: the \n may come much later, or never.
      const readLines = (text: string): string => {
        if (text === '') return text;
        const rest = afterCr && text.startsWith('\n') ? text.slice(1) : text;
        afterCr = text.endsWith('\r');
        return rest.includes('\r') ? rest.replace(/\r\n?/g, '\n') : rest;
      };
      const onAbort = () => { reader.cancel().catch(() => {}); };
      if (signal) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const emitFrame = (frame: string) => {
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) {
              const raw = line.slice(5);
              dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
            }
          }
          if (dataLines.length === 0) return { hasData: false as const };
          const joined = dataLines.join('\n');
          let parsed: any = joined;
          try {
            parsed = parseSafeJson(joined);
            if (transformer) parsed = transformer.deserialize(parsed);
          } catch {
            /* plain text SSE frame */
          }
          return { hasData: true as const, value: parsed };
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            const buf = pending.join('') + readLines(decoder.decode());
            if (buf) {
              for (const frame of buf.split('\n\n')) {
                const em = emitFrame(frame);
                if (em.hasData) yield em.value;
              }
            }
            break;
          }
          const text = readLines(decoder.decode(value, { stream: true }));
          pending.push(text);
          // A frame separator has 2 characters, so it can start in the last one of the previous chunks
          const seen = tail + text;
          if (!seen.includes('\n\n')) {
            tail = seen.slice(-1);
            continue;
          }
          const frames = pending.join('').split('\n\n');
          const rest = frames.pop() ?? '';
          pending = [rest];
          tail = rest.slice(-1);
          for (const frame of frames) {
            const em = emitFrame(frame);
            if (em.hasData) yield em.value;
          }
        }
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
        reader.cancel().catch(() => {});
      }
    }
  });

  const requestRaw = async (method: string, path: string, options?: ClientRequestOptions): Promise<BareClientResult> => {
    const url = buildUrl(baseUrl, path, options);
    const headers = new Headers();
    for (const [k, v] of Object.entries(defaultHeaders)) {
      headers.set(k, v);
    }
    if (options?.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        headers.set(k, v);
      }
    }

    const init: RequestInit = { method, headers };
    if (options?.signal) init.signal = options.signal;
    if (options?.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      const b = options.body;
      const isStreamBody = typeof ReadableStream !== 'undefined' && b instanceof ReadableStream;
      const isRawBody =
        typeof b === 'string' ||
        b instanceof FormData ||
        b instanceof URLSearchParams ||
        b instanceof Blob ||
        b instanceof ArrayBuffer ||
        ArrayBuffer.isView(b) ||
        isStreamBody;

      if (isRawBody) {
        if (b instanceof FormData) headers.delete('content-type');
        init.body = b as RequestInit['body'];
        if (isStreamBody) (init as any).duplex = 'half';
      } else {
        if (!headers.has('content-type')) {
          headers.set('Content-Type', 'application/json');
        }
        init.body = JSON.stringify(transformer ? transformer.serialize(b) : b);
      }
    }

    const res = await fetchImpl(url, init);
    let data: any = null;
    if (res.status !== 204 && res.status !== 205 && res.status !== 304) {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('text/event-stream') && res.body) {
        data = parseSseStream(res.body, options?.signal);
      } else if (ct.includes('application/json') || ct.includes('+json')) {
        const text = await res.text();
        if (text) {
          try {
            data = parseSafeJson(text);
            if (transformer) data = transformer.deserialize(data);
          } catch {
            data = text;
          }
        } else {
          data = null;
        }
      } else {
        data = await res.text();
      }
    }
    if (!res.ok) {
      return { ok: false, data: null, error: data, status: res.status, headers: res.headers };
    }
    return { ok: true, data, error: null, status: res.status, headers: res.headers };
  };

  const request = async (method: string, path: string, options?: ClientRequestOptions) => {
    const result = await requestRaw(method, path, options);
    if (!result.ok) {
      const err: any = new Error(`HTTP ${result.status}`);
      err.status = result.status;
      err.data = result.error;
      throw err;
    }
    return result.data;
  };

  const openWs = <In = any, Out = In>(
    path: string,
    options?: {
      params?: Record<string, string | number>;
      query?: Record<string, string | number | boolean | undefined>;
      headers?: Record<string, string>;
    }
  ): BareWsClient<In, Out> => {
    const url = buildUrl(baseUrl, path, options);
    const mergedHeaders = { ...defaultHeaders, ...(options?.headers || {}) };
    return isApp ? createInMemoryWsClient<In, Out>(baseUrlOrApp, url, mergedHeaders) : createNetworkWsClient<In, Out>(url);
  };

  const makeTreatyProxy = (segments: string[]): BareTreatyNode => {
    const target = ((paramArg: Record<string, string | number> | string | number) => {
      if (typeof paramArg === 'string' || typeof paramArg === 'number') {
        return makeTreatyProxy([...segments, encodePathSegment(paramArg)]);
      }
      const nextSegs = [...segments];
      for (const val of Object.values(paramArg)) {
        nextSegs.push(encodePathSegment(val));
      }
      return makeTreatyProxy(nextSegs);
    }) as any;

    return new Proxy(target, {
      get(_t, prop: string | symbol) {
        if (typeof prop === 'symbol') return undefined;
        if (prop === 'then' || prop === 'catch' || prop === 'finally') return undefined;
        if (prop === '$') {
          return (segment: string | number) => makeTreatyProxy([...segments, encodePathSegment(segment)]);
        }
        if (HTTP_METHODS.has(prop)) {
          const method = prop.toUpperCase();
          const path = '/' + segments.join('/');
          const methodFn = ((arg?: any) => {
            if (typeof arg === 'string' || typeof arg === 'number') {
              return makeTreatyProxy([...segments, prop, encodePathSegment(arg)]);
            }
            if (isRouteParamObject(arg)) {
              const nextSegs = [...segments, prop];
              for (const val of Object.values(arg)) {
                nextSegs.push(encodePathSegment(val));
              }
              return makeTreatyProxy(nextSegs);
            }
            return requestRaw(method, path, arg);
          }) as any;
          return new Proxy(methodFn, {
            get(_m, subProp: string | symbol) {
              if (typeof subProp === 'symbol') return undefined;
              if (subProp === 'then' || subProp === 'catch' || subProp === 'finally') return undefined;
              return (makeTreatyProxy([...segments, prop]) as any)[subProp];
            }
          });
        }
        if (prop === 'subscribe') {
          const path = '/' + segments.join('/');
          const subFn = ((options?: { query?: Record<string, string | number | boolean | undefined>; headers?: Record<string, string> }) =>
            openWs(path, options)) as any;
          return new Proxy(subFn, {
            get(_s, subProp: string | symbol) {
              if (typeof subProp === 'symbol') return undefined;
              if (subProp === 'then' || subProp === 'catch' || subProp === 'finally') return undefined;
              return (makeTreatyProxy([...segments, 'subscribe']) as any)[subProp];
            }
          });
        }
        return makeTreatyProxy([...segments, encodeProxySegment(prop)]);
      }
    });
  };

  const safe = {
    get: (path: string, options?: ClientRequestOptions) => requestRaw('GET', path, options),
    post: (path: string, options?: ClientRequestOptions) => requestRaw('POST', path, options),
    put: (path: string, options?: ClientRequestOptions) => requestRaw('PUT', path, options),
    patch: (path: string, options?: ClientRequestOptions) => requestRaw('PATCH', path, options),
    delete: (path: string, options?: ClientRequestOptions) => requestRaw('DELETE', path, options)
  };

  const rpcProxy = makeTreatyProxy([]);
  return {
    get: (path: string, options?: ClientRequestOptions) => request('GET', path, options),
    post: (path: string, options?: ClientRequestOptions) => request('POST', path, options),
    put: (path: string, options?: ClientRequestOptions) => request('PUT', path, options),
    patch: (path: string, options?: ClientRequestOptions) => request('PATCH', path, options),
    delete: (path: string, options?: ClientRequestOptions) => request('DELETE', path, options),
    safe,
    rpc: rpcProxy,
    treaty: rpcProxy,
    ws: openWs
  } as any;
};

/**
 * Chained Proxy RPC client with strict compile-time route,
 * param, body, response, SSE, WebSocket, and per-status error inference (zero runtime overhead).
 * Works both in-memory (`bareRpc(app)`) and over network (`bareRpc<typeof app>('https://api.example.com')`).
 */
export const bareRpc = <AppOrRoutes = any>(
  baseUrlOrApp: string | ({ fetch: (req: Request) => any } & AppOrRoutes),
  clientOptions: BareClientOptions = {}
): TreatyTree<AppOrRoutes extends { __routes?: infer R extends RouteSchema } ? R : RouteSchema> =>
  bareClient<AppOrRoutes>(baseUrlOrApp, clientOptions).rpc as any;

/** @deprecated Renamed to `bareRpc` — kept as a compatibility alias in 0.3.x and scheduled for removal in v1.0.0. */
export const bareTreaty = bareRpc;
