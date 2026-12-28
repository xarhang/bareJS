import { checkLimits } from './check-limit';
import { LazyRequest } from './lazy-request';
import { okInit } from './ok-init';
import { BareRouter, type RouterCore, type InferSchema, type InferResponseSuccess, type InferResponseError, type PrefixRoutes, type ExtractRouteParams } from './router';
import { RadixNode } from './radix';
import { Context, type Middleware } from './context';
import { Type as typebox, Type as t } from '@sinclair/typebox';
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { bootstrapConfig } from "./loader";
import { BARE_CONFIG, DEFAULT_CONFIG } from "./config";
import { generateOpenAPISpec, renderDocsHTML, type OpenAPIOptions } from "../utils/openapi";
import type { RouteSchemas } from "../security/validators";
import type { RouteSchema } from "../client/index";
import { runtime, type ServerHandle } from "../runtime";
import type { ServeTlsOptions } from "../runtime/types";
import { runWsHook, type WebSocketRouteHandler, type WsMatchResult, type WsUpgradeResult } from "./ws-match";
import { requireAtomicStore } from "../utils/store-lock";
import { responseFilterOf, isAppMiddleware, pipelineNext } from "./pipeline";
import { generatorToResponse, isRawBody, rawBodyResponse, unshareResponse, type RawBody } from "./raw-body";
import { discardReply } from "./discard-reply";
import { keepFetched } from "./fetched";
import { LazyReply, ON_NODE } from "./lazy-request";
import { authorizeWsUpgrade, wrapWsHandlerWithValidation } from "./ws-adapter";
import { startCluster, type ClusterListenOptions } from "./cluster";
import { claimCronRun, claimCronSlot, clusterLink, endCronRun, sharedId, SLOT_TTL_MS, workerCrons } from "./cluster-link";
import { parseCron } from "./cron-time";
import { canUseJit, compileBareApp } from "./jit-compiler";
import { buildBunRoutes, buildUwsRoutes } from "./native-routes";
import { isProdEnv, isDevEnv } from "./env";
import { suggestRoute } from "./route-diagnostics";
import { isRpcId } from "./safe-json";
import { isPolicy } from "../utils/cache-check";

export type { WebSocketRouteHandler, ServeTlsOptions, ClusterListenOptions };

/** Configuration and type contract for `CronOptions`. */
export interface CronOptions {
  /** Execute the cron job immediately upon registration (default: false) */
  runOnStart?: boolean;
  /** Optional error handler when the cron callback throws or rejects */
  onError?: (err: any) => void | Promise<void>;
  /** Optional distributed store (e.g. from `barejs/store`) so multi-worker / Kubernetes pods never run the same cron tick twice. */
  store?: { incr(key: string, ttlMs: number): Promise<{ count: number; resetAt: number }>; readonly atomic?: boolean };
  /** Distributed lock TTL in ms (default: `Math.max(1000, Math.floor(intervalMs * 0.9))`). Not for a cron text, where each time has its own lock. */
  lockTtlMs?: number;
  /** Run the job in every worker of `listenCluster()`, for work on the memory of the worker itself. Default: `false`, one worker runs it. */
  perWorker?: boolean;
  /** Time zone of a cron text, such as `'Asia/Vientiane'`. Default: the clock of the server, which is often UTC. */
  timezone?: string;
}

/** Configuration and type contract for `NotFoundResponse`. */
export interface NotFoundResponse {
  status: number;
  message: string;
  [key: string]: any;
}

/** Configuration and type contract for `UseLogEntry`. */
export interface UseLogEntry {
  level: 'info' | 'warn' | 'error';
  timestamp: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ip?: string;
}

/** Configuration and type contract for `UseLogOptions`. */
export interface UseLogOptions {
  enabled?: boolean;
  format?: 'pretty' | 'json';
  onLog?: (entry: UseLogEntry) => void;
}

/** Configuration and type contract for `MacroDefinition`. */
export interface MacroDefinition<
  OptVal = any,
  Derived extends Record<string, any> = {},
  Out extends Record<string, any> = {}
> {
  /** Runs before the route handler when enabled on a route; return a Response to short-circuit */
  beforeHandle?: (ctx: Context & Derived, value: OptVal) => Response | void | Promise<Response | void>;
  /** Resolves per-route derived properties attached to ctx (they belong to one request) */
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

/** Configuration and type contract for `BareJSOptions`. */
export interface BareJSOptions {
  /** @deprecated Has no effect. Every request has its own `Context`. */
  poolSize?: number;
  /** Base path prefix applied to all registered routes (e.g. '/api' for Next.js, Astro, SvelteKit). */
  prefix?: string;
  /** Optional plugin/sub-app name for automatic deduplication when mounted via `.use()`. */
  name?: string;
  /** Optional deduplication seed paired with `name`. */
  seed?: unknown;
}

const ON_BUN = typeof (globalThis as any).Bun !== 'undefined';
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How often a job with a cron text looks at the clock, which can be set, or stand still while the machine sleeps. */
const CLOCK_CHECK_MS = 60_000;
/** A job with a cron text that could not start for this long waits for its next time. Shorter than `SLOT_TTL_MS`, because clocks of machines differ. */
const TOO_LATE_MS = 1_800_000;
/** A clock that goes back by more than this was wrong before. */
const CLOCK_WAS_WRONG_MS = 3_600_000;
/** The onDrain or the onStop hooks of an app, while they run and after. */
interface HookRun {
  done: Promise<void>;
  /** Other runs that a hook of this one started or waits for. */
  waitsFor: Set<HookRun>;
}

/** The shutdown of one `listen()`. A step is set once it has started, so that every caller can wait for the same one. */
interface Lifecycle {
  drain?: HookRun;
  stop?: HookRun;
  server?: ServerHandle;
  /** Servers of earlier `listen()` calls that still run. They stop with this one. */
  others?: ServerHandle[];
  closed?: Promise<void>;
}

/** The headers of a gRPC call, as names and values in turn. Kept for all calls with the same headers. */
interface GrpcCallView {
  readonly url: string;
  readonly rawHeaders: readonly string[];
  headers?: Headers;
}

const noBody = (): ReadableStream<Uint8Array> => new ReadableStream({ start: (controller) => controller.close() });

const grpcRequest = (call: GrpcCallView): Request => {
  if (call.headers === undefined) {
    call.headers = new Headers();
    for (let i = 0; i < call.rawHeaders.length; i += 2) {
      try {
        call.headers.append(call.rawHeaders[i]!, call.rawHeaders[i + 1]!);
      } catch {} // Allowed in HTTP/2, but not here
    }
  }
  return new Request(call.url, { method: 'POST', headers: call.headers });
};

/** What a guest on the port of the app has to know. */
interface PortHost {
  server: any;
  port: number;
  hostname: string;
  reusePort: boolean;
  tls: ServeTlsOptions | undefined;
  idleTimeout: number | undefined;
}

const serversOf = (life: Lifecycle): ServerHandle[] => (life.server ? [life.server, ...(life.others ?? [])] : []);

/** The hooks that the running code belongs to. */
const currentHooks = new AsyncLocalStorage<HookRun>();

const waitsForRun = (run: HookRun, other: HookRun, seen = new Set<HookRun>()): boolean => {
  if (run === other) return true;
  if (seen.has(run)) return false;
  seen.add(run);
  for (const next of run.waitsFor) if (waitsForRun(next, other, seen)) return true;
  return false;
};

/** Waits for `run`. Returns `false` at once in a hook that `run` itself waits for, which would never end. */
const waitForHooks = async (run: HookRun): Promise<boolean> => {
  const self = currentHooks.getStore();
  if (self) {
    if (waitsForRun(run, self)) return false;
    self.waitsFor.add(run);
  }
  await run.done;
  return true;
};

/** Every drain() and stop() in progress. Shared by all apps, because one signal ends the process for all of them. */
const closing = new Set<Promise<void>>();
const trackClosing = (run: Promise<void>): Promise<void> => {
  closing.add(run);
  const done = () => { closing.delete(run); };
  run.then(done, done);
  return run;
};


/** The reply to an error for the hooks of a mounted app: the same one that the app would give. */
const replyToError = async (
  err: any, ctx: Context, handler: ((err: any, ctx: Context) => any) | undefined, finish: (res: Response, ctx: Context) => Response
): Promise<Response> => {
  // The compiled handler did not get as far as its log line
  (ctx as any)._subError = true;
  let failed = err;
  if (handler) {
    try {
      // The `response` schema of the route is for the reply of its handler
      ctx._rFilter = undefined;
      const out = await handler(err, ctx);
      if (out instanceof Response) return finish(out, ctx);
      const status = ctx._status >= 400 ? ctx._status : err?.status >= 400 && err.status < 600 ? err.status : 500;
      return finish(typeof out === 'string' ? new Response(out, { status }) : Response.json(out ?? null, { status }), ctx);
    } catch (handlerErr) {
      failed = handlerErr;
    }
  }
  if (failed?.status >= 400 && failed.status < 500) {
    return finish(Response.json({ status: failed.status, message: failed.message || 'Bad Request' }, { status: failed.status }), ctx);
  }
  const dev = isDevEnv();
  return finish(Response.json({
    status: 500,
    message: dev ? (failed?.message || 'Internal Server Error') : 'Internal Server Error',
    stack: dev ? failed?.stack : undefined
  }, { status: 500 }), ctx);
};
const WS_GRANT_KEY = '\0wsGrant';

/** Carries a WebSocket route's params into its middleware, and the accepted context state back out. */
interface WsGrant {
  params: Record<string, string>;
  data?: { store: Map<string, any>; user?: any };
}

// A typed variable, because JSR refuses an expression after `extends`
const RouterBase: typeof RouterCore = BareRouter as unknown as typeof RouterCore;

/** BareJS `BareJS` class. */
export class BareJS<
  Derived extends Record<string, any> = {},
  Routes extends RouteSchema = {},
  Macros extends Record<string, MacroDefinition<any, any, any>> = {}
> extends RouterBase {
  declare readonly __routes: Routes;
  private tree = new RadixNode();
  private hotFetch?: (req: Request, peerIp?: string) => any;
  private lazyFetch: ((req: any, peerIp?: any) => any) | null = null;
  private compiled = false;
  private _useLog: boolean = false;
  private _logFormat: 'pretty' | 'json' = 'pretty';
  private _logSink?: (entry: UseLogEntry) => void;
  private _trustProxyBox: { val: boolean | string[] } = { val: false };
  private macros: Record<string, MacroDefinition<any, any, any>> = Object.create(null);

  protected override _onRouteMutate(): void {
    this._wsGates = new WeakMap();
    if (this.compiled) {
      this.compiled = false;
      this.fetch = this._lazyFetch;
    }
    // Routes that the server matches natively do not know about hooks or routes added after listen()
    this._dropRoutes();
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
  private _life: Lifecycle = {};
  private wsAdapter = {
    open(ws: any) { runWsHook(ws, ws.data?.open); },
    message(ws: any, msg: any) { runWsHook(ws, ws.data?.message, msg); },
    close(ws: any, code: any, reason: any) { runWsHook(ws, ws.data?.close, code, reason); },
    drain(ws: any) { runWsHook(ws, ws.data?.drain); }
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
  public drain(closeActiveConnections = false): Promise<void> {
    return trackClosing(this._drain(closeActiveConnections));
  }

  /** Lets every drain()/stop() in progress finish, of all apps in this process, before the process ends. */
  /** @internal */
  async _exit(): Promise<never> {
    while (closing.size > 0) await Promise.allSettled([...closing]);
    process.exit(0);
  }

  private async _drain(closeActiveConnections: boolean): Promise<void> {
    const life = this._life;
    this._abortShutdownSignal();
    if (closeActiveConnections && life.drain) this._closeServer(life, true);
    if (!life.drain) this._runHooks(life, 'drain');
    // Called by one of these hooks: the run that called the hook goes on to stop the server
    if (!(await waitForHooks(life.drain!))) return;
    await this._stop(closeActiveConnections, life);
  }

  /** Runs the hooks of one step, one after the other. */
  private _runHooks(life: Lifecycle, step: 'drain' | 'stop'): void {
    const run: HookRun = { done: Promise.resolve(), waitsFor: new Set() };
    // Both are set before a hook runs, because it can call stop() or drain()
    life[step] = run;
    currentHooks.getStore()?.waitsFor.add(run);
    run.done = currentHooks.run(run, async () => {
      for (const hook of step === 'drain' ? this.drainHooks : this.stopHooks) {
        try {
          await hook();
        } catch (e) {
          console.error(`[${this.name}] ${step === 'drain' ? 'onDrain' : 'onStop'} error:`, e);
        }
      }
      run.waitsFor.clear();
    });
  }

  private _dropRoutes(): void {
    this.server?.dropRoutes?.();
    for (const server of this._life.others ?? []) server.dropRoutes?.();
  }

  private _removeProcessHandlers(): void {
    if (this.shutdownHandler) {
      process.off("SIGINT", this.shutdownHandler);
      process.off("SIGTERM", this.shutdownHandler);
      this.shutdownHandler = undefined;
    }
    if (this.ipcDrainHandler) {
      process.off("message", this.ipcDrainHandler);
      this.ipcDrainHandler = undefined;
    }
  }

  private _abortShutdownSignal(): void {
    if (this._shutdownController && !this._shutdownController.signal.aborted) {
      this._shutdownController.abort();
    }
  }

  private _closeServer(life: Lifecycle, closeActiveConnections: boolean): void {
    if (life === this._life) life.server ??= this.server;
    if (!life.server) return;
    if (!life.closed) {
      if (this.server === life.server) this.server = undefined;
      life.closed = Promise.all(serversOf(life).map((server) => server.stop(closeActiveConnections))).then(() => {});
    } else if (closeActiveConnections) {
      for (const server of serversOf(life)) void server.stop(true);
    }
  }

  private _shutdownController?: AbortController;

  /**
   * AbortSignal that fires as soon as `app.drain()` or `app.stop()` begins (before `onDrain` and socket shutdown).
   * Pass into long-lived SSE / `aiStream` / background loops for clean rolling-update shutdowns.
   */
  public get shutdownSignal(): AbortSignal {
    if (!this._shutdownController) {
      this._shutdownController = new AbortController();
      if (this._life.drain) this._shutdownController.abort();
    }
    return this._shutdownController.signal;
  }

  /**
   * Runs `fn` again and again: every `when` milliseconds, or at the times of a cron text, such as `'0 9 * * 1'` for
   * Mondays at 9:00 in `options.timezone`. A run never overlaps with the one before. `app.stop()` ends the job.
   */
  public cron(
    name: string,
    when: number | string,
    fn: () => void | Promise<void>,
    options: CronOptions = {}
  ): this {
    let next: ((after: number) => number) | undefined;
    if (typeof when === 'string') {
      try {
        next = parseCron(when, options.timezone);
      } catch (err: any) {
        throw new RangeError(`cron("${name}"): ${err.message}`);
      }
    } else if (!Number.isFinite(when) || when <= 0) {
      throw new RangeError(`cron("${name}") intervalMs must be a positive finite number, or a cron text such as "0 9 * * 1"`);
    }
    const intervalMs = next ? 0 : when as number;
    const distStore = options.store;
    if (distStore) requireAtomicStore(distStore, `cron("${name}")`);
    const lockTtlMs = options.lockTtlMs ?? Math.max(1000, Math.floor(intervalMs * 0.9));
    const id = sharedId('cron', name, undefined, next ? [when, options.timezone] : when);
    clusterLink()?.cast('cronAdded', [id]);
    let running = false;
    /** `slot` is the time that a cron text gave, or `null` for the run at the start. */
    const tick = async (slot: number | null = null) => {
      if (running) return;
      running = true;
      let end: (() => void) | undefined;
      try {
        const link = clusterLink();
        // The main process of a cluster only runs the jobs that no worker has
        if (link?.main && workerCrons.has(id)) return;
        if (!distStore && !options.perWorker) {
          // Runs before listenCluster() count too: the main process starts the app's code first
          if (!(link
            ? await link.call<boolean>(next ? 'cronSlot' : 'cronClaim', [id, next ? slot : intervalMs], () => link.cast('cronEnd', [id]))
            : next ? claimCronSlot(id, slot, undefined) : claimCronRun(id, 0, undefined))) return;
          end = () => (link ? link.cast('cronEnd', [id]) : endCronRun(id, undefined));
        }
        if (distStore) {
          const { count } = next
            ? await distStore.incr(`cron:slot:${slot ?? 'start'}:${name}`, SLOT_TTL_MS)
            : await distStore.incr(`cron:lock:${name}`, lockTtlMs);
          if (count > 1) return;
        }
        await fn();
      } catch (err) {
        try {
          await options.onError?.(err);
        } catch (e) {
          console.error(`[${this.name}] cron("${name}") onError failed:`, e);
        }
      } finally {
        end?.();
        running = false;
      }
    };
    const job = { name, timer: undefined as any };
    const start = (timer: any) => {
      if (typeof timer.unref === 'function') timer.unref();
      job.timer = timer;
    };
    // Timers hold at most 2^31-1 ms (24.8 days); a longer delay would fire every millisecond
    const wait = (left: number): void =>
      start(setTimeout(() => {
        if (left > MAX_TIMER_MS) return wait(left - MAX_TIMER_MS);
        wait(intervalMs);
        void tick();
      }, Math.min(left, MAX_TIMER_MS)));
    if (next) this._followClock(next, start, tick);
    else if (intervalMs > MAX_TIMER_MS) wait(intervalMs);
    else start(setInterval(() => void tick(), intervalMs));
    this.crons.push(job);
    if (options.runOnStart) {
      void tick();
    }
    return this;
  }

  /** Calls `tick` at the times that `next` gives. Each is found from the one before, so a timer that is early or late changes nothing. */
  private _followClock(next: (after: number) => number, start: (timer: any) => void, tick: (slot: number) => void): void {
    // The latest time so far, so that several small steps back add up
    let seen = Date.now();
    let slot = next(seen);
    const wait = (): void => start(setTimeout(look, Math.min(Math.max(slot - Date.now(), 1), CLOCK_CHECK_MS)));
    const look = (): void => {
      const now = Date.now();
      if (now < seen - CLOCK_WAS_WRONG_MS) {
        slot = next(now);
        seen = now;
      } else if (now > seen) seen = now;
      let due: number | undefined;
      if (now - slot > TOO_LATE_MS) slot = next(now - TOO_LATE_MS);
      // Of several missed times, only the last one runs
      while (slot <= now) {
        due = slot;
        slot = next(slot);
      }
      wait();
      if (due !== undefined) void tick(due);
    };
    wait();
  }

  public stop(closeActiveConnections = false): Promise<void> {
    return trackClosing(this._stop(closeActiveConnections));
  }

  private async _stop(closeActiveConnections: boolean, life = this._life): Promise<void> {
    this._abortShutdownSignal();
    if (this._life === life) {
      for (const c of this.crons) {
        clearInterval(c.timer);
      }
      this.crons.length = 0;
      this._removeProcessHandlers();
    }
    // A forced stop() does not wait for the hooks of an earlier graceful one before it cuts the connections
    if (closeActiveConnections && life.drain) this._closeServer(life, true);
    if (!life.drain) this._runHooks(life, 'drain');
    await waitForHooks(life.drain!);
    this._closeServer(life, closeActiveConnections);
    // The onStop hooks must not run while requests do, whoever stopped the server
    await life.closed;
    if (!life.stop) this._runHooks(life, 'stop');
    await waitForHooks(life.stop!);
  }
  private static _skipBootstrap = false;

  /** A number was the pool size. It has no effect, because every request has its own `Context`. */
  constructor(options?: number | BareJSOptions) {
    const opts: BareJSOptions = typeof options === 'object' && options !== null ? options : {};
    const normalizedPrefix = opts.prefix
      ? ('/' + opts.prefix).replace(/\/+/g, '/').replace(/\/$/, '')
      : '';
    super(normalizedPrefix);
    this.pluginName = opts.name;
    this.pluginSeed = opts.seed;
    if (!BareJS._skipBootstrap && BARE_CONFIG === DEFAULT_CONFIG) {
      bootstrapConfig();
    }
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

  /** Set by `listen()` outside production so 404 hints work even when NODE_ENV is unset. */
  private _devHints = false;
  private notFoundHandler: (ctx: Context) => any = (ctx?: any) => {
    const base: NotFoundResponse = { status: 404, message: "Route not found" };
    if ((isDevEnv() || this._devHints) && ctx?.req?.url) {
      try {
        const hint = this.suggestRoute(ctx.req.method, new URL(ctx.req.url).pathname);
        if (hint) base.hint = hint;
      } catch { /* hint is best-effort */ }
    }
    return base;
  };

  /** Returns every registered route as `{ method, path }`. The method of a WebSocket route is `WS`. */
  public override listRoutes(): { method: string; path: string }[] {
    return [...super.listRoutes(), ...Array.from(this.wsRoutes.keys(), (path) => ({ method: 'WS', path }))];
  }

  /**
   * Dev helper: explains a miss. Returns a "did you mean" hint when the path exists under
   * another HTTP method, or when a static route path is within a small edit distance.
   */
  public suggestRoute(method: string, path: string): string | undefined {
    return suggestRoute(super.listRoutes(), method, path);
  }

  public setNotFound(
    handler: (ctx: Context) => NotFoundResponse | Response | string | Record<string, any> | Promise<NotFoundResponse | Response | string | Record<string, any>>
  ): this {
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
    if (arguments.length > 2 || typeof handler !== 'object' || handler === null) {
      // Middleware here would be skipped, which leaves the socket open to everyone
      throw new TypeError(`ws("${path}") takes one object with the handlers. Put middleware in app.use() or group() ahead of it.`);
    }
    const normalized = (this.prefix + '/' + path).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    this.wsRoutes.set(normalized, {
      ...wrapWsHandlerWithValidation(handler as WebSocketRouteHandler),
      __middleware: [...this.groupMiddleware]
    });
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
        cachedSpec = JSON.stringify(generateOpenAPISpec(this.routes, { title: this.name, ...opts, excludePaths: [fullBase, fullJson, ...(opts.excludePaths ?? [])] }));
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
    checkLimits('rpc()', { maxBatchSize });

    const execCall = async (reqObj: any, ctx: Context) => {
      const id = reqObj?.id;
      if (!reqObj || reqObj.jsonrpc !== '2.0' || typeof reqObj.method !== 'string' || !isRpcId(id)) {
        return { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: isRpcId(id) ? id ?? null : null };
      }
      // A call without an id is a notification: it is never answered, not even when it fails
      const notification = id === undefined;
      const fn = Object.hasOwn(procedures, reqObj.method) ? procedures[reqObj.method] : undefined;
      if (!fn) {
        return notification ? null : { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' }, id };
      }
      try {
        const result = await fn(reqObj.params, ctx);
        if (notification) return null;
        // A reply needs `result`, and JSON leaves `undefined` out
        return { jsonrpc: '2.0', result: result === undefined ? null : result, id };
      } catch (err: any) {
        if (notification) return null;
        const msg = isDevEnv() || err?.expose || (err?.status >= 400 && err?.status < 500)
          ? (err?.message || 'Internal error')
          : 'Internal error';
        return {
          jsonrpc: '2.0',
          error: { code: -32603, message: msg },
          id
        };
      }
    };

    this.post(path, async (ctx: Context) => {
      const payload = await ctx.jsonBody(undefined, false); // malformed JSON has a reply of its own in JSON-RPC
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
    const isPrefixed = typeof prefixOrMw === 'string';
    const prevRouteLen = this.routes.length;
    const out = super.use(prefixOrMw, ...rest);

    const mergePluginFrom = (candidate: any) => {
      if (candidate && typeof candidate === 'object') {
        if (candidate._hasDerive) {
          this._hasDerive = true;
        }
        if (candidate.macros && typeof candidate.macros === 'object') {
          for (const [k, def] of Object.entries(candidate.macros)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            if (def && typeof def === 'object') this.macros[k] = def as any;
          }
        }
        if (Array.isArray(candidate.groupMiddleware)) {
          for (let j = 0; j < candidate.groupMiddleware.length; j++) {
            const mw = candidate.groupMiddleware[j];
            if (mw && (mw as any).__isDerive) {
              this._hasDerive = true;
              if (!isPrefixed && !this.groupMiddleware.includes(mw)) {
                this.groupMiddleware.push(mw);
              }
            }
          }
        }
      }
    };
    if (!isPrefixed) mergePluginFrom(prefixOrMw);
    for (let i = 0; i < rest.length; i++) mergePluginFrom(rest[i]);

    if (this.routes.length > prevRouteLen) {
      for (let i = prevRouteLen; i < this.routes.length; i++) {
        const hs = this.routes[i].handlers;
        if (hs.length > 1) {
          const seenDerive = new Set<any>();
          let hasDup = false;
          for (let j = 0; j < hs.length; j++) {
            const h = hs[j];
            if (h && (h as any).__isDerive) {
              if (seenDerive.has(h)) { hasDup = true; break; }
              seenDerive.add(h);
            }
          }
          if (hasDup) {
            const deduped: any[] = [];
            const kept = new Set<any>();
            for (let j = 0; j < hs.length; j++) {
              const h = hs[j];
              if (h && (h as any).__isDerive) {
                if (kept.has(h)) continue;
                kept.add(h);
              }
              deduped.push(h);
            }
            this.routes[i].handlers = deduped;
          }
        }
      }
    }
    return out;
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
    BareJS._skipBootstrap = true;
    let sub: BareJS<any, any, any>;
    try {
      sub = new BareJS({ prefix });
    } finally {
      BareJS._skipBootstrap = false;
    }
    sub.groupMiddleware = middleware;
    sub.macros = { ...this.macros };
    return sub;
  }

  protected override _onMergeRouter(prefix: string, router: BareRouter<any>, middleware: any[]): void {
    const childWs: Map<string, WebSocketRouteHandler> | undefined = (router as any).wsRoutes;
    if (!childWs || childWs.size === 0) return;
    for (const [wsPath, handler] of childWs) {
      const full = (prefix ? `${prefix}/${wsPath}` : wsPath).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
      this.wsRoutes.set(full, { ...handler, __middleware: [...middleware, ...(handler.__middleware ?? [])] });
    }
  }

  private _wsGates = new WeakMap<WebSocketRouteHandler, BareJS<any, any, any>[]>();
  private _wsGrants = new WeakMap<Request, WsGrant>();

  /**
   * App whose only route runs a WebSocket route's middleware, so an upgrade is checked by the same
   * engine as an HTTP request (error handler, `ctx` helpers and response formatting included).
   */
  private _wsGate(handler: WebSocketRouteHandler, runRequestHooks: boolean): BareJS<any, any, any> {
    let gates = this._wsGates.get(handler);
    if (!gates) this._wsGates.set(handler, (gates = []));
    let gate = gates[Number(runRequestHooks)];
    if (!gate) {
      BareJS._skipBootstrap = true;
      try {
        gate = new BareJS();
      } finally {
        BareJS._skipBootstrap = false;
      }
      gate.errorHandler = this.errorHandler;
      gate._trustProxyBox = this._trustProxyBox;
      if (runRequestHooks) gate.requestHooks = this.requestHooks;
      const grants = this._wsGrants;
      gate.use((ctx: Context, next: () => any) => {
        const grant = grants.get(ctx.req)!;
        ctx.params = grant.params;
        ctx.set(WS_GRANT_KEY, grant);
        return next();
      }, ...(handler.__middleware ?? []));
      const accept = (ctx: Context) => {
        const grant: WsGrant = ctx.get(WS_GRANT_KEY);
        const store = new Map(ctx.store);
        store.delete(WS_GRANT_KEY);
        grant.data = { store, ...(ctx.user ? { user: ctx.user } : {}) };
        return new Response(null, { status: 204 });
      };
      gate.get('/', accept);
      gate.get('/*', accept);
      gates[Number(runRequestHooks)] = gate;
    }
    return gate;
  }

  /** @internal Runs `onRequest` hooks, middleware, origin and schema checks for a WebSocket upgrade. */
  public _authorizeWs(
    matched: WsMatchResult,
    req: Request,
    peerIp?: any,
    runRequestHooks = true
  ): WsUpgradeResult | Promise<WsUpgradeResult> {
    const { handler } = matched;
    const run = (handler.__middleware?.length ?? 0) > 0 || (runRequestHooks && this.requestHooks.length > 0);
    if (!run) return authorizeWsUpgrade(matched, req);
    return authorizeWsUpgrade(matched, req, async () => {
      const grant: WsGrant = { params: matched.params ?? {} };
      this._wsGrants.set(req, grant);
      const response = await this._wsGate(handler, runRequestHooks).fetch(req, peerIp);
      return grant.data && response.status < 400 ? { ok: true, data: grant.data } : { ok: false, response };
    });
  }

  private _grpcGrants = new WeakMap<Request | LazyRequest, WsGrant>();
  private _companions: Array<(opts: { hostname: string; reusePort: boolean }) => { stop(closeActiveConnections?: boolean): Promise<void> | void; ready?: Promise<void> }> = [];

  /** @internal Builds an isolated sub-app that runs snapshotted middleware for companion gRPC calls. */
  public _createGrpcGate(middlewares: any[]): BareJS<any, any, any> {
    BareJS._skipBootstrap = true;
    let gate: BareJS<any, any, any>;
    try {
      gate = new BareJS();
    } finally {
      BareJS._skipBootstrap = false;
    }
    gate.errorHandler = this.errorHandler;
    gate._trustProxyBox = this._trustProxyBox;
    gate.requestHooks = this.requestHooks;
    const grants = this._grpcGrants;
    const grpcGateKey = Symbol.for('barejs.grpcGate');
    gate.use((ctx: Context, next: () => any) => {
      const grant = grants.get(ctx._src)!;
      ctx.params = grant.params;
      ctx.set(WS_GRANT_KEY, grant);
      ctx.set(grpcGateKey as any, true);
      return next();
    }, ...middlewares);
    const accept = (ctx: Context) => {
      const grant: WsGrant = ctx.get(WS_GRANT_KEY);
      const store = new Map(ctx.store);
      store.delete(WS_GRANT_KEY);
      store.delete(grpcGateKey as any);
      grant.data = { store, ...(ctx.user !== undefined ? { user: ctx.user } : {}) };
      return new Response(null, { status: 204 });
    };
    gate.post('/', accept);
    gate.post('/*', accept);
    return gate;
  }

  /** @internal Executes a companion gRPC middleware gate for a single RPC call. */
  public async _authorizeGrpc(
    gate: BareJS<any, any, any>,
    call: GrpcCallView,
    peerIp?: string
  ): Promise<{ ok: true; data: { store: Map<any, any>; user?: any } } | { ok: false; response: Response }> {
    const grant: WsGrant = { params: {} };
    if (!gate.compiled) gate.compile();
    const lazyFetch = gate.fetch === gate.lazyFetch ? gate.lazyFetch : null;
    const req = lazyFetch
      ? new LazyRequest(call.url, 'POST', call as any, true, false, 0, () => grpcRequest(call), noBody)
      : grpcRequest(call);
    this._grpcGrants.set(req, grant);
    const response = await (lazyFetch ?? gate.fetch)(req as Request, peerIp);
    return grant.data && response.status < 400 ? { ok: true, data: grant.data } : { ok: false, response };
  }

  /** @internal Registers a companion server (such as `barejs/grpc`) started by `listen()` and stopped by `stop()`. */
  public _registerCompanion(
    start: (opts: { hostname: string; reusePort: boolean }) => {
      stop(closeActiveConnections?: boolean): Promise<void> | void;
      ready?: Promise<void>;
    }
  ): void {
    this._companions.push(start);
  }

  private _portGuest: ((host: PortHost) => { stop(closeActiveConnections?: boolean): Promise<void> | void }) | undefined;

  /** @internal Registers what answers its own connections on the port of `listen()` (gRPC with `samePort`). */
  public _shareWithCompanion(start: NonNullable<typeof this._portGuest>): void {
    if (this._portGuest) throw new Error('[BareJS] Only one grpc() plugin can use `samePort`. Give it all services.');
    this._portGuest = start;
  }

  protected override _isRouteOption(key: string): boolean {
    return super._isRouteOption(key) || Object.hasOwn(this.macros, key);
  }

  protected override _add(method: string, path: string, handlers: any[]): this {
    const macroKeys = Object.keys(this.macros);
    if (macroKeys.length === 0) {
      return super._add(method, path, handlers);
    }

    this._checkHandlers(`${method} ${path}`, handlers);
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
                BareJS._registerDisposable(ctx, resolved);
                const keys = Object.keys(resolved);
                for (let kIdx = 0; kIdx < keys.length; kIdx++) {
                  const k = keys[kIdx]!;
                  const val = (resolved as any)[k];
                  if (k === 'user') {
                    ctx.set('user', val);
                  } else if (!BareJS.DERIVE_RESERVED.has(k)) {
                    ctx[k] = val;
                  }
                  BareJS._registerDisposable(ctx, val, k);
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

  /** Registers a value that a `derive()` or macro returned. Not the server of Bun that `{ ...ctx }` copies: disposing it stops the app. */
  private static _registerDisposable(ctx: any, val: any, key?: string): void {
    if (val === ctx || key === '_peerSource') return;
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
    'query', 'queryAll', 'cookies', 'requestId', 'ip', 'signal',
    'status', 'json', 'html', 'text', 'redirect', 'sse', 'upload', 'uploadStream', 'reset',
    'set', 'get', 'setHeader', 'setCookie', 'getSignedCookie', 'deleteCookie',
    'jsonBody', 'jsonBodySyncOrAsync', 'send', 'getQuery', 'defer', 'problem', 'detach', 'onAbort',
    '_defers', '_runDefers', '_status', '_headers', '_query', '_cookies', '_setCookies',
    '_requestId', '_store', '_peerIp', '_peerIpVal', '_peerSource', '_trustProxy', '_detached', '_poolDetached',
    '_derivedKeys', '_idempotencyKey', '_idemInFlight',
    '_rFilter', '_keepRawJson', '_rawJson', '_rawBody', '_jsonKeepingRaw', '_needsRawJson', '_trustedLength', '_aborted', '_abortController', '_abortCleanup', '_cleanupAbort', '_triggerAbort', '_isStaticFallback'
  ]);
  public derive<T extends Record<string, any>>(fn: (ctx: Context & Derived) => Promise<T> | T): BareJS<Derived & T, Routes, Macros> {
    this._hasDerive = true;
    const deriveMw = async (ctx: any, next: any) => {
      const derived = await fn(ctx);
      if (derived && typeof derived === 'object') {
        BareJS._registerDisposable(ctx, derived);
        const keys = Object.keys(derived);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          const val = (derived as any)[k];
          if (k === 'user') {
            ctx.set('user', val);
          } else if (!BareJS.DERIVE_RESERVED.has(k)) {
            ctx[k] = val;
          }
          BareJS._registerDisposable(ctx, val, k);
        }
      }
      return next();
    };
    (deriveMw as any).__isDerive = true;
    this.use(deriveMw);
    return this as any;
  }

  // inherited use() from BareRouter handles router merging now

  private async staticMiss(ctx: Context): Promise<any> {
    const out: any = await this.notFoundHandler(ctx);
    if (out instanceof Response) return out;
    const status = out?.status;
    ctx.status(Number.isInteger(status) && status >= 200 && status <= 599 ? status : 404);
    return typeof out === 'string' ? ctx.text(out) : out;
  }

  /**
   * `app`: middleware of the app is in the pipeline, and it may call built-in middleware that works around the handler.
   * `track` starts the watching for a `cache()` that was called that way.
   */
  private compileHandler(pipeline: any[], isLog: boolean, app?: { track?: (ctx: Context) => any }): Function {
    if (pipeline.length === 0) {
      return () => undefined;
    }

    if (app === undefined && pipeline.slice(0, -1).some(isAppMiddleware)) {
      const state: { track?: (ctx: Context) => any } = { track: pipeline.find((fn) => fn?.__trackReads)?.__trackReads };
      const compiled = this.compileHandler(pipeline, isLog, state);
      return (ctx: Context, doLog?: any) => {
        if (state.track) state.track(ctx);
        ctx._inPipeline = true;
        return compiled(ctx, doLog);
      };
    }

    if (pipeline[pipeline.length - 1].__isStatic) {
      // `staticFile()` as the route's handler has no later handler to fall through to when the file is missing
      return this.compileHandler([...pipeline, (ctx: Context) => this.staticMiss(ctx)], isLog, app);
    }

    const applyCtxHeadersToRes = (res: Response, ctx: Context): Response => {
      if (!ctx._headers && !ctx._setCookies) return res;
      if (LazyReply.adopt(res, ctx._headers, ctx._setCookies)) return res;
      res = unshareResponse(res, ON_BUN ? ctx.req : undefined);
      const applyTo = (headers: Headers, strict: boolean) => {
        if (ctx._headers) {
          for (const k in ctx._headers) {
            const val = ctx._headers[k];
            if (val === undefined) continue;
            if (!headers.has(k)) {
              if (strict) headers.set(k, val);
              else { try { headers.set(k, val); } catch { /* ignore invalid header */ } }
            } else if (k.toLowerCase() === 'vary') {
              const existing = headers.get('vary') || '';
              const parts = existing.toLowerCase().split(',').map((v) => v.trim());
              const toAdd = val.split(',').map((v) => v.trim()).filter((v) => v && !parts.includes(v.toLowerCase()));
              if (toAdd.length > 0) {
                const nextVary = existing ? `${existing}, ${toAdd.join(', ')}` : toAdd.join(', ');
                if (strict) headers.set('vary', nextVary);
                else { try { headers.set('vary', nextVary); } catch { /* ignore */ } }
              }
            }
          }
        }
        if (ctx._setCookies) {
          for (let i = 0; i < ctx._setCookies.length; i++) {
            if (strict) headers.append('Set-Cookie', ctx._setCookies[i]!);
            else { try { headers.append('Set-Cookie', ctx._setCookies[i]!); } catch { /* ignore */ } }
          }
        }
      };
      try {
        applyTo(res.headers, true);
        ctx._setCookies = undefined;
        return res;
      } catch (err) {
        if (err instanceof TypeError) {
          const headers = new Headers(res.headers);
          applyTo(headers, false);
          ctx._setCookies = undefined;
          const isNullBody = res.status === 204 || res.status === 205 || res.status === 304;
          return keepFetched(res, new Response(isNullBody ? null : res.body, {
            status: res.status,
            statusText: res.statusText,
            headers
          }));
        }
        ctx._setCookies = undefined;
        return res;
      }
    };

    type Run = (ctx: Context, doLog?: any) => any;

    const aroundPost = (applyPost: (ctx: Context, res: any) => any, inner: Run): Run => (ctx, doLog) => {
      const res = inner(ctx, doLog);
      if (res && typeof res.then === 'function') {
        return res.then((r: any) => applyPost(ctx, r));
      }
      return applyPost(ctx, res);
    };

    const aroundCompress = (applyCompress: (ctx: Context, res: any) => any, inner: Run): Run => {
      const run = aroundPost(applyCompress, inner);
      return (ctx, doLog) => {
        ctx._keepRawJson = true;
        return run(ctx, doLog);
      };
    };

    const aroundWrap = (applyWrap: Function, inner: Run, extra?: any): Run => (ctx, doLog) => {
      let innerRan = false;
      const finish = (out: any) => {
        if ((!innerRan || (ctx as any)._subError) && out instanceof Response) {
          (ctx as any)._subError = undefined;
          out = applyCtxHeadersToRes(out, ctx);
          if (isLog && doLog && !ctx._detached) doLog(out.status);
        }
        return out;
      };
      const out = applyWrap(ctx, () => {
        innerRan = true;
        return inner(ctx, doLog);
      }, extra);
      return out && typeof out.then === 'function' ? out.then(finish) : finish(out);
    };

    const aroundBreaker = (runWithBreaker: (exec: () => any) => Promise<any>, inner: Run): Run => async (ctx, doLog) => {
      let innerRan = false;
      let out = await runWithBreaker(() => {
        innerRan = true;
        return inner(ctx, doLog);
      });
      if (!innerRan && out instanceof Response) {
        out = applyCtxHeadersToRes(out, ctx);
        if (isLog && doLog && !ctx._detached) doLog(out.status);
      }
      return out;
    };

    const aroundTimeout = (mws: any[], inner: Run): Run => {
      let chosen = mws[0]!.__timeout;
      for (let i = 1; i < mws.length; i++) {
        if (mws[i]!.__timeout.ms < chosen.ms) chosen = mws[i]!.__timeout;
      }
      const { ms, status, message } = chosen;
      return async (ctx, doLog) => {
        const res = inner(ctx, doLog);
        if (!res || !res.then) return res;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<Response>((resolve) => {
            timer = setTimeout(() => {
              // `idempotency()` keeps its lock until the handler ends, so a retry cannot run next to it
              ctx._detached = true;
              // The handler is still running: tell it to stop, and keep its defer() cleanups until it does
              ctx._triggerAbort();
              const held = ctx._defers;
              ctx._defers = undefined;
              const settled = (reply: unknown) => {
                discardReply(reply);
                ctx._defers = [...(held ?? []), ...(ctx._defers ?? [])];
                return ctx._runDefers();
              };
              res.then(settled, settled);
              if (isLog && doLog) doLog(status);
              resolve(applyCtxHeadersToRes(Response.json({ status: 'error', code: 'REQUEST_TIMEOUT', message }, { status }), ctx));
            }, ms);
          });
          return await Promise.race([res, timeoutPromise]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
    };

    /** Puts the built-in middleware that middleware of the app has called around the rest, in the order used below. */
    const runAround = (ctx: Context, doLog: any, rest: Run): any => {
      let mws = ctx._around!;
      ctx._around = undefined;
      // The second run that `cache()` makes in development
      if ((ctx as any)._shadow) mws = mws.filter((fn) => !isPolicy(fn));
      let run = rest;
      const timeouts = mws.filter((fn) => fn.__timeout);
      if (timeouts.length > 0) run = aroundTimeout(timeouts, run);
      for (const fn of mws.filter((fn) => fn.__circuitBreaker).reverse()) run = aroundBreaker(fn.__circuitBreaker, run);
      for (const fn of mws.filter((fn) => fn.__wrapHandler).reverse()) {
        // From the next request on, also what runs before it is watched
        if (fn.__trackReads) app!.track = fn.__trackReads;
        run = aroundWrap(fn.__wrapHandler, run);
      }
      for (const fn of mws.filter((fn) => fn.__postResponse).reverse()) run = aroundPost(fn.__postResponse, run);
      const compress = mws.find((fn) => fn.__compress);
      if (compress) run = aroundCompress(compress.__compress, run);
      return run(ctx, doLog);
    };

    /** The middleware ahead of a `cache()` or `circuitBreaker()`, and then that one. */
    const runBefore = (pre: any[], inner: Run): Run => {
      const run = async (ctx: Context, doLog: any, from: number): Promise<any> => {
        for (let i = from; i < pre.length; i++) {
          let preRes = pre[i](ctx, pipelineNext);
          if (preRes && typeof preRes.then === 'function') preRes = await preRes;
          if (preRes instanceof Response) {
            preRes = applyCtxHeadersToRes(preRes, ctx);
            if (isLog && doLog && !ctx._detached) doLog(preRes.status);
            return preRes;
          }
          if (ctx._around !== undefined) return runAround(ctx, doLog, (c, log) => run(c, log, i + 1));
        }
        return inner(ctx, doLog);
      };
      return (ctx, doLog) => run(ctx, doLog, 0);
    };

    /** Of the middleware ahead of `at`, `[what runs there, what has to run right around the handler]`. */
    const splitBefore = (at: number, isInner: (fn: any) => any): [any[], any[]] => {
      const ahead = pipeline.slice(0, at);
      return [ahead.filter((fn) => !isInner(fn)), ahead.filter(isInner)];
    };

    const compMw = pipeline.find((fn) => fn?.__compress);
    if (compMw) {
      const innerPipeline = pipeline.filter((fn) => !fn?.__compress);
      return aroundCompress(compMw.__compress, this.compileHandler(innerPipeline, isLog, app) as Run);
    }

    const postIdx = pipeline.findIndex((fn) => fn?.__postResponse);
    if (postIdx !== -1) {
      const innerPipeline = pipeline.filter((_, i) => i !== postIdx);
      return aroundPost(pipeline[postIdx]!.__postResponse, this.compileHandler(innerPipeline, isLog, app) as Run);
    }

    const wrapIdx = pipeline.findIndex((fn) => fn?.__wrapHandler);
    if (wrapIdx !== -1) {
      const wrapMw = pipeline[wrapIdx]!;
      // For the hooks of a mounted app, which also see the reply to an error
      const onFail = wrapMw.__needsErrors
        ? (err: any, ctx: Context, own?: (err: any, ctx: Context) => any) => replyToError(err, ctx, own ?? this.errorHandler, applyCtxHeadersToRes)
        : undefined;
      const trackReads = pipeline.find((fn) => fn?.__trackReads)?.__trackReads;
      const [prePipeline, inner] = splitBefore(wrapIdx, (fn) =>
        fn?.__timeout || fn?.__idempotencyCommit || fn?.__responseFilter || fn?.__circuitBreaker);
      const postPipeline = [...inner, ...pipeline.slice(wrapIdx + 1)];
      const postCompiled = this.compileHandler(postPipeline, isLog, app) as Run;
      let shadowCompiled: Function | undefined;
      // Runs the handler again for the development check of `cache()`
      const extra = wrapMw.__trackReads
        ? (shadow: Context) => (shadowCompiled ??= this.compileHandler(postPipeline.filter((fn) => !isPolicy(fn)), false))(shadow)
        : onFail;
      const wrapped = aroundWrap(wrapMw.__wrapHandler, postCompiled, extra);
      if (prePipeline.length === 0) return wrapped;
      if (trackReads) prePipeline.unshift((ctx: Context) => { trackReads(ctx); });
      return runBefore(prePipeline, wrapped);
    }

    const cbIdx = pipeline.findIndex((fn) => fn?.__circuitBreaker);
    if (cbIdx !== -1) {
      const [prePipeline, inner] = splitBefore(cbIdx, (fn) => fn?.__timeout || fn?.__idempotencyCommit || fn?.__responseFilter);
      const postPipeline = [...inner, ...pipeline.slice(cbIdx + 1)];
      const guarded = aroundBreaker(pipeline[cbIdx]!.__circuitBreaker, this.compileHandler(postPipeline, isLog, app) as Run);
      return prePipeline.length === 0 ? guarded : runBefore(prePipeline, guarded);
    }

    const timeoutMws = pipeline.filter((fn) => fn?.__timeout);
    if (timeoutMws.length > 0) {
      return aroundTimeout(timeoutMws, this.compileHandler(pipeline.filter((fn) => !fn?.__timeout), isLog, app) as Run);
    }

    const len = pipeline.length;
    // With middleware of the app, the filters of all schemas that ran are on `ctx`
    const rFilter = app ? undefined : responseFilterOf(pipeline);
    const idemMws = pipeline.filter((fn) => fn?.__idempotencyCommit);
    const idemMw = idemMws[0];
    // Middleware of the app can hold the key with an `idempotency()` of its own, and so can each of two on a route
    const idemCommit = app || idemMws.length > 1
      ? (ctx: Context, res: any, status: number) => (ctx._idemCommit === undefined ? undefined : ctx._idemCommit(ctx, res, status))
      : idemMw?.__idempotencyCommit;
    const idemRelease = idemMw && ((ctx: Context) => ctx._idemRelease?.(ctx));

    // Static ResponseInit for 200 OK (Zero Allocation)
    const json200 = { status: 200, headers: { "content-type": "application/json" } };
    const text200 = okInit('text/plain; charset=utf-8');

    const logStatusCode = isLog ? 'if (!ctx._detached) doLog(finalStatus);' : '';

    const buildResFinalize = `
      let _outRes = _r;
      if (ctx._headers || ctx._setCookies) _outRes = applyShortCircuit(_outRes, ctx);
      ${isLog ? 'if (!ctx._detached) doLog(_outRes.status);' : ''}
      return _outRes;
    `;

    const rawToResponse = (body: RawBody, ctx: Context): Response => {
      if (body instanceof ReadableStream) ctx.detach();
      return rawBodyResponse(body, ctx._status || 200, ctx._headers);
    };

    const buildNonResFinalize = `
      ${logStatusCode}
      let outRes;
      ${ON_NODE ? `if (ctx._lazy !== undefined && !(res !== null && typeof res === 'object' && typeof res.next === 'function')) {
        const reply = ctx._replyTo(res, finalStatus);
        if (reply !== undefined) return reply;
      }` : ''}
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
        ctx.detach();
        outRes = genToRes(res, finalStatus, ctx._headers);
      } else if (ctx._keepRawJson && ctx._needsRawJson(res ?? null)) {
        outRes = ctx._jsonKeepingRaw(res ?? null, finalStatus);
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
      const _r = res instanceof Response ? res : isRaw(res) ? rawToRes(res, ctx) : null;
      if (_r) {
        ${idemCommit ? 'const ic = idemCommit(ctx, _r, _r.status); if (ic && ic.then) return ic.then(() => { ' + buildResFinalize + ' });' : ''}
        ${buildResFinalize}
      }
      
      const finalStatus = ctx._status || 200;
      ${idemCommit ? 'const ic = idemCommit(ctx, res, finalStatus); if (ic && ic.then) return ic.then((copy) => { if (copy !== undefined) res = copy; ' + buildNonResFinalize + ' });' : ''}
      ${buildNonResFinalize}
    `;
    const finalizeCode = rFilter || app
      ? `
      if (${app ? 'ctx._rFilter !== undefined && ' : ''}!isRaw(res)) res = ${app ? 'ctx._rFilter' : 'rFilter'}(res, ctx._status || 200);
      if (res && typeof res.then === 'function') {
        return res.then((v) => { res = v; ${finalizeBody} });
      }
      ${finalizeBody}
    `
      : finalizeBody;

    const argSig = isLog ? 'ctx, doLog' : 'ctx';
    const noop = pipelineNext;

    const extraNames = [
      'applyShortCircuit',
      'noop',
      'genToRes',
      'isRaw',
      'rawToRes',
      ...(app ? ['runAround'] : []),
      ...(rFilter ? ['rFilter'] : []),
      ...(idemCommit ? ['idemCommit'] : []),
      ...(idemRelease ? ['idemRelease'] : [])
    ];
    const extraVals = [
      applyCtxHeadersToRes,
      noop,
      generatorToResponse,
      isRawBody,
      rawToResponse,
      ...(app ? [runAround] : []),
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
      const run = async (ctx: Context, doLog: any, from: number): Promise<any> => {
        for (let i = from; i < len - 1; i++) {
          let r = await pipeline[i]!(ctx, noop);
          if (r instanceof Response) {
            r = applyCtxHeadersToRes(r, ctx);
            if (isLog && doLog && !ctx._detached) doLog(r.status);
            return r;
          }
          if (ctx._around !== undefined) return runAround(ctx, doLog, (c, log) => run(c, log, i + 1));
        }
        ctx._inPipeline = false;
        if (rFilter || ctx._schemaFilter) ctx._rFilter = rFilter ?? ctx._schemaFilter;
        let res = await pipeline[len - 1]!(ctx, noop);
        if (isRawBody(res)) res = rawToResponse(res, ctx);
        if (ctx._rFilter && !(res instanceof Response)) res = await ctx._rFilter(res, ctx._status || 200);
        if (res instanceof Response) {
          res = applyCtxHeadersToRes(res, ctx);
          if (idemCommit) await idemCommit(ctx, res, res.status);
          if (isLog && doLog && !ctx._detached) doLog(res.status);
          return res;
        }
        const finalStatus = ctx._status || 200;
        if (idemCommit) res = (await idemCommit(ctx, res, finalStatus)) ?? res;
        const savedFilter = ctx._rFilter;
        ctx._rFilter = undefined;
        let outRes: Response;
        try {
          if (finalStatus === 204 || finalStatus === 205 || finalStatus === 304) {
            outRes = applyCtxHeadersToRes(new Response(null, { status: finalStatus }), ctx);
          } else if (typeof res === 'string') {
            if (finalStatus === 200 && !ctx._headers) {
              outRes = new Response(res, text200);
            } else {
              outRes = new Response(res, {
                status: finalStatus,
                headers: ctx._headers || text200.headers
              });
            }
            if (ctx._setCookies) {
              for (let i = 0; i < ctx._setCookies.length; i++) {
                try { outRes.headers.append('Set-Cookie', ctx._setCookies[i]!); } catch {}
              }
              ctx._setCookies = undefined;
            }
          } else if (res !== null && typeof res === 'object' && typeof (res as any).next === 'function') {
            ctx.detach();
            outRes = generatorToResponse(res, finalStatus, ctx._headers);
            if (ctx._setCookies) {
              for (let i = 0; i < ctx._setCookies.length; i++) {
                try { outRes.headers.append('Set-Cookie', ctx._setCookies[i]!); } catch {}
              }
              ctx._setCookies = undefined;
            }
          } else {
            outRes = ctx.status(finalStatus).json(res === undefined ? null : res);
          }
        } finally {
          ctx._rFilter = savedFilter;
        }
        if (isLog && doLog && !ctx._detached) doLog(finalStatus);
        return outRes;
      };
      return wrapIdem((ctx: Context, doLog?: any) => run(ctx, doLog, 0));
    }

    const setRFilter = app
      ? 'ctx._inPipeline = false;\nif (ctx._schemaFilter !== undefined) ctx._rFilter = ctx._schemaFilter;\n'
      : rFilter ? 'ctx._rFilter = rFilter;\n' : '';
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
                let res = _peek(p);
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
          ${setRFilter}let res = fn0(ctx, noop);
          if (res && res.then) return res.then(v => { let res = v; ${finalizeCode} });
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
    // Built-in middleware that this one has called goes around the rest
    const checkAround = (i: number | string) => (app && (typeof i === 'string' || isAppMiddleware(pipeline[i]))
      ? `if (ctx._around !== undefined) return runAround(ctx, ${isLog ? 'doLog' : 'undefined'}, (c${isLog ? ', log' : ''}) => continueAsync(${i}, undefined, c${isLog ? ', log' : ''}));\n`
      : '');

    if (!isAsync || app) {
      continueAsyncDef = `
        const fns = [${fnNames.join(', ')}];
        const continueAsync = async (${isLog ? 'idx, pending, ctx, doLog' : 'idx, pending, ctx'}) => {
          let r = await pending;
          if (r instanceof Response) { r = applyShortCircuit(r, ctx); ${isLog ? 'if (!ctx._detached) doLog(r.status);' : ''} return r; }
          ${checkAround('idx')}for (let i = idx + 1; i < fns.length - 1; i++) {
            r = fns[i](ctx, noop);
            if (r) {
              if (typeof r.then === 'function') r = await r;
              if (r instanceof Response) { r = applyShortCircuit(r, ctx); ${isLog ? 'if (!ctx._detached) doLog(r.status);' : ''} return r; }
            }
            ${checkAround('i')}
          }
          ${setRFilter}let res = fns[fns.length - 1](ctx, noop);
          if (res && typeof res.then === 'function') res = await res;
          ${finalizeCode}
        };
      `;
    }

    if (isAsync) {
      for (let i = 0; i < len - 1; i++) {
        code += `let r${i} = fn${i}(ctx, noop);\n`;
        code += `if (r${i}) {\n`;
        code += `  if (r${i}.then) r${i} = await r${i};\n`;
        code += `  if (r${i} instanceof Response) { r${i} = applyShortCircuit(r${i}, ctx); ${isLog ? 'if (!ctx._detached) doLog(r' + i + '.status);' : ''} return r${i}; }\n`;
        code += `}\n${checkAround(i)}`;
      }
      code += `
        ${setRFilter}let res = fn${len - 1}(ctx, noop);
        if (res && res.then) res = await res;
        ${finalizeCode}
      `;
    } else {
      for (let i = 0; i < len - 1; i++) {
        code += `let r${i} = fn${i}(ctx, noop);\n`;
        code += `if (r${i}) {\n`;
        code += `  if (r${i} instanceof Response) { r${i} = applyShortCircuit(r${i}, ctx); ${isLog ? 'if (!ctx._detached) doLog(r' + i + '.status);' : ''} return r${i}; }\n`;
        code += `  if (typeof r${i}.then === 'function') return continueAsync(${i}, r${i}, ${argSig});\n`;
        code += `}\n${checkAround(i)}`;
      }
      code += `
        ${setRFilter}let res = fn${len - 1}(ctx, noop);
        if (res && res.then) return res.then(v => { let res = v; ${finalizeCode} });
        ${finalizeCode}
      `;
    }

    const fnHeader = isAsync
      ? `let lastHdrs = null, lastInit200 = null; ${continueAsyncDef} return async function(${argSig})`
      : `let lastHdrs = null, lastInit200 = null; ${continueAsyncDef} return function(${argSig})`;

    return wrapIdem(
      new Function(...fnNames, 'json200', 'text200', ...extraNames, `${fnHeader} { ${code} }`)(...pipeline, json200, text200, ...extraVals)
    );
  }

  public compile() {
    compileBareApp(this as any);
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
    this._dropRoutes();
    return this;
  }

  private buildBunRoutes() {
    return buildBunRoutes(this as any);
  }

  private buildUwsRoutes() {
    return buildUwsRoutes(this as any);
  }

  public listen(
    port?: number,
    hostname: string = '0.0.0.0',
    reusePort: boolean = true,
    options: { maxRequestBodySize?: number; trustProxy?: boolean | string[]; engine?: 'auto' | 'http' | 'uws'; tls?: ServeTlsOptions; http2?: boolean; http3?: boolean; idleTimeout?: number; wsMaxPayloadLength?: number } = {}
  ): any {
    if (options.trustProxy !== undefined) {
      this.trustProxy(options.trustProxy);
    }
    if (!this.compiled) this.compile();
    const maxRequestBodySize = options.maxRequestBodySize ?? 10 * 1024 * 1024;
    checkLimits('listen()', { maxRequestBodySize, idleTimeout: options.idleTimeout, wsMaxPayloadLength: options.wsMaxPayloadLength });

    const guest = this._portGuest;
    if (guest && options.engine === 'uws') {
      throw new Error("[BareJS] uWebSockets.js cannot share its port with gRPC. Leave out `engine: 'uws'`, or give grpc() a `port` of its own.");
    }
    if (guest && options.http3) {
      throw new Error('[BareJS] `http3` does not work together with `samePort` of grpc(). Give grpc() a `port` of its own.');
    }

    const finalPort = port ?? BARE_CONFIG.port ?? 3000;
    const isProd = isProdEnv();
    this._devHints = !isProd;

    const argv: string[] | undefined = (globalThis as any).process?.argv;
    if (argv && argv.includes('--routes')) {
      const rows = this.listRoutes();
      console.log(rows.length ? rows.map((r) => `${r.method.padEnd(7)} ${r.path}`).join("\n") : "(no routes registered)");
      for (const issue of this.findRouteIssues()) console.warn(`⚠ ${issue}`);
      (globalThis as any).process.exit(0);
    }

    if (!isProd) {
      console.log(`
  \x1b[33m  ____                    _ _____ \x1b[0m
  \x1b[33m | __ )  __ _ _ __ ___     | | ____|\x1b[0m
  \x1b[33m |  _ \\ / _\` | '__/ _ \\ _  | |  _|  \x1b[0m
  \x1b[33m | |_) | (_| | | |  __/| |_| | |___ \x1b[0m
  \x1b[33m |____/ \\__,_|_|  \\___| \\___/|_____|\x1b[0m
                                         
   \x1b[32m🚀 ${this.name} is running in development mode\x1b[0m
   \x1b[90m⚙️  Runtime: ${runtime.name} | JIT: ${canUseJit() ? 'Enabled' : 'Fallback (Interpreted)'} | Port: ${finalPort}\x1b[0m
   \x1b[36m🛡️  Hash: ${BARE_CONFIG.hash.algorithm} (${BARE_CONFIG.hash.memoryCost / 1024}MB) | Iterations: ${BARE_CONFIG.hash.timeCost}\x1b[0m
      `);
      const table = this.listRoutes();
      if (table.length > 0 && table.length <= 50) {
        console.log(table.map((r) => `   \x1b[90m${r.method.padEnd(7)}\x1b[0m ${r.path}`).join("\n") + "\n");
      } else if (table.length > 50) {
        console.log(`   \x1b[90m${table.length} routes registered (call app.listRoutes() to inspect)\x1b[0m\n`);
      }
      for (const issue of this.findRouteIssues()) console.warn(`   \x1b[33m⚠ ${issue}\x1b[0m`);
    }

    const wsRoutes = this.wsRoutes;
    const self = this;
    const hasWs = wsRoutes.size > 0;
    const bunRoutes = runtime.name === 'bun' ? this.buildBunRoutes() : undefined;
    const uwsRoutes = runtime.name === 'node' && options.engine !== 'http' && !guest ? this.buildUwsRoutes() : undefined;

    const server = runtime.serve({
      port: finalPort,
      hostname,
      reusePort,
      maxRequestBodySize,
      routes: bunRoutes,
      engine: guest ? 'http' : options.engine,
      sharesPort: guest !== undefined,
      tls: options.tls,
      http2: options.http2,
      http3: options.http3,
      idleTimeout: options.idleTimeout,
      wsMaxPayloadLength: options.wsMaxPayloadLength,
      uwsRoutes,
      fetch(req: Request, peerIp?: string) {
        return self.fetch(req, peerIp);
      },
      // Not when an app has put its own function in `app.fetch`, or when it has to compile again
      lazyFetch: () => (self.compiled && self.fetch === self.lazyFetch ? self.lazyFetch : null),
      ws: hasWs
        ? { routes: wsRoutes, adapter: this.wsAdapter, authorize: (m, req, ip) => this._authorizeWs(m, req, ip) }
        : undefined
    });

    this.server = server;
    const before = this._life;
    const others: ServerHandle[] = before.closed ? [] : [...serversOf(before)];
    this._life = { server, others: others.length > 0 ? others : undefined };
    this._removeProcessHandlers();
    this._shutdownController = undefined;

    if (guest) {
      try {
        const { tls, idleTimeout } = options;
        const companion = guest({ server: server.raw, port: finalPort, hostname, reusePort, tls, idleTimeout });
        (this._life.others ??= []).push({ port: 0, raw: companion, stop: (closeActive = false) => companion.stop(closeActive) });
      } catch (err) {
        void server.stop(true);
        throw err;
      }
    }
    if (this._companions.length > 0) {
      const started: ServerHandle[] = [];
      for (const startCompanion of this._companions) {
        let companion: { stop(closeActiveConnections?: boolean): Promise<void> | void; ready?: Promise<void> };
        try {
          companion = startCompanion({ hostname, reusePort });
        } catch (err) {
          for (const h of started) {
            try { void h.stop(true); } catch {}
          }
          try { void server.stop(true); } catch {}
          throw err;
        }
        const handle: ServerHandle = {
          port: 0,
          raw: companion,
          stop: (closeActiveConnections = false) => companion.stop(closeActiveConnections)
        };
        started.push(handle);
        if (!this._life.others) this._life.others = [];
        this._life.others.push(handle);
        if (companion.ready) {
          companion.ready.catch((err) => {
            if (this._life.drain) return;
            void this.stop(true).finally(() => {
              const raw = server.raw;
              if (raw && typeof raw.listenerCount === 'function' && raw.listenerCount('error') > 0) {
                raw.emit('error', err);
              } else {
                setTimeout(() => { throw err; }, 0);
              }
            });
          });
        }
      }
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
      await this._exit();
    };

    this.shutdownHandler = shutdown;
    // Typed as an emitter: with some versions of @types/node, the overloads of @types/bun hide all other event names
    const processEvents: NodeJS.EventEmitter = process;
    processEvents.on("SIGINT", shutdown);
    processEvents.on("SIGTERM", shutdown);

    const onIpcMessage = async (msg: any) => {
      if (msg === "DRAIN_REQUEST" || msg?.type === "DRAIN_REQUEST") {
        await this.drain(false);
        await this._exit();
      }
    };
    this.ipcDrainHandler = onIpcMessage;
    processEvents.on("message", onIpcMessage);

    // Last, so that a hook can already stop the app
    for (const hook of this.startHooks) {
      (async () => hook())().catch((e) => console.error(`[${this.name}] onStart error:`, e));
    }
    return server.raw;
  }

  public async listenCluster(
    port?: number,
    workers?: number,
    hostname: string = '0.0.0.0',
    options: ClusterListenOptions = {}
  ): Promise<{ stop: () => Promise<void> | void; workers: number }> {
    return startCluster(this, runtime.name, port, workers, hostname, options);
  }
}

export { Context, typebox, t };
