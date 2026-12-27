import { encodeRoutePath } from './route-path';
import { findRouteIssues } from "./route-diagnostics";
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

const SCHEMA_KEYS = new Set(['body', 'query', 'params', 'headers', 'cookies', 'response', 'stripUnknown', 'detail', 'maxBodySize']);

/** A middleware that cannot run must stop the app at startup: skipping it would leave the route open. */
const rejectHandler = (where: string, item: unknown): never => {
  const got = Array.isArray(item) ? 'an array (spread it: ...middlewares)' : item === null ? 'null' : typeof item;
  throw new TypeError(`${where}: expected a middleware function, got ${got}`);
};

type OnFail = (err: any, ctx: Context, own?: (err: any, ctx: Context) => any) => Promise<Response>;

/**
 * Runs the `onRequest`, `onResponse` and `onError` hooks of a sub-app, scoped to the routes it brings to its parent.
 * `requestOnly`: for WebSocket routes, whose upgrade has no response for a hook.
 */
const subAppHooks = (router: any, requestOnly = false): any[] => {
  const before: Array<(req: Request, peerIp?: string) => any> = router.requestHooks?.slice() ?? [];
  const after: Array<(req: Request, res: Response, durationMs: number) => any> = router.responseHooks?.slice() ?? [];
  const onError: ((err: any, ctx: Context) => any) | undefined = router.errorHandler;
  const early = async (ctx: Context) => {
    for (let i = 0; i < before.length; i++) {
      const res = await before[i]!(ctx.req, ctx._peerIp);
      if (res instanceof Response) return res;
    }
  };
  if (requestOnly || (after.length === 0 && !onError)) return before.length > 0 ? [early] : [];
  const wrap: any = async (ctx: Context, next: () => any, onFail: OnFail) => {
    const start = performance.now();
    let res: any;
    try {
      res = (await early(ctx)) ?? (await next());
    } catch (err) {
      res = await onFail(err, ctx, onError);
    }
    // The check that `cache()` makes in development must not count as a request
    if (!(res instanceof Response) || (ctx as any)._shadow) return res;
    try {
      for (let i = 0; i < after.length; i++) {
        const changed = await after[i]!(ctx.req, res, performance.now() - start);
        if (changed instanceof Response) res = changed;
      }
    } catch (err) {
      res = await onFail(err, ctx, onError);
    }
    return res;
  };
  wrap.__wrapHandler = wrap;
  wrap.__needsErrors = true;
  return [wrap];
};

/**
 * The code of `BareRouter`, without the types of its routes. `BareRouter` and `BareJS` add those themselves: if one of
 * them inherited the types of the other, TypeScript would compare every route method with every other one, several levels
 * deep, which takes over 5 million steps and is an error (TS2589) in TypeScript 7.
 */
export class RouterCore {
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
    let i = 0;
    while (i < parts.length) {
      const part = parts[i]!;
      if (part.startsWith(':') && part.endsWith('?')) {
        let j = i;
        while (j < parts.length && parts[j]!.startsWith(':') && parts[j]!.endsWith('?')) j++;
        const prefixes: string[] = [''];
        let acc = '';
        for (let k = i; k < j; k++) {
          acc += '/' + parts[k]!.slice(0, -1);
          prefixes.push(acc);
        }
        const next: string[] = [];
        for (let p = 0; p < paths.length; p++) {
          for (let q = 0; q < prefixes.length; q++) {
            next.push(paths[p]! + prefixes[q]!);
          }
        }
        paths = next;
        i = j;
      } else {
        for (let p = 0; p < paths.length; p++) {
          paths[p] = paths[p]! + '/' + part;
        }
        i++;
      }
    }
    return Array.from(new Set(paths));
  }

  private httpRoutes(): { method: string; path: string }[] {
    return this.routes.map((r) => ({ method: r.method, path: r.path || "/" }));
  }

  /** Returns every registered route as `{ method, path }` (read-only snapshot, for inspection/debugging). */
  public listRoutes(): { method: string; path: string }[] {
    return this.httpRoutes();
  }

  /**
   * Static diagnostics for common routing mistakes. Returns human-readable hints:
   * duplicate method+path registrations (the later one is unreachable) and sibling
   * routes that use different param names at the same position (e.g. `/u/:id` vs `/u/:userId/x`).
   */
  public findRouteIssues(): string[] {
    return findRouteIssues(this.httpRoutes());
  }

  /** @internal Keys accepted in a route options object. */
  protected _isRouteOption(key: string): boolean {
    return SCHEMA_KEYS.has(key);
  }

  /** @internal Throws on route arguments that would otherwise be ignored without a word. */
  protected _checkHandlers(where: string, handlers: unknown[]): void {
    for (const h of handlers) {
      if (typeof h === 'function' || h === false) continue;
      if (!h || typeof h !== 'object' || Array.isArray(h)) rejectHandler(where, h);
      for (const key of Object.keys(h as object)) {
        if (!this._isRouteOption(key)) {
          throw new TypeError(`${where}: unknown route option "${key}". Schemas go under body/query/params/headers/cookies/response, and a macro must be registered with app.macro() first.`);
        }
      }
    }
  }

  protected _add(method: string, path: string, handlers: HandlersChain): this {
    let fullPath = encodeRoutePath((this.prefix + "/" + path).replace(/\/+/g, "/"));

    if (fullPath.endsWith("/")) fullPath = fullPath.slice(0, -1);

    this._checkHandlers(`${method} ${fullPath || '/'}`, handlers);
    if (!handlers.some((h) => typeof h === 'function')) {
      throw new TypeError(`${method} ${fullPath || '/'}: a route needs a handler function`);
    }
    const resolvedHandlers: any[] = [];
    for (let i = 0; i < handlers.length; i++) {
      const h = handlers[i];
      if (typeof h === 'function') {
        resolvedHandlers.push(h);
      } else if (h && typeof h === 'object') {
        resolvedHandlers.push(schemaValidator(h as RouteSchemas));
      }
    }

    const expanded = RouterCore.expandOptionalPaths(fullPath || "");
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

  public get: any = (path: string, ...h: HandlersChain) => this._add("GET", path, h);
  public post: any = (path: string, ...h: HandlersChain) => this._add("POST", path, h);
  public put: any = (path: string, ...h: HandlersChain) => this._add("PUT", path, h);
  public patch: any = (path: string, ...h: HandlersChain) => this._add("PATCH", path, h);
  public delete: any = (path: string, ...h: HandlersChain) => this._add("DELETE", path, h);
  public options: any = (path: string, ...h: HandlersChain) => this._add("OPTIONS", path, h);
  public head: any = (path: string, ...h: HandlersChain) => this._add("HEAD", path, h);
  public all: any = (path: string, ...h: HandlersChain) => {
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
      this._add(m, path, h);
    }
    return this;
  };

  protected _createGroupRouter(prefix: string, middleware: any[]): BareRouter<any> {
    return new BareRouter(prefix, middleware);
  }

  protected _onMergeRouter(_prefix: string, _router: BareRouter<any>, _middleware: any[]): void {}

  public group(path: string, callback: (router: BareRouter<any>) => void): this;
  public group(path: string, ...args: [...Middleware[], (router: BareRouter<any>) => void]): this;
  public group(path: string, ...args: any[]): this {
    const callback = args.pop();
    const middleware = args.filter((mw) => mw !== false);
    for (const mw of middleware) if (typeof mw !== 'function') rejectHandler(`group("${path}")`, mw);

    const newPrefix = (this.prefix + "/" + path).replace(/\/+/g, "/");
    const subRouter = this._createGroupRouter(newPrefix, [...this.groupMiddleware, ...middleware]);

    callback(subRouter);
    const hooks = subAppHooks(subRouter);
    // After the middleware of this app, as in `route()`
    const at = this.groupMiddleware.length;
    for (const r of subRouter.routes) {
      this.routes.push(hooks.length > 0 ? { ...r, handlers: [...r.handlers.slice(0, at), ...hooks, ...r.handlers.slice(at)] } : r);
    }
    this._onMergeRouter("", subRouter, subAppHooks(subRouter, true));
    this._onRouteMutate?.();
    return this;
  }

  private _mountRouter(prefix: string, router: BareRouter<any>, prefixMws: any[] = []) {
    const own = [...this.groupMiddleware, ...prefixMws];
    const middleware = [...own, ...subAppHooks(router)];
    const base = encodeRoutePath((this.prefix + "/" + prefix).replace(/\/+/g, "/").replace(/\/$/, ""));
    for (const r of router.routes) {
      let fullPath = (base + "/" + r.path).replace(/\/+/g, "/");
      if (fullPath.endsWith("/")) fullPath = fullPath.slice(0, -1);
      this.routes.push({
        method: r.method,
        path: fullPath || "",
        handlers: [...middleware, ...r.handlers]
      });
    }
    this._onMergeRouter(base, router, [...own, ...subAppHooks(router, true)]);
    this._onRouteMutate?.();
  }

  public route(prefix: string, router: any): any {
    if (!this._isPluginInstalled(router)) {
      this._mountRouter(prefix, router);
    }
    return this;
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
        } else if (item !== false) {
          rejectHandler(`use("${prefixOrMw}")`, item);
        }
      }
      if (prefixRouters.length === 0) {
        if (rest.some((item) => item instanceof BareRouter || (item && item.routes))) {
          return this;
        }
        throw new TypeError(`BareRouter.use("${prefixOrMw}", ...) requires a BareRouter instance`);
      }
      for (let i = 0; i < prefixRouters.length; i++) {
        this._mountRouter(prefixOrMw, prefixRouters[i], prefixMws);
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
      } else if (item !== false) {
        rejectHandler('use()', item);
      }
    }
    this._onRouteMutate?.();
    return this;
  }
}

/** BareJS `BareRouter` class. */
export class BareRouter<Routes extends RouteSchema = {}> extends RouterCore {
  declare readonly __routes: Routes;

  declare public get: AddRouterRoute<Routes, 'GET'>;
  declare public post: AddRouterRoute<Routes, 'POST'>;
  declare public put: AddRouterRoute<Routes, 'PUT'>;
  declare public patch: AddRouterRoute<Routes, 'PATCH'>;
  declare public delete: AddRouterRoute<Routes, 'DELETE'>;
  declare public options: AddRouterRoute<Routes, 'OPTIONS'>;
  declare public head: AddRouterRoute<Routes, 'HEAD'>;
  declare public all: AddRouterRoute<Routes, 'ALL'>;

  public override route<P extends string, R2 extends RouteSchema = {}>(
    prefix: P,
    router: BareRouter<R2>
  ): BareRouter<Routes & PrefixRoutes<P, R2>> {
    return super.route(prefix, router);
  }

  public override use<R2 extends RouteSchema = {}>(mw: BareRouter<R2>): BareRouter<Routes & R2>;
  public override use<P extends string, R2 extends RouteSchema = {}>(prefix: P, mw: BareRouter<R2>): BareRouter<Routes & PrefixRoutes<P, R2>>;
  public override use(mw: Middleware): BareRouter<Routes>;
  public override use(...mws: any[]): BareRouter<Routes>;
  public override use(prefixOrMw: any, ...rest: any[]): any {
    return super.use(prefixOrMw, ...rest);
  }
}
