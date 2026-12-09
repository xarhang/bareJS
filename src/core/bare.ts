import { BareRouter, type InferSchema, type InferResponseSuccess, type InferResponseError, type PrefixRoutes, type ExtractRouteParams } from './router';
import { RadixNode } from './radix';
import { Context, type Middleware } from './context';
import { Type as typebox, Type as t } from '@sinclair/typebox';
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { bootstrapConfig } from "./loader";
import { BARE_CONFIG } from "./config";
import { generateOpenAPISpec, renderDocsHTML, type OpenAPIOptions } from "../utils/openapi";
import { compileSingleSchema, coerceFields, buildHeaderObject, type RouteSchemas } from "../security/validators";
import type { RouteSchema } from "../client/index";
import { runtime, type ServerHandle } from "../runtime";
import type { ServeTlsOptions } from "../runtime/types";
import { matchWsRoute, attachWsPubSub, type WebSocketRouteHandler } from "./ws-match";
import { isDevEnv, isProdEnv, isDebugUafEnv } from "./env";

export type { WebSocketRouteHandler, ServeTlsOptions };

export function normalizePoolSize(
  poolSize: number,
  defaultSize = 1024,
  maximumSize = 65_536
): number {
  const requested = Number.isFinite(poolSize) ? Math.floor(poolSize) : defaultSize;
  return Math.min(maximumSize, Math.max(0, requested));
}

let _canUseJit: boolean | undefined;
function canUseJit(): boolean {
  if (_canUseJit !== undefined) return _canUseJit;
  try {
    new Function('');
    _canUseJit = true;
  } catch {
    _canUseJit = false;
  }
  return _canUseJit;
}

const ZERO_ARG_RE = /^\s*(?:async\s+)?(?:\(\s*\)|function\s*(?:\w+\s*)?\(\s*\))/;
const PURE_STATIC_STR_RE = /^\s*\(\s*\)\s*=>\s*(?:'[^'\\]*'|"[^"\\]*")\s*$/;

function isTrulyZeroArg(fn: unknown): fn is (...args: any[]) => any {
  if (typeof fn !== 'function' || fn.length !== 0) return false;
  const src = fn.toString();
  return ZERO_ARG_RE.test(src) && !/\barguments\b/.test(src);
}

function isPureStaticStringFn(fn: unknown): fn is () => string {
  return typeof fn === 'function' && fn.length === 0 && PURE_STATIC_STR_RE.test(fn.toString());
}

function toZeroArgResponse(out: any): Response {
  if (out instanceof Response) return out;
  if (typeof out === 'string') return new Response(out);
  return Response.json(out ?? null);
}

function zeroArgErrorRes(err: any): Response {
  if (err?.status >= 400 && err?.status < 500) {
    return Response.json({
      status: err.status,
      message: err.message || 'Bad Request'
    }, { status: err.status });
  }
  const dev = isDevEnv();
  return Response.json({
    status: 500,
    message: dev ? (err?.message || "Internal Server Error") : "Internal Server Error",
    stack: dev ? err?.stack : undefined
  }, { status: 500 });
}

export interface CronOptions {
  /** Execute the cron job immediately upon registration (default: false) */
  runOnStart?: boolean;
  /** Optional error handler when the cron callback throws or rejects */
  onError?: (err: any) => void;
  /** Optional distributed store (e.g. from `barejs/store`) so multi-worker / Kubernetes pods never run the same cron tick twice. */
  store?: { incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }> };
  /** Distributed lock TTL in ms (default: `Math.max(1000, Math.floor(intervalMs * 0.9))`). */
  lockTtlMs?: number;
}

export interface NotFoundResponse {
  status: number;
  message: string;
  [key: string]: any;
}

export interface UseLogEntry {
  level: 'info' | 'warn' | 'error';
  timestamp: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ip?: string;
}

export interface UseLogOptions {
  enabled?: boolean;
  format?: 'pretty' | 'json';
  onLog?: (entry: UseLogEntry) => void;
}

export interface MacroDefinition<
  OptVal = any,
  Derived extends Record<string, any> = {},
  Out extends Record<string, any> = {}
> {
  /** Runs before the route handler when enabled on a route; return a Response to short-circuit */
  beforeHandle?: (ctx: Context & Derived, value: OptVal) => Response | void | Promise<Response | void>;
  /** Resolves per-route derived properties attached to ctx (auto-cleaned on pool release) */
  resolve?: (ctx: Context & Derived, value: OptVal) => Out | Promise<Out>;
}

type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

type MacroOptions<Macros extends Record<string, MacroDefinition<any, any, any>>> = {
  [K in keyof Macros]?: Macros[K] extends MacroDefinition<infer V, any, any> ? V | false : any;
};

type MacroResolved<
  Macros extends Record<string, MacroDefinition<any, any, any>>,
  S
> = [keyof Macros & keyof S] extends [never]
  ? {}
  : UnionToIntersection<{
      [K in keyof Macros & keyof S]: S[K] extends false | undefined
        ? {}
        : Macros[K] extends { resolve: (...args: any[]) => infer R }
          ? Awaited<R>
          : {};
    }[keyof Macros & keyof S]>;

type TypedRouteHandler<Derived, Macros extends Record<string, MacroDefinition<any, any, any>>, S, Res, P extends string = string> = (
  ctx: Omit<Context, 'body' | 'query' | 'params' | 'cookies'> & Derived & MacroResolved<Macros, S> & {
    body: S extends { body: infer B } ? InferSchema<B> : any;
    query: S extends { query: infer Q } ? InferSchema<Q> : Record<string, string>;
    params: S extends { params: infer Pa } ? InferSchema<Pa> : ExtractRouteParams<P>;
    cookies: S extends { cookies: infer C } ? InferSchema<C> : Record<string, string>;
  }
) => Res | Promise<Res>;

type BareRouteRecord<M extends string, P extends string, S, Res> = Record<`${M} ${P}`, {
  method: M;
  path: P;
  params: S extends { params: infer Pa } ? InferSchema<Pa> : ExtractRouteParams<P>;
  query: S extends { query: infer Q } ? InferSchema<Q> : Record<string, any>;
  headers: S extends { headers: infer H } ? InferSchema<H> : Record<string, string>;
  body: S extends { body: infer B } ? InferSchema<B> : any;
  response: S extends { response: infer R } ? InferResponseSuccess<R> : Awaited<Res>;
  error: S extends { response: infer R } ? InferResponseError<R> : any;
}>;

type AddRoute<
  Derived extends Record<string, any>,
  Routes extends RouteSchema,
  M extends string,
  Macros extends Record<string, MacroDefinition<any, any, any>> = {}
> = {
  <
    P extends string,
    S extends RouteSchemas & MacroOptions<Macros>,
    Res = S extends { response: infer R } ? (InferResponseSuccess<R> | InferResponseError<R>) : any
  >(
    path: P,
    schemas: S,
    handler: TypedRouteHandler<Derived, Macros, S, Res, P>
  ): BareJS<Derived, Routes & BareRouteRecord<M, P, S, Res>, Macros>;
  <
    P extends string,
    S extends RouteSchemas & MacroOptions<Macros>,
    Res = S extends { response: infer R } ? (InferResponseSuccess<R> | InferResponseError<R>) : any
  >(
    path: P,
    mw1: Middleware,
    schemas: S,
    handler: TypedRouteHandler<Derived, Macros, S, Res, P>
  ): BareJS<Derived, Routes & BareRouteRecord<M, P, S, Res>, Macros>;
  <
    P extends string,
    S extends RouteSchemas & MacroOptions<Macros>,
    Res = S extends { response: infer R } ? (InferResponseSuccess<R> | InferResponseError<R>) : any
  >(
    path: P,
    mw1: Middleware,
    mw2: Middleware,
    schemas: S,
    handler: TypedRouteHandler<Derived, Macros, S, Res, P>
  ): BareJS<Derived, Routes & BareRouteRecord<M, P, S, Res>, Macros>;
  <P extends string, Res>(
    path: P,
    handler: (ctx: Context & Derived & { params: ExtractRouteParams<P> }) => Res | Promise<Res>
  ): BareJS<Derived, Routes & Record<`${M} ${P}`, { method: M; path: P; params: ExtractRouteParams<P>; response: Awaited<Res>; error: any }>, Macros>;
  <P extends string, Res>(
    path: P,
    mw1: Middleware,
    handler: (ctx: Context & Derived & { params: ExtractRouteParams<P> }) => Res | Promise<Res>
  ): BareJS<Derived, Routes & Record<`${M} ${P}`, { method: M; path: P; params: ExtractRouteParams<P>; response: Awaited<Res>; error: any }>, Macros>;
  <P extends string, Res>(
    path: P,
    mw1: Middleware,
    mw2: Middleware,
    handler: (ctx: Context & Derived & { params: ExtractRouteParams<P> }) => Res | Promise<Res>
  ): BareJS<Derived, Routes & Record<`${M} ${P}`, { method: M; path: P; params: ExtractRouteParams<P>; response: Awaited<Res>; error: any }>, Macros>;
  <P extends string, Res = any>(
    path: P,
    ...handlers: any[]
  ): BareJS<Derived, Routes & Record<`${M} ${P}`, { method: M; path: P; response: Awaited<Res>; error: any }>, Macros>;
};

export interface BareJSOptions {
  /** Context object pool size (default: 1024, max: 65536). */
  poolSize?: number;
  /** Base path prefix applied to all registered routes (e.g. '/api' for Next.js, Astro, SvelteKit). */
  prefix?: string;
  /** Optional plugin/sub-app name for automatic deduplication when mounted via `.use()`. */
  name?: string;
  /** Optional deduplication seed paired with `name`. */
  seed?: unknown;
}

export class BareJS<
  Derived extends Record<string, any> = {},
  Routes extends RouteSchema = {},
  Macros extends Record<string, MacroDefinition<any, any, any>> = {}
> extends BareRouter<Routes> {
  declare readonly __routes: Routes;
  private tree = new RadixNode();
  private pool: Array<Context | undefined> = [];
  private readonly _poolState = { top: 0 };
  private readonly maxPool: number;
  // private poolIdx = 0;
  private hotFetch?: (req: Request, peerIp?: string) => any;
  private compiled = false;
  private _useLog: boolean = false;
  private _logFormat: 'pretty' | 'json' = 'pretty';
  private _logSink?: (entry: UseLogEntry) => void;
  private _trustProxyBox: { val: boolean | string[] } = { val: false };
  private macros: Record<string, MacroDefinition<any, any, any>> = Object.create(null);

  protected override _onRouteMutate(): void {
    if (this.compiled) {
      this.compiled = false;
      this.fetch = this._lazyFetch;
    }
  }
  private errorHandler?: (err: any, ctx: Context) => any;
  private wsRoutes = new Map<string, WebSocketRouteHandler>();
  private startHooks: (() => void | Promise<void>)[] = [];
  private stopHooks: (() => void | Promise<void>)[] = [];
  private drainHooks: (() => void | Promise<void>)[] = [];
  private requestHooks: Array<(req: Request, peerIp?: string) => void | Response | Promise<void | Response>> = [];
  private responseHooks: Array<(req: Request, res: Response, durationMs: number) => void | Response | Promise<void | Response>> = [];
  private crons: Array<{ name: string; timer: ReturnType<typeof setInterval> }> = [];
  private server?: ServerHandle;
  private shutdownHandler?: () => Promise<void>;
  private ipcDrainHandler?: (msg: any) => void;
  private _draining = false;
  private _stopped = false;
  private wsAdapter = {
    open(ws: any) { ws.data?.open?.(ws); },
    message(ws: any, msg: any) { ws.data?.message?.(ws, msg); },
    close(ws: any, code: any, reason: any) { ws.data?.close?.(ws, code, reason); },
    drain(ws: any) { ws.data?.drain?.(ws); }
  };

  public useLog(enabledOrOptions: boolean | UseLogOptions = true): this {
    if (typeof enabledOrOptions === 'boolean') {
      this._useLog = enabledOrOptions;
      this._logFormat = 'pretty';
      this._logSink = undefined;
    } else {
      this._useLog = enabledOrOptions.enabled ?? true;
      this._logFormat = enabledOrOptions.format ?? 'pretty';
      this._logSink = enabledOrOptions.onLog;
    }
    this._onRouteMutate();
    return this;
  }

  public onStart(fn: () => void | Promise<void>): this {
    this.startHooks.push(fn);
    return this;
  }

  public onStop(fn: () => void | Promise<void>): this {
    this.stopHooks.push(fn);
    return this;
  }

  public onDrain(fn: () => void | Promise<void>): this {
    this.drainHooks.push(fn);
    return this;
  }

  public onRequest(fn: (req: Request, peerIp?: string) => void | Response | Promise<void | Response>): this {
    this.requestHooks.push(fn);
    this._onRouteMutate();
    return this;
  }

  public onResponse(fn: (req: Request, res: Response, durationMs: number) => void | Response | Promise<void | Response>): this {
    this.responseHooks.push(fn);
    this._onRouteMutate();
    return this;
  }

  /**
   * Gracefully drains the server by running all onDrain hooks and stopping
   * the server while allowing in-flight requests to complete.
   */
  public async drain(closeActiveConnections = false): Promise<void> {
    if (this._draining) return;
    this._draining = true;
    if (this._shutdownController && !this._shutdownController.signal.aborted) {
      this._shutdownController.abort();
    }
    for (const hook of this.drainHooks) {
      try {
        await hook();
      } catch (e) {
        console.error(`[${this.name}] onDrain error:`, e);
      }
    }
    await this.stop(closeActiveConnections);
  }

  /**
   * Built-in overlap-safe background interval scheduler.
   * Automatically cleared when app.stop() is called.
   */
  private _shutdownController?: AbortController;

  /**
   * AbortSignal that fires as soon as `app.drain()` or `app.stop()` begins (before `onDrain` and socket shutdown).
   * Pass into long-lived SSE / `aiStream` / background loops for clean rolling-update shutdowns.
   */
  public get shutdownSignal(): AbortSignal {
    if (!this._shutdownController) {
      this._shutdownController = new AbortController();
      if (this._draining) this._shutdownController.abort();
    }
    return this._shutdownController.signal;
  }

  public cron(
    name: string,
    intervalMs: number,
    fn: () => void | Promise<void>,
    options: CronOptions = {}
  ): this {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`cron("${name}") intervalMs must be a positive finite number`);
    }
    const distStore = options.store;
    const lockTtlMs = options.lockTtlMs ?? Math.max(1000, Math.floor(intervalMs * 0.9));
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        if (distStore) {
          const { count } = await distStore.incr(`cron:lock:${name}`, lockTtlMs);
          if (count > 1) return;
        }
        await fn();
      } catch (err) {
        options.onError?.(err);
      } finally {
        running = false;
      }
    };
    const timer = setInterval(tick, intervalMs);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    this.crons.push({ name, timer });
    if (options.runOnStart) {
      void tick();
    }
    return this;
  }

  public async stop(closeActiveConnections = false): Promise<void> {
    if (this._shutdownController && !this._shutdownController.signal.aborted) {
      this._shutdownController.abort();
    }
    for (const c of this.crons) {
      clearInterval(c.timer);
    }
    this.crons.length = 0;

    if (this.shutdownHandler) {
      process.off("SIGINT", this.shutdownHandler);
      process.off("SIGTERM", this.shutdownHandler);
      this.shutdownHandler = undefined;
    }
    if (this.ipcDrainHandler) {
      process.off("message", this.ipcDrainHandler);
      this.ipcDrainHandler = undefined;
    }
    if (!this._draining) {
      this._draining = true;
      for (const hook of this.drainHooks) {
        try {
          await hook();
        } catch (e) {
          console.error(`[${this.name}] onDrain error:`, e);
        }
      }
    }
    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      await srv.stop(closeActiveConnections);
    }
    if (!this._stopped) {
      this._stopped = true;
      for (const hook of this.stopHooks) {
        try {
          await hook();
        } catch (e) {
          console.error(`[${this.name}] onStop error:`, e);
        }
      }
    }
  }
  private static readonly DEFAULT_POOL_SIZE = 1024;
  private static readonly MAX_POOL_SIZE = 65_536;

  constructor(poolSizeOrOptions: number | BareJSOptions = BareJS.DEFAULT_POOL_SIZE) {
    const opts = typeof poolSizeOrOptions === 'object' && poolSizeOrOptions !== null
      ? poolSizeOrOptions
      : { poolSize: poolSizeOrOptions };
    const normalizedPrefix = opts.prefix
      ? ('/' + opts.prefix).replace(/\/+/g, '/').replace(/\/$/, '')
      : '';
    super(normalizedPrefix);
    this.pluginName = opts.name;
    this.pluginSeed = opts.seed;
    bootstrapConfig();
    this.maxPool = normalizePoolSize(
      opts.poolSize ?? BareJS.DEFAULT_POOL_SIZE,
      BareJS.DEFAULT_POOL_SIZE,
      BareJS.MAX_POOL_SIZE
    );
    try {
      const pkgPath = join(process.cwd(), "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      if (pkg.name) {
        this.name = pkg.name
          .split(/[-_]/)
          .map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
          .join(" ");
      }
    } catch {
      this.name = "App";
    }
  }

  /**
   * Set or append a base path prefix for all subsequently registered routes
   * (e.g. `new BareJS().basePath('/api')` for Next.js / Astro / SvelteKit).
   */
  public basePath(path: string): this {
    const clean = ('/' + path).replace(/\/+/g, '/').replace(/\/$/, '');
    if (clean) {
      this.prefix = (this.prefix + clean).replace(/\/+/g, '/').replace(/\/$/, '');
      this._onRouteMutate();
    }
    return this;
  }

  private notFoundHandler: () => NotFoundResponse = () => ({
    status: 404,
    message: "Route not found"
  });
  public setNotFound(handler: () => NotFoundResponse): this {
    this.notFoundHandler = handler;
    this._onRouteMutate();
    return this;
  }

  public onError(handler: (err: any, ctx: Context) => any): this {
    this.errorHandler = handler;
    this._onRouteMutate();
    return this;
  }

  public ws<
    P extends string,
    BodySchema = undefined,
    QuerySchema = undefined,
    HeadersSchema = undefined,
    ResponseSchema = undefined
  >(
    path: P,
    handler: Omit<WebSocketRouteHandler<any, any, any, any>, 'body' | 'query' | 'headers' | 'response' | 'message'> & {
      body?: BodySchema;
      query?: QuerySchema;
      headers?: HeadersSchema;
      response?: ResponseSchema;
      message?: (
        ws: any,
        message: BodySchema extends undefined ? (string | Buffer) : InferSchema<BodySchema>
      ) => void | Promise<void>;
    }
  ): BareJS<
    Derived,
    Routes & Record<`WS ${P}`, {
      method: 'WS';
      path: P;
      query: QuerySchema extends undefined ? Record<string, string> : InferSchema<QuerySchema>;
      headers: HeadersSchema extends undefined ? Record<string, string> : InferSchema<HeadersSchema>;
      body: BodySchema extends undefined ? any : InferSchema<BodySchema>;
      response: ResponseSchema extends undefined ? any : InferSchema<ResponseSchema>;
      error: any;
    }>,
    Macros
  > {
    const normalized = (this.prefix + '/' + path).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    const hasBody = Boolean(handler.body);
    const hasQuery = Boolean(handler.query);
    const hasHeaders = Boolean(handler.headers);

    // Zero-overhead fast-path when no WS schemas are declared (preserves raw native speed)
    if (!hasBody && !hasQuery && !hasHeaders) {
      this.wsRoutes.set(normalized, handler as WebSocketRouteHandler);
      return this as any;
    }

    const bodyCheck = hasBody ? compileSingleSchema(handler.body) : null;
    const queryCheck = hasQuery ? compileSingleSchema(handler.query) : null;
    const headersCheck = hasHeaders ? compileSingleSchema(handler.headers) : null;

    const wrapped: WebSocketRouteHandler = {
      ...(handler as any),
      message: bodyCheck && handler.message
        ? (ws: any, raw: any) => {
            const reportErr = (code: string, error: any) => {
              if (handler.onValidationError) {
                handler.onValidationError(ws, { code, error, raw });
              } else {
                try {
                  ws.send?.(JSON.stringify({ status: 'error', code, error }));
                } catch {}
              }
            };

            let parsed: any = raw;
            if (typeof raw === 'string') {
              try {
                parsed = JSON.parse(raw);
              } catch {
                reportErr('WS_INVALID_JSON', 'Malformed JSON message');
                return;
              }
            } else if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
              try {
                parsed = JSON.parse(new TextDecoder().decode(raw));
              } catch {
                reportErr('WS_INVALID_JSON', 'Malformed JSON message');
                return;
              }
            }

            let res: any;
            try {
              res = bodyCheck(parsed);
            } catch (e: any) {
              reportErr('WS_VALIDATION_FAILED', e?.message || 'Validation failed');
              return;
            }

            if (res && typeof res.then === 'function') {
              return (res as Promise<{ ok: boolean; data?: any; error?: any }>).then(
                (resolved) => {
                  if (!resolved || !resolved.ok) {
                    reportErr('WS_VALIDATION_FAILED', resolved?.error ?? 'Validation failed');
                    return;
                  }
                  return handler.message!(ws, resolved.data);
                },
                (err) => {
                  reportErr('WS_VALIDATION_FAILED', err?.message || 'Validation failed');
                }
              );
            }

            if (!res || !res.ok) {
              reportErr('WS_VALIDATION_FAILED', res?.error ?? 'Validation failed');
              return;
            }
            return handler.message!(ws, res.data);
          }
        : (handler.message as any)
    };

    if (queryCheck || headersCheck) {
      wrapped.__validateUpgrade = (urlOrReq: string | Request, rawHeaders?: Record<string, string> | Headers) => {
        const urlStr = typeof urlOrReq === 'string' ? urlOrReq : urlOrReq.url;
        const runHeaders = (validQuery?: any): any => {
          if (!headersCheck) return { ok: true, query: validQuery };
          const src = rawHeaders ?? (typeof urlOrReq !== 'string' ? urlOrReq.headers : undefined);
          const hdrObj = buildHeaderObject(src, handler.headers);
          try {
            const hr: any = headersCheck(hdrObj);
            if (hr && typeof hr.then === 'function') {
              return (hr as Promise<any>).then(
                (r) => (r?.ok ? { ok: true, query: validQuery, headers: r.data } : { ok: false, code: 'WS_HEADERS_INVALID', error: r?.error }),
                (e) => ({ ok: false, code: 'WS_HEADERS_INVALID', error: e?.message || 'Validation failed' })
              );
            }
            return hr?.ok ? { ok: true, query: validQuery, headers: hr.data } : { ok: false, code: 'WS_HEADERS_INVALID', error: hr?.error };
          } catch (e: any) {
            return { ok: false, code: 'WS_HEADERS_INVALID', error: e?.message || 'Validation failed' };
          }
        };

        if (queryCheck) {
          const qIdx = urlStr.indexOf('?');
          const qObj: Record<string, string> = {};
          if (qIdx !== -1) {
            const sp = new URLSearchParams(urlStr.slice(qIdx + 1));
            sp.forEach((v, k) => {
              if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') qObj[k] = v;
            });
          }
          try {
            const qr: any = queryCheck(coerceFields(qObj, handler.query));
            if (qr && typeof qr.then === 'function') {
              return (qr as Promise<any>).then(
                (r) => (r?.ok ? runHeaders(r.data) : { ok: false, code: 'WS_QUERY_INVALID', error: r?.error }),
                (e) => ({ ok: false, code: 'WS_QUERY_INVALID', error: e?.message || 'Validation failed' })
              );
            }
            if (!qr?.ok) return { ok: false, code: 'WS_QUERY_INVALID', error: qr?.error };
            return runHeaders(qr.data);
          } catch (e: any) {
            return { ok: false, code: 'WS_QUERY_INVALID', error: e?.message || 'Validation failed' };
          }
        }
        return runHeaders();
      };
    }

    this.wsRoutes.set(normalized, wrapped);
    return this as any;
  }

  public docs(pathOrOptions: string | OpenAPIOptions = '/docs', options: OpenAPIOptions = {}): this {
    const path = typeof pathOrOptions === 'string' ? pathOrOptions : '/docs';
    const opts = typeof pathOrOptions === 'string' ? options : pathOrOptions;
    const basePath = ('/' + path).replace(/\/+/g, '/').replace(/\/$/, '') || '/docs';
    const jsonPath = `${basePath}/json`;
    const fullBase = (this.prefix ? `${this.prefix}${basePath}` : basePath).replace(/\/+/g, '/').replace(/\/$/, '') || '/docs';
    const fullJson = `${fullBase}/json`;
    let cachedSpec: string | null = null;
    const html = renderDocsHTML(fullJson, opts.title || `${this.name} API Docs`);

    this.get(jsonPath, () => {
      if (!cachedSpec) {
        cachedSpec = JSON.stringify(generateOpenAPISpec(this.routes, { title: this.name, excludePaths: [fullBase, fullJson], ...opts }));
      }
      return new Response(cachedSpec, {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    this.get(basePath, () => {
      return new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' }
      });
    });

    return this;
  }

  public rpc(
    path: string,
    procedures: Record<string, (params: any, ctx: Context) => any>,
    options: { maxBatchSize?: number } = {}
  ): this {
    const maxBatchSize = options.maxBatchSize ?? 100;

    const execCall = async (reqObj: any, ctx: Context) => {
      if (!reqObj || reqObj.jsonrpc !== '2.0' || typeof reqObj.method !== 'string') {
        return { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: reqObj?.id ?? null };
      }
      const fn = Object.hasOwn(procedures, reqObj.method) ? procedures[reqObj.method] : undefined;
      if (!fn) {
        return { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' }, id: reqObj.id ?? null };
      }
      try {
        const result = await fn(reqObj.params, ctx);
        if (reqObj.id === undefined) return null; // Notification
        return { jsonrpc: '2.0', result, id: reqObj.id };
      } catch (err: any) {
        const msg = !isProdEnv() || err?.expose || (err?.status >= 400 && err?.status < 500)
          ? (err?.message || 'Internal error')
          : 'Internal error';
        return {
          jsonrpc: '2.0',
          error: { code: -32603, message: msg },
          id: reqObj.id ?? null
        };
      }
    };

    this.post(path, async (ctx: Context) => {
      const payload = await ctx.jsonBody();
      if (!payload) {
        return ctx.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
      }
      if (Array.isArray(payload)) {
        if (payload.length === 0 || payload.length > maxBatchSize) {
          return ctx.status(400).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null });
        }
        const results = (await Promise.all(payload.map((item) => execCall(item, ctx)))).filter(Boolean);
        return results.length > 0 ? results : new Response(null, { status: 204 });
      }
      const res = await execCall(payload, ctx);
      return res === null ? new Response(null, { status: 204 }) : res;
    });

    return this;
  }


  declare public get: AddRoute<Derived, Routes, 'GET', Macros>;
  declare public post: AddRoute<Derived, Routes, 'POST', Macros>;
  declare public put: AddRoute<Derived, Routes, 'PUT', Macros>;
  declare public patch: AddRoute<Derived, Routes, 'PATCH', Macros>;
  declare public delete: AddRoute<Derived, Routes, 'DELETE', Macros>;
  declare public options: AddRoute<Derived, Routes, 'OPTIONS', Macros>;
  declare public head: AddRoute<Derived, Routes, 'HEAD', Macros>;
  declare public all: AddRoute<Derived, Routes, 'ALL', Macros>;

  declare public route: <P extends string, R2 extends RouteSchema = {}>(
    prefix: P,
    router: BareRouter<R2>
  ) => BareJS<Derived, Routes & PrefixRoutes<P, R2>, Macros>;

  public override use<D2 extends Record<string, any> = {}, R2 extends RouteSchema = {}, M2 extends Record<string, MacroDefinition<any, any, any>> = {}>(
    mw: BareJS<D2, R2, M2>
  ): BareJS<Derived & D2, Routes & R2, Macros & M2>;
  public override use<P extends string, D2 extends Record<string, any> = {}, R2 extends RouteSchema = {}, M2 extends Record<string, MacroDefinition<any, any, any>> = {}>(
    prefix: P,
    mw: BareJS<D2, R2, M2>
  ): BareJS<Derived & D2, Routes & PrefixRoutes<P, R2>, Macros & M2>;
  public override use<R2 extends RouteSchema = {}>(mw: BareRouter<R2>): BareJS<Derived, Routes & R2, Macros>;
  public override use<P extends string, R2 extends RouteSchema = {}>(prefix: P, mw: BareRouter<R2>): BareJS<Derived, Routes & PrefixRoutes<P, R2>, Macros>;
  public override use(mw: (ctx: Context & Derived, next: () => any) => any): BareJS<Derived, Routes, Macros>;
  public override use(...mws: any[]): BareJS<Derived, Routes, Macros>;
  public override use(prefixOrMw: any, ...rest: any[]): any {
    const mergePluginFrom = (candidate: any) => {
      if (candidate && typeof candidate === 'object') {
        if (candidate.macros && typeof candidate.macros === 'object') {
          for (const [k, def] of Object.entries(candidate.macros)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            if (def && typeof def === 'object') this.macros[k] = def as any;
          }
        }
        if (Array.isArray(candidate.groupMiddleware)) {
          for (let j = 0; j < candidate.groupMiddleware.length; j++) {
            const mw = candidate.groupMiddleware[j];
            if (mw && (mw as any).__isDerive && !this.groupMiddleware.includes(mw)) {
              this.groupMiddleware.push(mw);
              this._hasDerive = true;
            }
          }
        }
      }
    };
    mergePluginFrom(prefixOrMw);
    for (let i = 0; i < rest.length; i++) mergePluginFrom(rest[i]);
    return super.use(prefixOrMw, ...rest);
  }

  /**
   * Registers declarative per-route macros (`beforeHandle` and/or `resolve`).
   * Zero overhead on routes that do not opt into a macro.
   */
  public macro<M extends Record<string, MacroDefinition<any, Derived, any>>>(
    defs: M
  ): BareJS<Derived, Routes, Macros & M> {
    for (const [name, def] of Object.entries(defs)) {
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
      if (def && typeof def === 'object') {
        this.macros[name] = def;
      }
    }
    return this as any;
  }

  public override group(path: string, callback: (router: BareJS<Derived, any, Macros>) => void): this;
  public override group(path: string, ...args: [...Middleware[], (router: BareJS<Derived, any, Macros>) => void]): this;
  public override group(path: string, ...args: any[]): this {
    return super.group(path, ...(args as [any]));
  }

  protected override _createGroupRouter(prefix: string, middleware: any[]): BareRouter<any> {
    const sub = new BareJS({ prefix });
    sub.groupMiddleware = middleware;
    sub.macros = { ...this.macros };
    return sub;
  }

  protected override _onMergeRouter(prefix: string, router: BareRouter<any>): void {
    const childWs: Map<string, WebSocketRouteHandler> | undefined = (router as any).wsRoutes;
    if (!childWs || childWs.size === 0) return;
    for (const [wsPath, handler] of childWs) {
      const full = (prefix ? `${prefix}/${wsPath}` : wsPath).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
      this.wsRoutes.set(full, handler);
    }
  }

  protected override _add(method: string, path: string, handlers: any[]) {
    const macroKeys = Object.keys(this.macros);
    if (macroKeys.length === 0) {
      return super._add(method, path, handlers);
    }

    const expanded: any[] = [];
    for (let i = 0; i < handlers.length; i++) {
      const h = handlers[i];
      if (h && typeof h === 'object' && typeof h !== 'function') {
        const macroMws: any[] = [];
        for (let m = 0; m < macroKeys.length; m++) {
          const mk = macroKeys[m]!;
          if (!Object.hasOwn(h, mk)) continue;
          const optVal = (h as any)[mk];
          if (optVal === undefined || optVal === false) continue;
          const def = this.macros[mk]!;
          if (def.beforeHandle) {
            const bh = def.beforeHandle;
            macroMws.push((ctx: any, next: any) => {
              const r = bh(ctx, optVal);
              if (r && typeof (r as any).then === 'function') {
                return (r as Promise<any>).then((res) => (res !== undefined ? res : next()));
              }
              return r !== undefined ? r : next();
            });
          }
          if (def.resolve) {
            const resFn = def.resolve;
            const resolveMw: any = async (ctx: any, next: any) => {
              const resolved = await resFn(ctx, optVal);
              if (resolved && typeof resolved === 'object') {
                const keys = Object.keys(resolved);
                if (!ctx._derivedKeys) ctx._derivedKeys = [];
                for (let kIdx = 0; kIdx < keys.length; kIdx++) {
                  const k = keys[kIdx]!;
                  const val = (resolved as any)[k];
                  if (k === 'user') {
                    ctx.set('user', val);
                  } else if (!BareJS.DERIVE_RESERVED.has(k)) {
                    ctx[k] = val;
                    ctx._derivedKeys.push(k);
                  }
                  BareJS._registerDisposable(ctx, val);
                }
              }
              return next();
            };
            resolveMw.__isDerive = true;
            macroMws.push(resolveMw);
          }
        }
        // Only pass schemaValidator if any RouteSchemas key is present
        const hasSchemaKey =
          'body' in h || 'query' in h || 'params' in h || 'headers' in h || 'cookies' in h || 'response' in h || 'detail' in h || 'maxBodySize' in h;
        if (hasSchemaKey) expanded.push(h);
        for (let j = 0; j < macroMws.length; j++) expanded.push(macroMws[j]);
      } else {
        expanded.push(h);
      }
    }
    return super._add(method, path, expanded);
  }

  private static _registerDisposable(ctx: any, val: any): void {
    if (!val || typeof val !== 'object') return;
    const asyncDisp = (Symbol as any).asyncDispose;
    if (asyncDisp && typeof val[asyncDisp] === 'function') {
      ctx.defer(() => val[asyncDisp]());
      return;
    }
    const syncDisp = (Symbol as any).dispose;
    if (syncDisp && typeof val[syncDisp] === 'function') {
      ctx.defer(() => val[syncDisp]());
    }
  }

  private _hasDerive = false;
  private static readonly DERIVE_RESERVED = new Set([
    '__proto__', 'constructor', 'prototype',
    'req', 'params', 'store', 'body', 'user',
    'query', 'cookies', 'requestId', 'ip',
    'status', 'json', 'html', 'text', 'redirect', 'sse', 'upload', 'reset',
    'set', 'get', 'setHeader', 'setCookie', 'getSignedCookie', 'deleteCookie',
    'jsonBody', 'send', 'getQuery', 'defer', 'problem', '_defers', '_runDefers',
    '_status', '_headers', '_query', '_cookies', '_setCookies',
    '_requestId', '_peerIp', '_trustProxy', '_detached', '_poolDetached',
    '_derivedKeys', '_idempotencyKey', '_idemInFlight'
  ]);
  public derive<T extends Record<string, any>>(fn: (ctx: Context & Derived) => Promise<T> | T): BareJS<Derived & T, Routes, Macros> {
    this._hasDerive = true;
    const deriveMw = async (ctx: any, next: any) => {
      const derived = await fn(ctx);
      if (derived && typeof derived === 'object') {
        const keys = Object.keys(derived);
        if (!ctx._derivedKeys) ctx._derivedKeys = [];
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          const val = (derived as any)[k];
          if (k === 'user') {
            ctx.set('user', val);
          } else if (!BareJS.DERIVE_RESERVED.has(k)) {
            ctx[k] = val;
            ctx._derivedKeys.push(k);
          }
          BareJS._registerDisposable(ctx, val);
        }
      }
      return next();
    };
    (deriveMw as any).__isDerive = true;
    this.use(deriveMw);
    return this as any;
  }

  // inherited use() from BareRouter handles router merging now

  private compileHandler(pipeline: any[], isLog: boolean): Function {
    if (pipeline.length === 0) {
      return () => undefined;
    }

    const applyCtxHeadersToRes = (res: Response, ctx: Context): Response => {
      if (ctx._headers) {
        for (const k in ctx._headers) {
          const val = ctx._headers[k];
          if (val === undefined) continue;
          if (!res.headers.has(k)) {
            try { res.headers.set(k, val); } catch { /* ignore invalid header */ }
          } else if (k.toLowerCase() === 'vary') {
            const existing = res.headers.get('vary') || '';
            const parts = existing.toLowerCase().split(',').map((v) => v.trim());
            const toAdd = val.split(',').map((v) => v.trim()).filter((v) => v && !parts.includes(v.toLowerCase()));
            if (toAdd.length > 0) {
              try { res.headers.set('vary', existing ? `${existing}, ${toAdd.join(', ')}` : toAdd.join(', ')); } catch {}
            }
          }
        }
      }
      if (ctx._setCookies) {
        for (let i = 0; i < ctx._setCookies.length; i++) {
          try { res.headers.append('Set-Cookie', ctx._setCookies[i]!); } catch { /* ignore */ }
        }
        ctx._setCookies = undefined;
      }
      return res;
    };

    const compMw = pipeline.find((fn) => fn?.__compress);
    if (compMw) {
      const applyCompress = compMw.__compress;
      const innerPipeline = pipeline.filter((fn) => !fn?.__compress);
      const innerCompiled = this.compileHandler(innerPipeline, isLog);
      return (ctx: Context, doLog?: any) => {
        const res = innerCompiled(ctx, doLog);
        if (res && typeof res.then === 'function') {
          return res.then((r: any) => applyCompress(ctx, r));
        }
        return applyCompress(ctx, res);
      };
    }

    const postIdx = pipeline.findIndex((fn) => fn?.__postResponse);
    if (postIdx !== -1) {
      const applyPost = pipeline[postIdx]!.__postResponse;
      const innerPipeline = pipeline.filter((_, i) => i !== postIdx);
      const innerCompiled = this.compileHandler(innerPipeline, isLog);
      return (ctx: Context, doLog?: any) => {
        const res = innerCompiled(ctx, doLog);
        if (res && typeof res.then === 'function') {
          return res.then((r: any) => applyPost(ctx, r));
        }
        return applyPost(ctx, res);
      };
    }

    const wrapIdx = pipeline.findIndex((fn) => fn?.__wrapHandler);
    if (wrapIdx !== -1) {
      const applyWrap = pipeline[wrapIdx]!.__wrapHandler;
      const rawPre = pipeline.slice(0, wrapIdx);
      const prePipeline: any[] = [];
      const hoistedToPost: any[] = [];
      for (let i = 0; i < rawPre.length; i++) {
        const fn = rawPre[i];
        if (fn?.__timeout || fn?.__idempotencyCommit || fn?.__responseFilter) {
          hoistedToPost.push(fn);
        } else {
          prePipeline.push(fn);
        }
      }
      const postPipeline = [...hoistedToPost, ...pipeline.slice(wrapIdx + 1)];
      const postCompiled = this.compileHandler(postPipeline, isLog);
      if (prePipeline.length === 0) {
        return (ctx: Context, doLog?: any) => {
          return applyWrap(ctx, () => postCompiled(ctx, doLog));
        };
      }
      const noopPre = () => {};
      return async (ctx: Context, doLog?: any) => {
        for (let i = 0; i < prePipeline.length; i++) {
          let preRes = prePipeline[i](ctx, noopPre);
          if (preRes && typeof preRes.then === 'function') preRes = await preRes;
          if (preRes instanceof Response) {
            applyCtxHeadersToRes(preRes, ctx);
            if (isLog && doLog && !ctx._detached) doLog(preRes.status);
            return preRes;
          }
        }
        let innerRan = false;
        const out = await applyWrap(ctx, () => {
          innerRan = true;
          return postCompiled(ctx, doLog);
        });
        if (!innerRan && out instanceof Response) {
          applyCtxHeadersToRes(out, ctx);
          if (isLog && doLog && !ctx._detached) doLog(out.status);
        }
        return out;
      };
    }

    const cbIdx = pipeline.findIndex((fn) => fn?.__circuitBreaker);
    if (cbIdx !== -1) {
      const cbMw = pipeline[cbIdx]!;
      const runWithBreaker = cbMw.__circuitBreaker;
      const rawPre = pipeline.slice(0, cbIdx);
      const prePipeline: any[] = [];
      const hoistedToPost: any[] = [];
      for (let i = 0; i < rawPre.length; i++) {
        const fn = rawPre[i];
        if (fn?.__timeout || fn?.__idempotencyCommit || fn?.__responseFilter) {
          hoistedToPost.push(fn);
        } else {
          prePipeline.push(fn);
        }
      }
      const postPipeline = [...hoistedToPost, ...pipeline.slice(cbIdx + 1)];
      const postCompiled = this.compileHandler(postPipeline, isLog);
      const noopPre = () => {};
      return async (ctx: Context, doLog?: any) => {
        for (let i = 0; i < prePipeline.length; i++) {
          let preRes = prePipeline[i](ctx, noopPre);
          if (preRes && typeof preRes.then === 'function') preRes = await preRes;
          if (preRes instanceof Response) {
            applyCtxHeadersToRes(preRes, ctx);
            if (isLog && doLog && !ctx._detached) doLog(preRes.status);
            return preRes;
          }
        }
        let innerRan = false;
        const out = await runWithBreaker(() => {
          innerRan = true;
          return postCompiled(ctx, doLog);
        });
        if (!innerRan && out instanceof Response) {
          applyCtxHeadersToRes(out, ctx);
          if (isLog && doLog && !ctx._detached) doLog(out.status);
        }
        return out;
      };
    }

    const timeoutMws = pipeline.filter((fn) => fn?.__timeout);
    if (timeoutMws.length > 0) {
      let chosen = timeoutMws[0]!.__timeout;
      for (let i = 1; i < timeoutMws.length; i++) {
        if (timeoutMws[i]!.__timeout.ms < chosen.ms) {
          chosen = timeoutMws[i]!.__timeout;
        }
      }
      const { ms, status, message } = chosen;
      const innerPipeline = pipeline.filter((fn) => !fn?.__timeout);
      const innerCompiled = this.compileHandler(innerPipeline, isLog);
      return async (ctx: Context, doLog?: any) => {
        const res = innerCompiled(ctx, doLog);
        if (!res || !res.then) return res;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<Response>((resolve) => {
            timer = setTimeout(() => {
              ctx._detached = true;
              if ((ctx as any)._idempotencyKey && (ctx as any)._idemInFlight) {
                (ctx as any)._idemInFlight.delete((ctx as any)._idempotencyKey);
                (ctx as any)._idempotencyKey = undefined;
                (ctx as any)._idemInFlight = undefined;
              }
              if (typeof res.catch === 'function') res.catch(() => {});
              if (isLog && doLog) doLog(status);
              resolve(applyCtxHeadersToRes(Response.json({ status: 'error', code: 'REQUEST_TIMEOUT', message }, { status }), ctx));
            }, ms);
          });
          return await Promise.race([res, timeoutPromise]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
    }

    const len = pipeline.length;
    const rFilterMw = pipeline.find((fn) => fn?.__responseFilter);
    const rFilter = rFilterMw?.__responseFilter;
    const idemMw = pipeline.find((fn) => fn?.__idempotencyCommit);
    const idemCommit = idemMw?.__idempotencyCommit;
    const idemRelease = idemMw?.__idempotencyRelease;

    // Static ResponseInit for 200 OK (Zero Allocation)
    const json200 = { status: 200, headers: { "content-type": "application/json" } };
    const text200 = { status: 200, headers: { "content-type": "text/plain" } };

    const logResCode = isLog ? 'if (!ctx._detached) doLog(res.status);' : '';
    const logStatusCode = isLog ? 'if (!ctx._detached) doLog(finalStatus);' : '';

    const buildResFinalize = `
      if (ctx._headers) {
        for (const k in ctx._headers) {
          const val = ctx._headers[k];
          if (val === undefined) continue;
          if (!res.headers.has(k)) {
            try { res.headers.set(k, val); } catch {}
          } else if (k.toLowerCase() === 'vary') {
            const existing = res.headers.get('vary') || '';
            const parts = existing.toLowerCase().split(',').map((v) => v.trim());
            const toAdd = val.split(',').map((v) => v.trim()).filter((v) => v && !parts.includes(v.toLowerCase()));
            if (toAdd.length > 0) {
              try { res.headers.set('vary', existing ? \`\${existing}, \${toAdd.join(', ')}\` : toAdd.join(', ')); } catch {}
            }
          }
        }
      }
      if (ctx._setCookies) {
        for (let i = 0; i < ctx._setCookies.length; i++) {
          try { res.headers.append('Set-Cookie', ctx._setCookies[i]); } catch {}
        }
      }
      ${logResCode}
      return res;
    `;

    const genEncoder = new TextEncoder();
    const generatorToResponse = (gen: any, status: number, hdrs?: Record<string, string>): Response => {
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const step = await gen.next();
            if (step.done) {
              controller.close();
              return;
            }
            const val = step.value;
            if (val === undefined || val === null) return;
            if (val instanceof Uint8Array) {
              controller.enqueue(val);
            } else if (typeof val === 'string') {
              controller.enqueue(genEncoder.encode(val));
            } else {
              controller.enqueue(genEncoder.encode(JSON.stringify(val) + '\n'));
            }
          } catch (err) {
            controller.error(err);
          }
        },
        cancel() {
          try { gen.return?.(); } catch {}
        }
      });
      const outHeaders: Record<string, string> = hdrs ? { ...hdrs } : {};
      if (!outHeaders['content-type'] && !outHeaders['Content-Type']) {
        outHeaders['content-type'] = 'text/plain; charset=utf-8';
      }
      const streamRes = new Response(stream, { status, headers: outHeaders });
      (streamRes as any)[Symbol.for('barejs.streaming')] = true;
      return streamRes;
    };

    const buildNonResFinalize = `
      ${logStatusCode}
      let outRes;
      if (finalStatus === 204 || finalStatus === 205 || finalStatus === 304) {
        outRes = new Response(null, ctx._headers ? { status: finalStatus, headers: ctx._headers } : { status: finalStatus });
      } else if (typeof res === 'string') {
        if (finalStatus === 200 && !ctx._headers) {
          outRes = new Response(res, text200);
        } else {
          outRes = new Response(res, {
            status: finalStatus,
            headers: ctx._headers || text200.headers
          });
        }
      } else if (res !== null && typeof res === 'object' && typeof res.next === 'function') {
        outRes = genToRes(res, finalStatus, ctx._headers);
      } else if (finalStatus === 200 && !ctx._headers) {
        outRes = Response.json(res ?? null);
      } else if (finalStatus === 200 && ctx._headers === lastHdrs) {
        outRes = Response.json(res ?? null, lastInit200);
      } else {
        const hdrs = ctx._headers || json200.headers;
        const init = { status: finalStatus, headers: hdrs };
        if (finalStatus === 200 && Object.isFrozen(hdrs)) {
          lastHdrs = hdrs;
          lastInit200 = init;
        }
        outRes = Response.json(res ?? null, init);
      }

      if (ctx._setCookies) {
        for (let i = 0; i < ctx._setCookies.length; i++) {
          try { outRes.headers.append('Set-Cookie', ctx._setCookies[i]); } catch {}
        }
      }
      return outRes;
    `;

    // Inline Finalizer
    const finalizeBody = `
      if (res instanceof Response) {
        ${idemCommit ? 'const ic = idemCommit(ctx, res, res.status); if (ic && ic.then) return ic.then(() => { ' + buildResFinalize + ' });' : ''}
        ${buildResFinalize}
      }
      
      const finalStatus = ctx._status || 200;
      ${idemCommit ? 'const ic = idemCommit(ctx, res, finalStatus); if (ic && ic.then) return ic.then(() => { ' + buildNonResFinalize + ' });' : ''}
      ${buildNonResFinalize}
    `;
    const finalizeCode = rFilter
      ? `
      res = rFilter(res, ctx._status || 200);
      if (res && typeof res.then === 'function') {
        return res.then((v) => { res = v; ${finalizeBody} });
      }
      ${finalizeBody}
    `
      : finalizeBody;

    const argSig = isLog ? 'ctx, doLog' : 'ctx';
    const noop = () => { };

    const extraNames = [
      'applyShortCircuit',
      'noop',
      'genToRes',
      ...(rFilter ? ['rFilter'] : []),
      ...(idemCommit ? ['idemCommit'] : []),
      ...(idemRelease ? ['idemRelease'] : [])
    ];
    const extraVals = [
      applyCtxHeadersToRes,
      noop,
      generatorToResponse,
      ...(rFilter ? [rFilter] : []),
      ...(idemCommit ? [idemCommit] : []),
      ...(idemRelease ? [idemRelease] : [])
    ];

    const wrapIdem = (compiled: Function): Function => {
      if (!idemRelease) return compiled;
      return (ctx: Context, doLog?: any) => {
        try {
          const out = compiled(ctx, doLog);
          if (out && typeof out.then === 'function') {
            return out.then(
              (v: any) => v,
              (err: any) => {
                idemRelease(ctx);
                throw err;
              }
            );
          }
          return out;
        } catch (err) {
          idemRelease(ctx);
          throw err;
        }
      };
    };

    if (!canUseJit()) {
      return wrapIdem(async (ctx: Context, doLog?: any) => {
        for (let i = 0; i < len - 1; i++) {
          const r = await pipeline[i]!(ctx, noop);
          if (r instanceof Response) {
            applyCtxHeadersToRes(r, ctx);
            if (isLog && doLog && !ctx._detached) doLog(r.status);
            return r;
          }
        }
        if (rFilter) ctx._rFilter = rFilter;
        let res = await pipeline[len - 1]!(ctx, noop);
        if (rFilter && !(res instanceof Response)) res = await rFilter(res, ctx._status || 200);
        if (res instanceof Response) {
          applyCtxHeadersToRes(res, ctx);
          if (idemCommit) await idemCommit(ctx, res, res.status);
          if (isLog && doLog && !ctx._detached) doLog(res.status);
          return res;
        }
        if (res !== null && typeof res === 'object' && (typeof (res as any)[Symbol.asyncIterator] === 'function' || typeof (res as any)[Symbol.iterator] === 'function') && !Array.isArray(res)) {
          const streamRes = generatorToResponse(res, ctx._status || 200, ctx._headers);
          if (isLog && doLog && !ctx._detached) doLog(streamRes.status);
          return streamRes;
        }
        const finalStatus = ctx._status || 200;
        if (idemCommit) await idemCommit(ctx, res, finalStatus);
        const savedFilter = ctx._rFilter;
        ctx._rFilter = undefined;
        let outRes: Response;
        try {
          if (finalStatus === 204 || finalStatus === 205 || finalStatus === 304) {
            outRes = applyCtxHeadersToRes(new Response(null, { status: finalStatus }), ctx);
          } else {
            outRes = typeof res === 'string'
              ? ctx.text(res, finalStatus)
              : ctx.status(finalStatus).json(res === undefined ? null : res);
          }
        } finally {
          ctx._rFilter = savedFilter;
        }
        if (isLog && doLog && !ctx._detached) doLog(finalStatus);
        return outRes;
      });
    }

    const setRFilter = rFilter ? 'ctx._rFilter = rFilter;\n' : '';
    if (len === 1) {
      const fn0 = pipeline[0]!;
      const bunPeek = (globalThis as any).Bun?.peek;
      const bunPeekStatus = bunPeek?.status;
      if (fn0.constructor.name === 'AsyncFunction') {
        if (bunPeek && bunPeekStatus) {
          return wrapIdem(
            new Function('fn0', 'json200', 'text200', '_peek', '_peekStatus', ...extraNames, `let lastHdrs = null, lastInit200 = null; return function(${argSig}) {
              ${setRFilter}const p = fn0(ctx, noop);
              if (p && _peekStatus(p) === 'fulfilled') {
                const res = _peek(p);
                ${finalizeCode}
              }
              return p.then((res) => { ${finalizeCode} });
            }`)(fn0, json200, text200, bunPeek, bunPeekStatus, ...extraVals)
          );
        }
        return wrapIdem(
          new Function('fn0', 'json200', 'text200', ...extraNames, `let lastHdrs = null, lastInit200 = null; return function(${argSig}) {
            ${setRFilter}return fn0(ctx, noop).then((res) => { ${finalizeCode} });
          }`)(fn0, json200, text200, ...extraVals)
        );
      }
      return wrapIdem(
        new Function('fn0', 'json200', 'text200', ...extraNames, `let lastHdrs = null, lastInit200 = null; return function(${argSig}) {
          ${setRFilter}const res = fn0(ctx, noop);
          if (res && res.then) return res.then(v => { const res = v; ${finalizeCode} });
          ${finalizeCode}
        }`)(fn0, json200, text200, ...extraVals)
      );
    }

    // Check async
    const isAsync = pipeline.some(fn => fn.constructor.name === 'AsyncFunction');
    let code = '';

    // Middleware Hoisting: Pass functions as arguments to avoid array lookup
    const fnNames = pipeline.map((_, i) => `fn${i}`);
    let continueAsyncDef = '';

    if (isAsync) {
      for (let i = 0; i < len - 1; i++) {
        code += `let r${i} = fn${i}(ctx, noop);\n`;
        code += `if (r${i}) {\n`;
        code += `  if (r${i}.then) r${i} = await r${i};\n`;
        code += `  if (r${i} instanceof Response) { applyShortCircuit(r${i}, ctx); ${isLog ? 'if (!ctx._detached) doLog(r' + i + '.status);' : ''} return r${i}; }\n`;
        code += `}\n`;
      }
      code += `
        ${setRFilter}let res = fn${len - 1}(ctx, noop);
        if (res && res.then) res = await res;
        ${finalizeCode}
      `;
    } else {
      continueAsyncDef = `
        const fns = [${fnNames.join(', ')}];
        const continueAsync = async (${isLog ? 'idx, pending, ctx, doLog' : 'idx, pending, ctx'}) => {
          let r = await pending;
          if (r instanceof Response) { applyShortCircuit(r, ctx); ${isLog ? 'if (!ctx._detached) doLog(r.status);' : ''} return r; }
          for (let i = idx + 1; i < fns.length - 1; i++) {
            r = fns[i](ctx, noop);
            if (r) {
              if (typeof r.then === 'function') r = await r;
              if (r instanceof Response) { applyShortCircuit(r, ctx); ${isLog ? 'if (!ctx._detached) doLog(r.status);' : ''} return r; }
            }
          }
          ${setRFilter}let res = fns[fns.length - 1](ctx, noop);
          if (res && typeof res.then === 'function') res = await res;
          ${finalizeCode}
        };
      `;
      for (let i = 0; i < len - 1; i++) {
        code += `const r${i} = fn${i}(ctx, noop);\n`;
        code += `if (r${i}) {\n`;
        code += `  if (r${i} instanceof Response) { applyShortCircuit(r${i}, ctx); ${isLog ? 'if (!ctx._detached) doLog(r' + i + '.status);' : ''} return r${i}; }\n`;
        code += `  if (typeof r${i}.then === 'function') return continueAsync(${i}, r${i}, ${argSig});\n`;
        code += `}\n`;
      }
      code += `
        ${setRFilter}let res = fn${len - 1}(ctx, noop);
        if (res && res.then) return res.then(v => { let res = v; ${finalizeCode} });
        ${finalizeCode}
      `;
    }

    const fnHeader = isAsync
      ? `let lastHdrs = null, lastInit200 = null; return async function(${argSig})`
      : `let lastHdrs = null, lastInit200 = null; ${continueAsyncDef} return function(${argSig})`;

    return wrapIdem(
      new Function(...fnNames, 'json200', 'text200', ...extraNames, `${fnHeader} { ${code} }`)(...pipeline, json200, text200, ...extraVals)
    );
  }

  public compile() {
    const isLog = this._useLog;
    this.tree = new RadixNode();
    const explicitOptionsPaths = new Set<string>();
    const staticRoutesList: Array<{ path: string; method: string; fn: Function }> = [];
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };
    for (const route of this.routes) {
      if (route.method === 'OPTIONS') explicitOptionsPaths.add(route.path);
      const compiledFn = this.compileHandler(route.handlers, isLog);
      this.tree.insert(route.path, route.method, compiledFn);
      if (!route.path.includes(':') && !route.path.includes('*')) {
        staticRoutesList.push({ path: normStatic(route.path), method: route.method, fn: compiledFn });
      }
    }
    for (const route of this.routes) {
      if (route.method === 'OPTIONS' || explicitOptionsPaths.has(route.path)) continue;
      let lastCorsIdx = -1;
      for (let i = route.handlers.length - 1; i >= 0; i--) {
        if ((route.handlers[i] as any)?.__isCors && !this.groupMiddleware.includes(route.handlers[i])) {
          lastCorsIdx = i;
          break;
        }
      }
      if (lastCorsIdx !== -1) {
        explicitOptionsPaths.add(route.path);
        const preflightPipeline = [
          ...route.handlers.slice(0, lastCorsIdx + 1).filter((h: any, idx: number) => idx === lastCorsIdx || !h?.__isCors),
          () => new Response(null, { status: 204 })
        ];
        const preflightFn = this.compileHandler(preflightPipeline, isLog);
        this.tree.insert(route.path, 'OPTIONS', preflightFn);
        if (!route.path.includes(':') && !route.path.includes('*')) {
          staticRoutesList.push({ path: normStatic(route.path), method: 'OPTIONS', fn: preflightFn });
        }
      }
    }

    const tree = this.tree;
    const pool = this.pool;
    const maxPool = this.maxPool;
    const hNotFound = this.notFoundHandler;
    const customError = this.errorHandler;
    const applyCtxHeaders = (res: Response, ctx: Context): Response => {
      if (ctx._headers) {
        for (const k in ctx._headers) {
          const val = ctx._headers[k];
          if (val === undefined) continue;
          if (!res.headers.has(k)) {
            try { res.headers.set(k, val); } catch { /* ignore invalid header values on error path */ }
          } else if (k.toLowerCase() === 'vary') {
            const existing = res.headers.get('vary') || '';
            const parts = existing.toLowerCase().split(',').map((v) => v.trim());
            const toAdd = val.split(',').map((v) => v.trim()).filter((v) => v && !parts.includes(v.toLowerCase()));
            if (toAdd.length > 0) {
              try { res.headers.set('vary', existing ? `${existing}, ${toAdd.join(', ')}` : toAdd.join(', ')); } catch { /* ignore */ }
            }
          }
        }
      }
      if (ctx._setCookies) {
        for (let i = 0; i < ctx._setCookies.length; i++) {
          try { res.headers.append('Set-Cookie', ctx._setCookies[i]!); } catch { /* ignore */ }
        }
      }
      return res;
    };

    const formatCustomError = (res: any, ctx: Context): Response => {
      if (res instanceof Response) return applyCtxHeaders(res, ctx);
      const status = ctx._status >= 400 ? ctx._status : 500;
      if (typeof res === 'string') return applyCtxHeaders(new Response(res, { status }), ctx);
      return applyCtxHeaders(Response.json(res ?? null, { status }), ctx);
    };

    const defaultErrorRes = (err: any, ctx: Context): Response => {
      if (err?.status >= 400 && err?.status < 500) {
        return applyCtxHeaders(Response.json({
          status: err.status,
          message: err.message || 'Bad Request'
        }, { status: err.status }), ctx);
      }
      const dev = isDevEnv();
      return applyCtxHeaders(Response.json({
        status: 500,
        message: dev ? (err?.message || "Internal Server Error") : "Internal Server Error",
        stack: dev ? err?.stack : undefined
      }, { status: 500 }), ctx);
    };

    const hError = (err: any, ctx: Context): Response | Promise<Response> => {
      if (customError) {
        try {
          const res = customError(err, ctx);
          if (res && typeof res.then === 'function') {
            return res.then(
              (resolved: any) => formatCustomError(resolved, ctx),
              (handlerErr: any) => defaultErrorRes(handlerErr, ctx)
            );
          }
          return formatCustomError(res, ctx);
        } catch (handlerErr) {
          return defaultErrorRes(handlerErr, ctx);
        }
      }
      return defaultErrorRes(err, ctx);
    };

    const hoistedHandlers: Function[] = [];
    const handlerToName = new Map<Function, string>();
    const register = (h: Function) => {
      const existing = handlerToName.get(h);
      if (existing) return existing;
      const name = `h${hoistedHandlers.length}`;
      hoistedHandlers.push(h);
      handlerToName.set(h, name);
      return name;
    };

    const EMPTY_PARAMS = Object.freeze({});

    const hasIdem = this.routes.some((r: any) => r.handlers.some((h: any) => h?.__idempotencyCommit)) ||
      this.groupMiddleware.some((m: any) => m?.__idempotencyCommit);
    const hasDerive = this._hasDerive || this.routes.some((r: any) => r.handlers.some((h: any) => h?.__isDerive));
    const isDevUaf = isDebugUafEnv();
    const ctxVar = isDevUaf ? 'rawCtx' : 'ctx';
    const deriveCleanup = hasDerive
      ? `if (${ctxVar}._derivedKeys) { for (let i = 0; i < ${ctxVar}._derivedKeys.length; i++) delete ${ctxVar}[${ctxVar}._derivedKeys[i]]; ${ctxVar}._derivedKeys = undefined; }`
      : '';
    const idemCleanup = hasIdem
      ? `if (${ctxVar}._idempotencyKey) { if (${ctxVar}._idemInFlight) ${ctxVar}._idemInFlight.delete(${ctxVar}._idempotencyKey); ${ctxVar}._idempotencyKey = undefined; ${ctxVar}._idemInFlight = undefined; }`
      : '';
    const wrapUaf = isDevUaf
      ? (rawCtx: Context, state: { released: boolean }): Context => {
          const warn = (prop: string | symbol) => {
            console.warn(
              `[BareJS] Use-after-free detected: Context.${String(prop)} accessed after response was sent and Context was released to pool.`
            );
          };
          const proxy: any = new Proxy(rawCtx, {
            get(target: any, prop) {
              if (state.released && prop !== Symbol.toStringTag && prop !== 'then') {
                warn(prop);
              }
              const val = target[prop];
              if (typeof val === 'function') {
                return function (this: any, ...args: any[]) {
                  const ret = val.apply(target, args);
                  return ret === target ? proxy : ret;
                };
              }
              return val;
            },
            set(target: any, prop, value) {
              if (state.released) warn(prop);
              target[prop] = value;
              return true;
            }
          });
          return proxy;
        }
      : undefined;

    const releaseCode = `
      var _dp = ${ctxVar}._defers ? ${ctxVar}._runDefers() : undefined;
      if (!${ctxVar}._detached && !${ctxVar}._poolDetached) {
        ${isDevUaf ? '_uaf.released = true;' : ''}
        if (${ctxVar}.store.size > 0) ${ctxVar}.store.clear();
        ${deriveCleanup}
        ${idemCleanup}
        ${ctxVar}.req = undefined;
        ${ctxVar}._status = 200;
        ${ctxVar}.body = undefined;
        ${ctxVar}._query = undefined;
        ${ctxVar}._cookies = undefined;
        ${ctxVar}._setCookies = undefined;
        ${ctxVar}._headers = undefined;
        ${ctxVar}._requestId = undefined;
        ${ctxVar}._peerIp = undefined;
        ${ctxVar}._rFilter = undefined;
        ${ctxVar}._abortController = undefined;
        ${ctxVar}._aborted = false;
        ${ctxVar}.params = EMPTY_PARAMS;
        if (poolState.top < maxPool) pool[poolState.top++] = ${ctxVar};
      }
    `;

    const handleErrCode = `const errRes = hError(e, ${ctxVar});
      if (errRes && errRes.then) return errRes.then((r) => { ${isLog ? 'doLog(r.status || 500);' : ''} ${releaseCode} return _dp && _dp.then ? _dp.then(() => r) : r; });
      ${isLog ? 'doLog(errRes.status || 500);' : ''}
      ${releaseCode}
      return _dp && _dp.then ? _dp.then(() => errRes) : errRes;`;

    const callSuffix = isLog ? '(ctx, doLog)' : '(ctx)';
    const useCompactEmit = this.routes.length > 16;
    const relArgs = isDevUaf ? 'rawCtx, _uaf' : 'ctx';
    const errArgs = isDevUaf ? `e, rawCtx, _uaf${isLog ? ', doLog' : ''}` : `e, ctx${isLog ? ', doLog' : ''}`;
    const emitInvoke = (hName: string) =>
      useCompactEmit
        ? `out = ${hName}${callSuffix};
       if (out && out.then) return out.then((v) => { var _d = _rel(${relArgs}); return _d && _d.then ? _d.then(() => v) : v; }, (e) => _onErr(${errArgs}));
       var _d = _rel(${relArgs});
       return _d && _d.then ? _d.then(() => out) : out;`
        : `out = ${hName}${callSuffix};
       if (out && out.then) return out.then((v) => { ${releaseCode} return _dp && _dp.then ? _dp.then(() => v) : v; }, (e) => { ${handleErrCode} });
       ${releaseCode}
       return _dp && _dp.then ? _dp.then(() => out) : out;`;

    const routerCode = tree.jitCompile(register, 0, 'url', 's', [], emitInvoke);

    let staticFastPathCode = '';
    if (staticRoutesList.length > 0) {
      const grouped = new Map<string, Map<string, string>>();
      for (const entry of staticRoutesList) {
        const hName = handlerToName.get(entry.fn);
        if (!hName) continue;
        let mMap = grouped.get(entry.path);
        if (!mMap) {
          mMap = new Map<string, string>();
          grouped.set(entry.path, mMap);
        }
        mMap.set(entry.method, hName);
      }
      if (grouped.size > 0) {
        let cases = '';
        for (const [p, mMap] of grouped) {
          let mCases = '';
          let allHandler: string | undefined;
          for (const [m, hName] of mMap) {
            if (m === 'ALL') {
              allHandler = hName;
            } else {
              mCases += `case ${JSON.stringify(m)}: ${emitInvoke(hName)}\n`;
            }
          }
          if (allHandler) {
            mCases += `default: ${emitInvoke(allHandler)}\n`;
          }
          cases += `case ${JSON.stringify(p)}:\n  switch (method) {\n  ${mCases}  }\n  break;\n`;
        }
        staticFastPathCode = `switch (rawPath) {\n${cases}}`;
      }
    }

    const hNames = hoistedHandlers.map((_, i) => `h${i}`);

    const hasGlobalMw = this.groupMiddleware.length > 0;
    const runGlobalOptions = hasGlobalMw
      ? async (ctx: Context) => {
          const mws = this.groupMiddleware;
          const dispatch = async (idx: number): Promise<Response | undefined> => {
            if (idx >= mws.length) return undefined;
            let nextCalled = false;
            let downstreamRes: Response | undefined;
            const r = await mws[idx](ctx, () => {
              nextCalled = true;
              return dispatch(idx + 1).then((res) => {
                downstreamRes = res;
                return res;
              });
            });
            if (r instanceof Response) return applyCtxHeaders(r, ctx);
            if (downstreamRes instanceof Response) return downstreamRes;
            if (!nextCalled) return dispatch(idx + 1);
            return undefined;
          };
          return dispatch(0);
        }
      : undefined;
    const optionsFallback = hasGlobalMw
      ? `if (method === 'OPTIONS') {
          out = runGlobalOptions(ctx);
          if (out && out.then) {
            return out.then((v) => {
              if (v instanceof Response) { ${isLog ? 'doLog(v.status);' : ''} ${releaseCode} return v; }
              const errorBody = hNotFound();
              const status = errorBody.status || 404;
              const nfRes = applyCtxHeaders(Response.json(errorBody, { status }), ctx);
              ${isLog ? 'doLog(status);' : ''}
              ${releaseCode}
              return nfRes;
            }, (e) => {
              ${handleErrCode}
            });
          }
        }`
      : '';

    const hasStaticMw = this.groupMiddleware.some((m: any) => m.__isStatic);
    const runStatic = hasStaticMw
      ? async (ctx: Context) => {
          (ctx as any)._isStaticFallback = true;
          const mws = this.groupMiddleware;
          const dispatch = async (idx: number): Promise<Response | undefined> => {
            if (idx >= mws.length) return undefined;
            let nextCalled = false;
            let downstreamRes: Response | undefined;
            const r = await mws[idx](ctx, () => {
              nextCalled = true;
              return dispatch(idx + 1).then((res) => {
                downstreamRes = res;
                return res;
              });
            });
            if (r instanceof Response) return applyCtxHeaders(r, ctx);
            if (downstreamRes instanceof Response) return downstreamRes;
            if (!nextCalled) return dispatch(idx + 1);
            return undefined;
          };
          try {
            return await dispatch(0);
          } finally {
            (ctx as any)._isStaticFallback = false;
          }
        }
      : undefined;

    const staticFallback = hasStaticMw
      ? `if (method === 'GET' || method === 'HEAD') {
          out = runStatic(ctx);
          if (out && out.then) {
            return out.then((v) => {
              if (v instanceof Response) { ${isLog ? 'doLog(v.status);' : ''} ${releaseCode} return v; }
              const errorBody = hNotFound();
              const status = errorBody.status || 404;
              const nfRes = applyCtxHeaders(Response.json(errorBody, { status }), ctx);
              ${isLog ? 'doLog(status);' : ''}
              ${releaseCode}
              return nfRes;
            }, (e) => {
              ${handleErrCode}
            });
          }
        }`
      : '';

    const globalCorsMws = this.groupMiddleware.filter((m: any) => m?.__isCors || m?.__isSecurityHeaders);
    const apply404Cors = globalCorsMws.length > 0
      ? (res: Response, ctx: Context): Response => {
          for (let i = 0; i < globalCorsMws.length; i++) {
            try { globalCorsMws[i](ctx, () => res); } catch {}
          }
          return applyCtxHeaders(res, ctx);
        }
      : undefined;

    const poolState = this._poolState;
    const trustProxyBox = this._trustProxyBox;
    const emitStructuredLog = isLog && (this._logFormat === 'json' || this._logSink !== undefined)
      ? (method: string, rawUrl: string, status: number, durationMs: number, peerIp?: unknown) => {
          const idx = rawUrl.indexOf('/', 8);
          const qIdx = idx === -1 ? -1 : rawUrl.indexOf('?', idx);
          const path = idx === -1 ? '/' : (qIdx === -1 ? rawUrl.slice(idx) : rawUrl.slice(idx, qIdx));
          const ip = typeof peerIp === 'string' && peerIp ? peerIp : undefined;
          const entry: UseLogEntry = {
            level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
            timestamp: new Date().toISOString(),
            method,
            path,
            status,
            durationMs: Number(durationMs.toFixed(3)),
            ...(ip ? { ip } : {})
          };
          if (this._logSink) this._logSink(entry);
          else console.log(JSON.stringify(entry));
        }
      : undefined;
    const args = ['pool', 'poolState', 'maxPool', 'Context', 'hNotFound', 'hError', 'applyCtxHeaders', 'EMPTY_PARAMS', 'trustProxyBox', ...(emitStructuredLog ? ['emitStructuredLog'] : []), ...(isDevUaf ? ['wrapUaf'] : []), ...(hasGlobalMw ? ['runGlobalOptions'] : []), ...(hasStaticMw ? ['runStatic'] : []), ...(apply404Cors ? ['apply404Cors'] : []), ...hNames];
    const values = [pool, poolState, maxPool, Context, hNotFound, hError, applyCtxHeaders, EMPTY_PARAMS, trustProxyBox, ...(emitStructuredLog ? [emitStructuredLog] : []), ...(isDevUaf ? [wrapUaf] : []), ...(hasGlobalMw ? [runGlobalOptions] : []), ...(hasStaticMw ? [runStatic] : []), ...(apply404Cors ? [apply404Cors] : []), ...hoistedHandlers];

    const logInit = isLog
      ? emitStructuredLog
        ? `
    const start = performance.now();
    const doLog = (status) => emitStructuredLog(method, url, status, performance.now() - start, peerIp);`
        : `
    const start = performance.now();
    const doLog = (status) => {
      const duration = (performance.now() - start).toFixed(3);
      console.log(
        \` \\x1b[90m\${new Date().toLocaleTimeString()}\\x1b[0m \` +
        \`\\x1b[1m\\x1b[38;5;117m\${method.padEnd(7)}\\x1b[0m \` +
        \`\\x1b[38;5;250m\${url.substring(url.indexOf('/', 8))}\\x1b[0m \` +
        \`\${status >= 400 ? '\\x1b[33m' : '\\x1b[32m'}\${status}\\x1b[0m \` +
        \`\\x1b[90m(\${duration}ms)\\x1b[0m\`
      );
    };`
      : '';

    const compactHelpers = useCompactEmit
      ? `
  const _rel = (${relArgs}) => { ${releaseCode} return _dp; };
  const _onErr = (${errArgs}) => { ${handleErrCode} };`
      : '';
    const fnBody = `${compactHelpers}
  return function(req, peerIp) {
    const url = req.url;
    let s = url.indexOf('/', 8);
    const q = s === -1 ? -1 : url.indexOf('?', s);
    const urlLen = q === -1 ? url.length : q;
    ${staticFastPathCode ? "const rawPath = s === -1 ? '/' : url.slice(s, urlLen);" : ''}
    if (s !== -1) s++;
    else s = urlLen;

    const method = req.method;
    let ${ctxVar};
    if (poolState.top > 0) {
      const slot = --poolState.top;
      ${ctxVar} = pool[slot];
      pool[slot] = undefined;
    } else {
      ${ctxVar} = new Context(trustProxyBox.val);
    }
    ${isDevUaf ? 'const _uaf = { released: false }; const ctx = wrapUaf(rawCtx, _uaf);' : ''}
    let out;
    ${logInit}

    try {
      ${ctxVar}.req = req;
      ${ctxVar}._peerIp = typeof peerIp === 'string' ? peerIp : (typeof peerIp?.ip === 'string' ? peerIp.ip : undefined);

      ${staticFastPathCode}

      ${routerCode}

      ${optionsFallback}

      ${staticFallback}

      const errorBody = hNotFound();
      const status = errorBody.status || 404;
      const nfRes = ${apply404Cors ? `apply404Cors(Response.json(errorBody, { status }), ${ctxVar})` : `applyCtxHeaders(Response.json(errorBody, { status }), ${ctxVar})`};
      ${isLog ? 'doLog(status);' : ''}
      ${releaseCode}
      return nfRes;

    } catch (e) {
      ${handleErrCode}
    }
  };
`;

    const compiledFetch = canUseJit()
      ? new Function(...args, fnBody)(...values)
      : async (req: Request, peerIp?: any): Promise<Response> => {
          const url = req.url;
          const s = url.indexOf('/', 8);
          const q = s === -1 ? -1 : url.indexOf('?', s);
          const rawPath = s === -1 ? '/' : (q === -1 ? url.slice(s) : url.slice(s, q));
          const ipStr = typeof peerIp === 'string'
            ? peerIp
            : (typeof peerIp?.ip === 'string' ? peerIp.ip : undefined);
          const ctx = new Context(this._trustProxyBox.val);
          ctx.req = req;
          ctx._peerIp = ipStr;
          const start = isLog ? performance.now() : 0;
          const doLog = isLog
            ? emitStructuredLog
              ? (status: number) => emitStructuredLog(req.method, url, status, performance.now() - start, ipStr)
              : (status: number) => {
                  const duration = (performance.now() - start).toFixed(3);
                  console.log(
                    ` \x1b[90m${new Date().toLocaleTimeString()}\x1b[0m ` +
                    `\x1b[1m\x1b[38;5;117m${req.method.padEnd(7)}\x1b[0m ` +
                    `\x1b[38;5;250m${rawPath}\x1b[0m ` +
                    `${status >= 400 ? '\x1b[33m' : '\x1b[32m'}${status}\x1b[0m ` +
                    `\x1b[90m(${duration}ms)\x1b[0m`
                  );
                }
            : undefined;
          try {
            const matched = this.tree.lookup(req.method, rawPath, 0, ctx);
            if (matched) {
              const out = await matched(ctx, doLog);
              if (ctx._defers) await ctx._runDefers();
              return out;
            }
            if (req.method === 'OPTIONS' && runGlobalOptions) {
              const optRes = await runGlobalOptions(ctx);
              if (optRes instanceof Response) {
                if (doLog) doLog(optRes.status);
                if (ctx._defers) await ctx._runDefers();
                return optRes;
              }
            }
            if (runStatic) {
              const stRes = await runStatic(ctx);
              if (stRes instanceof Response) {
                if (doLog) doLog(stRes.status);
                if (ctx._defers) await ctx._runDefers();
                return stRes;
              }
            }
            const errorBody = hNotFound();
            const status = errorBody.status || 404;
            const nfRes = apply404Cors
              ? apply404Cors(Response.json(errorBody, { status }), ctx)
              : applyCtxHeaders(Response.json(errorBody, { status }), ctx);
            if (doLog) doLog(status);
            if (ctx._defers) await ctx._runDefers();
            return nfRes;
          } catch (e: any) {
            if (ctx._defers) await ctx._runDefers();
            const errRes = await hError(e, ctx);
            if (doLog) doLog(errRes.status);
            return errRes;
          }
        };
    const denoUpgrade = (globalThis as any).Deno?.upgradeWebSocket;
    if (this.wsRoutes.size > 0 && typeof denoUpgrade === 'function') {
      const wsRoutes = this.wsRoutes;
      const denoWsTopics = new Map<string, Set<any>>();
      this.hotFetch = (req: Request, peerIp?: string) => {
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          const matched = matchWsRoute(wsRoutes, req.url);
          if (matched) {
            const completeDenoUpgrade = (extra?: { query?: any; headers?: any }) => {
              const { socket, response } = denoUpgrade(req);
              (socket as any).data =
                matched.params || extra
                  ? { ...matched.handler, ...(matched.params ? { params: matched.params } : {}), ...(extra || {}) }
                  : matched.handler;
              const cleanupTopics = attachWsPubSub(denoWsTopics, socket);
              if (matched.handler.open) socket.onopen = () => matched.handler.open!(socket);
              if (matched.handler.message) {
                socket.onmessage = (ev: MessageEvent) => {
                  const payload = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : ev.data;
                  matched.handler.message!(socket, payload as any);
                };
              }
              socket.onclose = (ev: CloseEvent) => {
                cleanupTopics();
                matched.handler.close?.(socket, ev.code, ev.reason);
              };
              return response;
            };
            const validate = matched.handler.__validateUpgrade;
            if (validate) {
              const vr = validate(req);
              if (vr && typeof (vr as any).then === 'function') {
                return (vr as Promise<any>).then((r) =>
                  r?.ok
                    ? completeDenoUpgrade({ query: r.query, headers: r.headers })
                    : Response.json({ status: 'error', code: r?.code || 'WS_UPGRADE_INVALID', error: r?.error }, { status: 400 })
                );
              }
              if (!(vr as any)?.ok) {
                return Response.json(
                  { status: 'error', code: (vr as any)?.code || 'WS_UPGRADE_INVALID', error: (vr as any)?.error },
                  { status: 400 }
                );
              }
              return completeDenoUpgrade({ query: (vr as any).query, headers: (vr as any).headers });
            }
            return completeDenoUpgrade();
          }
        }
        return compiledFetch(req, peerIp);
      };
    } else {
      this.hotFetch = compiledFetch;
    }
    if (this.routes.some((r) => r.method === 'GET' || r.method === 'HEAD' || r.method === 'ALL')) {
      const baseHotFetch = this.hotFetch!;
      const strip = (r: Response) => {
        try { r.body?.cancel?.().catch?.(() => {}); } catch {}
        return new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
      };
      this.hotFetch = (req: Request, peerIp?: any) => {
        const out = baseHotFetch(req, peerIp);
        if (req.method !== 'HEAD') return out;
        const handleHead = (res: Response): Response | Promise<Response> => {
          if (res.status !== 404) return strip(res);
          const getReq = new Request(req.url, { method: 'GET', headers: req.headers, signal: req.signal });
          const getOut = baseHotFetch(getReq, peerIp);
          return getOut && typeof (getOut as any).then === 'function' ? (getOut as Promise<Response>).then(strip) : strip(getOut);
        };
        return out && typeof (out as any).then === 'function' ? (out as Promise<Response>).then(handleHead) : handleHead(out);
      };
    }
    if (this.requestHooks.length > 0 || this.responseHooks.length > 0) {
      const innerFetch = this.hotFetch!;
      const reqHooks = this.requestHooks.slice();
      const resHooks = this.responseHooks.slice();
      const hasResHooks = resHooks.length > 0;
      this.hotFetch = async (req: Request, peerIp?: any) => {
        const ip = typeof peerIp === 'string'
          ? peerIp
          : (typeof peerIp?.ip === 'string' ? peerIp.ip : undefined);
        const start = hasResHooks ? performance.now() : 0;
        try {
          for (let i = 0; i < reqHooks.length; i++) {
            const maybeRes = await reqHooks[i]!(req, ip);
            if (maybeRes instanceof Response) return maybeRes;
          }
        } catch (err) {
          const errCtx = new Context(trustProxyBox.val);
          errCtx.req = req;
          errCtx._peerIp = ip;
          return await hError(err, errCtx);
        }
        let res: Response = await innerFetch(req, ip);
        if (hasResHooks) {
          const durationMs = performance.now() - start;
          for (let i = 0; i < resHooks.length; i++) {
            const updated = await resHooks[i]!(req, res, durationMs);
            if (updated instanceof Response) res = updated;
          }
        }
        return res;
      };
    }
    this.compiled = true;
    this.fetch = this.hotFetch!;
  }

  private readonly _lazyFetch = (req: Request, peerIp?: any): any => {
    if (!this.compiled) {
      this.compile();
      return this.hotFetch!(req, peerIp);
    }
    return this.hotFetch!(req, peerIp);
  };

  public fetch: (req: Request, peerIp?: any) => any = this._lazyFetch;

  /**
   * Ergonomic in-memory request helper for testing or internal invocations.
   * Normalizes relative paths to http://localhost and delegates to this.fetch(req).
   */
  public async request(path: string, init?: RequestInit): Promise<Response> {
    let url: string;
    if (path.startsWith('http://') || path.startsWith('https://')) {
      url = path;
    } else {
      const normalized = path.startsWith('/') ? path : `/${path}`;
      url = `http://localhost${normalized}`;
    }
    return this.fetch(new Request(url, init));
  }
  public name: string = "App";

  public trustProxy(enabled: boolean | string[] = true): this {
    this._trustProxyBox.val = enabled;
    for (let i = 0; i < this.pool.length; i++) {
      const ctx = this.pool[i];
      if (ctx) ctx._trustProxy = enabled;
    }
    return this;
  }

  private buildBunRoutes(): Record<string, any> | undefined {
    if (
      this._useLog ||
      this.groupMiddleware.length > 0 ||
      this.requestHooks.length > 0 ||
      this.responseHooks.length > 0 ||
      this.errorHandler !== undefined ||
      this._trustProxyBox.val ||
      this._hasDerive ||
      this.routes.length === 0
    ) {
      return undefined;
    }

    const routes: Record<string, Record<string, any>> = {};
    const pool = this.pool;
    const poolState = this._poolState;
    const maxPool = this.maxPool;
    const isProd = isProdEnv();
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };

    const skippedMethods = new Set<string>();
    for (const route of this.routes) {
      const rawH = route.handlers[0] as any;
      const eligible =
        route.method !== 'ALL' &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        route.handlers.length === 1 &&
        !rawH?.__idempotencyCommit &&
        !rawH?.__isDerive &&
        !rawH?.__isCors &&
        !matchWsRoute(this.wsRoutes, normStatic(route.path));
      if (!eligible) skippedMethods.add(route.method);
    }

    let count = 0;
    for (const route of this.routes) {
      if (route.method === 'ALL') continue;
      if (route.path.includes('*') || route.path.includes('?') || route.path.includes('(') || route.path.includes('{')) continue;
      if (route.handlers.length !== 1) continue;

      const rawHandler = route.handlers[0] as any;
      if (rawHandler?.__idempotencyCommit || rawHandler?.__isDerive || rawHandler?.__isCors) continue;

      const normPath = normStatic(route.path);
      if (matchWsRoute(this.wsRoutes, normPath)) continue;
      if (skippedMethods.has('ALL')) continue;
      if (normPath.includes(':') && skippedMethods.has(route.method)) continue;

      let methodMap = routes[normPath];
      if (!methodMap) {
        methodMap = {};
        routes[normPath] = methodMap;
      }

      if (isProd && isPureStaticStringFn(rawHandler)) {
        const res = new Response(rawHandler());
        methodMap[route.method] = route.method === 'HEAD'
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
        if (route.method === 'GET' && !methodMap['HEAD']) {
          methodMap['HEAD'] = new Response(null, { status: res.status, headers: res.headers });
        }
        count++;
        continue;
      }

      if (isProd && isTrulyZeroArg(rawHandler)) {
        const isAsync = rawHandler.constructor?.name === 'AsyncFunction';
        const isHead = route.method === 'HEAD';
        const toZeroRes = isHead
          ? (out: any) => {
              const r = toZeroArgResponse(out);
              return new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
            }
          : toZeroArgResponse;
        methodMap[route.method] = isAsync
          ? () => {
              try {
                const out = rawHandler();
                if (out && typeof out.then === 'function') {
                  return out.then(toZeroRes, zeroArgErrorRes);
                }
                return toZeroRes(out);
              } catch (e) {
                return zeroArgErrorRes(e);
              }
            }
          : () => {
              try {
                const out = rawHandler();
                if (!isHead) {
                  if (typeof out === 'string') return new Response(out);
                  if (out instanceof Response) return out;
                }
                if (out && typeof out.then === 'function') {
                  return out.then(toZeroRes, zeroArgErrorRes);
                }
                return toZeroRes(out);
              } catch (e) {
                return zeroArgErrorRes(e);
              }
            };
        count++;
        continue;
      }

      const compiledFn = this.compileHandler([rawHandler], false);
      const hasParams = normPath.includes(':');
      const isHeadRoute = route.method === 'HEAD';
      methodMap[route.method] = (req: any) => {
        let ctx: Context;
        if (poolState.top > 0) {
          const slot = --poolState.top;
          ctx = pool[slot]!;
          pool[slot] = undefined;
        } else {
          ctx = new Context(false);
        }
        ctx.req = req;
        if (hasParams) ctx.params = req.params;
        const finishRes = (v: Response) => isHeadRoute
          ? new Response(null, { status: v.status, statusText: v.statusText, headers: v.headers })
          : v;
        try {
          const out = compiledFn(ctx);
          if (out && typeof out.then === 'function') {
            return out.then(
              (v: Response) => {
                const finalV = finishRes(v);
                const dp = ctx._defers ? ctx._runDefers() : undefined;
                if (!ctx._detached && !ctx._poolDetached) {
                  ctx.reset(undefined as any);
                  if (poolState.top < maxPool) pool[poolState.top++] = ctx;
                }
                return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => finalV) : finalV;
              },
              (e: any) => {
                const dp = ctx._defers ? ctx._runDefers() : undefined;
                if (!ctx._detached && !ctx._poolDetached) {
                  ctx.reset(undefined as any);
                  if (poolState.top < maxPool) pool[poolState.top++] = ctx;
                }
                const errRes = zeroArgErrorRes(e);
                return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => errRes) : errRes;
              }
            );
          }
          const finalOut = finishRes(out);
          const dp = ctx._defers ? ctx._runDefers() : undefined;
          if (!ctx._detached && !ctx._poolDetached) {
            ctx.reset(undefined as any);
            if (poolState.top < maxPool) pool[poolState.top++] = ctx;
          }
          return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => finalOut) : finalOut;
        } catch (e) {
          const dp = ctx._defers ? ctx._runDefers() : undefined;
          if (!ctx._detached && !ctx._poolDetached) {
            ctx.reset(undefined as any);
            if (poolState.top < maxPool) pool[poolState.top++] = ctx;
          }
          const errRes = zeroArgErrorRes(e);
          return dp && typeof (dp as any).then === 'function' ? (dp as Promise<void>).then(() => errRes) : errRes;
        }
      };
      count++;
    }

    return count > 0 ? routes : undefined;
  }

  private buildUwsRoutes(): Array<{
    method: string;
    path: string;
    paramNames: string[];
    rawHandler: Function;
    isPureStaticString: boolean;
    isTrulyZeroArg: boolean;
  }> | undefined {
    if (
      this._useLog ||
      this.groupMiddleware.length > 0 ||
      this.requestHooks.length > 0 ||
      this.responseHooks.length > 0 ||
      this.errorHandler !== undefined ||
      this._trustProxyBox.val ||
      this._hasDerive ||
      this.wsRoutes.size > 0 ||
      this.routes.length === 0
    ) {
      return undefined;
    }

    const uwsRoutes: Array<{
      method: string;
      path: string;
      paramNames: string[];
      rawHandler: Function;
      isPureStaticString: boolean;
      isTrulyZeroArg: boolean;
    }> = [];
    const normStatic = (p: string) => {
      const c = p.replace(/\/+/g, '/');
      return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : (c || '/');
    };

    const skippedMethods = new Set<string>();
    for (const route of this.routes) {
      const rawH = route.handlers[0] as any;
      const eligible =
        (route.method === 'GET' || route.method === 'HEAD' || route.method === 'DELETE' || route.method === 'OPTIONS') &&
        !route.path.includes('*') &&
        !route.path.includes('?') &&
        !route.path.includes('(') &&
        !route.path.includes('{') &&
        route.handlers.length === 1 &&
        !rawH?.__idempotencyCommit &&
        !rawH?.__isDerive &&
        !rawH?.__isCors;
      if (!eligible) skippedMethods.add(route.method);
    }

    for (const route of this.routes) {
      if (route.method !== 'GET' && route.method !== 'HEAD' && route.method !== 'DELETE' && route.method !== 'OPTIONS') continue;
      if (route.path.includes('*') || route.path.includes('?') || route.path.includes('(') || route.path.includes('{')) continue;
      if (route.handlers.length !== 1) continue;

      const rawHandler = route.handlers[0] as any;
      if (rawHandler?.__idempotencyCommit || rawHandler?.__isDerive || rawHandler?.__isCors) continue;

      const normPath = normStatic(route.path);
      if (skippedMethods.has('ALL')) continue;
      if (normPath.includes(':') && skippedMethods.has(route.method)) continue;
      const paramNames: string[] = [];
      if (normPath.includes(':')) {
        const segs = normPath.split('/');
        for (let i = 0; i < segs.length; i++) {
          const seg = segs[i]!;
          if (seg.startsWith(':')) paramNames.push(seg.slice(1));
        }
      }

      uwsRoutes.push({
        method: route.method,
        path: normPath,
        paramNames,
        rawHandler,
        isPureStaticString: isPureStaticStringFn(rawHandler),
        isTrulyZeroArg: isTrulyZeroArg(rawHandler)
      });
    }

    return uwsRoutes.length > 0 ? uwsRoutes : undefined;
  }

  public listen(
    port?: number,
    hostname: string = '0.0.0.0',
    reusePort: boolean = true,
    options: { maxRequestBodySize?: number; trustProxy?: boolean | string[]; engine?: 'auto' | 'http' | 'uws'; tls?: ServeTlsOptions } = {}
  ) {
    if (options.trustProxy !== undefined) {
      this.trustProxy(options.trustProxy);
    }
    if (!this.compiled) this.compile();
    const maxRequestBodySize = options.maxRequestBodySize ?? 10 * 1024 * 1024;

    const finalPort = port ?? BARE_CONFIG.port ?? 3000;
    const isProd = isProdEnv();

    if (!isProd) {
      console.log(`
  \x1b[33m  ____                    _ _____ \x1b[0m
  \x1b[33m | __ )  __ _ _ __ ___     | | ____|\x1b[0m
  \x1b[33m |  _ \\ / _\` | '__/ _ \\ _  | |  _|  \x1b[0m
  \x1b[33m | |_) | (_| | | |  __/| |_| | |___ \x1b[0m
  \x1b[33m |____/ \\__,_|_|  \\___| \\___/|_____|\x1b[0m
                                         
   \x1b[32m🚀 ${this.name} is running in development mode\x1b[0m
   \x1b[90m⚙️  Runtime: ${runtime.name} | Pool Size: ${this.maxPool} | JIT: ${canUseJit() ? 'Enabled' : 'Fallback (Interpreted)'} | Port: ${finalPort}\x1b[0m
   \x1b[36m🛡️  Hash: ${BARE_CONFIG.hash.algorithm} (${BARE_CONFIG.hash.memoryCost / 1024}MB) | Iterations: ${BARE_CONFIG.hash.timeCost}\x1b[0m
      `);
    }

    const wsRoutes = this.wsRoutes;
    const self = this;
    const hasWs = wsRoutes.size > 0;
    const bunRoutes = runtime.name === 'bun' ? this.buildBunRoutes() : undefined;
    const uwsRoutes = runtime.name === 'node' && options.engine !== 'http' ? this.buildUwsRoutes() : undefined;

    const server = runtime.serve({
      port: finalPort,
      hostname,
      reusePort,
      maxRequestBodySize,
      routes: bunRoutes,
      engine: options.engine,
      tls: options.tls,
      uwsRoutes,
      fetch(req: Request, peerIp?: string) {
        return self.fetch(req, peerIp);
      },
      ws: hasWs ? { routes: wsRoutes, adapter: this.wsAdapter } : undefined
    });

    this.server = server;
    for (const hook of this.startHooks) {
      Promise.resolve(hook()).catch((e) => console.error(`[${this.name}] onStart error:`, e));
    }

    const shutdown = async () => {
      const isProdNow = isProdEnv();
      const serverName = this.name;
      const supportsEmoji = process.stdout.isTTY;

      if (isProdNow) {
        console.log(`[${serverName}] INFO: Stopping server...`);
        await this.stop(false);
      } else {
        const stopIcon = supportsEmoji ? "🛑" : "!";
        const checkIcon = supportsEmoji ? "✅" : "v";
        process.stdout.write(`\n\x1b[31m${stopIcon} Stopping ${serverName}...\x1b[0m\n`);
        await this.stop(false);
        process.stdout.write(`\x1b[32m${checkIcon} ${serverName} has been stopped.\x1b[0m\n`);
      }
      process.exit(0);
    };

    this._draining = false;
    this._stopped = false;
    this.shutdownHandler = shutdown;
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    const onIpcMessage = async (msg: any) => {
      if (msg === "DRAIN_REQUEST" || msg?.type === "DRAIN_REQUEST") {
        await this.drain(false);
        process.exit(0);
      }
    };
    this.ipcDrainHandler = onIpcMessage;
    process.on("message", onIpcMessage);
    return server.raw;
  }

  public async listenCluster(
    port?: number,
    workers?: number,
    hostname: string = '0.0.0.0',
    options: { maxRequestBodySize?: number; trustProxy?: boolean | string[]; engine?: 'auto' | 'http' | 'uws'; tls?: ServeTlsOptions } = {}
  ): Promise<{ stop: () => Promise<void> | void; workers: number }> {
    const os = await import('node:os');
    const count = Math.max(1, workers ?? (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length));

    if (runtime.name === 'bun') {
      const bunGlobal = (globalThis as any).Bun;
      if (process.env.BARE_CLUSTER_WORKER === '1' || count === 1) {
        this.listen(port, hostname, true, options);
        return { stop: () => this.stop(false), workers: 1 };
      }
      const children: any[] = [];
      for (let i = 1; i < count; i++) {
        children.push(
          bunGlobal.spawn([process.execPath, ...process.argv.slice(1)], {
            env: { ...process.env, BARE_CLUSTER_WORKER: '1' },
            stdout: 'inherit',
            stderr: 'inherit'
          })
        );
      }
      this.listen(port, hostname, true, options);
      return {
        workers: count,
        stop: async () => {
          for (const c of children) {
            try { c.kill(); } catch {}
          }
          await this.stop(false);
        }
      };
    }

    const clusterMod: any = await import('node:cluster');
    const cluster = clusterMod.default ?? clusterMod;
    if (cluster.isPrimary && count > 1) {
      const spawned: any[] = [];
      for (let i = 0; i < count; i++) {
        spawned.push(cluster.fork());
      }
      return {
        workers: count,
        stop: () => {
          for (const w of spawned) {
            try { w.kill(); } catch {}
          }
        }
      };
    }

    this.listen(port, hostname, true, options);
    return { stop: () => this.stop(false), workers: count };
  }
}

export { Context, typebox, t };
