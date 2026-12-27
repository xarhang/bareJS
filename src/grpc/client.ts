import http2 from 'node:http2';
import { DEFAULT_MAX_MESSAGE_BYTES, createGrpcFrameDecoder, frameGrpcMessage } from './framing';
import { DEFAULT_MAX_PROTO_DEPTH, type InferProto, type ProtoCodec } from './proto';
import type { GrpcMethodDef, GrpcServiceDefinition } from './server';
import {
  GrpcError,
  GrpcStatus,
  decodeGrpcMessage,
  formatGrpcTimeout,
  type GrpcMetadata,
  type GrpcStatusCode
} from './status';

/** TLS options for `createGrpcClient()`. */
export interface GrpcClientTlsOptions {
  ca?: string | Uint8Array | Array<string | Uint8Array>;
  cert?: string | Uint8Array;
  key?: string | Uint8Array;
  servername?: string;
  rejectUnauthorized?: boolean;
}

/** Options for `createGrpcClient()`. */
export interface GrpcClientOptions<TServices extends Record<string, GrpcServiceDefinition> = Record<string, GrpcServiceDefinition>> {
  /** Default call timeout in milliseconds. */
  timeoutMs?: number;
  /** Default metadata headers sent with every call. */
  metadata?: GrpcMetadata;
  /** Maximum decoded response payload size in bytes (default: `4 MiB`). */
  maxMessageBytes?: number;
  /** Maximum nested Proto3 message decoding depth (default: `32`). */
  maxDepth?: number;
  /** TLS options when connecting to an `https://` target. */
  tls?: GrpcClientTlsOptions;
  /** Optional service definitions used to build typed `client.services` proxies. */
  services?: TServices;
}

/** Per-call options passed to gRPC client methods. */
export interface GrpcCallOptions {
  /** Metadata headers sent on this call. */
  metadata?: GrpcMetadata;
  /** Call timeout in milliseconds (overrides client default). */
  timeoutMs?: number;
  /** AbortSignal to cancel the in-flight HTTP/2 stream. */
  signal?: AbortSignal;
}

/** Handle for a client-streaming gRPC call. */
export interface GrpcClientStream<TReq, TRes> {
  send(message: TReq): void;
  end(): Promise<TRes>;
  cancel(): void;
}

/** Handle for a bidirectional streaming gRPC call. */
export interface GrpcBidiStream<TReq, TRes> extends AsyncIterable<TRes> {
  send(message: TReq): void;
  end(): void;
  cancel(): void;
}

type MethodClientFn<M extends GrpcMethodDef<any, any>> = M['kind'] extends 'server-stream'
  ? (req: InferProto<M['request']>, options?: GrpcCallOptions) => AsyncIterable<InferProto<M['response']>>
  : M['kind'] extends 'client-stream'
    ? (options?: GrpcCallOptions) => GrpcClientStream<InferProto<M['request']>, InferProto<M['response']>>
    : M['kind'] extends 'bidi-stream'
      ? (options?: GrpcCallOptions) => GrpcBidiStream<InferProto<M['request']>, InferProto<M['response']>>
      : (req: InferProto<M['request']>, options?: GrpcCallOptions) => Promise<InferProto<M['response']>>;

/** Typed service proxy map built from `options.services`. */
export type GrpcServiceClient<TServices extends Record<string, GrpcServiceDefinition>> = {
  [S in keyof TServices]: {
    [M in keyof TServices[S]]: MethodClientFn<TServices[S][M]>;
  };
};

/** Zero-dependency typed gRPC client backed by `node:http2`. */
export interface GrpcClient<TServices extends Record<string, GrpcServiceDefinition> = Record<string, GrpcServiceDefinition>> {
  unary<TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    request: TReq,
    options?: GrpcCallOptions
  ): Promise<TRes>;
  serverStream<TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    request: TReq,
    options?: GrpcCallOptions
  ): AsyncIterable<TRes>;
  clientStream<TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    options?: GrpcCallOptions
  ): GrpcClientStream<TReq, TRes>;
  bidiStream<TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    options?: GrpcCallOptions
  ): GrpcBidiStream<TReq, TRes>;
  readonly services: GrpcServiceClient<TServices>;
  close(): Promise<void>;
}

function assertPositiveInt(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`[BareJS gRPC] ${name} must be a positive integer (got ${value})`);
  }
  return value;
}

function toStatusError(
  headersOrTrailers: http2.IncomingHttpHeaders,
  rawStatus: string | string[] | undefined
): GrpcError | undefined {
  const statusStr = Array.isArray(rawStatus) ? rawStatus[0] : rawStatus;
  if (statusStr === undefined) return undefined;
  const code = Number(statusStr);
  if (code === GrpcStatus.OK) return undefined;
  const rawMsg = headersOrTrailers['grpc-message'];
  const msgStr = Array.isArray(rawMsg) ? rawMsg[0] : rawMsg;
  const details = msgStr ? decodeGrpcMessage(msgStr) : '';
  const safeCode = Number.isInteger(code) && code >= 0 && code <= 16
    ? (code as GrpcStatusCode)
    : GrpcStatus.UNKNOWN;
  return new GrpcError(safeCode, details);
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private hasError = false;
  private error: unknown = undefined;

  public push(item: T): void {
    if (this.ended || this.hasError) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: item, done: false });
    else this.buffer.push(item);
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
 * Creates a zero-dependency typed gRPC client backed by a persistent `node:http2` session.
 */
export function createGrpcClient<
  TServices extends Record<string, GrpcServiceDefinition> = Record<string, GrpcServiceDefinition>
>(
  target: string,
  options: GrpcClientOptions<TServices> = {}
): GrpcClient<TServices> {
  if (!target || typeof target !== 'string') {
    throw new TypeError('[BareJS gRPC] Client target URL must be a non-empty string');
  }
  const url = new URL(target);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`[BareJS gRPC] Unsupported target protocol "${url.protocol}". Use http:// or https://`);
  }

  const maxMessageBytes = assertPositiveInt('maxMessageBytes', options.maxMessageBytes, DEFAULT_MAX_MESSAGE_BYTES);
  const maxDepth = assertPositiveInt('maxDepth', options.maxDepth, DEFAULT_MAX_PROTO_DEPTH);
  const defaultTimeoutMs = options.timeoutMs !== undefined
    ? assertPositiveInt('timeoutMs', options.timeoutMs, 30_000)
    : undefined;
  const defaultMetadata = options.metadata ?? {};

  let session: http2.ClientHttp2Session | undefined;
  let closed = false;

  const getSession = (): http2.ClientHttp2Session => {
    if (closed) {
      throw new GrpcError(GrpcStatus.UNAVAILABLE, 'gRPC client is closed');
    }
    if (session && !session.closed && !session.destroyed) {
      return session;
    }
    const toPem = (v: string | Uint8Array): string | Buffer =>
      typeof v === 'string' ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    const connectOpts: http2.SecureClientSessionOptions = {};
    if (url.protocol === 'https:' && options.tls) {
      if (options.tls.ca !== undefined) {
        connectOpts.ca = Array.isArray(options.tls.ca) ? options.tls.ca.map(toPem) : toPem(options.tls.ca);
      }
      if (options.tls.cert !== undefined) connectOpts.cert = toPem(options.tls.cert);
      if (options.tls.key !== undefined) connectOpts.key = toPem(options.tls.key);
      if (options.tls.servername !== undefined) connectOpts.servername = options.tls.servername;
      if (options.tls.rejectUnauthorized !== undefined) {
        connectOpts.rejectUnauthorized = options.tls.rejectUnauthorized;
      }
    }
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

  const buildHeaders = (path: string, callOpts?: GrpcCallOptions): http2.OutgoingHttpHeaders => {
    const headers: http2.OutgoingHttpHeaders = {
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/grpc',
      te: 'trailers'
    };
    const timeoutMs = callOpts?.timeoutMs ?? defaultTimeoutMs;
    if (timeoutMs !== undefined) {
      headers['grpc-timeout'] = formatGrpcTimeout(timeoutMs);
    }
    for (const [k, v] of Object.entries(defaultMetadata)) {
      const lower = k.toLowerCase();
      if (!lower.startsWith(':')) headers[lower] = v;
    }
    if (callOpts?.metadata) {
      for (const [k, v] of Object.entries(callOpts.metadata)) {
        const lower = k.toLowerCase();
        if (!lower.startsWith(':')) headers[lower] = v;
      }
    }
    return headers;
  };

  const attachAbort = (
    stream: http2.ClientHttp2Stream,
    signal: AbortSignal | undefined,
    onAbort: (err: GrpcError) => void
  ): (() => void) => {
    if (!signal) return () => {};
    const handler = (): void => {
      const err = new GrpcError(GrpcStatus.CANCELLED, 'Call cancelled by AbortSignal');
      onAbort(err);
      try {
        if (!stream.closed && !stream.destroyed) {
          stream.close(http2.constants.NGHTTP2_CANCEL);
        }
      } catch {}
    };
    if (signal.aborted) {
      handler();
      return () => {};
    }
    signal.addEventListener('abort', handler, { once: true });
    return () => signal.removeEventListener('abort', handler);
  };

  const unary = <TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    request: TReq,
    callOpts?: GrpcCallOptions
  ): Promise<TRes> => {
    return new Promise<TRes>((resolve, reject) => {
      if (callOpts?.signal?.aborted) {
        reject(new GrpcError(GrpcStatus.CANCELLED, 'Call cancelled by AbortSignal'));
        return;
      }
      const encoded = requestCodec.encode(request);
      if (encoded.byteLength > maxMessageBytes) {
        reject(new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, `Request size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`));
        return;
      }

      let stream: http2.ClientHttp2Stream;
      try {
        stream = getSession().request(buildHeaders(path, callOpts));
      } catch (err) {
        reject(err);
        return;
      }

      let settled = false;
      let headerStatusErr: GrpcError | undefined;
      let trailerStatus: string | string[] | undefined;
      let trailerHeaders: http2.IncomingHttpHeaders = {};
      let reply: TRes | undefined;
      let receivedCount = 0;

      const finish = (err?: unknown, value?: TRes): void => {
        if (settled) return;
        settled = true;
        detachAbort();
        if (err !== undefined) reject(err);
        else resolve(value as TRes);
      };

      const detachAbort = attachAbort(stream, callOpts?.signal, (err) => finish(err));

      const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
        receivedCount++;
        if (receivedCount > 1) {
          finish(new GrpcError(GrpcStatus.INTERNAL, 'Expected a single unary response message'));
          return;
        }
        try {
          reply = responseCodec.decode(payload, { maxDepth });
        } catch (err) {
          finish(new GrpcError(GrpcStatus.INTERNAL, err instanceof Error ? err.message : 'Decode failed'));
        }
      });

      stream.on('response', (headers) => {
        headerStatusErr = toStatusError(headers, headers['grpc-status']);
      });
      stream.on('trailers', (trailers) => {
        trailerHeaders = trailers;
        trailerStatus = trailers['grpc-status'];
      });
      stream.on('data', (chunk: Uint8Array) => {
        if (settled) return;
        try {
          decoder.push(chunk);
        } catch (err) {
          finish(err);
        }
      });
      stream.on('error', (err: Error) => {
        finish(new GrpcError(GrpcStatus.UNAVAILABLE, err.message));
      });
      stream.on('end', () => {
        if (settled) return;
        const trailerErr = toStatusError(trailerHeaders, trailerStatus);
        if (trailerErr) return finish(trailerErr);
        if (headerStatusErr) return finish(headerStatusErr);
        if (decoder.hasIncomplete() || reply === undefined) {
          return finish(new GrpcError(GrpcStatus.INTERNAL, 'Missing unary response message'));
        }
        finish(undefined, reply);
      });

      stream.end(frameGrpcMessage(encoded));
    });
  };

  const serverStream = <TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    request: TReq,
    callOpts?: GrpcCallOptions
  ): AsyncIterable<TRes> => {
    const queue = new AsyncQueue<TRes>();
    if (callOpts?.signal?.aborted) {
      queue.fail(new GrpcError(GrpcStatus.CANCELLED, 'Call cancelled by AbortSignal'));
      return queue;
    }

    const encoded = requestCodec.encode(request);
    if (encoded.byteLength > maxMessageBytes) {
      queue.fail(new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, `Request size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`));
      return queue;
    }

    let stream: http2.ClientHttp2Stream;
    try {
      stream = getSession().request(buildHeaders(path, callOpts));
    } catch (err) {
      queue.fail(err);
      return queue;
    }

    let headerStatusErr: GrpcError | undefined;
    let trailerStatus: string | string[] | undefined;
    let trailerHeaders: http2.IncomingHttpHeaders = {};
    const detachAbort = attachAbort(stream, callOpts?.signal, (err) => queue.fail(err));

    const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
      try {
        queue.push(responseCodec.decode(payload, { maxDepth }));
      } catch (err) {
        queue.fail(new GrpcError(GrpcStatus.INTERNAL, err instanceof Error ? err.message : 'Decode failed'));
      }
    });

    stream.on('response', (headers) => {
      headerStatusErr = toStatusError(headers, headers['grpc-status']);
    });
    stream.on('trailers', (trailers) => {
      trailerHeaders = trailers;
      trailerStatus = trailers['grpc-status'];
    });
    stream.on('data', (chunk: Uint8Array) => {
      try {
        decoder.push(chunk);
      } catch (err) {
        queue.fail(err);
      }
    });
    stream.on('error', (err: Error) => {
      detachAbort();
      queue.fail(new GrpcError(GrpcStatus.UNAVAILABLE, err.message));
    });
    stream.on('end', () => {
      detachAbort();
      const trailerErr = toStatusError(trailerHeaders, trailerStatus);
      if (trailerErr) return queue.fail(trailerErr);
      if (headerStatusErr) return queue.fail(headerStatusErr);
      if (decoder.hasIncomplete()) {
        return queue.fail(new GrpcError(GrpcStatus.INTERNAL, 'Incomplete gRPC frame'));
      }
      queue.end();
    });

    stream.end(frameGrpcMessage(encoded));
    return queue;
  };

  const clientStream = <TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    callOpts?: GrpcCallOptions
  ): GrpcClientStream<TReq, TRes> => {
    const stream = getSession().request(buildHeaders(path, callOpts));
    let settled = false;
    let headerStatusErr: GrpcError | undefined;
    let trailerStatus: string | string[] | undefined;
    let trailerHeaders: http2.IncomingHttpHeaders = {};
    let reply: TRes | undefined;
    let receivedCount = 0;

    let resolveEnd!: (value: TRes) => void;
    let rejectEnd!: (err: unknown) => void;
    const endPromise = new Promise<TRes>((resolve, reject) => {
      resolveEnd = resolve;
      rejectEnd = reject;
    });

    const finish = (err?: unknown, value?: TRes): void => {
      if (settled) return;
      settled = true;
      detachAbort();
      if (err !== undefined) rejectEnd(err);
      else resolveEnd(value as TRes);
    };

    const detachAbort = attachAbort(stream, callOpts?.signal, (err) => finish(err));

    const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
      receivedCount++;
      if (receivedCount > 1) {
        finish(new GrpcError(GrpcStatus.INTERNAL, 'Expected a single response message'));
        return;
      }
      try {
        reply = responseCodec.decode(payload, { maxDepth });
      } catch (err) {
        finish(new GrpcError(GrpcStatus.INTERNAL, err instanceof Error ? err.message : 'Decode failed'));
      }
    });

    stream.on('response', (headers) => {
      headerStatusErr = toStatusError(headers, headers['grpc-status']);
    });
    stream.on('trailers', (trailers) => {
      trailerHeaders = trailers;
      trailerStatus = trailers['grpc-status'];
    });
    stream.on('data', (chunk: Uint8Array) => {
      if (settled) return;
      try {
        decoder.push(chunk);
      } catch (err) {
        finish(err);
      }
    });
    stream.on('error', (err: Error) => {
      finish(new GrpcError(GrpcStatus.UNAVAILABLE, err.message));
    });
    stream.on('end', () => {
      if (settled) return;
      const trailerErr = toStatusError(trailerHeaders, trailerStatus);
      if (trailerErr) return finish(trailerErr);
      if (headerStatusErr) return finish(headerStatusErr);
      if (decoder.hasIncomplete() || reply === undefined) {
        return finish(new GrpcError(GrpcStatus.INTERNAL, 'Missing response message'));
      }
      finish(undefined, reply);
    });

    return {
      send(message: TReq): void {
        if (settled || stream.closed || stream.destroyed) return;
        const encoded = requestCodec.encode(message);
        if (encoded.byteLength > maxMessageBytes) {
          finish(new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, `Request size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`));
          try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
          return;
        }
        stream.write(frameGrpcMessage(encoded));
      },
      end(): Promise<TRes> {
        if (!stream.writableEnded && !stream.closed && !stream.destroyed) {
          stream.end();
        }
        return endPromise;
      },
      cancel(): void {
        finish(new GrpcError(GrpcStatus.CANCELLED, 'Call cancelled'));
        try {
          if (!stream.closed && !stream.destroyed) {
            stream.close(http2.constants.NGHTTP2_CANCEL);
          }
        } catch {}
      }
    };
  };

  const bidiStream = <TReq, TRes>(
    path: string,
    requestCodec: ProtoCodec<TReq>,
    responseCodec: ProtoCodec<TRes>,
    callOpts?: GrpcCallOptions
  ): GrpcBidiStream<TReq, TRes> => {
    const queue = new AsyncQueue<TRes>();
    const stream = getSession().request(buildHeaders(path, callOpts));
    let headerStatusErr: GrpcError | undefined;
    let trailerStatus: string | string[] | undefined;
    let trailerHeaders: http2.IncomingHttpHeaders = {};
    const detachAbort = attachAbort(stream, callOpts?.signal, (err) => queue.fail(err));

    const decoder = createGrpcFrameDecoder(maxMessageBytes, (payload) => {
      try {
        queue.push(responseCodec.decode(payload, { maxDepth }));
      } catch (err) {
        queue.fail(new GrpcError(GrpcStatus.INTERNAL, err instanceof Error ? err.message : 'Decode failed'));
      }
    });

    stream.on('response', (headers) => {
      headerStatusErr = toStatusError(headers, headers['grpc-status']);
    });
    stream.on('trailers', (trailers) => {
      trailerHeaders = trailers;
      trailerStatus = trailers['grpc-status'];
    });
    stream.on('data', (chunk: Uint8Array) => {
      try {
        decoder.push(chunk);
      } catch (err) {
        queue.fail(err);
      }
    });
    stream.on('error', (err: Error) => {
      detachAbort();
      queue.fail(new GrpcError(GrpcStatus.UNAVAILABLE, err.message));
    });
    stream.on('end', () => {
      detachAbort();
      const trailerErr = toStatusError(trailerHeaders, trailerStatus);
      if (trailerErr) return queue.fail(trailerErr);
      if (headerStatusErr) return queue.fail(headerStatusErr);
      if (decoder.hasIncomplete()) {
        return queue.fail(new GrpcError(GrpcStatus.INTERNAL, 'Incomplete gRPC frame'));
      }
      queue.end();
    });

    return {
      send(message: TReq): void {
        if (stream.closed || stream.destroyed) return;
        const encoded = requestCodec.encode(message);
        if (encoded.byteLength > maxMessageBytes) {
          queue.fail(new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, `Request size ${encoded.byteLength} exceeds limit ${maxMessageBytes}`));
          try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
          return;
        }
        stream.write(frameGrpcMessage(encoded));
      },
      end(): void {
        if (!stream.writableEnded && !stream.closed && !stream.destroyed) {
          stream.end();
        }
      },
      cancel(): void {
        detachAbort();
        queue.fail(new GrpcError(GrpcStatus.CANCELLED, 'Call cancelled'));
        try {
          if (!stream.closed && !stream.destroyed) {
            stream.close(http2.constants.NGHTTP2_CANCEL);
          }
        } catch {}
      },
      [Symbol.asyncIterator](): AsyncIterator<TRes> {
        return queue[Symbol.asyncIterator]();
      }
    };
  };

  const serviceProxies: Record<string, Record<string, any>> = {};
  if (options.services) {
    for (const [serviceName, svcDef] of Object.entries(options.services)) {
      const methods: Record<string, any> = {};
      for (const [methodName, methodDef] of Object.entries(svcDef)) {
        const path = `/${serviceName}/${methodName}`;
        const kind = methodDef.kind ?? 'unary';
        if (kind === 'server-stream') {
          methods[methodName] = (req: any, callOpts?: GrpcCallOptions) =>
            serverStream(path, methodDef.request, methodDef.response, req, callOpts);
        } else if (kind === 'client-stream') {
          methods[methodName] = (callOpts?: GrpcCallOptions) =>
            clientStream(path, methodDef.request, methodDef.response, callOpts);
        } else if (kind === 'bidi-stream') {
          methods[methodName] = (callOpts?: GrpcCallOptions) =>
            bidiStream(path, methodDef.request, methodDef.response, callOpts);
        } else {
          methods[methodName] = (req: any, callOpts?: GrpcCallOptions) =>
            unary(path, methodDef.request, methodDef.response, req, callOpts);
        }
      }
      serviceProxies[serviceName] = methods;
    }
  }

  return {
    unary,
    serverStream,
    clientStream,
    bidiStream,
    services: serviceProxies as GrpcServiceClient<TServices>,
    async close(): Promise<void> {
      closed = true;
      const active = session;
      session = undefined;
      if (!active || active.closed || active.destroyed) return;
      await new Promise<void>((resolve) => {
        active.close(() => resolve());
        const t = setTimeout(() => {
          try { active.destroy(); } catch {}
          resolve();
        }, 500);
        t.unref?.();
      });
    }
  };
}
