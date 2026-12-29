import { Buffer } from 'node:buffer';
import type { IncomingHttpHeaders } from 'node:http2';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createSizedFrameDecoder, type SizedFrameDecoder } from './framing';
import { H2Stream, type H2Connection } from './h2';
import { encodeLiteral, type HeaderBlock } from './hpack';
import { decodeAt, encodeInto, type ProtoCodec } from './proto';
import type {
  GrpcAuthorizeRequest,
  GrpcAuthorizeResult,
  GrpcContext,
  GrpcMethodDef,
  GrpcMethodKind,
  GrpcServerInterceptor
} from './server';
import {
  GrpcError,
  GrpcStatus,
  encodeGrpcMessage,
  httpStatusToGrpcStatus,
  type GrpcMetadata,
  type GrpcStatusCode
} from './status';

const MAX_QUEUED_ITEMS = 16;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Of the messages that wait for a handler that is slower than its client, so much is decoded at a time. */
const DECODED_AT_ONCE = 4096;
const GZIP_MIN_BYTES = 128;
/** What a stream may hold when its connection is over the limit: as much as its window without compression. */
const SMALL_BYTES = 65_536;

/** Decompresses gzip payloads while enforcing `maxBytes` to prevent decompression bombs. */
export function gunzipBounded(payload: Uint8Array, maxBytes: number): Uint8Array {
  try {
    return gunzipSync(payload, { maxOutputLength: maxBytes });
  } catch (err: any) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than/i.test(String(err?.message ?? ''))) {
      throw new GrpcError(
        GrpcStatus.RESOURCE_EXHAUSTED,
        `Decompressed gRPC message exceeds limit ${maxBytes}`
      );
    }
    throw new GrpcError(GrpcStatus.INTERNAL, 'Invalid gzip-compressed gRPC message');
  }
}

function getHeader(block: HeaderBlock, target: string): string | undefined {
  for (const { name, value } of block.fields) {
    if (name === target) return value;
  }
  return undefined;
}

function acceptsGzip(block: HeaderBlock): boolean {
  for (const { name, value } of block.fields) {
    if (name !== 'grpc-accept-encoding') continue;
    const parts = value.split(',');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]!.trim().toLowerCase() === 'gzip') return true;
    }
  }
  return false;
}

export interface GrpcRoute {
  readonly path: string;
  readonly service: string;
  readonly method: string;
  readonly kind: GrpcMethodKind;
  readonly def: GrpcMethodDef<any, any>;
}

export type Authorize = (req: GrpcAuthorizeRequest) => GrpcAuthorizeResult | Promise<GrpcAuthorizeResult>;

/** What the calls of one server need to know of it. */
export interface CallHost {
  readonly scheme: 'http' | 'https';
  readonly maxMessageBytes: number;
  readonly maxDepth: number;
  readonly compression: 'none' | 'gzip';
  readonly interceptors: readonly GrpcServerInterceptor[];
  readonly authorize: Authorize | undefined;
  readonly shutdownSignal: (() => AbortSignal | undefined) | undefined;
  /** Calls with work that goes on after the current task, also when their client has left. */
  readonly running: Set<Call>;
  finished(call: Call): void;
}

// ---------------------------------------------------------------- headers and metadata

/** Of these, node:http2 keeps the first and leaves out the others. */
const SINGLE_VALUE = new Set([
  'access-control-allow-credentials',
  'access-control-max-age',
  'access-control-request-method',
  'age',
  'authorization',
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-md5',
  'content-range',
  'content-type',
  'date',
  'dnt',
  'etag',
  'expires',
  'from',
  'host',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
  'last-modified',
  'location',
  'max-forwards',
  'proxy-authorization',
  'range',
  'referer',
  'retry-after',
  'tk',
  'upgrade-insecure-requests',
  'user-agent',
  'x-content-type-options'
]);

/** The headers as node:http2 gives them. A `host` beside `:authority` is left out: it may name another server. */
function toRecord(block: HeaderBlock, pseudo: boolean): Record<string, string | string[]> {
  const out = Object.create(null) as Record<string, string | string[]>;
  for (const { name, value } of block.fields) {
    if (name.charCodeAt(0) === 58 && !pseudo) continue;
    if (name === 'host' && block.authority !== undefined) continue;
    const known = out[name];
    if (name === 'set-cookie') {
      if (known === undefined) out[name] = [value];
      else (known as string[]).push(value);
    } else if (known === undefined) out[name] = value;
    else if (name === 'cookie') out[name] = `${known as string}; ${value}`;
    else if (!SINGLE_VALUE.has(name)) out[name] = `${known as string}, ${value}`;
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
  'upgrade',
  'proxy-connection',
  'http2-settings',
  // Of the request, when a handler sends its metadata back: with a wrong length the client drops the connection
  'content-length'
]);
const METADATA_KEY_RE = /^[a-z0-9._-]+$/;
const METADATA_ASCII_VALUE_RE = /^[\x20-\x7e]*$/;
const METADATA_BIN_VALUE_RE = /^[A-Za-z0-9+/=]*$/;

/** The metadata of the app as a header block. What gRPC does not allow is left out. Later maps win over earlier ones. */
function encodeMetadata(first: GrpcMetadata | undefined, second?: GrpcMetadata): Uint8Array | undefined {
  const all = new Map<string, readonly string[]>();
  for (const meta of [first, second]) {
    if (meta === undefined || meta === null) continue;
    for (const [key, value] of Object.entries(meta)) {
      const name = key.toLowerCase();
      if (RESERVED_METADATA_KEYS.has(name) || !METADATA_KEY_RE.test(name)) continue;
      const re = name.endsWith('-bin') ? METADATA_BIN_VALUE_RE : METADATA_ASCII_VALUE_RE;
      const values = (Array.isArray(value) ? value : [value]).filter(
        (v): v is string => typeof v === 'string' && re.test(v)
      );
      if (values.length > 0) all.set(name, values);
    }
  }
  if (all.size === 0) return undefined;
  const parts: Uint8Array[] = [];
  for (const [name, values] of all) for (const value of values) parts.push(encodeLiteral(name, value));
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function encodeStatus(status: GrpcStatusCode, message: string, metadata: Uint8Array | undefined): Uint8Array {
  const parts = [encodeLiteral('grpc-status', String(status))];
  if (message) parts.push(encodeLiteral('grpc-message', encodeGrpcMessage(message)));
  if (metadata !== undefined) parts.push(metadata);
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
}

// ---------------------------------------------------------------- the messages of a client

/** Bounded queue between the connection and a handler that reads a stream. */
class MessageQueue<T> implements AsyncIterable<T> {
  public paused = false;
  public queuedBytes = 0;
  private readonly buffer: Array<{ item: T; bytes: number }> = [];
  private readonly waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private error: unknown = undefined;
  private hasError = false;
  private readonly maxQueuedBytes: number;
  private readonly onTaken: () => void;

  /** `onTaken` runs when the handler has taken a message out of the queue. */
  public constructor(maxQueuedBytes: number, onTaken: () => void) {
    this.maxQueuedBytes = maxQueuedBytes;
    this.onTaken = onTaken;
  }

  public push(item: T, bytes: number): void {
    if (this.ended || this.hasError) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.buffer.push({ item, bytes });
    this.queuedBytes += bytes;
    if (this.buffer.length >= MAX_QUEUED_ITEMS || this.queuedBytes >= this.maxQueuedBytes) this.paused = true;
  }

  public end(): void {
    if (this.ended || this.hasError) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined as T, done: true });
  }

  public fail(err: unknown): void {
    if (this.ended || this.hasError) return;
    this.hasError = true;
    this.error = err;
    this.buffer.length = 0;
    this.queuedBytes = 0;
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const entry = this.buffer.shift();
        if (entry !== undefined) {
          this.queuedBytes -= entry.bytes;
          if (
            this.paused &&
            this.buffer.length <= MAX_QUEUED_ITEMS >> 1 &&
            this.queuedBytes <= this.maxQueuedBytes >> 1
          ) {
            this.paused = false;
          }
          this.onTaken();
          return Promise.resolve({ value: entry.item, done: false });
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

function decodeMessage<T>(
  codec: ProtoCodec<T>,
  bytes: Uint8Array,
  start: number,
  end: number,
  options: { maxDepth: number }
): T {
  try {
    return decodeAt(codec, bytes, start, end, options);
  } catch (err) {
    if (err instanceof GrpcError) throw err;
    throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Invalid protobuf message');
  }
}

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  value !== null && typeof value === 'object' && Symbol.asyncIterator in value;

const isIterable = (value: unknown): value is Iterable<unknown> =>
  value !== null && typeof value === 'object' && Symbol.iterator in value;

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function';

const emptyMetadata = (): GrpcMetadata => Object.create(null) as GrpcMetadata;

/** The handler has enough messages to go on with. */
const isBehind = (slow: Slow): boolean => slow.queue !== undefined && (slow.queue.paused || slow.noRoom);

function keep(slow: Slow, bytes: Buffer, start: number, end: number): void {
  const length = end - start;
  const have = slow.keptEnd - slow.keptStart;
  if (slow.kept === undefined || slow.kept.length - slow.keptEnd < length) {
    const next = Buffer.allocUnsafeSlow(Math.max(64, have + length, have * 2));
    slow.kept?.copy(next, 0, slow.keptStart, slow.keptEnd);
    slow.kept = next;
    slow.keptStart = 0;
    slow.keptEnd = have;
  }
  bytes.copy(slow.kept, slow.keptEnd, start, end);
  slow.keptEnd += length;
}

function endQueue(slow: Slow): void {
  if (slow.decoder?.hasIncomplete()) {
    slow.queue!.fail(new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Incomplete gRPC frame'));
  } else {
    slow.queue!.end();
  }
}

// ---------------------------------------------------------------- the context of a call

/** What a handler gets. Most handlers read little of it, so it is made when it is asked for. */
class CallContext implements GrpcContext {
  public user?: unknown;
  readonly #call: Call;
  #metadata: GrpcMetadata | undefined;
  #deadline: number | undefined;

  public constructor(call: Call) {
    this.#call = call;
  }

  public get service(): string {
    return this.#call.route.service;
  }

  public get method(): string {
    return this.#call.route.method;
  }

  public get path(): string {
    return this.#call.route.path;
  }

  public get kind(): GrpcMethodKind {
    return this.#call.route.kind;
  }

  public get metadata(): GrpcMetadata {
    return (this.#metadata ??= toRecord(this.#call.headers, false));
  }

  public get responseMetadata(): GrpcMetadata {
    return (this.#call.responseMetadata ??= emptyMetadata());
  }

  public get trailers(): GrpcMetadata {
    return (this.#call.trailers ??= emptyMetadata());
  }

  public get state(): Record<string, unknown> {
    return (this.#call.state ??= {});
  }

  public get signal(): AbortSignal {
    return this.#call.signal();
  }

  public get shutdownSignal(): AbortSignal | undefined {
    return this.#call.host.shutdownSignal?.();
  }

  public get deadline(): number | undefined {
    const { endsAt } = this.#call;
    if (endsAt === undefined) return undefined;
    // Rounded up: Date.now() leaves out a part of a millisecond, and the time must not look shorter than it is
    return (this.#deadline ??= Math.ceil(Date.now() + endsAt - performance.now()));
  }

  public get peerIp(): string {
    return this.#call.connection.peerIp;
  }
}

// ---------------------------------------------------------------- one call

/** What most calls do not need: a body in more than one piece, a reader or writer that waits, work around the handler. */
interface Slow {
  /** The handler can take the body. Before that it is only kept, and the client gets no room for more. */
  reading: boolean;
  bodyEnded: boolean;
  bodyError: unknown;
  decoder: SizedFrameDecoder | undefined;
  queue: MessageQueue<unknown> | undefined;
  /** Body that is not decoded yet. */
  kept: Buffer | undefined;
  keptStart: number;
  keptEnd: number;
  wakeReader: (() => void) | undefined;
  wakeWriter: (() => void) | undefined;
  /** A compressed message waits in the decoder until the connection has room for it. */
  noRoom: boolean;
  /** That message is known to be larger than what every stream may hold. */
  large: boolean;
}

/** The call whose message came with the end of its request, and that message. It is decoded before the next frame is read. */
let directCall: Call | undefined;
let direct: Buffer | undefined;
let directStart = 0;
let directEnd = 0;

/** One request, from its headers to the end of its reply. */
export class Call extends H2Stream {
  public readonly host: CallHost;
  public readonly connection: H2Connection;
  public readonly headers: HeaderBlock;
  public readonly route: GrpcRoute;
  /** By `performance.now()`, a clock that nobody can set. */
  public readonly endsAt: number | undefined;
  public responseMetadata: GrpcMetadata | undefined = undefined;
  public trailers: GrpcMetadata | undefined = undefined;
  public state: Record<string, unknown> | undefined = undefined;

  private readonly context: CallContext;
  private readonly reqEncoding: string | undefined;
  private readonly gzipResponse: boolean;
  /** `payload` is still compressed. */
  private packed = false;
  /** The reply is complete, or nobody waits for it any more. */
  private finished = false;
  private aborted = false;
  private reason: unknown = undefined;
  private controller: AbortController | undefined = undefined;
  private timer: ReturnType<typeof setTimeout> | undefined = undefined;
  private payload: Uint8Array | undefined = undefined;
  /** Without it, nothing goes between the request and the handler, which runs as soon as the request is here. */
  private slow: Slow | undefined = undefined;

  public constructor(
    host: CallHost,
    connection: H2Connection,
    id: number,
    sendWindow: number,
    headers: HeaderBlock,
    route: GrpcRoute,
    endsAt: number | undefined
  ) {
    super(id, sendWindow, headers);
    this.host = host;
    this.connection = connection;
    this.headers = headers;
    this.route = route;
    this.endsAt = endsAt;
    this.context = new CallContext(this);
    if (host.compression === 'gzip') {
      this.reqEncoding = getHeader(headers, 'grpc-encoding')?.trim().toLowerCase();
      this.gzipResponse = acceptsGzip(headers);
    } else {
      this.reqEncoding = undefined;
      this.gzipResponse = false;
    }
  }

  private goSlow(reading: boolean): Slow {
    return (this.slow ??= {
      reading,
      bodyEnded: false,
      bodyError: undefined,
      decoder: undefined,
      queue: undefined,
      kept: undefined,
      keptStart: 0,
      keptEnd: 0,
      wakeReader: undefined,
      wakeWriter: undefined,
      noRoom: false,
      large: false
    });
  }

  // ---------------------------------------------------------------- called by the connection

  public onOpen(): void {
    if (this.reqEncoding !== undefined && this.reqEncoding !== 'identity' && this.reqEncoding !== 'gzip') {
      this.sendStatus(GrpcStatus.UNIMPLEMENTED, `Unsupported grpc-encoding: ${this.reqEncoding.slice(0, 64)}`, undefined);
      return;
    }
    const { authorize, interceptors } = this.host;
    if (this.route.kind === 'unary' && authorize === undefined && interceptors.length === 0) return;
    this.goSlow(false);
    this.connection.pauseBody(this);
    this.host.running.add(this);
    void this.run(authorize);
  }

  public onData(bytes: Buffer, start: number, end: number, last: boolean): void {
    if (this.finished) return;
    const { slow } = this;
    if (slow === undefined) {
      const length = end - start - 5;
      if (
        this.payload === undefined &&
        length >= 0 &&
        length <= this.host.maxMessageBytes &&
        bytes[start] === 0 &&
        ((bytes[start + 1]! << 24) | (bytes[start + 2]! << 16) | (bytes[start + 3]! << 8) | bytes[start + 4]!) === length
      ) {
        // One frame with one whole message: nearly every unary call
        if (last) {
          directCall = this;
          direct = bytes;
          directStart = start + 5;
          directEnd = end;
        } else {
          this.payload = new Uint8Array(bytes.subarray(start + 5, end));
        }
        return;
      }
      this.decode(this.goSlow(true), bytes.subarray(start, end));
      this.countHeld();
      return;
    }
    if (slow.bodyError !== undefined) return;
    if (!slow.reading || isBehind(slow)) {
      keep(slow, bytes, start, end);
      return;
    }
    this.decode(slow, bytes.subarray(start, end));
    this.countHeld();
    if (isBehind(slow)) this.connection.pauseBody(this);
  }

  public onEnd(): void {
    const { slow } = this;
    if (slow === undefined) {
      if (!this.finished) this.runDirect();
      return;
    }
    slow.bodyEnded = true;
    if (this.finished) {
      slow.queue?.end();
      return;
    }
    if (!slow.reading) return;
    if (slow.queue !== undefined) {
      this.endWhenRead(slow);
      return;
    }
    // Either nobody waits yet, or this is a unary call that came in pieces
    if (this.host.running.has(this)) slow.wakeReader?.();
    else this.runDirect();
  }

  public onDrain(): void {
    const { slow } = this;
    if (slow === undefined) return;
    const wake = slow.wakeWriter;
    slow.wakeWriter = undefined;
    wake?.();
  }

  public onClose(): void {
    this.clearTimer();
    if (!this.finished) {
      this.finished = true;
      this.abort(new GrpcError(GrpcStatus.CANCELLED, 'Client cancelled request'));
    }
    const { slow } = this;
    if (slow === undefined) return;
    // For work that still reads after the handler has returned
    slow.queue?.fail(new GrpcError(GrpcStatus.CANCELLED, 'The call has ended'));
    slow.kept = undefined;
    slow.decoder = undefined;
    this.onDrain();
  }

  /** The input that came with this call has been read, and it is not done yet: now it needs a timer. */
  public arm(): void {
    if (this.finished || this.endsAt === undefined) return;
    const left = this.endsAt - performance.now();
    if (left <= 0) {
      const err = new GrpcError(GrpcStatus.DEADLINE_EXCEEDED, 'Deadline exceeded');
      this.abort(err);
      this.fail(err);
      return;
    }
    // setTimeout() takes no more than 24.8 days
    this.timer = setTimeout(() => this.arm(), Math.min(Math.ceil(left), MAX_TIMEOUT_MS));
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  // ---------------------------------------------------------------- the end of a call before its time

  public signal(): AbortSignal {
    if (this.controller === undefined) {
      this.controller = new AbortController();
      if (this.aborted) this.controller.abort(this.reason);
    }
    return this.controller.signal;
  }

  public abort(reason: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    this.slow?.queue?.fail(reason);
    this.slow?.wakeReader?.();
    this.onDrain();
    this.controller?.abort(reason);
  }

  /** Nothing more can be sent. */
  private isOver(): boolean {
    return this.finished || this.aborted || this.closed;
  }

  // ---------------------------------------------------------------- the body

  public onRoom(): void {
    const { slow } = this;
    if (slow === undefined || !slow.noRoom || slow.queue === undefined) return;
    slow.noRoom = false;
    this.readMore(slow);
  }

  /** The handler has room again. */
  private readMore(slow: Slow): void {
    this.readKept(slow);
    this.countHeld();
    this.endWhenRead(slow);
    if (isBehind(slow)) this.connection.pauseBody(this);
    else if (this.paused) this.connection.resumeBody(this);
  }

  /** Ends the queue once the client has sent all, and all of it is decoded. */
  private endWhenRead(slow: Slow): void {
    if (!slow.bodyEnded || slow.keptEnd !== slow.keptStart) return;
    // Messages that are not unpacked yet come first
    if (isBehind(slow) && slow.decoder !== undefined && slow.decoder.size() > 0) return;
    endQueue(slow);
  }

  /** Unpacks a message for the queue, or returns `undefined` when there is no room for it yet. */
  private unpack(slow: Slow, payload: Uint8Array): Uint8Array | undefined {
    const { maxMessageBytes } = this.host;
    if (this.connection.mayHold(this)) {
      slow.large = false;
      return gunzipBounded(payload, maxMessageBytes);
    }
    // A small message always has room, as it has without compression
    if (!slow.large && this.held <= SMALL_BYTES) {
      try {
        return gunzipBounded(payload, Math.min(SMALL_BYTES, maxMessageBytes));
      } catch (err) {
        if (maxMessageBytes <= SMALL_BYTES || (err as GrpcError).status !== GrpcStatus.RESOURCE_EXHAUSTED) throw err;
        slow.large = true;
      }
    }
    slow.noRoom = true;
    return undefined;
  }

  /** Decodes what was kept, as far as the handler has room for it. */
  private readKept(slow: Slow): void {
    if (slow.decoder !== undefined && slow.bodyError === undefined && slow.decoder.size() > 0 && !isBehind(slow)) {
      this.decode(slow, undefined);
    }
    while (slow.kept !== undefined && slow.keptStart < slow.keptEnd && slow.bodyError === undefined && !isBehind(slow)) {
      const start = slow.keptStart;
      const end = Math.min(slow.keptEnd, start + DECODED_AT_ONCE);
      slow.keptStart = end;
      const { kept } = slow;
      if (end === slow.keptEnd) {
        slow.kept = undefined;
        slow.keptStart = slow.keptEnd = 0;
      }
      this.decode(slow, kept.subarray(start, end));
    }
  }

  /** Without a chunk, it goes on with what the decoder has. */
  private decode(slow: Slow, chunk: Uint8Array | undefined): void {
    const allowCompressed = this.host.compression === 'gzip';
    slow.decoder ??= createSizedFrameDecoder(
      this.host.maxMessageBytes,
      (payload, compressed) => {
        let data = payload;
        if (compressed) {
          if (this.reqEncoding !== 'gzip') {
            throw new GrpcError(GrpcStatus.INTERNAL, 'Compressed frame without grpc-encoding: gzip');
          }
          if (slow.queue !== undefined) {
            // The messages of one frame can be far larger than the frame
            if (isBehind(slow)) return false;
            const unpacked = this.unpack(slow, payload);
            if (unpacked === undefined) return false;
            data = unpacked;
          }
        }
        if (slow.queue !== undefined) {
          const { byteLength } = data;
          const before = slow.queue.queuedBytes;
          slow.queue.push(decodeMessage(this.route.def.request, data, 0, byteLength, this.host), byteLength);
          if (compressed) this.connection.setHeld(this, this.held + slow.queue.queuedBytes - before);
          return;
        }
        if (this.payload !== undefined) {
          throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Expected a single request message');
        }
        // Unpacked when the handler starts
        this.packed = compressed;
        this.payload = new Uint8Array(data);
      },
      allowCompressed ? { allowCompressed: true } : undefined
    );
    try {
      if (chunk === undefined) slow.decoder.resume();
      else slow.decoder.push(chunk);
    } catch (err) {
      slow.bodyError = err;
      slow.queue?.fail(err);
      if (this.host.running.has(this)) slow.wakeReader?.();
      else this.fail(err);
    }
  }

  private countHeld(): void {
    const { slow } = this;
    if (this.closed || slow === undefined) return;
    this.connection.setHeld(this, (slow.decoder?.size() ?? 0) + (slow.queue?.queuedBytes ?? 0));
  }

  /** The messages of the client, for a handler that reads a stream. */
  private openQueue(slow: Slow): MessageQueue<unknown> {
    const queue = new MessageQueue<unknown>(this.host.maxMessageBytes, () => {
      if (this.closed) return;
      this.readMore(slow);
    });
    slow.queue = queue;
    slow.reading = true;
    this.readKept(slow);
    this.countHeld();
    this.endWhenRead(slow);
    if (!isBehind(slow)) this.connection.resumeBody(this);
    return queue;
  }

  /** The request of a call that has only one message, decoded. */
  private takeInput(): unknown {
    const { request } = this.route.def;
    if (directCall === this) {
      const bytes = direct!;
      directCall = direct = undefined;
      return decodeMessage(request, bytes, directStart, directEnd, this.host);
    }
    const { slow, payload } = this;
    if (slow?.bodyError !== undefined) throw slow.bodyError;
    if (payload === undefined || slow?.decoder?.hasIncomplete()) {
      throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'Incomplete gRPC request frame');
    }
    this.payload = undefined;
    if (slow !== undefined) slow.decoder = undefined;
    const message = this.packed ? gunzipBounded(payload, this.host.maxMessageBytes) : payload;
    return decodeMessage(request, message, 0, message.byteLength, this.host);
  }

  // ---------------------------------------------------------------- the reply

  private checkSize(size: number): void {
    if (size <= this.host.maxMessageBytes) return;
    throw new GrpcError(
      GrpcStatus.RESOURCE_EXHAUSTED,
      `Response message size ${size} exceeds limit ${this.host.maxMessageBytes}`
    );
  }

  private sendHeaders(): void {
    if (this.headersSent || this.isOver()) return;
    const meta = this.responseMetadata === undefined ? undefined : encodeMetadata(this.responseMetadata);
    if (!this.gzipResponse) {
      this.connection.sendHeaders(this, meta);
      return;
    }
    const enc = encodeLiteral('grpc-encoding', 'gzip');
    this.connection.sendHeaders(this, meta === undefined ? enc : Buffer.concat([enc, meta]));
  }

  private maybeCompress(bytes: Uint8Array, length: number): { data: Uint8Array; len: number; compressed: boolean } {
    if (!this.gzipResponse || length < GZIP_MIN_BYTES) {
      return { data: bytes, len: length, compressed: false };
    }
    const zipped = gzipSync(bytes.subarray(0, length));
    if (zipped.byteLength < length) {
      return { data: zipped, len: zipped.byteLength, compressed: true };
    }
    return { data: bytes, len: length, compressed: false };
  }

  /** Sends one message of many. False, now or later, when there is nobody to send more to. */
  private sendMessage(reply: unknown): boolean | Promise<boolean> {
    if (this.isOver()) return false;
    encodeInto(this.route.def.response, reply, (bytes, length) => {
      this.checkSize(length);
      this.sendHeaders();
      const out = this.maybeCompress(bytes, length);
      this.connection.sendMessage(this, out.data, out.len, out.compressed);
    });
    if (!this.connection.isFull(this)) return true;
    return new Promise<boolean>((resolve) => {
      const wait = (): void => {
        if (this.isOver()) resolve(false);
        else if (this.connection.isFull(this)) this.goSlow(true).wakeWriter = wait;
        else resolve(true);
      };
      wait();
    });
  }

  private succeed(reply: unknown): void {
    if (this.isOver()) return;
    if (reply === undefined) this.sendLast(undefined, 0);
    // Encoded before anything is sent: when that fails, the call can still end with an error
    else encodeInto(this.route.def.response, reply, (bytes, length) => this.sendLast(bytes, length));
  }

  /** The last message, if there is one, and the end of a reply without an error. */
  private sendLast(bytes: Uint8Array | undefined, length: number): void {
    // A getter in the reply may have ended the call
    if (this.isOver()) return;
    if (bytes !== undefined) {
      this.checkSize(length);
      if (!this.gzipResponse && this.responseMetadata === undefined && this.trailers === undefined && !this.headersSent) {
        this.finish();
        this.connection.sendUnary(this, bytes, length);
        return;
      }
    }
    this.sendHeaders();
    this.finish();
    if (bytes !== undefined) {
      const out = this.maybeCompress(bytes, length);
      this.connection.sendMessage(this, out.data, out.len, out.compressed);
    }
    const metadata = this.trailers === undefined ? undefined : encodeMetadata(this.trailers);
    this.connection.sendTrailers(
      this,
      metadata === undefined ? undefined : encodeStatus(GrpcStatus.OK, '', metadata)
    );
  }

  private fail(err: unknown): void {
    let status: GrpcStatusCode = GrpcStatus.INTERNAL;
    let message = 'Internal error';
    let metadata: GrpcMetadata | undefined;
    if (err instanceof GrpcError) {
      status = err.status;
      message = err.details;
      metadata = err.metadata;
    } else {
      console.error(`[BareJS gRPC] Unhandled error in ${this.route.path.slice(0, 128)}:`, err);
    }
    this.sendStatus(status, message, metadata);
  }

  private sendStatus(status: GrpcStatusCode, message: string, metadata: GrpcMetadata | undefined): void {
    if (this.finished || this.closed) return;
    this.finish();
    if (this.headersSent) {
      this.connection.sendTrailers(this, encodeStatus(status, message, encodeMetadata(this.trailers, metadata)));
    } else {
      this.connection.sendStatusOnly(this, encodeStatus(status, message, encodeMetadata(metadata)));
    }
  }

  private finish(): void {
    this.finished = true;
    this.clearTimer();
  }

  // ---------------------------------------------------------------- the work

  private runDirect(): void {
    try {
      const input = this.takeInput();
      // A time that is over before it starts
      if (this.endsAt !== undefined && this.endsAt <= performance.now()) {
        this.arm();
        return;
      }
      const reply = this.route.def.handler(input, this.context);
      if (!isThenable(reply)) {
        this.succeed(reply);
        return;
      }
      this.host.running.add(this);
      reply.then(
        (value) => {
          try {
            this.succeed(value);
          } catch (err) {
            this.fail(err);
          }
          this.host.finished(this);
        },
        (err) => {
          this.fail(err);
          this.host.finished(this);
        }
      );
    } catch (err) {
      this.fail(err);
    }
  }

  private async run(authorize: CallHost['authorize']): Promise<void> {
    try {
      if (authorize !== undefined && !(await this.passGate(authorize))) return;
      const { interceptors } = this.host;
      let index = 0;
      const next = async (): Promise<void> => {
        if (this.isOver()) return;
        if (index < interceptors.length) await interceptors[index++]!(this.context, next);
        else await this.execute();
      };
      await next();
    } catch (err) {
      this.fail(err);
    } finally {
      this.clearTimer();
      this.host.finished(this);
    }
  }

  /** Runs the middleware of the app, before the body is read. */
  private async passGate(authorize: NonNullable<CallHost['authorize']>): Promise<boolean> {
    const { headers } = this;
    let record: IncomingHttpHeaders | undefined;
    const answer = authorize({
      path: this.route.path,
      get headers() {
        return (record ??= toRecord(headers, true) as IncomingHttpHeaders);
      },
      peerIp: this.connection.peerIp,
      scheme: this.host.scheme
    });
    const auth = isThenable(answer) ? await answer : answer;
    if (!auth.ok) {
      const status = httpStatusToGrpcStatus(auth.status);
      const hidden = auth.status >= 500 && status === GrpcStatus.INTERNAL;
      this.sendStatus(status, hidden ? 'Internal error' : (auth.message ?? ''), undefined);
      return false;
    }
    if (auth.user !== undefined) this.context.user = auth.user;
    if (auth.state) Object.assign(this.context.state, auth.state);
    return true;
  }

  private async execute(): Promise<void> {
    const { kind, def } = this.route;
    const slow = this.slow!;
    if (kind === 'client-stream' || kind === 'bidi-stream') {
      if (kind === 'bidi-stream') this.sendHeaders();
      const result = await def.handler(this.openQueue(slow), this.context);
      if (kind === 'bidi-stream') await this.sendAll(result);
      if (slow.bodyError !== undefined) throw slow.bodyError;
      this.succeed(kind === 'client-stream' ? result : undefined);
      return;
    }

    slow.reading = true;
    this.readKept(slow);
    this.connection.resumeBody(this);
    while (!slow.bodyEnded && slow.bodyError === undefined) {
      if (this.isOver()) return;
      await new Promise<void>((resolve) => {
        slow.wakeReader = resolve;
      });
    }
    if (this.isOver()) return;
    const input = this.takeInput();
    if (kind === 'server-stream') {
      this.sendHeaders();
      await this.sendAll(await def.handler(input, this.context));
      this.succeed(undefined);
    } else {
      this.succeed(await def.handler(input, this.context));
    }
  }

  private async sendAll(messages: unknown): Promise<void> {
    if (!isAsyncIterable(messages) && !isIterable(messages)) return;
    for await (const message of messages) {
      if (this.isOver()) break;
      const sent = this.sendMessage(message);
      if (sent !== true && !(await sent)) break;
    }
  }
}
