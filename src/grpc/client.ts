import http2, { type ClientHttp2Session, type ClientHttp2Stream, type OutgoingHttpHeaders } from 'node:http2';
import { gzipSync } from 'node:zlib';
import { gunzipBounded } from './call';
import { DEFAULT_MAX_MESSAGE_BYTES, createSizedFrameDecoder, frameGrpcMessage } from './framing';
import { DEFAULT_MAX_PROTO_DEPTH, type InferProto, type ProtoCodec } from './proto';
import { assertGrpcRuntime, type GrpcMethodKind } from './server';
import {
  GrpcError,
  GrpcStatus,
  decodeGrpcMessage,
  formatGrpcTimeout,
  type GrpcMetadata,
  type GrpcStatusCode
} from './status';

const MAX_TIMEOUT_MS = 2_147_483_647;
const GZIP_MIN_BYTES = 128;
/** Messages that wait for the app before the client stops reading. */
const MAX_QUEUED_ITEMS = 16;
const DEFAULT_CLOSE_TIMEOUT_MS = 5000;

const FORBIDDEN_CLIENT_METADATA = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'content-type',
  'content-length',
  'grpc-status',
  'grpc-message',
  'grpc-encoding',
  'grpc-accept-encoding',
  'grpc-timeout',
  'te',
  'host',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'proxy-connection',
  'http2-settings'
]);
const METADATA_KEY_RE = /^[a-z0-9._-]+$/;
const METADATA_ASCII_RE = /^[\x20-\x7e]*$/;
const METADATA_BIN_RE = /^[A-Za-z0-9+/=]*$/;

/** Method descriptor accepted by `createGrpcClient()` (works with `defineService()` or handler-less client definitions). */
export interface GrpcClientMethodDef<TReq = any, TRes = any> {
  readonly kind?: GrpcMethodKind;
  readonly request: ProtoCodec<TReq>;
  readonly response: ProtoCodec<TRes>;
}

/** Service descriptor shape accepted by `createGrpcClient()`. */
export interface GrpcClientService {
  readonly name: string;
  readonly methods: Record<string, GrpcClientMethodDef<any, any>>;
}

/** Optional TLS configuration for `https://` gRPC client connections. */
export interface GrpcClientTlsOptions {
  ca?: string | Uint8Array | Array<string | Uint8Array>;
  key?: string | Uint8Array;
  cert?: string | Uint8Array;
  rejectUnauthorized?: boolean;
  servername?: string;
}

/** Options for `createGrpcClient()`. */
export interface GrpcClientOptions {
  /** Default call timeout in milliseconds when omitted per call. */
  timeoutMs?: number;
  /** Default metadata headers sent with every call. */
  metadata?: GrpcMetadata;
  /** Maximum encoded/decompressed message size in bytes (default: `4 MiB`). */
  maxMessageBytes?: number;
  /** Maximum nested Proto3 decoding depth (default: `32`). */
  maxDepth?: number;
  /** Optional request compression algorithm (default: `'none'`). */
  compression?: 'none' | 'gzip';
  /** Optional TLS settings for `https://` targets. */
  tls?: GrpcClientTlsOptions;
}

/** Per-call options passed to generated `GrpcClient` methods. */
export interface GrpcCallOptions {
  /** Call timeout in milliseconds (overrides client default and sets `grpc-timeout`). */
  timeoutMs?: number;
  /** Additional metadata headers merged over client defaults. */
  metadata?: GrpcMetadata;
  /** AbortSignal that cancels the underlying HTTP/2 stream with `CANCELLED`. */
  signal?: AbortSignal;
}

type ClientMethodFn<D extends GrpcClientMethodDef<any, any>> =
  D['kind'] extends 'server-stream'
    ? (req: InferProto<D['request']>, options?: GrpcCallOptions) => AsyncIterable<InferProto<D['response']>>
    : D['kind'] extends 'client-stream'
      ? (
          req: AsyncIterable<InferProto<D['request']>> | Iterable<InferProto<D['request']>>,
          options?: GrpcCallOptions
        ) => Promise<InferProto<D['response']>>
      : D['kind'] extends 'bidi-stream'
        ? (
            req: AsyncIterable<InferProto<D['request']>> | Iterable<InferProto<D['request']>>,
            options?: GrpcCallOptions
          ) => AsyncIterable<InferProto<D['response']>>
        : (req: InferProto<D['request']>, options?: GrpcCallOptions) => Promise<InferProto<D['response']>>;

/** Strongly-typed gRPC client inferred from a `GrpcClientService`. */
export type GrpcClient<M extends Record<string, GrpcClientMethodDef<any, any>>> = {
  readonly [K in keyof M]: ClientMethodFn<M[K]>;
} & {
  /** Waits for the open calls, for up to `timeoutMs` (default: `5000`), then cancels them and closes the connection. */
  close(timeoutMs?: number): Promise<void>;
};

function normalizeTarget(target: string, hasTls: boolean): URL {
  if (!target || typeof target !== 'string') {
    throw new TypeError('[BareJS gRPC] Client target must be a non-empty string');
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `${hasTls ? 'https' : 'http'}://${target}`;
  const url = new URL(withScheme);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RangeError(`[BareJS gRPC] Unsupported client protocol "${url.protocol}" (use http:// or https://)`);
  }
  return url;
}

function appendMetadata(target: OutgoingHttpHeaders, meta: GrpcMetadata | undefined): void {
  if (!meta) return;
  for (const [key, value] of Object.entries(meta)) {
    const name = key.toLowerCase();
    if (FORBIDDEN_CLIENT_METADATA.has(name) || !METADATA_KEY_RE.test(name)) continue;
    const re = name.endsWith('-bin') ? METADATA_BIN_RE : METADATA_ASCII_RE;
    const values = (Array.isArray(value) ? value : [value]).filter(
      (v): v is string => typeof v === 'string' && re.test(v)
    );
    if (values.length === 1) target[name] = values[0];
    else if (values.length > 1) target[name] = values;
  }
}

function statusFromHeaders(
  headers: Record<string, string | string[] | undefined>
): { status: GrpcStatusCode; message: string } | undefined {
  const rawStatus = headers['grpc-status'];
  if (rawStatus === undefined) return undefined;
  const parsed = Number(Array.isArray(rawStatus) ? rawStatus[0] : rawStatus);
  const status = (Number.isInteger(parsed) && parsed >= 0 && parsed <= 16 ? parsed : GrpcStatus.UNKNOWN) as GrpcStatusCode;
  const rawMsg = headers['grpc-message'];
  const message = rawMsg !== undefined ? decodeGrpcMessage(String(Array.isArray(rawMsg) ? rawMsg[0] : rawMsg)) : '';
  return { status, message };
}

function startDeadlineTimer(endsAt: number, onExpire: () => void): { cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const arm = (): void => {
    if (cancelled) return;
    const left = endsAt - performance.now();
    if (left <= 0) {
      onExpire();
      return;
    }
    timer = setTimeout(arm, Math.min(Math.ceil(left), MAX_TIMEOUT_MS));
    timer.unref?.();
  };
  // Never at once, however short the time is: the caller has not got the timer yet
  timer = setTimeout(arm, Math.min(Math.max(1, Math.ceil(endsAt - performance.now())), MAX_TIMEOUT_MS));
  timer.unref?.();
  return {
    cancel(): void {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }
  };
}

/** The messages of a server for an app that may be slower than it. */
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: Array<{ item: T; bytes: number }> = [];
  private readonly waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private hasError = false;
  private error: unknown;
  private queuedBytes = 0;
  /** Set once the call has started. */
  public call: OpenCall | undefined = undefined;

  public constructor(private readonly maxQueuedBytes: number) {}

  public push(item: T, bytes: number): void {
    if (this.ended || this.hasError) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.items.push({ item, bytes });
    this.queuedBytes += bytes;
  }

  public isFull(): boolean {
    return this.items.length >= MAX_QUEUED_ITEMS || this.queuedBytes >= this.maxQueuedBytes;
  }

  public end(): void {
    if (this.ended || this.hasError) return;
    this.ended = true;
    for (const w of this.waiters.splice(0)) w.resolve({ value: undefined as T, done: true });
  }

  public fail(err: unknown): void {
    if (this.ended || this.hasError) return;
    this.hasError = true;
    this.error = err;
    this.clear();
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  private clear(): void {
    this.items.length = 0;
    this.queuedBytes = 0;
  }

  /** The app reads no more: a `break`, `return` or `throw` in its loop. */
  private leave(): void {
    this.end();
    this.clear();
    this.call?.cancel(new GrpcError(GrpcStatus.CANCELLED, 'The app stopped reading'));
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const entry = this.items.shift();
        if (entry !== undefined) {
          this.queuedBytes -= entry.bytes;
          if (this.items.length <= MAX_QUEUED_ITEMS >> 1 && this.queuedBytes <= this.maxQueuedBytes >> 1) {
            this.call?.resume();
          }
          return Promise.resolve({ value: entry.item, done: false });
        }
        if (this.hasError) return Promise.reject(this.error);
        if (this.ended) return Promise.resolve({ value: undefined as T, done: true });
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
      return: (): Promise<IteratorResult<T>> => {
        this.leave();
        return Promise.resolve({ value: undefined as T, done: true });
      }
    };
  }
}

/** A call that has started. */
interface Connection {
  readonly session: ClientHttp2Session;
  /** The first call went out. Those after it wait until the server says how many streams it takes. */
  used: boolean;
  /** Calls that wait for the settings of the server; undefined once they came, or the connection is lost. */
  waiting: Array<() => void> | undefined;
  error?: string;
}

interface OpenCall {
  /** Reads on after `isFull` was true. */
  resume(): void;
  cancel(err: GrpcError): void;
}

/** The status for an answer that is not from a gRPC server, such as an error page of a proxy. */
function statusFromHttp(httpStatus: number): GrpcStatusCode {
  switch (httpStatus) {
    case 400: return GrpcStatus.INTERNAL;
    case 401: return GrpcStatus.UNAUTHENTICATED;
    case 403: return GrpcStatus.PERMISSION_DENIED;
    case 404: return GrpcStatus.UNIMPLEMENTED;
    case 429:
    case 502:
    case 503:
    case 504: return GrpcStatus.UNAVAILABLE;
    default: return GrpcStatus.UNKNOWN;
  }
}

/**
 * Creates a zero-dependency, strongly-typed gRPC client over `node:http2`
 * that reuses the same `defineService()` and `proto.message()` definitions as the server.
 */
export function createGrpcClient<S extends GrpcClientService>(
  target: string,
  service: S,
  options: GrpcClientOptions = {}
): GrpcClient<S['methods']> {
  assertGrpcRuntime();

  if (!service || !service.name || !service.methods || typeof service.methods !== 'object') {
    throw new TypeError('[BareJS gRPC] createGrpcClient() requires a valid service definition');
  }
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  if (!Number.isInteger(maxMessageBytes) || maxMessageBytes <= 0) {
    throw new RangeError(`[BareJS gRPC] maxMessageBytes must be a positive integer (got ${String(maxMessageBytes)})`);
  }
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_PROTO_DEPTH;
  if (!Number.isInteger(maxDepth) || maxDepth <= 0) {
    throw new RangeError(`[BareJS gRPC] maxDepth must be a positive integer (got ${String(maxDepth)})`);
  }
  const compression = options.compression ?? 'none';
  if (compression !== 'none' && compression !== 'gzip') {
    throw new RangeError(`[BareJS gRPC] compression must be 'none' or 'gzip' (got ${String(compression)})`);
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new RangeError(`[BareJS gRPC] timeoutMs must be a positive finite number (got ${String(options.timeoutMs)})`);
  }

  const url = normalizeTarget(target, options.tls !== undefined);
  let connection: Connection | undefined;
  let closed = false;
  const openCalls = new Set<OpenCall>();
  /** Set by `close()`: what to do after the last call. */
  let afterLastCall: (() => void) | undefined;

  const getConnection = (): Connection => {
    if (closed) {
      throw new GrpcError(GrpcStatus.CANCELLED, 'gRPC client has been closed');
    }
    if (connection && !connection.session.closed && !connection.session.destroyed) {
      return connection;
    }
    const toPem = (v: string | Uint8Array): string | Buffer =>
      typeof v === 'string' ? v : Buffer.from(v);
    const connectOpts: http2.SecureClientSessionOptions | undefined =
      url.protocol === 'https:'
        ? {
            ...(options.tls?.ca !== undefined
              ? { ca: Array.isArray(options.tls.ca) ? options.tls.ca.map(toPem) : toPem(options.tls.ca) }
              : {}),
            ...(options.tls?.key !== undefined ? { key: toPem(options.tls.key) } : {}),
            ...(options.tls?.cert !== undefined ? { cert: toPem(options.tls.cert) } : {}),
            ...(options.tls?.rejectUnauthorized !== undefined
              ? { rejectUnauthorized: options.tls.rejectUnauthorized }
              : {}),
            ...(options.tls?.servername !== undefined ? { servername: options.tls.servername } : {})
          }
        : undefined;
    const next: Connection = { session: http2.connect(url.origin, connectOpts), used: false, waiting: [] };
    const release = (): void => {
      const calls = next.waiting;
      next.waiting = undefined;
      for (const open of calls ?? []) open();
    };
    const lost = (err?: Error): void => {
      if (connection === next) connection = undefined;
      next.error ??= err?.message;
      release();
    };
    next.session.once('remoteSettings', release);
    next.session.on('error', lost);
    next.session.on('close', () => lost());
    connection = next;
    return next;
  };

  const encodeFrame = (codec: ProtoCodec<any>, msg: unknown): Uint8Array => {
    const encoded = codec.encode(msg);
    if (encoded.byteLength > maxMessageBytes) {
      throw new GrpcError(
        GrpcStatus.RESOURCE_EXHAUSTED,
        `Request message size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`
      );
    }
    if (compression === 'gzip' && encoded.byteLength >= GZIP_MIN_BYTES) {
      const zipped = gzipSync(encoded);
      if (zipped.byteLength < encoded.byteLength) {
        return frameGrpcMessage(zipped, true);
      }
    }
    return frameGrpcMessage(encoded, false);
  };

  const buildHeaders = (methodName: string, callOpts?: GrpcCallOptions): OutgoingHttpHeaders => {
    const headers: OutgoingHttpHeaders = {
      ':method': 'POST',
      ':path': `/${service.name}/${methodName}`,
      'content-type': 'application/grpc',
      te: 'trailers',
      'grpc-accept-encoding': 'identity,gzip'
    };
    if (compression === 'gzip') {
      headers['grpc-encoding'] = 'gzip';
    }
    const timeoutMs = callOpts?.timeoutMs ?? options.timeoutMs;
    if (timeoutMs !== undefined) {
      headers['grpc-timeout'] = formatGrpcTimeout(timeoutMs);
    }
    appendMetadata(headers, options.metadata);
    appendMetadata(headers, callOpts?.metadata);
    return headers;
  };

  const openStream = (
    methodName: string,
    def: GrpcClientMethodDef<any, any>,
    callOpts: GrpcCallOptions | undefined,
    start: (req: ClientHttp2Stream) => void,
    onMessage: (msg: any, bytes: number) => void,
    onDone: (err?: GrpcError) => void,
    isFull: () => boolean = () => false
  ): OpenCall => {
    const timeoutMs = callOpts?.timeoutMs ?? options.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new RangeError(`[BareJS gRPC] timeoutMs must be a positive finite number (got ${String(timeoutMs)})`);
    }
    if (callOpts?.signal?.aborted) {
      throw new GrpcError(GrpcStatus.CANCELLED, 'Call aborted');
    }

    const headers = buildHeaders(methodName, callOpts);
    const link = getConnection();
    const s = link.session;
    let req: ClientHttp2Stream | undefined;
    let settled = false;
    let resEncoding: string | undefined;
    let finalStatus: { status: GrpcStatusCode; message: string } | undefined;
    let httpStatus: number | undefined;
    /** The server has sent all it had. */
    let ended = false;

    const finish = (err?: GrpcError): void => {
      if (settled) return;
      settled = true;
      deadline?.cancel();
      callOpts?.signal?.removeEventListener('abort', onAbort);
      openCalls.delete(call);
      onDone(err);
      if (openCalls.size === 0) afterLastCall?.();
    };

    const failStream = (err: GrpcError): void => {
      if (settled) return;
      try {
        if (req && !req.closed && !req.destroyed) req.close(http2.constants.NGHTTP2_CANCEL);
      } catch {}
      finish(err);
    };

    const onAbort = (): void => {
      failStream(new GrpcError(GrpcStatus.CANCELLED, 'Call cancelled by AbortSignal'));
    };
    callOpts?.signal?.addEventListener('abort', onAbort, { once: true });

    const deadline =
      timeoutMs !== undefined
        ? startDeadlineTimer(performance.now() + timeoutMs, () => {
            failStream(new GrpcError(GrpcStatus.DEADLINE_EXCEEDED, 'Deadline exceeded'));
          })
        : undefined;

    const decoder = createSizedFrameDecoder(
      maxMessageBytes,
      (payload, compressed) => {
        let data = payload;
        if (compressed) {
          // The messages of one frame can be far larger than the frame
          if (isFull()) return false;
          if (resEncoding !== 'gzip') {
            throw new GrpcError(GrpcStatus.INTERNAL, 'Compressed response frame without grpc-encoding: gzip');
          }
          data = gunzipBounded(payload, maxMessageBytes);
        }
        onMessage(def.response.decode(data, { maxDepth }), data.byteLength);
      },
      { allowCompressed: true }
    );

    const read = (work: () => void): void => {
      try {
        work();
      } catch (err) {
        failStream(
          err instanceof GrpcError
            ? err
            : new GrpcError(GrpcStatus.INTERNAL, err instanceof Error ? err.message : 'Decode error')
        );
      }
      if (!settled && isFull()) req?.pause();
    };

    /** Once the server has sent all, and the app has room for the rest of it. */
    const settle = (): void => {
      if (settled || !ended || (isFull() && decoder.hasIncomplete())) return;
      if (finalStatus === undefined) {
        if (httpStatus !== undefined && httpStatus !== 200) {
          finish(new GrpcError(statusFromHttp(httpStatus), `The server answered with HTTP status ${httpStatus}`));
        } else if (s.closed || s.destroyed || req?.rstCode !== http2.constants.NGHTTP2_NO_ERROR) {
          finish(new GrpcError(GrpcStatus.UNAVAILABLE, 'The connection was lost before the call ended'));
        } else finish(new GrpcError(GrpcStatus.UNKNOWN, 'Missing grpc-status trailer'));
      } else if (finalStatus.status !== GrpcStatus.OK) {
        finish(new GrpcError(finalStatus.status, finalStatus.message));
      } else if (decoder.hasIncomplete()) {
        finish(new GrpcError(GrpcStatus.INTERNAL, 'The last message is incomplete'));
      } else finish();
    };

    const listen = (stream: ClientHttp2Stream): void => {
      stream.on('response', (reply) => {
        const enc = reply['grpc-encoding'];
        if (enc !== undefined) {
          resEncoding = String(Array.isArray(enc) ? enc[0] : enc).trim().toLowerCase();
          if (resEncoding !== 'identity' && resEncoding !== 'gzip') {
            failStream(new GrpcError(GrpcStatus.UNIMPLEMENTED, `Unsupported response grpc-encoding: ${resEncoding}`));
            return;
          }
        }
        const st = statusFromHeaders(reply);
        if (st !== undefined) finalStatus = st;
        httpStatus = Number(reply[':status']);
      });

      stream.on('trailers', (trailers) => {
        const st = statusFromHeaders(trailers);
        if (st !== undefined) finalStatus = st;
      });

      stream.on('data', (chunk: Buffer) => {
        // The page of a proxy is no gRPC message
        if (settled || (httpStatus !== 200 && httpStatus !== undefined)) return;
        read(() => decoder.push(chunk));
      });

      stream.on('end', () => {
        ended = true;
        // A connection that was lost looks like an end first
        if (finalStatus === undefined) setImmediate(settle);
        else settle();
      });

      stream.on('error', (err) => {
        if (settled) return;
        finish(new GrpcError(GrpcStatus.UNAVAILABLE, err?.message || 'gRPC transport error'));
      });

      stream.on('close', () => {
        if (settled || ended) return;
        finish(new GrpcError(GrpcStatus.UNAVAILABLE, 'The connection was lost before the call ended'));
      });
    };

    const call: OpenCall = {
      resume(): void {
        if (settled) return;
        if (decoder.size() > 0) read(() => decoder.resume());
        if (settled || isFull()) return;
        settle();
        if (!settled && !ended) req?.resume();
      },
      cancel: failStream
    };
    openCalls.add(call);

    const open = (): void => {
      if (settled) return;
      if (s.closed || s.destroyed) {
        finish(new GrpcError(GrpcStatus.UNAVAILABLE, link.error || 'The connection was lost before the call ended'));
        return;
      }
      try {
        req = s.request(headers);
        listen(req);
        start(req);
      } catch (err) {
        finish(err as GrpcError);
      }
    };
    // A server refuses the streams over its limit, and the client learns this limit only from its first frame
    if (link.used && link.waiting) link.waiting.push(open);
    else {
      link.used = true;
      open();
    }
    return call;
  };

  const pumpRequests = async (
    req: ClientHttp2Stream,
    def: GrpcClientMethodDef<any, any>,
    input: AsyncIterable<any> | Iterable<any>
  ): Promise<void> => {
    try {
      for await (const msg of input as AsyncIterable<any>) {
        if (req.closed || req.destroyed) break;
        const frame = encodeFrame(def.request, msg);
        const ok = req.write(frame);
        if (!ok && !req.closed && !req.destroyed) {
          await new Promise<void>((resolve) => {
            const done = () => {
              req.off('drain', done);
              req.off('close', done);
              resolve();
            };
            req.on('drain', done);
            req.on('close', done);
          });
        }
      }
      if (!req.closed && !req.destroyed) req.end();
    } catch (err) {
      try {
        if (!req.closed && !req.destroyed) req.close(http2.constants.NGHTTP2_CANCEL);
      } catch {}
      throw err;
    }
  };

  const client: Record<string, any> = {
    async close(timeoutMs: number = DEFAULT_CLOSE_TIMEOUT_MS): Promise<void> {
      closed = true;
      const link = connection;
      connection = undefined;
      if (!link || link.session.closed || link.session.destroyed) return;
      const current = link.session;
      await new Promise<void>((resolve) => {
        const cut = (): void => {
          for (const call of [...openCalls]) call.cancel(new GrpcError(GrpcStatus.CANCELLED, 'gRPC client has been closed'));
          // After the resets of these calls
          setImmediate(() => current.destroy());
        };
        const timer = timeoutMs > 0 ? setTimeout(cut, Math.min(timeoutMs, MAX_TIMEOUT_MS)) : undefined;
        current.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        // A session that closes sends no new streams, and some calls may still wait for their turn
        if (openCalls.size > 0) afterLastCall = () => current.close();
        else current.close();
        if (timer === undefined) cut();
      });
    }
  };

  for (const [methodName, def] of Object.entries(service.methods)) {
    const kind = def.kind ?? 'unary';
    if (kind === 'unary') {
      client[methodName] = (msg: any, callOpts?: GrpcCallOptions) =>
        new Promise<any>((resolve, reject) => {
          let frame: Uint8Array;
          try {
            frame = encodeFrame(def.request, msg);
          } catch (err) {
            reject(err);
            return;
          }
          let reply: any;
          let gotReply = false;
          try {
            openStream(
              methodName,
              def,
              callOpts,
              (req) => req.end(frame),
              (decoded) => {
                reply = decoded;
                gotReply = true;
              },
              (err) => {
                if (err) reject(err);
                else if (!gotReply) reject(new GrpcError(GrpcStatus.INTERNAL, 'Empty unary response'));
                else resolve(reply);
              }
            );
          } catch (err) {
            reject(err);
          }
        });
    } else if (kind === 'server-stream') {
      client[methodName] = (msg: any, callOpts?: GrpcCallOptions) => {
        const queue = new AsyncQueue<any>(maxMessageBytes);
        let frame: Uint8Array;
        try {
          frame = encodeFrame(def.request, msg);
        } catch (err) {
          queue.fail(err);
          return queue;
        }
        try {
          queue.call = openStream(
            methodName,
            def,
            callOpts,
            (req) => req.end(frame),
            (decoded, bytes) => queue.push(decoded, bytes),
            (err) => (err ? queue.fail(err) : queue.end()),
            () => queue.isFull()
          );
        } catch (err) {
          queue.fail(err);
        }
        return queue;
      };
    } else if (kind === 'client-stream') {
      client[methodName] = (input: AsyncIterable<any> | Iterable<any>, callOpts?: GrpcCallOptions) =>
        new Promise<any>((resolve, reject) => {
          let reply: any;
          let gotReply = false;
          try {
            openStream(
              methodName,
              def,
              callOpts,
              (req) => void pumpRequests(req, def, input).catch(reject),
              (decoded) => {
                reply = decoded;
                gotReply = true;
              },
              (err) => {
                if (err) reject(err);
                else if (!gotReply) reject(new GrpcError(GrpcStatus.INTERNAL, 'Empty client-stream response'));
                else resolve(reply);
              }
            );
          } catch (err) {
            reject(err);
          }
        });
    } else {
      client[methodName] = (input: AsyncIterable<any> | Iterable<any>, callOpts?: GrpcCallOptions) => {
        const queue = new AsyncQueue<any>(maxMessageBytes);
        try {
          queue.call = openStream(
            methodName,
            def,
            callOpts,
            (req) => void pumpRequests(req, def, input).catch((err) => queue.fail(err)),
            (decoded, bytes) => queue.push(decoded, bytes),
            (err) => (err ? queue.fail(err) : queue.end()),
            () => queue.isFull()
          );
        } catch (err) {
          queue.fail(err);
        }
        return queue;
      };
    }
  }

  return client as GrpcClient<S['methods']>;
}
