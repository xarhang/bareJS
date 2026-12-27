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
  readonly deadline?: number;
  readonly peerIp: string;
  readonly state: Record<string, unknown>;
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

/** Options for `createGrpcServer()`. */
export interface GrpcServerOptions {
  /** Maximum decoded/buffered gRPC message payload size in bytes (default: `4 MiB`). */
  maxMessageBytes?: number;
  /** Maximum nested Proto3 message decoding depth (default: `32`). */
  maxDepth?: number;
  /** Maximum concurrent HTTP/2 streams per connection (default: `1000`). */
  maxConcurrentStreams?: number;
  /** Default call timeout in milliseconds when `grpc-timeout` is absent. */
  defaultTimeoutMs?: number;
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

function assertPositiveInt(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`[BareJS gRPC] ${name} must be a positive integer (got ${value})`);
  }
  return value;
}

function isGrpcContentType(header: string | string[] | undefined): boolean {
  if (typeof header !== 'string') return false;
  const semi = header.indexOf(';');
  const media = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
  return media === 'application/grpc' || media === 'application/grpc+proto';
}

function extractMetadata(headers: http2.IncomingHttpHeaders): GrpcMetadata {
  const out: GrpcMetadata = Object.create(null) as GrpcMetadata;
  for (const [key, value] of Object.entries(headers)) {
    if (key.startsWith(':') || value === undefined) continue;
    out[key.toLowerCase()] = value;
  }
  return out;
}

function applyMetadata(target: http2.OutgoingHttpHeaders, meta: GrpcMetadata): void {
  for (const [key, value] of Object.entries(meta)) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith(':') ||
      lower === 'content-type' ||
      lower === 'grpc-status' ||
      lower === 'grpc-message'
    ) {
      continue;
    }
    target[lower] = value;
  }
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return value !== null && typeof value === 'object' && Symbol.asyncIterator in (value as object);
}

function isIterable<T>(value: unknown): value is Iterable<T> {
  return value !== null && typeof value === 'object' && Symbol.iterator in (value as object);
}

/** Simple push-to-AsyncIterable queue for incremental client/bidi streaming. */
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private error: unknown = undefined;
  private hasError = false;

  public push(item: T): void {
    if (this.ended || this.hasError) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
    } else {
      this.buffer.push(item);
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
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift()!, done: false });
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
      },
      return: (): Promise<IteratorResult<T>> => {
        this.end();
        return Promise.resolve({ value: undefined as T, done: true });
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
      ...(err.metadata ? { metadata: err.metadata } : {})
    };
  }
  const isProd = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  const message = isProd
    ? 'Internal error'
    : err instanceof Error
      ? err.message
      : 'Internal error';
  return { status: GrpcStatus.INTERNAL, message };
}

/**
 * Creates a zero-dependency gRPC server backed by `node:http2`.
 * Supports unary, server-streaming, client-streaming, and bidirectional streaming RPCs
 * over cleartext HTTP/2 (h2c) or TLS (`h2` ALPN).
 */
export function createGrpcServer(options: GrpcServerOptions = {}): GrpcServer {
  const maxMessageBytes = assertPositiveInt('maxMessageBytes', options.maxMessageBytes, DEFAULT_MAX_MESSAGE_BYTES);
  const maxDepth = assertPositiveInt('maxDepth', options.maxDepth, DEFAULT_MAX_PROTO_DEPTH);
  const maxConcurrentStreams = assertPositiveInt('maxConcurrentStreams', options.maxConcurrentStreams, 1000);
  const defaultTimeoutMs = options.defaultTimeoutMs !== undefined
    ? assertPositiveInt('defaultTimeoutMs', options.defaultTimeoutMs, 30_000)
    : undefined;

  const interceptors: GrpcServerInterceptor[] = [];
  const services: Record<string, GrpcServiceDefinition> = {};
  const routes = new Map<string, { service: string; method: string; def: GrpcMethodDef<any, any> }>();
  const servers = new Set<http2.Http2Server | http2.Http2SecureServer>();
  const sessions = new Set<http2.ServerHttp2Session>();
  const inFlight = new Set<Promise<void>>();

  const serverApi: GrpcServer = {
    use(interceptor: GrpcServerInterceptor): GrpcServer {
      if (typeof interceptor !== 'function') {
        throw new TypeError('[BareJS gRPC] Interceptor must be a function');
      }
      interceptors.push(interceptor);
      return serverApi;
    },

    service(name: string, definition: GrpcServiceDefinition): GrpcServer {
      if (!name || typeof name !== 'string') {
        throw new TypeError('[BareJS gRPC] Service name must be a non-empty string');
      }
      services[name] = definition;
      for (const [methodName, def] of Object.entries(definition)) {
        if (!methodName || !def || typeof def.handler !== 'function') {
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
      const host = listenOpts.host ?? '0.0.0.0';
      const reusePort = listenOpts.reusePort === true;
      const baseOpts: http2.ServerOptions = {
        settings: { maxConcurrentStreams }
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
            allowHTTP1: false
          })
        : http2.createServer(baseOpts);

      http2Server.on('session', (session: http2.ServerHttp2Session) => {
        sessions.add(session);
        session.on('error', () => {});
        session.once('close', () => {
          sessions.delete(session);
        });
      });

      http2Server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
        const task = handleStream(stream, headers);
        inFlight.add(task);
        task.finally(() => {
          inFlight.delete(task);
        });
      });

      const handleStream = async (
        stream: http2.ServerHttp2Stream,
        headers: http2.IncomingHttpHeaders
      ): Promise<void> => {
        const path = typeof headers[':path'] === 'string' ? headers[':path'] : '';
        const httpMethod = typeof headers[':method'] === 'string' ? headers[':method'] : '';

        let finished = false;
        let timedOut = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        let responseStarted = false;
        const trailerState: { status: GrpcStatusCode; message: string; metadata?: GrpcMetadata } = {
          status: GrpcStatus.OK,
          message: ''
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

        const failStream = (err: unknown): void => {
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
          sendTrailersOnly(GrpcStatus.UNIMPLEMENTED, `Method not found: ${path}`);
          return;
        }

        const kind: GrpcMethodKind = route.def.kind ?? 'unary';
        const ac = new AbortController();
        const rawTimeout = typeof headers['grpc-timeout'] === 'string' ? headers['grpc-timeout'] : undefined;
        const timeoutMs = parseGrpcTimeout(rawTimeout) ?? defaultTimeoutMs;
        const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;

        const ctx: GrpcContext = {
          service: route.service,
          method: route.method,
          path,
          kind,
          metadata: extractMetadata(headers),
          responseMetadata: Object.create(null) as GrpcMetadata,
          trailers: Object.create(null) as GrpcMetadata,
          signal: ac.signal,
          ...(deadline !== undefined ? { deadline } : {}),
          peerIp: stream.session?.socket?.remoteAddress ?? '0.0.0.0',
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
          stream.respond(outHeaders, { waitForTrailers: true });
        };

        const abortByDeadline = (): void => {
          if (finished) return;
          timedOut = true;
          ac.abort(new GrpcError(GrpcStatus.DEADLINE_EXCEEDED, 'Deadline exceeded'));
          failStream(new GrpcError(GrpcStatus.DEADLINE_EXCEEDED, 'Deadline exceeded'));
        };

        if (timeoutMs !== undefined) {
          deadlineTimer = setTimeout(abortByDeadline, timeoutMs);
        }

        const abortByCancel = (): void => {
          if (finished || timedOut) return;
          finished = true;
          cleanupTimer();
          ac.abort(new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
        };

        stream.on('error', abortByCancel);
        stream.on('aborted', abortByCancel);
        stream.on('close', () => {
          if (!finished && !stream.writableEnded) {
            abortByCancel();
          } else {
            cleanupTimer();
          }
        });

        const writeReplyMessage = (reply: any): void => {
          if (finished || stream.closed || stream.destroyed) return;
          ensureResponseStarted();
          const encoded = route.def.response.encode(reply);
          if (encoded.byteLength > maxMessageBytes) {
            throw new GrpcError(
              GrpcStatus.RESOURCE_EXHAUSTED,
              `Response message size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`
            );
          }
          stream.write(frameGrpcMessage(encoded));
        };

        const finishOk = (reply?: any): void => {
          if (finished || stream.closed || stream.destroyed) return;
          ensureResponseStarted();
          finished = true;
          cleanupTimer();
          if (reply !== undefined) {
            const encoded = route.def.response.encode(reply);
            if (encoded.byteLength > maxMessageBytes) {
              trailerState.status = GrpcStatus.RESOURCE_EXHAUSTED;
              trailerState.message = `Response message size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`;
              stream.end();
              return;
            }
            stream.end(frameGrpcMessage(encoded));
          } else {
            stream.end();
          }
        };

        const executeHandler = async (): Promise<void> => {
          if (kind === 'bidi-stream') {
            ensureResponseStarted();
            const reqQueue = new AsyncQueue<any>();
            let streamError: unknown;
            const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
              try {
                reqQueue.push(route.def.request.decode(payload, { maxDepth }));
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
                reqQueue.fail(new GrpcError(GrpcStatus.INTERNAL, 'Incomplete gRPC frame'));
              } else {
                reqQueue.end();
              }
            });
            ac.signal.addEventListener('abort', () => reqQueue.fail(ac.signal.reason), { once: true });

            const result = await route.def.handler(reqQueue, ctx);
            if (isAsyncIterable<any>(result)) {
              for await (const item of result) {
                if (finished || ac.signal.aborted) break;
                writeReplyMessage(item);
              }
            } else if (isIterable<any>(result)) {
              for (const item of result) {
                if (finished || ac.signal.aborted) break;
                writeReplyMessage(item);
              }
            }
            finishOk();
            return;
          }

          if (kind === 'client-stream') {
            const reqQueue = new AsyncQueue<any>();
            let streamError: unknown;
            const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
              try {
                reqQueue.push(route.def.request.decode(payload, { maxDepth }));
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
                reqQueue.fail(new GrpcError(GrpcStatus.INTERNAL, 'Incomplete gRPC frame'));
              } else {
                reqQueue.end();
              }
            });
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
                settleErr(new GrpcError(GrpcStatus.INTERNAL, 'Incomplete gRPC request frame'));
                return;
              }
              settled = true;
              resolve(received);
            });
            ac.signal.addEventListener('abort', () => settleErr(ac.signal.reason), { once: true });
          });

          const reqObj = route.def.request.decode(singlePayload, { maxDepth });

          if (kind === 'server-stream') {
            ensureResponseStarted();
            const result = await route.def.handler(reqObj, ctx);
            if (isAsyncIterable<any>(result)) {
              for await (const item of result) {
                if (finished || ac.signal.aborted) break;
                writeReplyMessage(item);
              }
            } else if (isIterable<any>(result)) {
              for (const item of result) {
                if (finished || ac.signal.aborted) break;
                writeReplyMessage(item);
              }
            }
            finishOk();
            return;
          }

          const reply = await route.def.handler(reqObj, ctx);
          finishOk(reply);
        };

        try {
          let index = 0;
          const runNext = async (): Promise<void> => {
            if (index < interceptors.length) {
              const fn = interceptors[index++]!;
              await fn(ctx, runNext);
              return;
            }
            await executeHandler();
          };
          await runNext();
        } catch (err) {
          if (err instanceof GrpcError) {
            failStream(err);
          } else {
            failStream(err);
          }
        }
      };

      await new Promise<void>((resolve, reject) => {
        http2Server.once('error', reject);
        const listenConfig: { port: number; host: string; reusePort?: boolean } = { port, host };
        if (reusePort) listenConfig.reusePort = true;
        http2Server.listen(listenConfig, () => {
          http2Server.removeListener('error', reject);
          resolve();
        });
      });

      servers.add(http2Server);
      const addr = http2Server.address() as AddressInfo;
      const actualPort = addr.port;
      const actualHost = addr.address;

      const stopOne = async (timeoutMs: number = 5000): Promise<void> => {
        if (!servers.has(http2Server)) return;
        servers.delete(http2Server);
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
        if (inFlight.size > 0) {
          await Promise.race([
            Promise.allSettled([...inFlight]),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, timeoutMs);
              t.unref?.();
            })
          ]);
        }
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
      };

      return {
        port: actualPort,
        host: actualHost,
        stop: stopOne
      };
    },

    async stop(timeoutMs: number = 5000): Promise<void> {
      const list = [...servers];
      servers.clear();
      await Promise.all(
        list.map(async (srv) => {
          const closePromise = new Promise<void>((resolve) => {
            srv.close(() => resolve());
          });
          for (const session of sessions) {
            try {
              if (!session.closed && !session.destroyed) session.close();
            } catch {}
          }
          if (inFlight.size > 0) {
            await Promise.race([
              Promise.allSettled([...inFlight]),
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, timeoutMs);
                t.unref?.();
              })
            ]);
          }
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
        })
      );
    }
  };

  return serverApi;
}
