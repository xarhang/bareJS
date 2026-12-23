/**
 * Compile-time RPC & Treaty TypeScript types for `bareClient` / `bareTreaty`.
 */
import type { BareTransformer } from './transformer';

/** Configuration and type contract for `ClientRequestOptions`. */
export interface ClientRequestOptions {
  params?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: any;
  headers?: Record<string, string>;
  /** Optional AbortSignal to cancel the HTTP request or SSE stream. */
  signal?: AbortSignal;
}

/** Configuration and type contract for `BareClientOptions`. */
export interface BareClientOptions {
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /** Optional rich-type transformer (e.g. `bareTransformer` or `superjson`) for `Date`/`Map`/`Set`/`BigInt`. */
  transformer?: BareTransformer;
}

/** Type definition for `BareClientResult`. */
export type BareClientResult<T = any, E = any> =
  | { ok: true; data: T; error: null; status: number; headers: Headers }
  | { ok: false; data: null; error: E; status: number; headers: Headers };

/** Configuration and type contract for `BareWsClient`. */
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

/** Configuration and type contract for `RouteEndpoint`. */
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

/** Type definition for `RouteSchema`. */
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

/** Configuration and type contract for `BareSafeClient`. */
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
/** Type definition for `BareTreatyNode`. */
export type BareTreatyNode = {
  get: (<T = any, E = any>(options?: ClientRequestOptions) => Promise<BareClientResult<T, E>>) & BareTreatyNode;
  post: (<T = any, E = any>(options?: ClientRequestOptions) => Promise<BareClientResult<T, E>>) & BareTreatyNode;
  put: (<T = any, E = any>(options?: ClientRequestOptions) => Promise<BareClientResult<T, E>>) & BareTreatyNode;
  patch: (<T = any, E = any>(options?: ClientRequestOptions) => Promise<BareClientResult<T, E>>) & BareTreatyNode;
  delete: (<T = any, E = any>(options?: ClientRequestOptions) => Promise<BareClientResult<T, E>>) & BareTreatyNode;
  subscribe: (<In = any, Out = In>(options?: { query?: Record<string, string | number | boolean | undefined>; headers?: Record<string, string> }) => BareWsClient<In, Out>) & BareTreatyNode;
  $(segment: string): BareTreatyNode;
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

type CollapseMethodOrNode<V> =
  V extends (...args: any[]) => any
    ? [keyof V] extends [never]
      ? V
      : V & CollapseTreatyTree<{ [P in keyof V]: V[P] }>
    : CollapseTreatyTree<V>;

type CollapseTreatyTree<T> =
  T extends Record<string, any>
    ? ('__bareParam__' extends keyof T
        ? {
            [K in Exclude<keyof T, '__bareParam__'>]: K extends TreatyMethodKey
              ? CollapseMethodOrNode<T[K]>
              : CollapseTreatyTree<T[K]>;
          } & {
            $<S extends Exclude<keyof T, '__bareParam__'> & string>(
              segment: S
            ): CollapseTreatyTree<{ [P in keyof T[S]]: T[S][P] }>;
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
              ? CollapseMethodOrNode<T[K]>
              : CollapseTreatyTree<T[K]>;
          } & (
            [keyof T] extends [never]
              ? {}
              : {
                  $<S extends keyof T & string>(
                    segment: S
                  ): CollapseTreatyTree<{ [P in keyof T[S]]: T[S][P] }>;
                }
          ))
    : T;

/** Type definition for `TreatyTree`. */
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

/** Configuration and type contract for `BareClient`. */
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

  /** Chained Proxy RPC client (`api.users({ id: 42 }).get()`) returning BareClientResult with strict compile-time inference */
  rpc: TreatyTree<Routes>;

  /** Backward-compatible alias for `rpc` */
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

/** Type definition for `BareRpcNode`. */
export type BareRpcNode = BareTreatyNode;
/** Type definition for `RpcTree`. */
export type RpcTree<Routes extends RouteSchema> = TreatyTree<Routes>;
