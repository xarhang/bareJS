/**
 * Browser-only typed RPC client (`bareRpc`, `bareClient`, `bareTransformer`) with zero Node.js or server imports.
 *
 * @module
 */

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

const buildUrl = (baseUrl: string, path: string, options?: ClientRequestOptions): string => {
  let finalPath = path;
  if (options?.params) {
    const params = options.params;
    finalPath = finalPath.replace(/:([a-zA-Z0-9_]+)(?=\/|\?|$)/g, (match, key) =>
      Object.hasOwn(params, key) && params[key] !== undefined ? encodeURIComponent(String(params[key])) : match
    );
  }
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const normalizedPath = finalPath.startsWith('/') ? finalPath : `/${finalPath}`;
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
      let buf = '';
      const onAbort = () => { reader.cancel().catch(() => {}); };
      if (signal) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split(/\r?\n\r?\n/);
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith('data:')) {
                const raw = line.slice(5);
                dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
              }
            }
            if (dataLines.length === 0) continue;
            const joined = dataLines.join('\n');
            let parsed: any = joined;
            try {
              parsed = JSON.parse(joined);
              if (transformer) parsed = transformer.deserialize(parsed);
            } catch {
              /* plain text SSE frame */
            }
            yield parsed;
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
      const isRawBody =
        typeof b === 'string' ||
        b instanceof FormData ||
        b instanceof URLSearchParams ||
        b instanceof Blob ||
        b instanceof ArrayBuffer ||
        ArrayBuffer.isView(b) ||
        (typeof ReadableStream !== 'undefined' && b instanceof ReadableStream);

      if (isRawBody) {
        if (b instanceof FormData) headers.delete('content-type');
        init.body = b as RequestInit['body'];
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
            data = JSON.parse(text);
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
        return makeTreatyProxy([...segments, encodeURIComponent(String(paramArg))]);
      }
      const nextSegs = [...segments];
      for (const val of Object.values(paramArg)) {
        nextSegs.push(encodeURIComponent(String(val)));
      }
      return makeTreatyProxy(nextSegs);
    }) as any;

    return new Proxy(target, {
      get(_t, prop: string | symbol) {
        if (typeof prop === 'symbol') return undefined;
        if (prop === 'then' || prop === 'catch' || prop === 'finally') return undefined;
        if (prop === '$') {
          return (segment: string | number) => makeTreatyProxy([...segments, encodeURIComponent(String(segment))]);
        }
        if (HTTP_METHODS.has(prop)) {
          const method = prop.toUpperCase();
          const path = '/' + segments.join('/');
          const methodFn = ((arg?: any) => {
            if (typeof arg === 'string' || typeof arg === 'number') {
              return makeTreatyProxy([...segments, prop, encodeURIComponent(String(arg))]);
            }
            return requestRaw(method, path, arg);
          }) as any;
          return new Proxy(methodFn, {
            get(_m, subProp: string | symbol) {
              if (typeof subProp === 'symbol') return undefined;
              if (subProp === 'then' || subProp === 'catch' || subProp === 'finally') return undefined;
              if (subProp in Function.prototype) return methodFn[subProp];
              return (makeTreatyProxy([...segments, prop]) as any)[subProp];
            }
          });
        }
        if (prop === 'subscribe') {
          const path = '/' + segments.join('/');
          return (options?: { query?: Record<string, string | number | boolean | undefined>; headers?: Record<string, string> }) =>
            openWs(path, options);
        }
        return makeTreatyProxy([...segments, prop]);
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

/** @deprecated Renamed to `bareRpc` — will be removed in v0.3.0. */
export const bareTreaty = bareRpc;
