import { matchWsRoute, attachWsPubSub } from '../core/ws-match';

export interface BareTransformer {
  serialize(value: any): any;
  deserialize(value: any): any;
}

const BARE_TAG = '$bare';

function _serializeValue(val: any): any {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'bigint') return { [BARE_TAG]: 'bigint', v: val.toString() };
  if (t !== 'object') return val;
  if (val instanceof Date) return { [BARE_TAG]: 'date', v: val.toISOString() };
  if (val instanceof Map) {
    const entries: Array<[any, any]> = [];
    for (const [k, v] of val.entries()) entries.push([_serializeValue(k), _serializeValue(v)]);
    return { [BARE_TAG]: 'map', v: entries };
  }
  if (val instanceof Set) {
    const items: any[] = [];
    for (const v of val.values()) items.push(_serializeValue(v));
    return { [BARE_TAG]: 'set', v: items };
  }
  if (val instanceof RegExp) return { [BARE_TAG]: 'regexp', v: [val.source, val.flags] };
  if (val instanceof URL) return { [BARE_TAG]: 'url', v: val.href };
  if (Array.isArray(val)) return val.map(_serializeValue);
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = _serializeValue(val[k]);
  }
  return out;
}

function _deserializeValue(val: any): any {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(_deserializeValue);
  if (Object.hasOwn(val, BARE_TAG) && typeof val[BARE_TAG] === 'string' && Object.keys(val).length === 2) {
    switch (val[BARE_TAG]) {
      case 'date': return new Date(val.v);
      case 'bigint': return BigInt(val.v);
      case 'map': return new Map((val.v as Array<[any, any]>).map(([k, v]) => [_deserializeValue(k), _deserializeValue(v)]));
      case 'set': return new Set((val.v as any[]).map(_deserializeValue));
      case 'regexp': return new RegExp(val.v[0], val.v[1]);
      case 'url': return new URL(val.v);
    }
  }
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = _deserializeValue(val[k]);
  }
  return out;
}

/**
 * Zero-dependency rich type transformer for `bareTreaty` / `bareClient` & server responses.
 * Preserves `Date`, `Map`, `Set`, `BigInt`, `RegExp`, and `URL` across JSON/SSE boundaries.
 * Compatible with `superjson` (`{ serialize, deserialize }`) as well.
 */
export const bareTransformer: BareTransformer = {
  serialize: _serializeValue,
  deserialize: _deserializeValue
};

export interface ClientRequestOptions {
  params?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: any;
  headers?: Record<string, string>;
  /** Optional AbortSignal to cancel the HTTP request or SSE stream. */
  signal?: AbortSignal;
}

export interface BareClientOptions {
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /** Optional rich-type transformer (e.g. `bareTransformer` or `superjson`) for `Date`/`Map`/`Set`/`BigInt`. */
  transformer?: BareTransformer;
}

export type BareClientResult<T = any, E = any> =
  | { ok: true; data: T; error: null; status: number; headers: Headers }
  | { ok: false; data: null; error: E; status: number; headers: Headers };

export interface BareWsClient<In = any, Out = In> {
  send(data: Out): void;
  onMessage(cb: (data: In) => void): () => void;
  onOpen(cb: () => void): () => void;
  onClose(cb: (code: number, reason: string) => void): () => void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
}

type StripParamModifier<S extends string> =
  S extends `${infer Name}{${string}}?`
    ? Name
    : S extends `${infer Name}{${string}}`
      ? Name
      : S extends `${infer Name}?`
        ? Name
        : S;

type ExtractParams<Path extends string> =
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? { [K in StripParamModifier<Param> | keyof ExtractParams<`/${Rest}`>]: string | number }
    : Path extends `${string}:${infer Param}`
      ? { [K in StripParamModifier<Param>]: string | number }
      : Record<string, never>;

export interface RouteEndpoint {
  method: string;
  path?: string;
  params?: Record<string, any>;
  query?: Record<string, any>;
  headers?: Record<string, any>;
  body?: any;
  response?: any;
  error?: any;
}

export type RouteSchema = Record<string, RouteEndpoint>;

type RouteKey<M extends string, P extends string> = `${M} ${P}`;

type PathsForMethod<Routes extends RouteSchema, M extends string> = {
  [K in keyof Routes]: Routes[K]['method'] extends M
    ? (Routes[K]['path'] extends string ? Routes[K]['path'] : K & string)
    : never;
}[keyof Routes] & string;

type LookupRoute<Routes extends RouteSchema, M extends string, P extends string> =
  RouteKey<M, P> extends keyof Routes
    ? Routes[RouteKey<M, P>]
    : P extends keyof Routes
      ? Routes[P]
      : never;

type EndpointOptions<R extends RouteEndpoint, P extends string, WithBody extends boolean> =
  Omit<ClientRequestOptions, 'params' | 'query' | 'headers' | (WithBody extends true ? 'body' : never)> & {
    params?: R['params'] extends Record<string, any> ? R['params'] : ExtractParams<P>;
    query?: R['query'] extends Record<string, any> ? R['query'] : ClientRequestOptions['query'];
    headers?: R['headers'] extends Record<string, any> ? R['headers'] & Record<string, string> : ClientRequestOptions['headers'];
  } & (WithBody extends true ? { body?: R['body'] } : {});

type TreatyMethodOptions<R extends RouteEndpoint, WithBody extends boolean> =
  Omit<ClientRequestOptions, 'params' | 'query' | 'headers' | (WithBody extends true ? 'body' : never)> & {
    query?: R['query'] extends Record<string, any> ? R['query'] : ClientRequestOptions['query'];
    headers?: R['headers'] extends Record<string, any> ? R['headers'] & Record<string, string> : ClientRequestOptions['headers'];
  } & (WithBody extends true ? { body?: R['body'] } : {});

type EndpointError<R extends RouteEndpoint> = 'error' extends keyof R ? R['error'] : any;

export interface BareSafeClient<Routes extends RouteSchema = RouteSchema> {
  get<P extends PathsForMethod<Routes, 'GET'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'GET', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, false>
      : ClientRequestOptions
  ): Promise<BareClientResult<
    LookupRoute<Routes, 'GET', P & string> extends infer R extends RouteEndpoint ? R['response'] : any,
    LookupRoute<Routes, 'GET', P & string> extends infer R extends RouteEndpoint ? EndpointError<R> : any
  >>;

  post<P extends PathsForMethod<Routes, 'POST'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'POST', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, true>
      : ClientRequestOptions
  ): Promise<BareClientResult<
    LookupRoute<Routes, 'POST', P & string> extends infer R extends RouteEndpoint ? R['response'] : any,
    LookupRoute<Routes, 'POST', P & string> extends infer R extends RouteEndpoint ? EndpointError<R> : any
  >>;

  put<P extends PathsForMethod<Routes, 'PUT'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'PUT', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, true>
      : ClientRequestOptions
  ): Promise<BareClientResult<
    LookupRoute<Routes, 'PUT', P & string> extends infer R extends RouteEndpoint ? R['response'] : any,
    LookupRoute<Routes, 'PUT', P & string> extends infer R extends RouteEndpoint ? EndpointError<R> : any
  >>;

  patch<P extends PathsForMethod<Routes, 'PATCH'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'PATCH', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, true>
      : ClientRequestOptions
  ): Promise<BareClientResult<
    LookupRoute<Routes, 'PATCH', P & string> extends infer R extends RouteEndpoint ? R['response'] : any,
    LookupRoute<Routes, 'PATCH', P & string> extends infer R extends RouteEndpoint ? EndpointError<R> : any
  >>;

  delete<P extends PathsForMethod<Routes, 'DELETE'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'DELETE', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, false>
      : ClientRequestOptions
  ): Promise<BareClientResult<
    LookupRoute<Routes, 'DELETE', P & string> extends infer R extends RouteEndpoint ? R['response'] : any,
    LookupRoute<Routes, 'DELETE', P & string> extends infer R extends RouteEndpoint ? EndpointError<R> : any
  >>;
}

// Chained Proxy RPC fallback type (for untyped remote URLs)
export type BareTreatyNode = {
  get<T = any, E = any>(options?: ClientRequestOptions): Promise<BareClientResult<T, E>>;
  post<T = any, E = any>(options?: ClientRequestOptions): Promise<BareClientResult<T, E>>;
  put<T = any, E = any>(options?: ClientRequestOptions): Promise<BareClientResult<T, E>>;
  patch<T = any, E = any>(options?: ClientRequestOptions): Promise<BareClientResult<T, E>>;
  delete<T = any, E = any>(options?: ClientRequestOptions): Promise<BareClientResult<T, E>>;
  subscribe<In = any, Out = In>(options?: { query?: Record<string, string | number | boolean | undefined>; headers?: Record<string, string> }): BareWsClient<In, Out>;
  (params: Record<string, string | number> | string | number): BareTreatyNode;
} & {
  [segment: string]: BareTreatyNode;
};

// Strict compile-time path-tree builder for Eden Treaty-style autocomplete (0 runtime overhead)
type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (x: infer I) => void ? I : never;
type TrimLeadingSlash<P extends string> = P extends `/${infer Rest}` ? TrimLeadingSlash<Rest> : P;

type UnwrapClientResponse<T> =
  T extends { readonly __bareSse?: infer S } ? AsyncIterable<S>
  : T extends AsyncIterable<infer S> ? AsyncIterable<S>
  : T;

type TreatyLeaf<R extends RouteEndpoint> =
  R['method'] extends 'GET'
    ? { get(options?: TreatyMethodOptions<R, false>): Promise<BareClientResult<UnwrapClientResponse<R['response']>, EndpointError<R>>> }
  : R['method'] extends 'POST'
    ? { post(options?: TreatyMethodOptions<R, true>): Promise<BareClientResult<UnwrapClientResponse<R['response']>, EndpointError<R>>> }
  : R['method'] extends 'PUT'
    ? { put(options?: TreatyMethodOptions<R, true>): Promise<BareClientResult<UnwrapClientResponse<R['response']>, EndpointError<R>>> }
  : R['method'] extends 'PATCH'
    ? { patch(options?: TreatyMethodOptions<R, true>): Promise<BareClientResult<UnwrapClientResponse<R['response']>, EndpointError<R>>> }
  : R['method'] extends 'DELETE'
    ? { delete(options?: TreatyMethodOptions<R, false>): Promise<BareClientResult<UnwrapClientResponse<R['response']>, EndpointError<R>>> }
  : R['method'] extends 'WS'
    ? {
        subscribe(options?: {
          query?: R['query'] extends Record<string, any> ? R['query'] : Record<string, string | number | boolean | undefined>;
          headers?: R['headers'] extends Record<string, any> ? R['headers'] : Record<string, string>;
        }): BareWsClient<R['response'], R['body']>;
      }
  : {};

type TreatyMethodKey = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'subscribe';

type PathToRawTree<Path extends string, Leaf> =
  Path extends ''
    ? Leaf
    : Path extends `:${infer Param}/${infer Rest}`
      ? { __bareParam__: { [P in StripParamModifier<Param>]: PathToRawTree<Rest, Leaf> } }
      : Path extends `:${infer Param}`
        ? { __bareParam__: { [P in StripParamModifier<Param>]: Leaf } }
        : Path extends `${infer Seg}/${infer Rest}`
          ? { [K in Seg]: PathToRawTree<Rest, Leaf> }
          : { [K in Path]: Leaf };

type ParamArg<K extends string> = K extends any ? Record<K, string | number> : never;

type CollapseTreatyTree<T> =
  T extends Record<string, any>
    ? ('__bareParam__' extends keyof T
        ? {
            [K in Exclude<keyof T, '__bareParam__'>]: K extends TreatyMethodKey
              ? T[K]
              : CollapseTreatyTree<T[K]>;
          } & (
            T['__bareParam__'] extends Record<string, any>
              ? {
                  (params: ParamArg<keyof T['__bareParam__'] & string> | string | number): CollapseTreatyTree<
                    UnionToIntersection<T['__bareParam__'][keyof T['__bareParam__']]>
                  >;
                }
              : {}
          )
        : {
            [K in keyof T]: K extends TreatyMethodKey
              ? T[K]
              : CollapseTreatyTree<T[K]>;
          })
    : T;

export type TreatyTree<Routes extends RouteSchema> =
  string extends keyof Routes
    ? BareTreatyNode
    : [keyof Routes] extends [never]
      ? BareTreatyNode
      : CollapseTreatyTree<
          UnionToIntersection<
            {
              [K in keyof Routes]: Routes[K] extends infer R extends RouteEndpoint
                ? PathToRawTree<
                    TrimLeadingSlash<R['path'] extends string ? R['path'] : (K extends `${string} ${infer P}` ? P : '')>,
                    TreatyLeaf<R>
                  >
                : never;
            }[keyof Routes]
          >
        >;

export interface BareClient<Routes extends RouteSchema = RouteSchema> {
  get<P extends PathsForMethod<Routes, 'GET'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'GET', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, false>
      : ClientRequestOptions
  ): Promise<LookupRoute<Routes, 'GET', P & string> extends infer R extends RouteEndpoint ? R['response'] : any>;

  post<P extends PathsForMethod<Routes, 'POST'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'POST', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, true>
      : ClientRequestOptions
  ): Promise<LookupRoute<Routes, 'POST', P & string> extends infer R extends RouteEndpoint ? R['response'] : any>;

  put<P extends PathsForMethod<Routes, 'PUT'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'PUT', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, true>
      : ClientRequestOptions
  ): Promise<LookupRoute<Routes, 'PUT', P & string> extends infer R extends RouteEndpoint ? R['response'] : any>;

  patch<P extends PathsForMethod<Routes, 'PATCH'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'PATCH', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, true>
      : ClientRequestOptions
  ): Promise<LookupRoute<Routes, 'PATCH', P & string> extends infer R extends RouteEndpoint ? R['response'] : any>;

  delete<P extends PathsForMethod<Routes, 'DELETE'> | (string & {})>(
    path: P,
    options?: LookupRoute<Routes, 'DELETE', P & string> extends infer R extends RouteEndpoint
      ? EndpointOptions<R, P & string, false>
      : ClientRequestOptions
  ): Promise<LookupRoute<Routes, 'DELETE', P & string> extends infer R extends RouteEndpoint ? R['response'] : any>;

  /** Discriminated Result Union client (never throws on 4xx/5xx) */
  safe: BareSafeClient<Routes>;

  /** Chained Proxy RPC client (api.users({ id: 42 }).get()) returning BareClientResult with strict compile-time inference */
  treaty: TreatyTree<Routes>;

  /** Typed WebSocket client (supports both ws:// network URLs and in-memory BareJS app testing) */
  ws<In = any, Out = In>(
    path: string,
    options?: {
      params?: Record<string, string | number>;
      query?: Record<string, string | number | boolean | undefined>;
      headers?: Record<string, string>;
    }
  ): BareWsClient<In, Out>;
}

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

const parseWsPayload = (raw: any): any => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return raw;
      }
    }
  }
  return raw;
};

const serializeWsPayload = (data: any): any => {
  if (typeof data === 'string' || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return data;
  }
  return JSON.stringify(data);
};

const _inMemoryWsTopics = new WeakMap<object, Map<string, Set<any>>>();

const getAppWsTopics = (app: any): Map<string, Set<any>> => {
  if (!app || typeof app !== 'object') return new Map();
  let topics = _inMemoryWsTopics.get(app);
  if (!topics) {
    topics = new Map();
    _inMemoryWsTopics.set(app, topics);
  }
  return topics;
};

const createInMemoryWsClient = <In = any, Out = In>(
  app: any,
  url: string,
  headers?: Record<string, string>
): BareWsClient<In, Out> => {
  const msgListeners = new Set<(data: In) => void>();
  const openListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();
  let readyState = 1; // OPEN
  let opened = false;

  const wsRoutes: Map<string, any> | undefined = app?.wsRoutes;
  const matched = wsRoutes && wsRoutes.size > 0 ? matchWsRoute(wsRoutes, url) : undefined;
  const matchedHandler: any = matched ? matched.handler : null;
  const matchedParams: Record<string, string> = matched?.params || {};

  let cleanupTopics: () => void = () => {};
  const serverWs: any = {
    data: matchedHandler ? { ...matchedHandler, params: matchedParams } : { params: matchedParams },
    send(payload: any) {
      if (readyState !== 1) return;
      const decoded = parseWsPayload(payload);
      for (const cb of msgListeners) cb(decoded);
    },
    close(code = 1000, reason = '') {
      if (readyState === 3) return;
      readyState = 3;
      cleanupTopics();
      if (opened) {
        matchedHandler?.close?.(serverWs, code, reason);
      }
      for (const cb of closeListeners) cb(code, reason);
    }
  };
  cleanupTopics = attachWsPubSub(getAppWsTopics(app), serverWs);

  queueMicrotask(async () => {
    if (readyState !== 1) return;
    if (!matchedHandler) {
      serverWs.close(1002, 'WS_NOT_FOUND');
      return;
    }
    if (matchedHandler.__validateUpgrade) {
      try {
        const vr = await matchedHandler.__validateUpgrade(url, headers);
        if (!vr?.ok) {
          serverWs.close(1008, vr?.code || 'WS_UPGRADE_INVALID');
          return;
        }
        if (vr.query !== undefined) serverWs.data.query = vr.query;
        if (vr.headers !== undefined) serverWs.data.headers = vr.headers;
      } catch {
        serverWs.close(1008, 'WS_UPGRADE_INVALID');
        return;
      }
    }
    if (readyState !== 1) return;
    opened = true;
    for (const cb of openListeners) cb();
    matchedHandler.open?.(serverWs);
  });

  return {
    get readyState() { return readyState; },
    send(data: Out) {
      if (readyState !== 1) throw new Error('WebSocket is closed');
      matchedHandler?.message?.(serverWs, serializeWsPayload(data));
    },
    onMessage(cb) {
      msgListeners.add(cb);
      return () => msgListeners.delete(cb);
    },
    onOpen(cb) {
      openListeners.add(cb);
      return () => openListeners.delete(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    close(code = 1000, reason = '') {
      if (readyState === 3) return;
      readyState = 3;
      cleanupTopics();
      if (opened) {
        matchedHandler?.close?.(serverWs, code, reason);
      }
      for (const cb of closeListeners) cb(code, reason);
    }
  };
};

const createNetworkWsClient = <In = any, Out = In>(url: string): BareWsClient<In, Out> => {
  const wsUrl = url.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const socket = new WebSocket(wsUrl);
  const msgListeners = new Set<(data: In) => void>();
  const openListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();
  let closeEmitted = false;
  const emitClose = (code: number, reason: string) => {
    if (closeEmitted) return;
    closeEmitted = true;
    for (const cb of closeListeners) cb(code, reason);
  };

  socket.onmessage = (ev) => {
    const decoded = parseWsPayload(ev.data);
    for (const cb of msgListeners) cb(decoded);
  };
  socket.onopen = () => {
    for (const cb of openListeners) cb();
  };
  socket.onclose = (ev) => {
    emitClose(ev.code || 1006, ev.reason);
  };
  socket.onerror = () => {
    queueMicrotask(() => {
      if (!closeEmitted && socket.readyState !== 1) {
        emitClose(1006, 'WebSocket connection failed');
      }
    });
  };

  return {
    get readyState() { return socket.readyState; },
    send(data: Out) {
      socket.send(serializeWsPayload(data));
    },
    onMessage(cb) {
      msgListeners.add(cb);
      return () => msgListeners.delete(cb);
    },
    onOpen(cb) {
      openListeners.add(cb);
      return () => openListeners.delete(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    close(code?: number, reason?: string) {
      socket.close(code, reason);
    }
  };
};

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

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
        if (HTTP_METHODS.has(prop)) {
          const method = prop.toUpperCase();
          const path = '/' + segments.join('/');
          return (options?: ClientRequestOptions) => requestRaw(method, path, options);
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

  return {
    get: (path: string, options?: ClientRequestOptions) => request('GET', path, options),
    post: (path: string, options?: ClientRequestOptions) => request('POST', path, options),
    put: (path: string, options?: ClientRequestOptions) => request('PUT', path, options),
    patch: (path: string, options?: ClientRequestOptions) => request('PATCH', path, options),
    delete: (path: string, options?: ClientRequestOptions) => request('DELETE', path, options),
    safe,
    treaty: makeTreatyProxy([]),
    ws: openWs
  } as any;
};

/**
 * Chained Proxy RPC client (Eden Treaty-style) with strict compile-time route,
 * param, body, response, and per-status error inference (zero runtime overhead).
 * Works both in-memory (`bareTreaty(app)`) and over network (`bareTreaty<typeof app>('https://api.example.com')`).
 */
export const bareTreaty = <AppOrRoutes = any>(
  baseUrlOrApp: string | ({ fetch: (req: Request) => any } & AppOrRoutes),
  clientOptions: BareClientOptions = {}
): TreatyTree<AppOrRoutes extends { __routes?: infer R extends RouteSchema } ? R : RouteSchema> =>
  bareClient<AppOrRoutes>(baseUrlOrApp, clientOptions).treaty as any;
