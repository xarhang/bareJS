import {
  type Context,
  type Middleware,
  type Handler
} from '../core/context';
import { schemaValidator, type RouteSchemas } from '../security/validators';

import type { RouteEndpoint, RouteSchema } from '../client/index';

type HandlersChain = (Middleware | Handler | RouteSchemas)[];

/** Type definition for `InferSchema`. */
export type InferSchema<S> =
  S extends { '~standard': { types?: { output: infer T } } } ? T
  : S extends { static: infer T } ? T
  : S extends { _output: infer T } ? T
  : any;

type SuccessStatusKey = 200 | 201 | 202 | 203 | 204 | '200' | '201' | '202' | '203' | '204';
type ErrorStatusKey =
  | 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 502 | 503
  | '400' | '401' | '403' | '404' | '409' | '413' | '415' | '422' | '429' | '500' | '502' | '503';

type IsSingleSchema<S> =
  S extends { '~standard': any } ? true
  : S extends { static: any } ? true
  : S extends { _output: any } ? true
  : S extends { type: string } ? true
  : S extends { properties: Record<string, any> } ? true
  : false;

/** Type definition for `InferResponseSuccess`. */
export type InferResponseSuccess<R> =
  IsSingleSchema<R> extends true
    ? InferSchema<R>
    : R extends Record<string | number, any>
      ? ([Extract<keyof R, SuccessStatusKey>] extends [never]
          ? InferSchema<R[keyof R]>
          : InferSchema<R[Extract<keyof R, SuccessStatusKey>]>)
      : InferSchema<R>;

/** Type definition for `InferResponseError`. */
export type InferResponseError<R> =
  IsSingleSchema<R> extends true
    ? any
    : R extends Record<string | number, any>
      ? ([Extract<keyof R, ErrorStatusKey>] extends [never]
          ? any
          : InferSchema<R[Extract<keyof R, ErrorStatusKey>]>)
      : any;

type StripLeadingSlash<S extends string> = S extends `/${infer Rest}` ? StripLeadingSlash<Rest> : S;
type StripTrailingSlash<S extends string> = S extends `${infer Rest}/` ? StripTrailingSlash<Rest> : S;
type NormalizePrefix<P extends string> = StripTrailingSlash<StripLeadingSlash<P>> extends ''
  ? ''
  : `/${StripTrailingSlash<StripLeadingSlash<P>>}`;

type JoinPath<P extends string, Sub extends string> =
  NormalizePrefix<P> extends ''
    ? (Sub extends '' ? '/' : (Sub extends `/${string}` ? Sub : `/${Sub}`))
    : (StripLeadingSlash<Sub> extends ''
        ? NormalizePrefix<P>
        : `${NormalizePrefix<P>}/${StripLeadingSlash<Sub>}`);

/** Type definition for `PrefixRoutes`. */
export type PrefixRoutes<P extends string, R extends RouteSchema> = {
  [K in keyof R as K extends `${infer M} ${infer Sub}`
    ? `${M} ${JoinPath<P, Sub>}`
    : K]: R[K] extends infer E extends RouteEndpoint
      ? Omit<E, 'path'> & {
          path: E['path'] extends string
            ? JoinPath<P, E['path']>
            : JoinPath<P, K extends `${string} ${infer Sub}` ? Sub : (K & string)>;
        }
      : R[K];
};

type CleanParam<S extends string> =
  S extends `${infer Name}{${string}}` ? Name
  : S extends `${infer Name}?` ? Name
  : S;

/** Type definition for `ExtractRouteParams`. */
export type ExtractRouteParams<P extends string> =
  P extends `${string}:${infer Param}/${infer Rest}`
    ? (Param extends `${string}?`
        ? { [K in CleanParam<Param>]?: string }
        : { [K in CleanParam<Param>]: string }) & ExtractRouteParams<`/${Rest}`>
    : P extends `${string}:${infer Param}`
      ? (Param extends `${string}?`
          ? { [K in CleanParam<Param>]?: string }
          : { [K in CleanParam<Param>]: string })
      : Record<string, string>;

type TypedRouterHandler<S extends RouteSchemas, Res, P extends string = string> = (
  ctx: Omit<Context, 'body' | 'query' | 'params' | 'cookies'> & {
    body: S extends { body: infer B } ? InferSchema<B> : any;
    query: S extends { query: infer Q } ? InferSchema<Q> : Record<string, string>;
    params: S extends { params: infer Pa } ? InferSchema<Pa> : ExtractRouteParams<P>;
    cookies: S extends { cookies: infer C } ? InferSchema<C> : Record<string, string>;
  }
) => Res | Promise<Res>;

type RouterRouteRecord<M extends string, P extends string, S, Res> = Record<`${M} ${P}`, {
  method: M;
  path: P;
  params: S extends { params: infer Pa } ? InferSchema<Pa> : ExtractRouteParams<P>;
  query: S extends { query: infer Q } ? InferSchema<Q> : Record<string, any>;
  headers: S extends { headers: infer H } ? InferSchema<H> : Record<string, string>;
  body: S extends { body: infer B } ? InferSchema<B> : any;
  response: S extends { response: infer R } ? InferResponseSuccess<R> : Awaited<Res>;
  error: S extends { response: infer R } ? InferResponseError<R> : any;
}>;

type AddRouterRoute<Routes extends RouteSchema, M extends string> = {
  <P extends string, S extends RouteSchemas, Res = S extends { response: infer R } ? (InferResponseSuccess<R> | InferResponseError<R>) : any>(
    path: P,
    schemas: S,
    handler: TypedRouterHandler<S, Res, P>
  ): BareRouter<Routes & RouterRouteRecord<M, P, S, Res>>;
  <P extends string, S extends RouteSchemas, Res = S extends { response: infer R } ? (InferResponseSuccess<R> | InferResponseError<R>) : any>(
    path: P,
    mw1: Middleware,
    schemas: S,
    handler: TypedRouterHandler<S, Res, P>
  ): BareRouter<Routes & RouterRouteRecord<M, P, S, Res>>;
  <P extends string, S extends RouteSchemas, Res = S extends { response: infer R } ? (InferResponseSuccess<R> | InferResponseError<R>) : any>(
    path: P,
    mw1: Middleware,
    mw2: Middleware,
    schemas: S,
    handler: TypedRouterHandler<S, Res, P>
  ): BareRouter<Routes & RouterRouteRecord<M, P, S, Res>>;
  <P extends string, Res>(
    path: P,
    handler: (ctx: Context & { params: ExtractRouteParams<P> }) => Res | Promise<Res>
  ): BareRouter<Routes & Record<`${M} ${P}`, { method: M; path: P; params: ExtractRouteParams<P>; response: Awaited<Res>; error: any }>>;
  <P extends string, Res>(
    path: P,
    mw1: Middleware,
    handler: (ctx: Context & { params: ExtractRouteParams<P> }) => Res | Promise<Res>
  ): BareRouter<Routes & Record<`${M} ${P}`, { method: M; path: P; params: ExtractRouteParams<P>; response: Awaited<Res>; error: any }>>;
  <P extends string, Res>(
    path: P,
    mw1: Middleware,
    mw2: Middleware,
    handler: (ctx: Context & { params: ExtractRouteParams<P> }) => Res | Promise<Res>
  ): BareRouter<Routes & Record<`${M} ${P}`, { method: M; path: P; params: ExtractRouteParams<P>; response: Awaited<Res>; error: any }>>;
  <P extends string, Res = any>(
    path: P,
    ...handlers: any[]
  ): BareRouter<Routes & Record<`${M} ${P}`, { method: M; path: P; response: Awaited<Res>; error: any }>>;
};

/** BareJS `BareRouter` class. */
export class BareRouter<Routes extends RouteSchema = {}> {
  declare readonly __routes: Routes;
  public routes: any[] = [];
  protected _onRouteMutate?(): void;

  constructor(
    public prefix: string = "",
    public groupMiddleware: any[] = []
  ) { }

  private static expandOptionalPaths(fullPath: string): string[] {
    if (!fullPath.includes('?')) return [fullPath];
    const parts = fullPath.split('/').filter(Boolean);
    const hasOptParam = parts.some((p) => p.startsWith(':') && p.endsWith('?'));
    if (!hasOptParam) return [fullPath];

    let paths: string[] = [''];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.startsWith(':') && part.endsWith('?')) {
        const concrete = part.slice(0, -1);
        const next: string[] = [];
        for (let j = 0; j < paths.length; j++) {
          next.push(paths[j]!); // omitted
          next.push(paths[j]! + '/' + concrete); // included
        }
        paths = next;
      } else {
        for (let j = 0; j < paths.length; j++) {
          paths[j] = paths[j]! + '/' + part;
        }
      }
    }
    return Array.from(new Set(paths));
  }

  /** Returns every registered route as `{ method, path }` (read-only snapshot, for inspection/debugging). */
  public listRoutes(): { method: string; path: string }[] {
    return this.routes.map((r) => ({ method: r.method, path: r.path || "/" }));
  }

  /**
   * Static diagnostics for common routing mistakes. Returns human-readable hints:
   * duplicate method+path registrations (the later one is unreachable) and sibling
   * routes that use different param names at the same position (e.g. `/u/:id` vs `/u/:userId/x`).
   */
  public findRouteIssues(): string[] {
    const issues: string[] = [];
    const seen = new Set<string>();
    const paramNameAt = new Map<string, string>();
    for (const r of this.routes) {
      const p: string = r.path || "/";
      const key = `${r.method} ${p}`;
      if (seen.has(key)) {
        issues.push(`Duplicate route "${key}" — the later registration is unreachable. Did you register it twice?`);
      } else {
        seen.add(key);
      }
      const segs = p.split("/");
      let prefix = "";
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i]!;
        if (s.charCodeAt(0) === 58 /* : */) {
          const name = s.endsWith("?") ? s.slice(1, -1) : s.slice(1);
          const k = prefix;
          const prev = paramNameAt.get(k);
          if (prev === undefined) paramNameAt.set(k, name);
          else if (prev !== name) {
            const msg = `Param name conflict under "${k || "/"}": ":${prev}" vs ":${name}". Use the same name for sibling routes.`;
            if (!issues.includes(msg)) issues.push(msg);
          }
        }
        prefix += (i === 0 ? "" : "/") + s;
      }
    }
    return issues;
  }

  protected _add(method: string, path: string, handlers: HandlersChain): this {
    let fullPath = (this.prefix + "/" + path)
        .replace(/\/+/g, "/");

    if (fullPath.endsWith("/")) fullPath = fullPath.slice(0, -1);

    const resolvedHandlers: any[] = [];
    for (let i = 0; i < handlers.length; i++) {
      const h = handlers[i];
      if (typeof h === 'function') {
        resolvedHandlers.push(h);
      } else if (h && typeof h === 'object') {
        resolvedHandlers.push(schemaValidator(h as RouteSchemas));
      }
    }

    const expanded = BareRouter.expandOptionalPaths(fullPath || "");
    const upperMethod = method.toUpperCase();
    for (let i = 0; i < expanded.length; i++) {
      this.routes.push({
        method: upperMethod,
        path: expanded[i]!,
        handlers: [...this.groupMiddleware, ...resolvedHandlers]
      });
    }
    this._onRouteMutate?.();
    return this;
  }

  public get: AddRouterRoute<Routes, 'GET'> = ((path: string, ...h: HandlersChain) => this._add("GET", path, h)) as any;
  public post: AddRouterRoute<Routes, 'POST'> = ((path: string, ...h: HandlersChain) => this._add("POST", path, h)) as any;
  public put: AddRouterRoute<Routes, 'PUT'> = ((path: string, ...h: HandlersChain) => this._add("PUT", path, h)) as any;
  public patch: AddRouterRoute<Routes, 'PATCH'> = ((path: string, ...h: HandlersChain) => this._add("PATCH", path, h)) as any;
  public delete: AddRouterRoute<Routes, 'DELETE'> = ((path: string, ...h: HandlersChain) => this._add("DELETE", path, h)) as any;
  public options: AddRouterRoute<Routes, 'OPTIONS'> = ((path: string, ...h: HandlersChain) => this._add("OPTIONS", path, h)) as any;
  public head: AddRouterRoute<Routes, 'HEAD'> = ((path: string, ...h: HandlersChain) => this._add("HEAD", path, h)) as any;
  public all: AddRouterRoute<Routes, 'ALL'> = ((path: string, ...h: HandlersChain) => {
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
      this._add(m, path, h);
    }
    return this;
  }) as any;

  protected _createGroupRouter(prefix: string, middleware: any[]): BareRouter<any> {
    return new BareRouter(prefix, middleware);
  }

  protected _onMergeRouter(_prefix: string, _router: BareRouter<any>): void {}

  public group(path: string, callback: (router: BareRouter<any>) => void): this;
  public group(path: string, ...args: [...Middleware[], (router: BareRouter<any>) => void]): this;
  public group(path: string, ...args: any[]): this {
    const callback = args.pop();
    const middleware = args;

    const newPrefix = (this.prefix + "/" + path).replace(/\/+/g, "/");
    const subRouter = this._createGroupRouter(newPrefix, [...this.groupMiddleware, ...middleware]);

    callback(subRouter);
    this.routes.push(...subRouter.routes);
    this._onMergeRouter("", subRouter);
    this._onRouteMutate?.();
    return this;
  }

  private _mountRouter(prefix: string, router: BareRouter<any>) {
    const base = (this.prefix + "/" + prefix).replace(/\/+/g, "/").replace(/\/$/, "");
    for (const r of router.routes) {
      let fullPath = (base + "/" + r.path).replace(/\/+/g, "/");
      if (fullPath.endsWith("/")) fullPath = fullPath.slice(0, -1);
      this.routes.push({
        method: r.method,
        path: fullPath || "",
        handlers: [...this.groupMiddleware, ...r.handlers]
      });
    }
    this._onMergeRouter(base, router);
    this._onRouteMutate?.();
  }

  public route<P extends string, R2 extends RouteSchema = {}>(
    prefix: P,
    router: BareRouter<R2>
  ): BareRouter<Routes & PrefixRoutes<P, R2>> {
    if (!this._isPluginInstalled(router)) {
      this._mountRouter(prefix, router);
    }
    return this as any;
  }

  protected _installedPlugins?: Set<string>;
  public pluginName?: string;
  public pluginSeed?: unknown;

  protected _isPluginInstalled(item: any): boolean {
    const pName = item?.pluginName ?? (typeof item?.install === 'function' ? item.name : undefined);
    if (typeof pName !== 'string' || !pName) return false;
    const pSeed = item?.pluginSeed !== undefined ? item.pluginSeed : item?.seed;
    let seedKey = '';
    if (pSeed !== undefined) {
      try { seedKey = JSON.stringify(pSeed); } catch { seedKey = String(pSeed); }
    }
    const key = `${pName}::${seedKey}`;
    if (!this._installedPlugins) this._installedPlugins = new Set();
    if (this._installedPlugins.has(key)) return true;
    this._installedPlugins.add(key);
    return false;
  }

  public use<R2 extends RouteSchema = {}>(mw: BareRouter<R2>): BareRouter<Routes & R2>;
  public use<P extends string, R2 extends RouteSchema = {}>(prefix: P, mw: BareRouter<R2>): BareRouter<Routes & PrefixRoutes<P, R2>>;
  public use(mw: Middleware): BareRouter<Routes>;
  public use(...mws: any[]): BareRouter<Routes>;
  public use(prefixOrMw: any, ...rest: any[]): any {
    if (typeof prefixOrMw === 'string') {
      const prefixMws: any[] = [];
      const prefixRouters: any[] = [];
      for (let i = 0; i < rest.length; i++) {
        const item = rest[i];
        if (item instanceof BareRouter || (item && item.routes)) {
          if (!this._isPluginInstalled(item)) prefixRouters.push(item);
        } else if (typeof item === 'function') {
          prefixMws.push(item);
        }
      }
      if (prefixRouters.length === 0) {
        if (rest.some((item) => item instanceof BareRouter || (item && item.routes))) {
          return this;
        }
        throw new TypeError(`BareRouter.use("${prefixOrMw}", ...) requires a BareRouter instance`);
      }
      for (let i = 0; i < prefixRouters.length; i++) {
        const prevLen = this.routes.length;
        this._mountRouter(prefixOrMw, prefixRouters[i]);
        if (prefixMws.length > 0) {
          for (let j = prevLen; j < this.routes.length; j++) {
            this.routes[j].handlers = [...this.groupMiddleware, ...prefixMws, ...this.routes[j].handlers.slice(this.groupMiddleware.length)];
          }
        }
      }
      this._onRouteMutate?.();
      return this;
    }

    const all = [prefixOrMw, ...rest];
    for (let i = 0; i < all.length; i++) {
      const item = all[i];
      if (item instanceof BareRouter || (item && item.routes)) {
        if (!this._isPluginInstalled(item)) this._mountRouter("", item);
      } else if (item && typeof item.install === 'function') {
        if (!this._isPluginInstalled(item)) item.install(this);
      } else if (typeof item === 'function') {
        this.groupMiddleware.push(item);
      }
    }
    this._onRouteMutate?.();
    return this;
  }
}
