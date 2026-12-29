import http2, { type ClientHttp2Session, type ClientHttp2Stream, type OutgoingHttpHeaders } from 'node:http2';
import { gzipSync } from 'node:zlib';
import { gunzipBounded } from './call';
import { DEFAULT_MAX_MESSAGE_BYTES, createGrpcFrameDecoder, frameGrpcMessage } from './framing';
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
  close(): Promise<void>;
};

function normalizeTarget(target: string, hasTls: boolean): URL {
  if (!target || typeof target !== 'string') {
    throw new TypeError('[BareJS gRPC] Client target must be a non-empty string');
  }
  const withScheme = /^https?:\/\//i.test(target) ? target : `${hasTls ? 'https' : 'http'}://${target}`;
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
  arm();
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

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private hasError = false;
  private error: unknown;

  public push(item: T): void {
    if (this.ended || this.hasError) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: item, done: false });
    else this.items.push(item);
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
    this.items.length = 0;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.hasError) return Promise.reject(this.error);
        if (this.ended) return Promise.resolve({ value: undefined as T, done: true });
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      }
    };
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
  let session: ClientHttp2Session | undefined;
  let closed = false;

  const getSession = (): ClientHttp2Session => {
    if (closed) {
      throw new GrpcError(GrpcStatus.CANCELLED, 'gRPC client has been closed');
    }
    if (session && !session.closed && !session.destroyed) {
      return session;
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
    const next = http2.connect(url.origin, connectOpts);
    next.on('error', () => {
      if (session === next) session = undefined;
    });
    next.on('close', () => {
      if (session === next) session = undefined;
    });
    session = next;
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
    onMessage: (msg: any) => void,
    onDone: (err?: GrpcError) => void
  ): ClientHttp2Stream => {
    const timeoutMs = callOpts?.timeoutMs ?? options.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new RangeError(`[BareJS gRPC] timeoutMs must be a positive finite number (got ${String(timeoutMs)})`);
    }
    if (callOpts?.signal?.aborted) {
      throw new GrpcError(GrpcStatus.CANCELLED, 'Call aborted');
    }

    const s = getSession();
    const req = s.request(buildHeaders(methodName, callOpts));
    let settled = false;
    let resEncoding: string | undefined;
    let finalStatus: { status: GrpcStatusCode; message: string } | undefined;

    const finish = (err?: GrpcError): void => {
      if (settled) return;
      settled = true;
      deadline?.cancel();
      callOpts?.signal?.removeEventListener('abort', onAbort);
      onDone(err);
    };

    const failStream = (err: GrpcError): void => {
      if (settled) return;
      try {
        if (!req.closed && !req.destroyed) req.close(http2.constants.NGHTTP2_CANCEL);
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

    const decoder = createGrpcFrameDecoder(
      maxMessageBytes,
      (payload, compressed) => {
        let data = payload;
        if (compressed) {
          if (resEncoding !== 'gzip') {
            throw new GrpcError(GrpcStatus.INTERNAL, 'Compressed response frame without grpc-encoding: gzip');
          }
          data = gunzipBounded(payload, maxMessageBytes);
        }
        onMessage(def.response.decode(data, { maxDepth }));
      },
      { allowCompressed: true }
    );

    req.on('response', (headers) => {
      const enc = headers['grpc-encoding'];
      if (enc !== undefined) {
        resEncoding = String(Array.isArray(enc) ? enc[0] : enc).trim().toLowerCase();
        if (resEncoding !== 'identity' && resEncoding !== 'gzip') {
          failStream(new GrpcError(GrpcStatus.UNIMPLEMENTED, `Unsupported response grpc-encoding: ${resEncoding}`));
          return;
        }
      }
      const st = statusFromHeaders(headers);
      if (st !== undefined) finalStatus = st;
    });

    req.on('trailers', (trailers) => {
      const st = statusFromHeaders(trailers);
      if (st !== undefined) finalStatus = st;
    });

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        decoder.push(chunk);
      } catch (err) {
        failStream(
          err instanceof GrpcError
            ? err
            : new GrpcError(GrpcStatus.INTERNAL, err instanceof Error ? err.message : 'Decode error')
        );
      }
    });

    req.on('end', () => {
      if (settled) return;
      if (finalStatus !== undefined) {
        if (finalStatus.status === GrpcStatus.OK) finish();
        else finish(new GrpcError(finalStatus.status, finalStatus.message));
      } else {
        finish(new GrpcError(GrpcStatus.UNKNOWN, 'Missing grpc-status trailer'));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      finish(new GrpcError(GrpcStatus.UNAVAILABLE, err?.message || 'gRPC transport error'));
    });

    return req;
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
    close(): Promise<void> {
      closed = true;
      const current = session;
      session = undefined;
      if (!current || current.closed || current.destroyed) return Promise.resolve();
      return new Promise<void>((resolve) => {
        current.close(() => resolve());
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
          let req: ClientHttp2Stream;
          try {
            req = openStream(
              methodName,
              def,
              callOpts,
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
            return;
          }
          req.end(frame);
        });
    } else if (kind === 'server-stream') {
      client[methodName] = (msg: any, callOpts?: GrpcCallOptions) => {
        const queue = new AsyncQueue<any>();
        let frame: Uint8Array;
        try {
          frame = encodeFrame(def.request, msg);
        } catch (err) {
          queue.fail(err);
          return queue;
        }
        try {
          const req = openStream(
            methodName,
            def,
            callOpts,
            (decoded) => queue.push(decoded),
            (err) => (err ? queue.fail(err) : queue.end())
          );
          req.end(frame);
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
          let req: ClientHttp2Stream;
          try {
            req = openStream(
              methodName,
              def,
              callOpts,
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
            return;
          }
          pumpRequests(req, def, input).catch(reject);
        });
    } else {
      client[methodName] = (input: AsyncIterable<any> | Iterable<any>, callOpts?: GrpcCallOptions) => {
        const queue = new AsyncQueue<any>();
        try {
          const req = openStream(
            methodName,
            def,
            callOpts,
            (decoded) => queue.push(decoded),
            (err) => (err ? queue.fail(err) : queue.end())
          );
          pumpRequests(req, def, input).catch((err) => queue.fail(err));
        } catch (err) {
          queue.fail(err);
        }
        return queue;
      };
    }
  }

  return client as GrpcClient<S['methods']>;
}
