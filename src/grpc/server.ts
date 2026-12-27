import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { DEFAULT_MAX_MESSAGE_BYTES, createGrpcFrameDecoder, frameGrpcMessage } from './framing';
import { DEFAULT_MAX_PROTO_DEPTH, toProto, type ProtoCodec, type ProtoServiceLike } from './proto';
import {
  GrpcError,
  GrpcStatus,
  encodeGrpcMessage,
  parseGrpcTimeout,
  type GrpcMetadata,
  type GrpcStatusCode
} from './status';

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
  readonly headers: http2.IncomingHttpHeaders;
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

/** Zero-dependency gRPC server backed by `node:http2`. */
export interface GrpcServer {
  use(interceptor: GrpcServerInterceptor): GrpcServer;
  service(name: string, definition: GrpcServiceDefinition): GrpcServer;
  toProto(packageName?: string): string;
  listen(port: number, options?: GrpcListenOptions): Promise<GrpcListeningServer>;
  stop(timeoutMs?: number): Promise<void>;
}

const DEFAULT_MAX_CONCURRENT_STREAMS = 100;
const DEFAULT_MAX_SESSION_MEMORY_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_HEADER_LIST_PAIRS = 128;
const DEFAULT_MAX_HEADER_LIST_BYTES = 16_384;
const DEFAULT_MAX_RST_PER_SECOND = 100;
const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const MAX_QUEUED_ITEMS = 16;
const MAX_TIMEOUT_MS = 2_147_483_647;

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
      '[BareJS gRPC] barejs/grpc requires Node.js or Bun 1.5+ (node:http2 is not available in edge runtimes).'
    );
  }
}

/** Maps an HTTP status code returned by BareJS middleware to a gRPC status code. */
export function httpStatusToGrpcStatus(httpStatus: number): GrpcStatusCode {
  switch (httpStatus) {
    case 400: return GrpcStatus.INVALID_ARGUMENT;
    case 401: return GrpcStatus.UNAUTHENTICATED;
    case 403: return GrpcStatus.PERMISSION_DENIED;
    case 404: return GrpcStatus.NOT_FOUND;
    case 408:
    case 504: return GrpcStatus.DEADLINE_EXCEEDED;
    case 409: return GrpcStatus.ABORTED;
    case 413:
    case 429: return GrpcStatus.RESOURCE_EXHAUSTED;
    case 501: return GrpcStatus.UNIMPLEMENTED;
    case 503: return GrpcStatus.UNAVAILABLE;
    default: return httpStatus >= 500 ? GrpcStatus.INTERNAL : GrpcStatus.UNKNOWN;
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
  if (typeof header !== 'string') return false;
  const semi = header.indexOf(';');
  const media = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
  return media === 'application/grpc' || media === 'application/grpc+proto';
}

function estimateHeaderBytes(headers: http2.IncomingHttpHeaders): number {
  let bytes = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    bytes += key.length + 32;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        bytes += value[i]!.length;
      }
    } else {
      bytes += value.length;
    }
  }
  return bytes;
}

function extractMetadata(headers: http2.IncomingHttpHeaders): GrpcMetadata {
  const out: GrpcMetadata = Object.create(null) as GrpcMetadata;
  for (const [key, value] of Object.entries(headers)) {
    if (key.startsWith(':') || value === undefined) continue;
    out[key.toLowerCase()] = value;
  }
  return out;
}

const RESERVED_METADATA_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'content-type',
  'grpc-status',
  'grpc-message',
  'te',
  'host',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade'
]);
const METADATA_KEY_RE = /^[a-z0-9._-]+$/;
const METADATA_ASCII_VALUE_RE = /^[\x20-\x7e]*$/;
const METADATA_BIN_VALUE_RE = /^[A-Za-z0-9+/=]*$/;

function applyMetadata(target: http2.OutgoingHttpHeaders, meta: GrpcMetadata): void {
  for (const [key, value] of Object.entries(meta)) {
    const lower = key.toLowerCase();
    if (lower.startsWith(':') || RESERVED_METADATA_KEYS.has(lower) || !METADATA_KEY_RE.test(lower)) {
      continue;
    }
    const re = lower.endsWith('-bin') ? METADATA_BIN_VALUE_RE : METADATA_ASCII_VALUE_RE;
    if (Array.isArray(value)) {
      const safeValues = value.filter((v): v is string => typeof v === 'string' && re.test(v));
      if (safeValues.length > 0) target[lower] = safeValues;
    } else if (typeof value === 'string' && re.test(value)) {
      target[lower] = value;
    }
  }
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return value !== null && typeof value === 'object' && Symbol.asyncIterator in (value as object);
}

function isIterable<T>(value: unknown): value is Iterable<T> {
  return value !== null && typeof value === 'object' && Symbol.iterator in (value as object);
}

/** Bounded push-to-AsyncIterable queue with stream pause/resume backpressure. */
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly buffer: Array<{ item: T; bytes: number }> = [];
  private readonly waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private queuedBytes = 0;
  private paused = false;
  private ended = false;
  private error: unknown = undefined;
  private hasError = false;
  private readonly maxQueuedBytes: number;
  private readonly onPause?: () => void;
  private readonly onResume?: () => void;

  public constructor(maxQueuedBytes: number, onPause?: () => void, onResume?: () => void) {
    this.maxQueuedBytes = maxQueuedBytes;
    this.onPause = onPause;
    this.onResume = onResume;
  }

  public push(item: T, bytes = 0): void {
    if (this.ended || this.hasError) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.buffer.push({ item, bytes });
    this.queuedBytes += bytes;
    if (!this.paused && (this.buffer.length >= MAX_QUEUED_ITEMS || this.queuedBytes >= this.maxQueuedBytes)) {
      this.paused = true;
      this.onPause?.();
    }
  }

  public end(): void {
    if (this.ended || this.hasError) return;
    this.ended = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.resolve({ value: undefined as T, done: true });
    }
  }

  public fail(err: unknown): void {
    if (this.ended || this.hasError) return;
    this.hasError = true;
    this.error = err;
    this.buffer.length = 0;
    this.queuedBytes = 0;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          const entry = this.buffer.shift()!;
          this.queuedBytes = Math.max(0, this.queuedBytes - entry.bytes);
          if (
            this.paused &&
            this.buffer.length <= MAX_QUEUED_ITEMS >> 1 &&
            this.queuedBytes <= this.maxQueuedBytes >> 1
          ) {
            this.paused = false;
            this.onResume?.();
          }
          return Promise.resolve({ value: entry.item, done: false });
        }
        if (this.hasError) {
          return Promise.reject(this.error);
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      }
    };
  }
}

function normalizeError(err: unknown): {
  status: GrpcStatusCode;
  message: string;
  metadata?: GrpcMetadata;
} {
  if (err instanceof GrpcError) {
    return {
      status: err.status,
      message: err.details,
      ...(err.metadata !== undefined ? { metadata: err.metadata } : {})
    };
  }
  return {
    status: GrpcStatus.INTERNAL,
    message: 'Internal error'
  };
}

function writeWithBackpressure(
  stream: http2.ServerHttp2Stream,
  frame: Uint8Array,
  signal: AbortSignal
): Promise<boolean> {
  if (stream.closed || stream.destroyed || signal.aborted) {
    return Promise.resolve(false);
  }
  let ok: boolean;
  try {
    ok = stream.write(frame);
  } catch {
    return Promise.resolve(false);
  }
  if (ok) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      stream.removeListener('drain', onDrain);
      stream.removeListener('close', onStop);
      stream.removeListener('error', onStop);
      signal.removeEventListener('abort', onStop);
      resolve(result);
    };
    const onDrain = (): void => finish(true);
    const onStop = (): void => finish(false);
    stream.once('drain', onDrain);
    stream.once('close', onStop);
    stream.once('error', onStop);
    signal.addEventListener('abort', onStop, { once: true });
  });
}

function decodeProtoSafe<T>(codec: ProtoCodec<T>, payload: Uint8Array, maxDepth: number): T {
  try {
    return codec.decode(payload, { maxDepth });
  } catch (err) {
    if (err instanceof GrpcError) throw err;
    throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Invalid protobuf message');
  }
}

/**
 * Creates a zero-dependency gRPC server backed by `node:http2`.
 * Supports unary, server-streaming, client-streaming, and full-duplex bidirectional streaming.
 */
export function createGrpcServer(options: GrpcServerOptions = {}): GrpcServer {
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
  const defaultTimeoutMs = options.defaultTimeoutMs;
  if (defaultTimeoutMs !== undefined && (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0)) {
    throw new RangeError(`[BareJS gRPC] defaultTimeoutMs must be a positive finite number (got ${defaultTimeoutMs})`);
  }

  const interceptors: GrpcServerInterceptor[] = [];
  const routes = new Map<string, { service: string; method: string; def: GrpcMethodDef<any, any> }>();
  const services: Record<string, GrpcServiceDefinition> = Object.create(null) as Record<string, GrpcServiceDefinition>;
  const activeHandles = new Set<{ stop(timeoutMs?: number): Promise<void> }>();

  const serverApi: GrpcServer = {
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
      for (const [methodName, def] of Object.entries(definition)) {
        if (!methodName || !/^[A-Za-z0-9_-]+$/.test(methodName) || !def || typeof def.handler !== 'function') {
          throw new TypeError(`[BareJS gRPC] Invalid method definition "${name}/${methodName}"`);
        }
        routes.set(`/${name}/${methodName}`, { service: name, method: methodName, def });
      }
      return serverApi;
    },

    toProto(packageName?: string): string {
      return toProto(services as Record<string, ProtoServiceLike>, packageName);
    },

    async listen(port: number, listenOpts: GrpcListenOptions = {}): Promise<GrpcListeningServer> {
      assertGrpcRuntime();
      const host = listenOpts.host ?? '0.0.0.0';
      const reusePort = listenOpts.reusePort === true;
      const scheme: 'http' | 'https' = listenOpts.tls ? 'https' : 'http';
      const sessions = new Set<http2.ServerHttp2Session>();
      const inFlight = new Set<Promise<void>>();
      const activeControllers = new Set<AbortController>();
      let draining = false;
      let stopped = false;

      const baseOpts: http2.ServerOptions = {
        maxSessionMemory: Math.max(1, Math.ceil(maxSessionMemory / (1024 * 1024))),
        maxHeaderListPairs,
        settings: {
          maxConcurrentStreams,
          maxHeaderListSize: maxHeaderListBytes
        }
      };

      const toPem = (v: string | Uint8Array): string | Buffer =>
        typeof v === 'string' ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      const toCa = (v: string | Uint8Array | Array<string | Uint8Array>): string | Buffer | Array<string | Buffer> =>
        Array.isArray(v) ? v.map(toPem) : toPem(v);

      const http2Server: http2.Http2Server | http2.Http2SecureServer = listenOpts.tls
        ? http2.createSecureServer({
            ...baseOpts,
            key: toPem(listenOpts.tls.key),
            cert: toPem(listenOpts.tls.cert),
            ...(listenOpts.tls.ca !== undefined ? { ca: toCa(listenOpts.tls.ca) } : {}),
            minVersion: 'TLSv1.2',
            allowHTTP1: false
          })
        : http2.createServer(baseOpts);

      const resetState = new WeakMap<http2.ServerHttp2Session, { count: number; windowStart: number }>();

      const recordReset = (session: http2.ServerHttp2Session | undefined): void => {
        if (!session || session.closed || session.destroyed) return;
        const now = Date.now();
        let state = resetState.get(session);
        if (!state || now - state.windowStart >= 1000) {
          state = { count: 1, windowStart: now };
          resetState.set(session, state);
          return;
        }
        state.count++;
        if (state.count > maxRstPerSecond) {
          // Close the session outside the stream event loop so nghttp2 finishes walking its
          // receive buffer before the JS stream wrappers are torn down (nodejs/node#64850, #66515).
          try {
            session.goaway(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
          } catch {}
          try {
            session.close();
          } catch {}
          setImmediate(() => {
            if (!session.destroyed) {
              try {
                session.destroy();
              } catch {}
            }
          });
        }
      };

      http2Server.on('sessionError', () => {});

      http2Server.on('session', (session: http2.ServerHttp2Session) => {
        sessions.add(session);
        session.on('error', () => {});
        session.socket?.on('error', () => {});
        session.once('close', () => {
          sessions.delete(session);
        });
      });

      const handleStream = async (
        stream: http2.ServerHttp2Stream,
        headers: http2.IncomingHttpHeaders
      ): Promise<void> => {
        stream.on('error', () => {});
        const session = stream.session as http2.ServerHttp2Session | undefined;
        if (session?.closed || session?.destroyed) {
          try {
            stream.close();
          } catch {}
          return;
        }
        let finished = false;
        let timedOut = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        let responseStarted = false;
        let rstCounted = false;
        const trailerState: { status: GrpcStatusCode; message: string; metadata?: GrpcMetadata } = {
          status: GrpcStatus.OK,
          message: ''
        };

        const countRstOnce = (): void => {
          if (rstCounted) return;
          rstCounted = true;
          recordReset(session);
        };

        const cleanupTimer = (): void => {
          if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer);
            deadlineTimer = undefined;
          }
        };

        const sendTrailersOnly = (
          status: GrpcStatusCode,
          message: string,
          extra?: GrpcMetadata
        ): void => {
          if (finished || stream.closed || stream.destroyed) return;
          finished = true;
          cleanupTimer();
          const outHeaders: http2.OutgoingHttpHeaders = {
            ':status': 200,
            'content-type': 'application/grpc',
            'grpc-status': String(status)
          };
          if (message) outHeaders['grpc-message'] = encodeGrpcMessage(message);
          if (extra) applyMetadata(outHeaders, extra);
          try {
            if (!stream.headersSent) {
              stream.respond(outHeaders, { endStream: true });
            } else {
              stream.close();
            }
          } catch {}
        };

        let errorLogged = false;
        const failStream = (err: unknown): void => {
          if (!errorLogged && !(err instanceof GrpcError)) {
            errorLogged = true;
            const label = typeof headers[':path'] === 'string' ? headers[':path'].slice(0, 128) : '<unknown>';
            console.error(`[BareJS gRPC] Unhandled error in ${label}:`, err);
          }
          const norm = normalizeError(err);
          if (!responseStarted && !stream.headersSent) {
            sendTrailersOnly(norm.status, norm.message, norm.metadata);
            return;
          }
          if (finished || stream.closed || stream.destroyed) return;
          finished = true;
          cleanupTimer();
          trailerState.status = norm.status;
          trailerState.message = norm.message;
          if (norm.metadata) trailerState.metadata = norm.metadata;
          try {
            stream.end();
          } catch {}
        };

        // Track premature resets even on rejected streams (Rapid Reset mitigation)
        stream.once('aborted', () => {
          countRstOnce();
        });
        stream.once('close', () => {
          if (!stream.writableEnded && stream.rstCode !== 0) {
            countRstOnce();
          }
        });

        if (draining) {
          sendTrailersOnly(GrpcStatus.UNAVAILABLE, 'Server is shutting down');
          return;
        }

        if (estimateHeaderBytes(headers) > maxHeaderListBytes) {
          sendTrailersOnly(GrpcStatus.RESOURCE_EXHAUSTED, 'Header list exceeds limit');
          return;
        }

        const path = typeof headers[':path'] === 'string' ? headers[':path'] : '';
        const httpMethod = typeof headers[':method'] === 'string' ? headers[':method'] : '';

        if (httpMethod !== 'POST') {
          sendTrailersOnly(GrpcStatus.UNIMPLEMENTED, 'gRPC requires HTTP POST');
          return;
        }
        if (!isGrpcContentType(headers['content-type'])) {
          sendTrailersOnly(GrpcStatus.INVALID_ARGUMENT, 'Expected content-type: application/grpc');
          return;
        }

        const route = routes.get(path);
        if (!route) {
          sendTrailersOnly(GrpcStatus.UNIMPLEMENTED, `Method not found: ${path.slice(0, 128)}`);
          return;
        }

        const kind: GrpcMethodKind = route.def.kind ?? 'unary';
        const ac = new AbortController();
        activeControllers.add(ac);
        const peerIp = session?.socket?.remoteAddress ?? '0.0.0.0';
        const rawTimeout = typeof headers['grpc-timeout'] === 'string' ? headers['grpc-timeout'] : undefined;
        const timeoutMs = parseGrpcTimeout(rawTimeout) ?? defaultTimeoutMs;
        const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
        const hostShutdown = options.shutdownSignal?.();

        const ctx: GrpcContext = {
          service: route.service,
          method: route.method,
          path,
          kind,
          metadata: extractMetadata(headers),
          responseMetadata: Object.create(null) as GrpcMetadata,
          trailers: Object.create(null) as GrpcMetadata,
          signal: ac.signal,
          ...(hostShutdown ? { shutdownSignal: hostShutdown } : {}),
          ...(deadline !== undefined ? { deadline } : {}),
          peerIp,
          state: {}
        };

        const ensureResponseStarted = (): void => {
          if (responseStarted || finished || stream.closed || stream.destroyed || stream.headersSent) return;
          responseStarted = true;
          stream.on('wantTrailers', () => {
            if (stream.closed || stream.destroyed) return;
            const outTrailers: http2.OutgoingHttpHeaders = {
              'grpc-status': String(trailerState.status)
            };
            if (trailerState.message) {
              outTrailers['grpc-message'] = encodeGrpcMessage(trailerState.message);
            }
            applyMetadata(outTrailers, ctx.trailers);
            if (trailerState.metadata) applyMetadata(outTrailers, trailerState.metadata);
            try {
              stream.sendTrailers(outTrailers);
            } catch {}
          });
          const outHeaders: http2.OutgoingHttpHeaders = {
            ':status': 200,
            'content-type': 'application/grpc'
          };
          applyMetadata(outHeaders, ctx.responseMetadata);
          try {
            stream.respond(outHeaders, { waitForTrailers: true });
          } catch {}
        };

        const abortByDeadline = (): void => {
          if (finished) return;
          timedOut = true;
          const err = new GrpcError(GrpcStatus.DEADLINE_EXCEEDED, 'Deadline exceeded');
          ac.abort(err);
          failStream(err);
        };

        const scheduleDeadline = (): void => {
          if (finished || deadline === undefined) return;
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            abortByDeadline();
            return;
          }
          const step = Math.min(remaining, MAX_TIMEOUT_MS);
          deadlineTimer = setTimeout(() => {
            deadlineTimer = undefined;
            if (finished) return;
            if (Date.now() >= deadline) {
              abortByDeadline();
            } else {
              scheduleDeadline();
            }
          }, step);
          deadlineTimer.unref?.();
        };

        if (deadline !== undefined) {
          scheduleDeadline();
        }

        const abortByCancel = (): void => {
          if (finished || timedOut) return;
          finished = true;
          cleanupTimer();
          ac.abort(new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
        };

        stream.on('error', () => {
          countRstOnce();
          abortByCancel();
        });
        stream.on('aborted', abortByCancel);
        stream.on('close', () => {
          if (!finished && !stream.writableEnded) {
            abortByCancel();
          } else {
            cleanupTimer();
          }
        });

        const writeReplyMessage = async (reply: any): Promise<boolean> => {
          if (finished || stream.closed || stream.destroyed || ac.signal.aborted) return false;
          const encoded = route.def.response.encode(reply);
          if (encoded.byteLength > maxMessageBytes) {
            throw new GrpcError(
              GrpcStatus.RESOURCE_EXHAUSTED,
              `Response message size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`
            );
          }
          const framed = frameGrpcMessage(encoded);
          ensureResponseStarted();
          return writeWithBackpressure(stream, framed, ac.signal);
        };

        const finishOk = (reply?: any): void => {
          if (finished || stream.closed || stream.destroyed) return;
          if (reply !== undefined) {
            // Encode and validate size BEFORE committing response headers or setting finished = true
            // so encoder failures propagate cleanly to failStream() as INTERNAL.
            const encoded = route.def.response.encode(reply);
            if (encoded.byteLength > maxMessageBytes) {
              throw new GrpcError(
                GrpcStatus.RESOURCE_EXHAUSTED,
                `Response message size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`
              );
            }
            const framed = frameGrpcMessage(encoded);
            ensureResponseStarted();
            finished = true;
            cleanupTimer();
            try {
              stream.end(framed);
            } catch {}
          } else {
            ensureResponseStarted();
            finished = true;
            cleanupTimer();
            try {
              stream.end();
            } catch {}
          }
        };

        const executeHandler = async (): Promise<void> => {
          if (finished || ac.signal.aborted || stream.closed || stream.destroyed) return;

          if (kind === 'bidi-stream') {
            ensureResponseStarted();
            const reqQueue = new AsyncQueue<any>(
              maxMessageBytes,
              () => {
                try {
                  if (!stream.closed && !stream.destroyed) stream.pause();
                } catch {}
              },
              () => {
                try {
                  if (!stream.closed && !stream.destroyed) stream.resume();
                } catch {}
              }
            );
            let streamError: unknown;
            const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
              try {
                reqQueue.push(decodeProtoSafe(route.def.request, payload, maxDepth), payload.byteLength);
              } catch (err) {
                streamError = err;
                reqQueue.fail(err);
              }
            });

            stream.on('data', (chunk: Uint8Array) => {
              if (finished || streamError !== undefined) return;
              try {
                decoder.push(chunk);
              } catch (err) {
                streamError = err;
                reqQueue.fail(err);
              }
            });
            stream.on('end', () => {
              if (streamError !== undefined) return;
              if (decoder.hasIncomplete()) {
                reqQueue.fail(new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Incomplete gRPC frame'));
              } else {
                reqQueue.end();
              }
            });
            stream.once('close', () => {
              if (!stream.readableEnded) {
                reqQueue.fail(ac.signal.reason ?? new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
              }
            });
            if (ac.signal.aborted || stream.closed || stream.destroyed) {
              reqQueue.fail(ac.signal.reason ?? new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
              return;
            }
            ac.signal.addEventListener('abort', () => reqQueue.fail(ac.signal.reason), { once: true });

            const result = await route.def.handler(reqQueue, ctx);
            if (isAsyncIterable<any>(result)) {
              for await (const item of result) {
                if (finished || ac.signal.aborted) break;
                const ok = await writeReplyMessage(item);
                if (!ok) break;
              }
            } else if (isIterable<any>(result)) {
              for (const item of result) {
                if (finished || ac.signal.aborted) break;
                const ok = await writeReplyMessage(item);
                if (!ok) break;
              }
            }
            if (streamError !== undefined) throw streamError;
            finishOk();
            return;
          }

          if (kind === 'client-stream') {
            const reqQueue = new AsyncQueue<any>(
              maxMessageBytes,
              () => {
                try {
                  if (!stream.closed && !stream.destroyed) stream.pause();
                } catch {}
              },
              () => {
                try {
                  if (!stream.closed && !stream.destroyed) stream.resume();
                } catch {}
              }
            );
            let streamError: unknown;
            const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
              try {
                reqQueue.push(decodeProtoSafe(route.def.request, payload, maxDepth), payload.byteLength);
              } catch (err) {
                streamError = err;
                reqQueue.fail(err);
              }
            });

            stream.on('data', (chunk: Uint8Array) => {
              if (finished || streamError !== undefined) return;
              try {
                decoder.push(chunk);
              } catch (err) {
                streamError = err;
                reqQueue.fail(err);
              }
            });
            stream.on('end', () => {
              if (streamError !== undefined) return;
              if (decoder.hasIncomplete()) {
                reqQueue.fail(new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Incomplete gRPC frame'));
              } else {
                reqQueue.end();
              }
            });
            stream.once('close', () => {
              if (!stream.readableEnded) {
                reqQueue.fail(ac.signal.reason ?? new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
              }
            });
            if (ac.signal.aborted || stream.closed || stream.destroyed) {
              reqQueue.fail(ac.signal.reason ?? new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
              return;
            }
            ac.signal.addEventListener('abort', () => reqQueue.fail(ac.signal.reason), { once: true });

            const reply = await route.def.handler(reqQueue, ctx);
            if (streamError !== undefined) throw streamError;
            finishOk(reply);
            return;
          }

          // Unary or server-stream: read single framed request
          const singlePayload = await new Promise<Uint8Array>((resolve, reject) => {
            let received: Uint8Array | undefined;
            let settled = false;
            const settleErr = (err: unknown): void => {
              if (settled) return;
              settled = true;
              reject(err);
            };
            if (finished || ac.signal.aborted || stream.closed || stream.destroyed) {
              settleErr(ac.signal.reason ?? new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
              return;
            }
            const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
              if (received !== undefined) {
                settleErr(new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Expected a single request message'));
                return;
              }
              received = payload;
            });
            stream.on('data', (chunk: Uint8Array) => {
              if (settled || finished) return;
              try {
                decoder.push(chunk);
              } catch (err) {
                settleErr(err);
              }
            });
            stream.on('end', () => {
              if (settled) return;
              if (decoder.hasIncomplete() || received === undefined) {
                settleErr(new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Incomplete gRPC request frame'));
                return;
              }
              settled = true;
              resolve(received);
            });
            stream.once('close', () => {
              if (!settled) {
                settleErr(ac.signal.reason ?? new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
              }
            });
            ac.signal.addEventListener('abort', () => settleErr(ac.signal.reason), { once: true });
          });

          if (finished || ac.signal.aborted || stream.closed || stream.destroyed) return;
          const reqObj = decodeProtoSafe(route.def.request, singlePayload, maxDepth);

          if (kind === 'server-stream') {
            ensureResponseStarted();
            const result = await route.def.handler(reqObj, ctx);
            if (isAsyncIterable<any>(result)) {
              for await (const item of result) {
                if (finished || ac.signal.aborted) break;
                const ok = await writeReplyMessage(item);
                if (!ok) break;
              }
            } else if (isIterable<any>(result)) {
              for (const item of result) {
                if (finished || ac.signal.aborted) break;
                const ok = await writeReplyMessage(item);
                if (!ok) break;
              }
            }
            finishOk();
            return;
          }

          const reply = await route.def.handler(reqObj, ctx);
          finishOk(reply);
        };

        try {
          // Run BareJS middleware gate (if mounted via grpc() plugin) before decoding body or calling handler
          if (options.authorize) {
            const auth = await options.authorize({ path, headers, peerIp, scheme });
            if (!auth.ok) {
              const mapped = httpStatusToGrpcStatus(auth.status);
              const msg = auth.status >= 500 && mapped === GrpcStatus.INTERNAL
                ? 'Internal error'
                : (auth.message ?? '');
              sendTrailersOnly(mapped, msg);
              return;
            }
            if (auth.user !== undefined) ctx.user = auth.user;
            if (auth.state) Object.assign(ctx.state, auth.state);
          }

          if (finished || ac.signal.aborted || stream.closed || stream.destroyed) return;

          let index = 0;
          const runNext = async (): Promise<void> => {
            if (finished || ac.signal.aborted || stream.closed || stream.destroyed) return;
            if (index < interceptors.length) {
              const fn = interceptors[index++]!;
              await fn(ctx, runNext);
              return;
            }
            await executeHandler();
          };
          await runNext();
        } catch (err) {
          failStream(err);
        } finally {
          cleanupTimer();
          activeControllers.delete(ac);
        }
      };

      http2Server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
        const task = handleStream(stream, headers);
        inFlight.add(task);
        task.finally(() => {
          inFlight.delete(task);
        });
      });

      await new Promise<void>((resolve, reject) => {
        http2Server.once('error', reject);
        const listenConfig: { port: number; host: string; reusePort?: boolean } = { port, host };
        if (reusePort) listenConfig.reusePort = true;
        http2Server.listen(listenConfig, () => {
          http2Server.removeListener('error', reject);
          http2Server.on('error', () => {});
          resolve();
        });
      });

      const addr = http2Server.address() as AddressInfo;
      const actualPort = addr.port;
      const actualHost = addr.address;

      const handle: GrpcListeningServer = {
        port: actualPort,
        host: actualHost,
        async stop(timeoutMs: number = drainTimeoutMs): Promise<void> {
          if (stopped) return;
          stopped = true;
          draining = true;
          activeHandles.delete(handle);

          const closePromise = new Promise<void>((resolve) => {
            http2Server.close(() => resolve());
          });

          for (const session of sessions) {
            try {
              if (!session.closed && !session.destroyed) {
                session.close();
              }
            } catch {}
          }

          if (inFlight.size > 0 && timeoutMs > 0) {
            await Promise.race([
              Promise.allSettled([...inFlight]),
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, timeoutMs);
                t.unref?.();
              })
            ]);
          }

          for (const ac of activeControllers) {
            if (!ac.signal.aborted) {
              ac.abort(new GrpcError(GrpcStatus.UNAVAILABLE, 'Server shutting down'));
            }
          }
          activeControllers.clear();

          for (const session of sessions) {
            try {
              session.destroy();
            } catch {}
          }
          sessions.clear();

          await Promise.race([
            closePromise,
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 200);
              t.unref?.();
            })
          ]);
        }
      };

      activeHandles.add(handle);
      return handle;
    },

    async stop(timeoutMs: number = drainTimeoutMs): Promise<void> {
      const list = [...activeHandles];
      activeHandles.clear();
      await Promise.all(list.map((h) => h.stop(timeoutMs)));
    }
  };

  return serverApi;
}
