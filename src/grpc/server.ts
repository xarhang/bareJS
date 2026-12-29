import type { IncomingHttpHeaders } from 'node:http2';
import { Call, type Authorize, type CallHost, type GrpcRoute } from './call';
import { DEFAULT_MAX_MESSAGE_BYTES } from './framing';
import { H2Stream, type H2Connection, type H2Handler } from './h2';
import { createGrpcHealth, GrpcHealthStatus, type GrpcHealthController } from './health';
import { encodeLiteral, type HeaderBlock } from './hpack';
import { DEFAULT_MAX_PROTO_DEPTH, toProto, type ProtoCodec, type ProtoServiceLike } from './proto';
import { createGrpcReflection } from './reflection';
import { GrpcError, GrpcStatus, encodeGrpcMessage, parseGrpcTimeout, type GrpcMetadata, type GrpcStatusCode } from './status';
import { sharePort, type SharedHost } from './share';
import { listenHttp2, type ConnectionOptions, type Transport } from './transport';
import { timerMs } from '../core/clock';

export { httpStatusToGrpcStatus } from './status';

/** Supported gRPC method call patterns. */
export type GrpcMethodKind = 'unary' | 'server-stream' | 'client-stream' | 'bidi-stream';

/** Per-call context passed to gRPC handlers and interceptors. */
export interface GrpcContext {
  readonly service: string;
  readonly method: string;
  readonly path: string;
  readonly kind: GrpcMethodKind;
  readonly metadata: GrpcMetadata;
  readonly responseMetadata: GrpcMetadata;
  readonly trailers: GrpcMetadata;
  readonly signal: AbortSignal;
  readonly shutdownSignal?: AbortSignal;
  readonly deadline?: number;
  readonly peerIp: string;
  readonly state: Record<string, unknown>;
  user?: unknown;
}

/** Interceptor wrapping a gRPC call (auth, logging, metrics, rate limits). */
export type GrpcServerInterceptor = (
  ctx: GrpcContext,
  next: () => Promise<void>
) => Promise<void> | void;

/** Definition of a single gRPC method on a service. */
export interface GrpcMethodDef<TReq = any, TRes = any> {
  readonly kind?: GrpcMethodKind;
  readonly request: ProtoCodec<TReq>;
  readonly response: ProtoCodec<TRes>;
  readonly handler: (
    input: any,
    ctx: GrpcContext
  ) => TRes | Promise<TRes> | AsyncIterable<TRes> | Iterable<TRes>;
}

/** Map of RPC method names to definitions for a single gRPC service. */
export type GrpcServiceDefinition = Record<string, GrpcMethodDef<any, any>>;

/** Result returned by the optional `authorize` gate hook on `GrpcServerOptions`. */
export type GrpcAuthorizeResult =
  | { ok: true; user?: unknown; state?: Record<string, unknown> }
  | { ok: false; status: number; message?: string };

/** Request descriptor passed to the `authorize` gate hook before decoding or calling the handler. */
export interface GrpcAuthorizeRequest {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly peerIp: string;
  readonly scheme: 'http' | 'https';
}

/** Options for `createGrpcServer()`. */
export interface GrpcServerOptions {
  /** Maximum decoded/buffered gRPC message payload size in bytes (default: `4 MiB`). */
  maxMessageBytes?: number;
  /** Maximum nested Proto3 message decoding depth (default: `32`). */
  maxDepth?: number;
  /** Maximum concurrent HTTP/2 streams per connection (default: `100`). */
  maxConcurrentStreams?: number;
  /** Maximum memory in bytes allocated per HTTP/2 session (default: `10 MiB`). */
  maxSessionMemory?: number;
  /** Maximum number of header pairs accepted per request (default: `128`). */
  maxHeaderListPairs?: number;
  /** Maximum total header list size in bytes accepted per request (default: `16384`). */
  maxHeaderListBytes?: number;
  /** Maximum stream resets (`RST_STREAM`) allowed per second per connection before closing (default: `100`). */
  maxRstPerSecond?: number;
  /** Default call timeout in milliseconds when `grpc-timeout` is absent. */
  defaultTimeoutMs?: number;
  /** Graceful shutdown drain timeout in milliseconds before forcing active calls closed (default: `5000`). */
  drainTimeoutMs?: number;
  /** Optional message compression algorithm (default: `'none'`). When `'gzip'`, validates `grpc-encoding` and bounds decompressed size by `maxMessageBytes`. */
  compression?: 'none' | 'gzip';
  /** Enable standard `grpc.health.v1.Health` (`true` or a `createGrpcHealth()` controller). */
  health?: boolean | GrpcHealthController;
  /** Enable standard `grpc.reflection.v1` and `v1alpha` Server Reflection services. */
  reflection?: boolean;
  /** Optional authorization gate invoked before body decoding or handler execution. */
  authorize?: (req: GrpcAuthorizeRequest) => GrpcAuthorizeResult | Promise<GrpcAuthorizeResult>;
  /** Optional getter returning the host application's `shutdownSignal`. */
  shutdownSignal?: () => AbortSignal | undefined;
}

/** TLS certificate and key configuration for `GrpcServer.listen()`. */
export interface GrpcTlsOptions {
  key: string | Uint8Array;
  cert: string | Uint8Array;
  ca?: string | Uint8Array | Array<string | Uint8Array>;
}

/** Options for `GrpcServer.listen()`. */
export interface GrpcListenOptions {
  /** Hostname or IP to bind (default: `'0.0.0.0'`). */
  host?: string;
  /** Enable `SO_REUSEPORT` for multi-worker port sharing (default: `false`). */
  reusePort?: boolean;
  /** Optional TLS configuration to serve gRPC over HTTP/2 + TLS (`h2` ALPN). */
  tls?: GrpcTlsOptions;
}

/** Handle returned by `GrpcServer.listen()`. */
export interface GrpcListeningServer {
  readonly port: number;
  readonly host: string;
  stop(timeoutMs?: number): Promise<void>;
}

/** Zero-dependency gRPC server with its own HTTP/2. */
export interface GrpcServer {
  use(interceptor: GrpcServerInterceptor): GrpcServer;
  service(name: string, definition: GrpcServiceDefinition): GrpcServer;
  toProto(packageName?: string): string;
  listen(port: number, options?: GrpcListenOptions): Promise<GrpcListeningServer>;
  stop(timeoutMs?: number): Promise<void>;
}

/** `authorize` of the plugin also gets the headers as they came. */
interface PluginServerOptions extends Omit<GrpcServerOptions, 'authorize'> {
  authorize?: Authorize;
}

/** What the plugin has besides the public methods. */
export interface PluginGrpcServer extends GrpcServer {
  /** Answers gRPC on the port of the app. */
  share(host: SharedHost): GrpcListeningServer;
}

const DEFAULT_MAX_CONCURRENT_STREAMS = 100;
const DEFAULT_MAX_SESSION_MEMORY_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_HEADER_LIST_PAIRS = 128;
const DEFAULT_MAX_HEADER_LIST_BYTES = 16_384;
const DEFAULT_MAX_RST_PER_SECOND = 100;
const DEFAULT_DRAIN_TIMEOUT_MS = 5000;

/** Verifies the current runtime supports `barejs/grpc` (Node.js or Bun 1.5+). */
export function assertGrpcRuntime(
  bunVersion?: string | null,
  nodeVersion?: string | null
): void {
  const bv = arguments.length >= 1 ? bunVersion : (globalThis as any).Bun?.version;
  const nv = arguments.length >= 2 ? nodeVersion : (globalThis as any).process?.versions?.node;
  if (typeof bv === 'string') {
    const match = /^(\d+)\.(\d+)/.exec(bv);
    const major = match ? Number(match[1]) : 0;
    const minor = match ? Number(match[2]) : 0;
    if (major < 1 || (major === 1 && minor < 5)) {
      throw new Error(
        `[BareJS gRPC] barejs/grpc requires Bun 1.5.0 or newer (found Bun ${bv}) because earlier versions have an HTTP/2 flow-control bug.`
      );
    }
    return;
  }
  if (!nv) {
    throw new Error(
      '[BareJS gRPC] barejs/grpc requires Node.js or Bun 1.5+ (TCP servers are not available in edge runtimes).'
    );
  }
}

function assertPositiveInt(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`[BareJS gRPC] ${name} must be a positive integer (got ${value})`);
  }
  return value;
}

function assertNonNegativeInt(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`[BareJS gRPC] ${name} must be a non-negative integer (got ${value})`);
  }
  return value;
}

function isGrpcContentType(header: string | string[] | undefined): boolean {
  if (header === 'application/grpc') return true;
  if (typeof header !== 'string') return false;
  const semi = header.indexOf(';');
  const media = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
  return media === 'application/grpc' || media === 'application/grpc+proto';
}

/** What the headers of a request say. */
interface Verdict {
  readonly route: GrpcRoute | undefined;
  readonly refusal: Uint8Array | undefined;
  readonly timeoutMs: number | undefined;
}

/** Answers a request that has no handler. */
class Refusal extends H2Stream {
  private readonly connection: H2Connection;
  private readonly status: Uint8Array;

  public constructor(connection: H2Connection, id: number, sendWindow: number, headers: HeaderBlock, status: Uint8Array) {
    super(id, sendWindow, headers);
    this.connection = connection;
    this.status = status;
  }

  public onOpen(): void {
    this.connection.sendStatusOnly(this, this.status);
  }

  public onData(): void {}
  public onEnd(): void {}
  public onClose(): void {}
  public onDrain(): void {}
  public onRoom(): void {}
}

/**
 * Creates a zero-dependency gRPC server with its own HTTP/2.
 * Supports unary, server-streaming, client-streaming, and full-duplex bidirectional streaming.
 */
export function createGrpcServer(options: GrpcServerOptions = {}): GrpcServer {
  return createServer(options);
}

/** For the plugin: `hasGate` says for each call whether there is something for `authorize` to run. */
export function createServer(options: PluginServerOptions, hasGate: () => boolean = () => true): PluginGrpcServer {
  assertGrpcRuntime();

  const maxMessageBytes = assertPositiveInt('maxMessageBytes', options.maxMessageBytes, DEFAULT_MAX_MESSAGE_BYTES);
  const maxDepth = assertPositiveInt('maxDepth', options.maxDepth, DEFAULT_MAX_PROTO_DEPTH);
  const maxConcurrentStreams = assertPositiveInt(
    'maxConcurrentStreams',
    options.maxConcurrentStreams,
    DEFAULT_MAX_CONCURRENT_STREAMS
  );
  const maxSessionMemory = assertPositiveInt(
    'maxSessionMemory',
    options.maxSessionMemory,
    DEFAULT_MAX_SESSION_MEMORY_BYTES
  );
  const maxHeaderListPairs = assertPositiveInt(
    'maxHeaderListPairs',
    options.maxHeaderListPairs,
    DEFAULT_MAX_HEADER_LIST_PAIRS
  );
  const maxHeaderListBytes = assertPositiveInt(
    'maxHeaderListBytes',
    options.maxHeaderListBytes,
    DEFAULT_MAX_HEADER_LIST_BYTES
  );
  const maxRstPerSecond = assertPositiveInt(
    'maxRstPerSecond',
    options.maxRstPerSecond,
    DEFAULT_MAX_RST_PER_SECOND
  );
  const drainTimeoutMs = assertNonNegativeInt('drainTimeoutMs', options.drainTimeoutMs, DEFAULT_DRAIN_TIMEOUT_MS);
  const compression: 'none' | 'gzip' = options.compression ?? 'none';
  if (compression !== 'none' && compression !== 'gzip') {
    throw new RangeError(`[BareJS gRPC] compression must be 'none' or 'gzip' (got ${String(options.compression)})`);
  }
  const defaultTimeoutMs = options.defaultTimeoutMs;
  if (defaultTimeoutMs !== undefined && (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0)) {
    throw new RangeError(`[BareJS gRPC] defaultTimeoutMs must be a positive finite number (got ${defaultTimeoutMs})`);
  }

  const interceptors: GrpcServerInterceptor[] = [];
  const routes = new Map<string, GrpcRoute>();
  let routesVersion = 0;
  const services: Record<string, GrpcServiceDefinition> = Object.create(null) as Record<string, GrpcServiceDefinition>;
  const userServices: Record<string, GrpcServiceDefinition> = Object.create(null) as Record<string, GrpcServiceDefinition>;
  const activeHandles = new Set<{ stop(timeoutMs?: number): Promise<void> }>();
  const autoHealth = options.health === true;
  /** Listeners that are not stopping. */
  let serving = 0;
  let healthStopped = false;
  const healthController: GrpcHealthController | undefined =
    options.health === true
      ? createGrpcHealth()
      : options.health && typeof options.health === 'object'
        ? options.health
        : undefined;

  const refuse = (status: GrpcStatusCode, message: string): Verdict => ({
    route: undefined,
    refusal: Buffer.concat([
      encodeLiteral('grpc-status', String(status)),
      encodeLiteral('grpc-message', encodeGrpcMessage(message))
    ]),
    timeoutMs: undefined
  });

  /** The last route that was found. Clients call one method many times. */
  let lastRoute: GrpcRoute | undefined;
  let lastRouteOf = 0;

  const judge = (headers: HeaderBlock): Verdict => {
    if (headers.size > maxHeaderListBytes || headers.count > maxHeaderListPairs) {
      return refuse(GrpcStatus.RESOURCE_EXHAUSTED, 'Header list exceeds limit');
    }
    const { path, contentType } = headers;
    const timeoutMs = parseGrpcTimeout(headers.timeout) ?? defaultTimeoutMs;
    if (path === lastRoute?.path && headers.method === 'POST' && contentType === 'application/grpc' && lastRouteOf === routesVersion) {
      return { route: lastRoute, refusal: undefined, timeoutMs };
    }
    if (headers.method !== 'POST') return refuse(GrpcStatus.UNIMPLEMENTED, 'gRPC requires HTTP POST');
    if (!isGrpcContentType(contentType)) {
      return refuse(GrpcStatus.INVALID_ARGUMENT, 'Expected content-type: application/grpc');
    }
    const route = routes.get(path);
    if (route === undefined) {
      return refuse(GrpcStatus.UNIMPLEMENTED, `Method not found: ${path.slice(0, 128)}`);
    }
    lastRoute = route;
    lastRouteOf = routesVersion;
    return { route, refusal: undefined, timeoutMs };
  };

  /** The calls and connections of one port. */
  const createHost = (scheme: 'http' | 'https'): { options: ConnectionOptions; manage(transport: Transport): GrpcListeningServer } => {
    const connections = new Set<H2Connection>();
    const running = new Set<Call>();
    let draining = false;
    let stopping: Promise<void> | undefined;
    /** Ends the wait of a stop that lets the calls finish. */
    let endDrain: (() => void) | undefined;
    let onIdle: (() => void) | undefined;
    const checkIdle = (): void => {
      if (onIdle !== undefined && connections.size === 0 && running.size === 0) onIdle();
    };

    const callHost: CallHost = {
      scheme,
      maxMessageBytes,
      maxDepth,
      compression,
      interceptors,
      get authorize() {
        return options.authorize !== undefined && hasGate() ? options.authorize : undefined;
      },
      shutdownSignal: options.shutdownSignal,
      running,
      finished(call: Call): void {
        running.delete(call);
        checkIdle();
      }
    };

    /** Calls that came with the input that is being read, and that have a time limit. */
    let timed: Call[] = [];
    /** When that input came. */
    let now = 0;

    const handler: H2Handler = {
      open(connection: H2Connection, id: number, sendWindow: number, headers: HeaderBlock): H2Stream {
        const { route, refusal, timeoutMs } = judge(headers);
        if (route === undefined) {
          return new Refusal(connection, id, sendWindow, headers, refusal!);
        }
        let endsAt: number | undefined;
        if (timeoutMs !== undefined) {
          if (now === 0) now = performance.now();
          endsAt = now + timeoutMs;
        }
        const call = new Call(callHost, connection, id, sendWindow, headers, route, endsAt);
        if (endsAt !== undefined) timed.push(call);
        return call;
      },
      settle(): void {
        now = 0;
        if (timed.length === 0) return;
        const calls = timed;
        timed = [];
        for (const call of calls) call.arm();
      }
    };

    const connectionOptions: ConnectionOptions = {
      handler,
      connection: {
        maxConcurrentStreams,
        maxBufferedBytes: maxSessionMemory,
        maxHeaderListBytes,
        maxHeaderListPairs,
        maxResetsPerSecond: maxRstPerSecond
      },
      onOpen(connection: H2Connection): void {
        connections.add(connection);
        // A TLS connection that came before the stop, and is ready only now
        if (draining) connection.drain();
      },
      onClose(connection: H2Connection): void {
        connections.delete(connection);
        checkIdle();
      }
    };

    const manage = (transport: Transport): GrpcListeningServer => {
      const handle: GrpcListeningServer = {
        get port(): number {
          return transport.port;
        },
        host: transport.host,
        stop(timeoutMs: number = drainTimeoutMs): Promise<void> {
          if (stopping && !(timeoutMs > 0)) endDrain?.();
          return (stopping ??= close(timeoutMs));
        }
      };

      const close = async (timeoutMs: number): Promise<void> => {
        draining = true;
        if (--serving === 0 && healthController !== undefined) {
          healthStopped = true;
          healthController.shutdown();
        }
        const closePromise = transport.close();
        for (const connection of [...connections]) connection.drain();

        if (timeoutMs > 0) {
          await new Promise<void>((resolve) => {
            endDrain = resolve;
            // Not only the handlers: a reply is still on its way when its handler returns
            onIdle = resolve;
            const t = setTimeout(resolve, timerMs(timeoutMs));
            t.unref?.();
            checkIdle();
          });
        }

        for (const call of [...running]) {
          call.abort(new GrpcError(GrpcStatus.UNAVAILABLE, 'Server shutting down'));
        }
        for (const connection of [...connections]) connection.abort();

        await Promise.race([
          closePromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 200);
            t.unref?.();
          })
        ]);
        activeHandles.delete(handle);
      };

      activeHandles.add(handle);
      serving++;
      if (healthStopped) {
        healthStopped = false;
        healthController!.resume();
      }
      return handle;
    };

    return { options: connectionOptions, manage };
  };

  const BUILTIN_SERVICES = new Set([
    'grpc.health.v1.Health',
    'grpc.reflection.v1.ServerReflection',
    'grpc.reflection.v1alpha.ServerReflection'
  ]);

  const serverApi: PluginGrpcServer = {
    use(interceptor: GrpcServerInterceptor): GrpcServer {
      if (typeof interceptor !== 'function') {
        throw new TypeError('[BareJS gRPC] Interceptor must be a function');
      }
      interceptors.push(interceptor);
      return serverApi;
    },

    service(name: string, definition: GrpcServiceDefinition): GrpcServer {
      if (!name || typeof name !== 'string' || name.includes('..') || !/^[A-Za-z0-9_.-]+$/.test(name)) {
        throw new TypeError(`[BareJS gRPC] Invalid service name "${String(name)}"`);
      }
      services[name] = definition;
      if (!BUILTIN_SERVICES.has(name)) {
        userServices[name] = definition;
        if (autoHealth && healthController) {
          healthController.setStatus(name, GrpcHealthStatus.SERVING);
        }
      }
      for (const [methodName, def] of Object.entries(definition)) {
        if (!methodName || !/^[A-Za-z0-9_-]+$/.test(methodName) || !def || typeof def.handler !== 'function') {
          throw new TypeError(`[BareJS gRPC] Invalid method definition "${name}/${methodName}"`);
        }
        const path = `/${name}/${methodName}`;
        routes.set(path, { path, service: name, method: methodName, kind: def.kind ?? 'unary', def });
      }
      routesVersion++;
      return serverApi;
    },

    toProto(packageName?: string): string {
      const target = Object.keys(userServices).length > 0 ? userServices : services;
      return toProto(target as Record<string, ProtoServiceLike>, packageName);
    },

    async listen(port: number, listenOpts: GrpcListenOptions = {}): Promise<GrpcListeningServer> {
      assertGrpcRuntime();
      const { options: connection, manage } = createHost(listenOpts.tls ? 'https' : 'http');
      const { host = '0.0.0.0', reusePort = false, tls } = listenOpts;
      return manage(await listenHttp2({ ...connection, port, host, reusePort, tls }));
    },

    share(host: SharedHost): GrpcListeningServer {
      const { options: connection, manage } = createHost(host.tls ? 'https' : 'http');
      return manage(sharePort(host, connection));
    },

    async stop(timeoutMs: number = drainTimeoutMs): Promise<void> {
      await Promise.all([...activeHandles].map((h) => h.stop(timeoutMs)));
    }
  };

  if (healthController) {
    serverApi.service(healthController.name, healthController.methods);
  }
  if (options.reflection === true) {
    const provider = () => ({ services, version: routesVersion });
    const v1 = createGrpcReflection(provider, { version: 'v1' });
    const v1alpha = createGrpcReflection(provider, { version: 'v1alpha' });
    serverApi.service(v1.name, v1.methods);
    serverApi.service(v1alpha.name, v1alpha.methods);
  }

  return serverApi;
}
