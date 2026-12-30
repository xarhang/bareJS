/**
 * Zero-Node, zero-dependency BareJS Edge runtime for Cloudflare Workers, Vercel Edge, and Deno Deploy.
 *
 * @module
 */

import { bareClient, bareRpc, bareTreaty, bareTransformer, type BareTransformer } from './client/index';
import { cors } from './security/cors';
import { csrf, type CsrfOptions } from './security/csrf';
import { securityHeaders } from './security/headers';
import { rateLimit } from './security/rateLimit';
import { timeout } from './security/timeout';
import { findRouteIssues, suggestRoute } from './core/route-diagnostics';
import { isDevEnv } from './core/env';
import { openHeadRequest } from './core/head-request';
import { fixRequestUrl, encodeRoutePath, expandOptional } from './core/route-path';
import { finishFetchedOnEdge, withHeaders } from './core/fetched';
import { isRawBody, rawBodyResponse, unshareResponse } from './core/raw-body';
import { isPolicy } from './utils/cache-check';
import { readsFormOf } from './utils/form-params';
import { circuitBreaker } from './security/resilience';
import { redisStore, type SecurityStore } from './security/store';
import {
  bareAuth,
  createToken,
  basicAuth,
  hasRole,
  revokeToken,
  isTokenRevoked,
  type BareAuthOptions,
  type BareJwk,
  type CreateTokenOptions,
  type JwtAlgorithm
} from './security/edge-auth';
import { idempotency, type EdgeIdempotencyOptions } from './security/edge-idempotency';
import { healthcheck } from './utils/health';
import { logger } from './utils/logger';
import { generateOpenAPISpec, renderDocsHTML, type OpenAPIOptions } from './utils/openapi';
import { docsRoutes, mountedHandler } from './utils/docs-routes';
import { addMacros, deriveMiddleware } from './core/derive';
import { jsonRpcHandler, type JsonRpcOptions } from './core/json-rpc';
import {
  EMPTY_PARAMS,
  EdgeContext,
  isContextName,
  type EdgeCompatMiddleware,
  type EdgeHandler,
  type EdgeMiddleware,
  type EdgeNext
} from './edge/context';
import { filterReplies, resolveHandlers } from './edge/route-schemas';
import type { RouteSchemas } from './security/schema-engine';
import type { ExtractRouteParams, InferSchema, MacroOptions, MacroResolved } from './core/route-types';
import { EdgeRadixNode, type EdgeRouteEntry } from './edge/radix';

export { EdgeContext, type EdgeCompatMiddleware, type EdgeHandler, type EdgeMiddleware, type EdgeNext };
export type { BareJwk, JsonRpcOptions, OpenAPIOptions, RouteSchemas };

/** Not a `Proxy`, because `fetch()` and `new Request()` do not accept one. */
const collapseEdgeRequest = (req: Request): void => {
  fixRequestUrl(req);
  Object.defineProperty(req, 'clone', {
    configurable: true,
    value: () => {
      const copy = Object.getPrototypeOf(req).clone.call(req);
      collapseEdgeRequest(copy);
      return copy;
    }
  });
};

/** Handler of a route with schemas, whose `ctx` has the types of the schemas. */
export type EdgeSchemaHandler<S extends RouteSchemas, P extends string, Env = Record<string, any>, Derived = {}, Macros = {}> = (
  ctx: Omit<EdgeContext<Env>, 'body' | 'query' | 'params' | 'cookies'> & Derived & MacroResolved<Macros, S> & {
    body: S extends { body: infer B } ? InferSchema<B> : any;
    query: S extends { query: infer Q } ? InferSchema<Q> : Record<string, string>;
    params: S extends { params: infer Pa } ? InferSchema<Pa> : ExtractRouteParams<P>;
    cookies: S extends { cookies: infer C } ? InferSchema<C> : Record<string, string>;
  }
) => Promise<any> | any;

/** What one name of `app.macro()` does on the routes that turn it on. */
export interface EdgeMacroDefinition<
  OptVal = any,
  Derived extends Record<string, any> = {},
  Out extends Record<string, any> = {},
  Env = Record<string, any>
> {
  /** Runs before the handler of the route. A returned `Response` is the reply, and the handler does not run. */
  beforeHandle?: (ctx: EdgeContext<Env> & Derived, value: OptVal) => Response | void | Promise<Response | void>;
  /** Returns values that are put on `ctx`. */
  resolve?: (ctx: EdgeContext<Env> & Derived, value: OptVal) => Out | Promise<Out>;
}

type EdgeMacros = Record<string, EdgeMacroDefinition<any, any, any, any>>;

/** Configuration and type contract for `BareEdgeOptions`. */
export interface BareEdgeOptions {
  /** Base path prefix applied to all registered routes (e.g. '/api'). */
  prefix?: string;
  /** Trust reverse proxy IP headers (`false` by default, `true`, or array of trusted IPs/CIDRs). */
  trustProxy?: boolean | string[];
}

/**
 * Zero-Node Edge Web Framework (`barejs/edge`).
 * Drop-in `export default app` for Cloudflare Workers, Vercel Edge, Deno Deploy, and Bun.
 */
export class BareEdge<Env = Record<string, any>, Derived extends Record<string, any> = {}, Macros extends EdgeMacros = {}> {
  private prefix: string = '';
  private _trustProxy: boolean | string[] = false;
  private staticRoutes: Map<string, EdgeRouteEntry<Env>> = new Map();
  private dynamicTrees: Map<string, EdgeRadixNode<EdgeRouteEntry<Env>>> = new Map();
  private middlewares: EdgeMiddleware<Env>[] = [];
  private requestHooks: Array<(ctx: EdgeContext<Env>) => Promise<void | Response> | void | Response> = [];
  private responseHooks: Array<(ctx: EdgeContext<Env>, res: Response) => Promise<void> | void> = [];
  private errorHandler: ((err: any, ctx: EdgeContext<Env>) => any) | null = null;
  private macros: Record<string, EdgeMacroDefinition<any, any, any, any>> = Object.create(null);
  private notFoundHandler: ((ctx: EdgeContext<Env>) => any) | null = null;

  constructor(options?: BareEdgeOptions) {
    if (options?.prefix) {
      this.prefix = ('/' + options.prefix).replace(/\/+/g, '/').replace(/\/$/, '');
    }
    if (options?.trustProxy !== undefined) {
      this._trustProxy = options.trustProxy;
    }
  }

  /**
   * Configure whether `ctx.ip` trusts reverse proxy headers (`X-Forwarded-For`, `CF-Connecting-IP`, `X-Real-IP`).
   * Defaults to `false`. Pass `true` to trust all proxies or an array of trusted proxy IPs / IPv4 CIDRs.
   */
  public trustProxy(val: boolean | string[] = true): this {
    this._trustProxy = val;
    return this;
  }

  /**
   * Set or append a base path prefix for all subsequently registered routes
   * (e.g. `new BareEdge().basePath('/api')` for Next.js Edge / Astro / SvelteKit).
   */
  public basePath(path: string): this {
    const clean = ('/' + path).replace(/\/+/g, '/').replace(/\/$/, '');
    if (clean) {
      this.prefix = (this.prefix + clean).replace(/\/+/g, '/').replace(/\/$/, '');
    }
    return this;
  }

  private _installedPlugins?: Set<string>;

  public use(mw: EdgeMiddleware<Env, Derived>): this;
  public use(...mws: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | { name?: string; seed?: unknown; install: (app: any) => any }>): this;
  public use(...mws: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | { name?: string; seed?: unknown; install: (app: any) => any }>): this {
    for (let i = 0; i < mws.length; i++) {
      const mw = mws[i] as any;
      if (mw && typeof mw.install === 'function') {
        if (typeof mw.name === 'string' && mw.name) {
          let seedKey = '';
          if (mw.seed !== undefined) {
            try { seedKey = JSON.stringify(mw.seed); } catch { seedKey = String(mw.seed); }
          }
          const key = `${mw.name}::${seedKey}`;
          if (!this._installedPlugins) this._installedPlugins = new Set();
          if (this._installedPlugins.has(key)) continue;
          this._installedPlugins.add(key);
        }
        mw.install(this);
        continue;
      }
      if (typeof mw === 'function') {
        this.middlewares.push(mw as EdgeMiddleware<Env>);
      } else if (mw !== false) {
        throw new TypeError(`use(): expected a middleware function, got ${Array.isArray(mw) ? 'an array' : String(mw)}`);
      }
    }
    return this;
  }

  /** Adds the values that `fn` returns to `ctx`, for the routes that come after it. Values with `Symbol.asyncDispose` or `Symbol.dispose` are closed after the reply. */
  public derive<T extends Record<string, any>>(fn: (ctx: EdgeContext<Env> & Derived) => Promise<T> | T): BareEdge<Env, Derived & T, Macros> {
    this.middlewares.push(deriveMiddleware(fn as (ctx: any) => any, isContextName));
    return this as any;
  }

  /** Adds options for routes: `app.macro({ role: { beforeHandle, resolve } })`, then `app.get('/x', { role: 'admin' }, handler)`. */
  public macro<M extends Record<string, EdgeMacroDefinition<any, Derived, any, Env>>>(defs: M): BareEdge<Env, Derived, Macros & M> {
    addMacros(this.macros, defs);
    return this as any;
  }

  /** Adds a page with the docs of the routes at `path` (default: `/docs`), and their OpenAPI 3.1 as JSON at `<path>/json`. */
  public docs(pathOrOptions: string | OpenAPIOptions = '/docs', options: OpenAPIOptions = {}): this {
    for (const [path, handler] of docsRoutes('App', this.prefix, () => this.routes, pathOrOptions, options)) this.add('GET', path, handler);
    return this;
  }

  /** Answers JSON-RPC 2.0 calls, single or in a batch, at `POST path`. */
  public rpc(path: string, procedures: Record<string, (params: any, ctx: EdgeContext<Env> & Derived) => any>, options: JsonRpcOptions = {}): this {
    return this.add('POST', path, jsonRpcHandler(procedures, options, async (ctx: EdgeContext<Env>) => {
      try {
        return await ctx.jsonBodySyncOrAsync();
      } catch (err: any) {
        if (err?.status === 400) return null;
        throw err;
      }
    }));
  }

  /** Runs before middleware and the handler. A returned `Response` ends the request, as on `BareJS`. */
  public onRequest(fn: (ctx: EdgeContext<Env>) => Promise<void | Response> | void | Response): this {
    this.requestHooks.push(fn);
    return this;
  }

  public onResponse(fn: (ctx: EdgeContext<Env>, res: Response) => Promise<void> | void): this {
    this.responseHooks.push(fn);
    return this;
  }

  public onError(fn: (err: any, ctx: EdgeContext<Env>) => any): this {
    this.errorHandler = fn;
    return this;
  }

  /** Registers a custom 404 Not Found handler (chainable, parity with `BareJS.setNotFound`). */
  public setNotFound(fn: (ctx: EdgeContext<Env>) => any): this {
    this.notFoundHandler = fn;
    return this;
  }

  private registeredRoutes: Array<{ method: string; path: string; middlewares: EdgeMiddleware<Env>[]; handler: EdgeHandler<Env>; covered: number }> = [];

  /** Mounts a sub-BareEdge router under `prefix`, inheriting its routes, middlewares, request/response hooks and `onError()`. */
  public route(prefix: string, subApp: BareEdge<Env, any, any>): this {
    const cleanPrefix = ('/' + prefix).replace(/\/+/g, '/').replace(/\/$/, '');
    const { requestHooks, responseHooks, errorHandler } = subApp;
    const hooks: EdgeMiddleware<Env>[] = [];
    if (requestHooks.length > 0 || responseHooks.length > 0 || errorHandler) {
      hooks.push(async (ctx, next) => {
        (ctx._mountedHooks ??= []).push(responseHooks);
        try {
          for (let i = 0; i < requestHooks.length; i++) {
            const early = await requestHooks[i]!(ctx);
            if (early instanceof Response) return early;
          }
          return await next();
        } catch (err) {
          if (!errorHandler) throw err;
          return this.runErrorHandler(errorHandler, err, ctx);
        }
      });
    }
    for (let i = 0; i < subApp.registeredRoutes.length; i++) {
      const r = subApp.registeredRoutes[i]!;
      const joined = (cleanPrefix + '/' + r.path).replace(/\/+/g, '/');
      this.add(r.method, joined, ...hooks, ...subApp.middlewares.slice(0, r.covered), ...r.middlewares, mountedHandler(r.handler, this.prefix + cleanPrefix, this.middlewares.slice()) as any);
    }
    return this;
  }

  /** Groups routes and middlewares under a shared path prefix (`group(prefix, cb)` or `group(prefix, ...mws, cb)`). */
  public group(prefix: string, fn: (sub: BareEdge<Env, Derived, Macros>) => void): this;
  public group(
    prefix: string,
    ...args: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, (sub: BareEdge<Env, Derived, Macros>) => void]
  ): this;
  public group(
    prefix: string,
    ...args: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | ((sub: BareEdge<Env, Derived, Macros>) => void)>
  ): this {
    const fn = args[args.length - 1] as ((sub: BareEdge<Env, Derived, Macros>) => void) | undefined;
    if (typeof fn !== 'function') return this;
    const groupMws = args.slice(0, -1) as Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>;
    const sub = new BareEdge<Env, Derived, Macros>();
    addMacros(sub.macros, this.macros);
    if (groupMws.length > 0) sub.use(...groupMws);
    fn(sub);
    return this.route(prefix, sub);
  }

  /** Returns every registered route as `{ method, path }` (read-only snapshot, for inspection/debugging). */
  public listRoutes(): { method: string; path: string }[] {
    return this.registeredRoutes.flatMap((r) => expandOptional(r.path).map((path) => ({ method: r.method, path: path || '/' })));
  }

  /** The routes with their middleware and schemas, for `generateOpenAPISpec(app.routes)`. */
  public get routes(): { method: string; path: string; handlers: Array<EdgeMiddleware<Env>> }[] {
    return this.registeredRoutes.flatMap((r) => expandOptional(r.path).map((path) => ({
      method: r.method,
      path: path || '/',
      handlers: [...this.middlewares.slice(0, r.covered), ...r.middlewares, r.handler as EdgeMiddleware<Env>]
    })));
  }

  /** Reports duplicate routes and conflicting sibling param names. */
  public findRouteIssues(): string[] {
    return findRouteIssues(this.listRoutes());
  }

  /** Dev helper: "did you mean" / method-mismatch explanation for a missed request. */
  public suggestRoute(method: string, path: string): string | undefined {
    return suggestRoute(this.listRoutes(), method, path);
  }

  private add(method: string, path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware | RouteSchemas>): this {
    const joined = encodeRoutePath((this.prefix + '/' + path).replace(/\/+/g, '/'));
    const cleanPath = joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : (joined || '/');
    const middlewares = resolveHandlers<Env>(`${method} ${cleanPath}`, fns, this.macros);
    const handler = filterReplies(middlewares.pop() as EdgeHandler<Env>, middlewares);
    // `use()` covers the routes that come after it, as on `BareJS`
    const covered = this.middlewares.length;
    this.registeredRoutes.push({ method, path: cleanPath, middlewares, handler, covered });
    const entry: EdgeRouteEntry<Env> = { middlewares, handler, covered };

    for (const one of expandOptional(cleanPath)) {
      const expandedPath = one || '/';
      if (!expandedPath.includes(':') && !expandedPath.includes('*')) {
        this.staticRoutes.set(`${method}:${expandedPath}`, entry);
      } else {
        let tree = this.dynamicTrees.get(method);
        if (!tree) {
          tree = new EdgeRadixNode<EdgeRouteEntry<Env>>();
          this.dynamicTrees.set(method, tree);
        }
        tree.insert(expandedPath, entry);
      }
    }
    return this;
  }

  public get<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public get<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public get<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public get(path: string, handler: EdgeHandler<Env, Derived>): this;
  public get(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public get(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public get(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this { return this.add('GET', path, ...fns); }

  public post<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public post<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public post<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public post(path: string, handler: EdgeHandler<Env, Derived>): this;
  public post(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public post(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public post(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this { return this.add('POST', path, ...fns); }

  public put<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public put<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public put<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public put(path: string, handler: EdgeHandler<Env, Derived>): this;
  public put(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public put(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public put(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this { return this.add('PUT', path, ...fns); }

  public patch<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public patch<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public patch<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public patch(path: string, handler: EdgeHandler<Env, Derived>): this;
  public patch(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public patch(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public patch(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this { return this.add('PATCH', path, ...fns); }

  public delete<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public delete<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public delete<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public delete(path: string, handler: EdgeHandler<Env, Derived>): this;
  public delete(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public delete(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public delete(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this { return this.add('DELETE', path, ...fns); }

  public options<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public options<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public options<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public options(path: string, handler: EdgeHandler<Env, Derived>): this;
  public options(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public options(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public options(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this { return this.add('OPTIONS', path, ...fns); }

  public head<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public head<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public head<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public head(path: string, handler: EdgeHandler<Env, Derived>): this;
  public head(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public head(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public head(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this { return this.add('HEAD', path, ...fns); }

  public all<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public all<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public all<P extends string, S extends RouteSchemas & MacroOptions<Macros>>(path: P, mw1: EdgeCompatMiddleware, mw2: EdgeCompatMiddleware, schemas: S, handler: EdgeSchemaHandler<S, P, Env, Derived, Macros>): this;
  public all(path: string, handler: EdgeHandler<Env, Derived>): this;
  public all(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived>>, EdgeHandler<Env, Derived>]): this;
  public all(path: string, ...fns: [...Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware>, EdgeHandler<Env, Derived>]): this;
  public all(path: string, ...fns: Array<EdgeMiddleware<Env, Derived> | EdgeCompatMiddleware | RouteSchemas>): this {
    for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
      this.add(m, path, ...fns);
    }
    return this;
  }

  private async runErrorHandler(handler: (err: any, ctx: EdgeContext<Env>) => any, err: any, ctx: EdgeContext<Env>): Promise<Response> {
    const errRes = await handler(err, ctx);
    if (errRes instanceof Response) return this.applyCtxHeaders(errRes, ctx);
    if (ctx._status === 200) ctx.status(err?.status >= 400 && err?.status < 600 ? err.status : 500);
    return this.normalizeResponse(ctx, errRes);
  }

  /** Hooks of the mounted sub-apps that this request went through (innermost first), then the app's own. */
  private responseHooksFor(ctx: EdgeContext<Env>): typeof this.responseHooks {
    return ctx._mountedHooks ? [...ctx._mountedHooks.reverse().flat(), ...this.responseHooks] : this.responseHooks;
  }

  private applyCtxHeaders(res: Response, ctx: EdgeContext<Env>): Response {
    if (res.status === 304 && (res as any)[Symbol.for('barejs.etag304')] === true) return res;
    if (!ctx._headers && !ctx._setCookies) return res;
    res = unshareResponse(res, ctx.req);
    const mergeVary = (h: Headers, val: string): void => {
      const existing = h.get('vary') || '';
      const parts = existing.toLowerCase().split(',').map((v) => v.trim()).filter(Boolean);
      const toAdd = val.split(',').map((v) => v.trim()).filter((v) => v && !parts.includes(v.toLowerCase()));
      if (toAdd.length > 0) {
        h.set('vary', existing ? `${existing}, ${toAdd.join(', ')}` : toAdd.join(', '));
      }
    };
    let cookiesApplied = 0;
    try {
      if (ctx._headers) {
        for (const k in ctx._headers) {
          const val = ctx._headers[k];
          if (val === undefined) continue;
          if (!res.headers.has(k)) {
            res.headers.set(k, val);
          } else if (k === 'vary' || k.toLowerCase() === 'vary') {
            mergeVary(res.headers, val);
          }
        }
      }
      if (ctx._setCookies) {
        for (let i = 0; i < ctx._setCookies.length; i++) {
          res.headers.append('set-cookie', ctx._setCookies[i]!);
          cookiesApplied = i + 1;
        }
        ctx._setCookies = undefined;
      }
      return res;
    } catch {
      const h = new Headers(res.headers);
      if (ctx._headers) {
        for (const k in ctx._headers) {
          const val = ctx._headers[k];
          if (val === undefined) continue;
          try {
            if (!h.has(k)) {
              h.set(k, val);
            } else if (k === 'vary' || k.toLowerCase() === 'vary') {
              mergeVary(h, val);
            }
          } catch {
            // ignore invalid header names/values so they never escape app.fetch()
          }
        }
      }
      if (ctx._setCookies) {
        for (let i = cookiesApplied; i < ctx._setCookies.length; i++) {
          try {
            h.append('set-cookie', ctx._setCookies[i]!);
          } catch {
            // ignore invalid cookie values so they never escape app.fetch()
          }
        }
        ctx._setCookies = undefined;
      }
      return withHeaders(res, h);
    }
  }

  private normalizeResponse(ctx: EdgeContext<Env>, out: any): Response {
    if (out instanceof Response) return this.applyCtxHeaders(out, ctx);
    if (ctx._status === 204 || ctx._status === 205 || ctx._status === 304) {
      return this.applyCtxHeaders(new Response(null, { status: ctx._status }), ctx);
    }
    if (typeof out === 'string') return ctx.text(out);
    if (isRawBody(out)) return this.applyCtxHeaders(rawBodyResponse(out, ctx._status, ctx._headers), ctx);
    if (out === null || out === undefined) {
      const code = ctx._status !== 200 ? ctx._status : 204;
      return this.applyCtxHeaders(new Response(null, { status: code }), ctx);
    }
    if (typeof out === 'object' && typeof out.next === 'function') {
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            while (true) {
              const step = await out.next();
              if (step.done) {
                controller.close();
                return;
              }
              const val = step.value;
              if (val === undefined || val === null) continue;
              if (val instanceof Uint8Array) {
                controller.enqueue(val);
              } else if (typeof val === 'string') {
                controller.enqueue(enc.encode(val));
              } else {
                controller.enqueue(enc.encode(JSON.stringify(val) + '\n'));
              }
              return;
            }
          } catch (err) {
            controller.error(err);
          }
        },
        cancel() {
          try { out.return?.(); } catch {}
        }
      });
      const streamRes = new Response(stream, {
        status: ctx._status,
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
      (streamRes as any)[Symbol.for('barejs.streaming')] = true;
      (streamRes as any)[Symbol.for('barejs.generator')] = true;
      return this.applyCtxHeaders(streamRes, ctx);
    }
    return ctx.json(out);
  }

  public fetch = async (req: Request, env?: Env, executionCtx?: any): Promise<Response> => {
    readsFormOf(req);
    const url = req.url;
    const pathStart = url.indexOf('/', 8);
    let pathEnd = url.length;
    if (pathStart !== -1) {
      const qStart = url.indexOf('?', pathStart);
      const hStart = url.indexOf('#', pathStart);
      if (qStart !== -1 && qStart < pathEnd) pathEnd = qStart;
      if (hStart !== -1 && hStart < pathEnd) pathEnd = hStart;
    }
    const rawPathname = pathStart === -1 ? '/' : url.slice(pathStart, pathEnd);
    const hasDoubleSlash = rawPathname.indexOf('//') !== -1;
    const collapsed = hasDoubleSlash ? rawPathname.replace(/\/+/g, '/') : rawPathname;
    const pathname = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
    const method = req.method.toUpperCase();
    // Tells the source of a stream, which nobody reads after HEAD, to stop once the reply is made
    const head = method === 'HEAD' ? openHeadRequest(req, false) : undefined;

    if (hasDoubleSlash) collapseEdgeRequest(req);

    let entry: EdgeRouteEntry<Env> | undefined = this.staticRoutes.get(`${method}:${pathname}`);
    let params: Record<string, string> = EMPTY_PARAMS;

    if (!entry) {
      const tree = this.dynamicTrees.get(method);
      if (tree) {
        const matched = tree.search(pathname);
        if (matched) {
          entry = matched.entry;
          params = matched.params;
        }
      }
    }

    if (!entry && method === 'HEAD') {
      entry = this.staticRoutes.get(`GET:${pathname}`);
      if (!entry) {
        const getTree = this.dynamicTrees.get('GET');
        if (getTree) {
          const matched = getTree.search(pathname);
          if (matched) {
            entry = matched.entry;
            params = matched.params;
          }
        }
      }
    }

    const ctx = new EdgeContext<Env>(req, params, env ?? ({} as Env), executionCtx, this._trustProxy);

    try {
      // `cache()` watches what the code before it reads
      const isCache = (mw: any) => mw.__trackReads !== undefined;
      const appMws = entry && entry.covered < this.middlewares.length ? this.middlewares.slice(0, entry.covered) : this.middlewares;
      const cacheMw: any = entry && (appMws.find(isCache) ?? entry.middlewares.find(isCache));
      if (cacheMw) cacheMw.__trackReads(ctx);
      let raw: any;
      for (let i = 0; i < this.requestHooks.length && raw === undefined; i++) {
        const early = await this.requestHooks[i]!(ctx);
        if (early instanceof Response) raw = early;
      }

      if (raw !== undefined) {
        // A request hook already answered
      } else if (entry && appMws.length === 0 && entry.middlewares.length === 0) {
        raw = await entry.handler(ctx);
      } else {
        const chain: EdgeMiddleware<Env>[] = entry
          ? [
              ...appMws,
              ...entry.middlewares,
              (c) => {
                const out = entry!.handler(c);
                return out && typeof out.then === 'function'
                  ? out.then((v: any) => this.normalizeResponse(c, v))
                  : this.normalizeResponse(c, out);
              }
            ]
          : [...appMws, (c) => {
              if (this.notFoundHandler) {
                const finalizeNotFound = (c: EdgeContext<Env>, v: any): Response => {
                  if (!(v instanceof Response) && c._status === 200) {
                    const code =
                      v && typeof v === 'object' && typeof v.status === 'number' && v.status >= 100 && v.status <= 599
                        ? v.status
                        : 404;
                    c.status(code);
                  }
                  return this.normalizeResponse(c, v);
                };
                const out = this.notFoundHandler(c);
                return out && typeof out.then === 'function'
                  ? out.then((v: any) => finalizeNotFound(c, v))
                  : finalizeNotFound(c, out);
              }
              const body: Record<string, any> = { status: 404, message: 'Not Found' };
              if (isDevEnv()) {
                try {
                  const hint = this.suggestRoute(c.req.method, new URL(c.req.url).pathname);
                  if (hint) body.hint = hint;
                } catch { /* hint is best-effort */ }
              }
              return new Response(JSON.stringify(body), {
                status: 404,
                headers: { 'content-type': 'application/json; charset=utf-8' }
              });
            }];

        let idx = -1;
        const dispatch = async (i: number): Promise<any> => {
          if (i <= idx) throw new Error('next() called multiple times');
          idx = i;
          const fn = chain[i];
          if (!fn) return undefined;
          return (fn as any)(ctx, () => dispatch(i + 1), (fn as any).__trackReads ? rerunFrom(i + 1) : undefined);
        };
        // Runs the rest of the chain again for the development check of `cache()`
        const rerunFrom = (from: number) => Object.assign((shadow: EdgeContext<Env>) => {
          const rest = chain.slice(from).filter((fn) => !isPolicy(fn));
          const step = async (i: number): Promise<any> => rest[i]?.(shadow, () => step(i + 1));
          return step(0);
        }, { route: entry ?? this });

        raw = await dispatch(0);
      }
      let res = this.normalizeResponse(ctx, raw);
      const fixed = finishFetchedOnEdge(res);
      if (fixed !== res) res = await fixed;
      if (method === 'HEAD') {
        try { res.body?.cancel?.().catch?.(() => {}); } catch {}
        res = new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
      }

      const hooks = this.responseHooksFor(ctx);
      for (let i = 0; i < hooks.length; i++) {
        await hooks[i]!(ctx, res);
      }
      return res;
    } catch (err: any) {
      let errFinal: Response | undefined;
      if (this.errorHandler) {
        try {
          errFinal = await this.runErrorHandler(this.errorHandler, err, ctx);
        } catch {}
      }
      if (!errFinal) {
        const status = err?.status >= 400 && err?.status < 600 ? err.status : 500;
        const fallback = new Response(
          JSON.stringify({ status, message: status < 500 ? (err?.message || 'Bad Request') : 'Internal Server Error' }),
          { status, headers: { 'content-type': 'application/json; charset=utf-8' } }
        );
        errFinal = this.applyCtxHeaders(fallback, ctx);
      }
      errFinal = (await finishFetchedOnEdge(errFinal)) as Response;
      if (method === 'HEAD') {
        try { errFinal.body?.cancel?.().catch?.(() => {}); } catch {}
        errFinal = new Response(null, { status: errFinal.status, statusText: errFinal.statusText, headers: errFinal.headers });
      }
      const hooks = this.responseHooksFor(ctx);
      for (let i = 0; i < hooks.length; i++) {
        try {
          await hooks[i]!(ctx, errFinal);
        } catch {}
      }
      return errFinal;
    } finally {
      head?.end();
      if (ctx._defers) {
        const dp = ctx._runDefers();
        if (dp && typeof (dp as any).then === 'function') await dp;
      }
    }
  };

  public request(path: string, init?: RequestInit, env?: Env): Promise<Response> {
    const url = path.startsWith('http://') || path.startsWith('https://')
      ? path
      : `http://localhost${path.startsWith('/') ? path : `/${path}`}`;
    return this.fetch(new Request(url, init), env);
  }
}

/** BareJS `createSingleflight` helper function. */
export function createSingleflight(): (<T>(key: string, fn: () => Promise<T>) => Promise<{ data: T; shared: boolean }>) & {
  do<T>(key: string, fn: () => Promise<T>): Promise<T>;
  size(): number;
} {
  const inflight = new Map<string, Promise<any>>();
  const run = async <T>(key: string, fn: () => Promise<T>): Promise<{ data: T; shared: boolean }> => {
    const existing = inflight.get(key);
    if (existing) {
      const data = await existing;
      return { data, shared: true };
    }
    const p = Promise.resolve()
      .then(fn)
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, p);
    const data = await p;
    return { data, shared: false };
  };
  return Object.assign(run, {
    do<T>(key: string, fn: () => Promise<T>): Promise<T> {
      return run(key, fn).then((r) => r.data);
    },
    size(): number {
      return inflight.size;
    }
  });
}

export { tracing, serverTiming, type TracingOptions, type TracingSpan } from './utils/tracing';
export { html, raw, escapeHtml, type HtmlString } from './utils/html';
export { etag, type EtagOptions } from './utils/etag';

export {
  BareEdge as BareJS,
  bareClient,
  bareRpc,
  bareTreaty,
  bareTransformer,
  type BareTransformer,
  bareAuth,
  createToken,
  basicAuth,
  hasRole,
  revokeToken,
  isTokenRevoked,
  type BareAuthOptions,
  type CreateTokenOptions,
  type JwtAlgorithm,
  cors,
  csrf,
  type CsrfOptions,
  securityHeaders,
  rateLimit,
  timeout,
  idempotency,
  type EdgeIdempotencyOptions,
  circuitBreaker,
  redisStore,
  type SecurityStore,
  healthcheck,
  logger,
  generateOpenAPISpec,
  renderDocsHTML
};
