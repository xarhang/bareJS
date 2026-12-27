/**
 * Request, reply and context of the engines on Node.js. A web `Request` and `Response` cost more on Node.js than the rest
 * of a small request together, so the real ones are made only when code looks at them.
 */
import type { IncomingMessage } from 'node:http';
import { Context, TRUSTED_FRAMING } from './context';
import { ChunkList } from './read-body';

const { versions } = (globalThis as any).process ?? {};
/** The engine of Deno has its own `node:http`, for which none of this was measured. */
export const ON_NODE: boolean = versions?.node !== undefined && versions.bun === undefined && versions.deno === undefined;

/** As `Request.text()` does it: a byte order mark at the start is not part of the text. */
const decode = (bytes: Uint8Array): string => {
  const start = bytes.length > 2 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  // Much faster than `TextDecoder` for a small body, with the same replacement of invalid bytes
  return Buffer.from(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start).toString('utf8');
};
/** A copy: Node.js keeps the chunks of many requests in one buffer, and `.buffer` would show all of it. */
const copyOf = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer;
const streamOf = (bytes?: ArrayBuffer): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({
  start(controller) {
    if (bytes) controller.enqueue(new Uint8Array(bytes));
    controller.close();
  }
});
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const trim = (value: string): string => {
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(value.length - 1);
  return first === 32 || first === 9 || last === 32 || last === 9 ? value.replace(/^[\t ]+|[\t ]+$/g, '') : value;
};

/** Makes the real request. `body` is what the client sends, or `null` when the method has none. */
export type RequestFactory = (lazy: LazyRequest, body: ReadableStream<Uint8Array> | null) => Request;
/** Starts to read the body from the socket as a stream. */
export type BodyOpener = (lazy: LazyRequest) => ReadableStream<Uint8Array>;

/**
 * What the framework itself reads of a request. Apps never get this object: `ctx.req` makes the real `Request`, and from
 * then on both share one body.
 */
export class LazyRequest {
  public readonly [TRUSTED_FRAMING]: true = true;
  protected _real: Request | undefined = undefined;
  private _stream: ReadableStream<Uint8Array> | undefined = undefined;
  protected _held: Uint8Array | undefined = undefined;
  protected _taken: boolean = false;
  private _gone: boolean = false;
  private _controller: AbortController | undefined = undefined;

  constructor(
    public readonly url: string,
    public readonly method: string,
    /** On uWebSockets.js only the `rawHeaders` are there. */
    public readonly incoming: IncomingMessage,
    /** The method can have a body. */
    private readonly _allowsBody: boolean,
    /** The client announced body bytes. */
    public readonly expectsBody: boolean,
    private readonly _maxBody: number,
    private readonly _make: RequestFactory,
    private readonly _open: BodyOpener
  ) {}

  /** The headers. Only `get()` is there, with the rules of `Headers`. */
  public get headers(): this {
    return this;
  }

  /** Not `incoming.headers`: Node.js drops all but the first value of some repeated headers. */
  public get(name: string): string | null {
    if (!TOKEN_RE.test(name)) return this.real().headers.get(name);
    const wanted = name.toLowerCase();
    const raw = this.incoming.rawHeaders;
    let found: string | null = null;
    for (let i = 0; i < raw.length; i += 2) {
      const key = raw[i]!;
      if (key.length !== wanted.length || (key !== wanted && key.toLowerCase() !== wanted)) continue;
      const value = trim(raw[i + 1]!);
      found = found === null ? value : `${found}${wanted === 'cookie' ? '; ' : ', '}${value}`;
    }
    return found;
  }

  public get signal(): AbortSignal {
    if (!this._controller) {
      this._controller = new AbortController();
      if (this._gone) this._controller.abort();
    }
    return this._controller.signal;
  }

  /** The client left before it had the reply. */
  public abort(): void {
    this._gone = true;
    this._controller?.abort();
  }

  /** Gives the whole body, when it came together with the headers. The bytes may be part of a shared buffer. */
  public hold(bytes: Uint8Array): void {
    this._held = bytes;
  }

  /**
   * Call once the handler has started. From here on the body has to be read, because Node.js throws away what it holds
   * when the client leaves or the reply is sent, and a handler may still want it.
   */
  public keepBody(): void {
    if (this.expectsBody && !this._held && !this._taken && !this._stream) this._stream = this._open(this);
  }

  /** The real request, always the same one. */
  public real(): Request {
    if (this._real) return this._real;
    let body: ReadableStream<Uint8Array> | null = null;
    if (this._allowsBody) {
      body = this.expectsBody && !this._taken
        ? (this._stream ??= this._held ? streamOf(copyOf(this._held)) : this._open(this))
        : streamOf();
    }
    const real = this._make(this, body);
    // The body went to `text()` or `arrayBuffer()`, so here it is used up, as it would be on one real request
    if (this._taken) real.body!.cancel().catch(() => {});
    return (this._real = real);
  }

  public get body(): ReadableStream<Uint8Array> | null {
    return this._allowsBody ? this.real().body : null;
  }

  /** The text at once if the body is already here. */
  public text(): string | Promise<string> {
    if (!this._canTake()) return this.real().text();
    if (this._held) {
      this._taken = true;
      return decode(this._held);
    }
    return this._take(decode);
  }

  public arrayBuffer(): Promise<ArrayBuffer> {
    if (!this._canTake()) return this.real().arrayBuffer();
    if (this._held) {
      this._taken = true;
      return Promise.resolve(copyOf(this._held));
    }
    return this._take(copyOf);
  }

  private _canTake(): boolean {
    const { incoming } = this;
    return this.expectsBody && !this._taken && !this._stream && !this._real &&
      (this._held !== undefined || (!incoming.destroyed && !incoming.readableEnded));
  }

  /** Reads the whole body without a stream around it. `convert` gets bytes that may be part of a shared buffer. */
  private _take<T>(convert: (bytes: Uint8Array) => T): Promise<T> {
    this._taken = true;
    const { incoming } = this;
    return new Promise((resolve, reject) => {
      let first: Buffer | undefined;
      let chunks: ChunkList | undefined;
      let failed = false;
      incoming.on('data', (chunk: Buffer) => {
        if (failed) return;
        if (chunks !== undefined) {
          if (chunks.size + chunk.byteLength > this._maxBody) {
            failed = true;
            chunks = undefined;
            incoming.pause();
            reject(Object.assign(new Error('Payload Too Large'), { status: 413 }));
          } else chunks.add(chunk);
        } else if (first === undefined) {
          if (chunk.byteLength > this._maxBody) {
            failed = true;
            incoming.pause();
            reject(Object.assign(new Error('Payload Too Large'), { status: 413 }));
          } else first = chunk;
        } else if (first.byteLength + chunk.byteLength > this._maxBody) {
          failed = true;
          first = undefined;
          incoming.pause();
          reject(Object.assign(new Error('Payload Too Large'), { status: 413 }));
        } else {
          chunks = new ChunkList();
          chunks.add(first);
          chunks.add(chunk);
          first = undefined;
        }
      });
      incoming.on('end', () => {
        if (failed) return;
        try {
          resolve(convert(chunks !== undefined ? chunks.bytes() : first ?? new Uint8Array(0)));
        } catch (err) {
          // For example text that is longer than a string can be
          reject(err);
        }
      });
      incoming.on('error', reject);
    });
  }
}

/** Values that `Headers` and Node.js both take as they are. */
const PLAIN_VALUE_RE = /^[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?$/;
const PLAIN_NAME_RE = /^[a-z][a-z0-9-]*$/;
/** They change how a reply is framed or are not a single value, so `writeWebResponse()` has to handle them. */
const SPECIAL_HEADERS = new Set([
  'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'trailer', 'upgrade', 'set-cookie', 'date', 'expect'
]);

const isPlainHeader = (name: string, value: unknown): boolean =>
  typeof value === 'string' && PLAIN_VALUE_RE.test(value) && PLAIN_NAME_RE.test(name) && !SPECIAL_HEADERS.has(name);

const isBodyStatus = (status: number): boolean =>
  Number.isInteger(status) && status >= 200 && status <= 599 && status !== 204 && status !== 205 && status !== 304 && status !== 413;

/**
 * A reply with its whole body in memory, from a `ctx` helper or `staticFile()`. It becomes a real `Response` when code
 * reads or changes it. Only the driver can see that nobody did.
 */
export class LazyReply {
  #body: string | Uint8Array;
  #status: number;
  #headers: Record<string, string>;
  /** The code that made it set `Content-Length`. The drivers always send the real one. */
  #showsLength: boolean;
  #real: Response | undefined = undefined;
  #sent: boolean = false;

  private constructor(body: string | Uint8Array, status: number, headers: Record<string, string>, showsLength: boolean) {
    this.#body = body;
    this.#status = status;
    this.#headers = headers;
    this.#showsLength = showsLength;
  }

  /** `undefined` when only a real `Response` has the rules for these values. Nobody may change the bytes afterwards. */
  public static make(body: string | Uint8Array, status: number, type: string, extra: Record<string, string> | undefined): Response | undefined {
    if (!isBodyStatus(status)) return undefined;
    const headers: Record<string, string> = { 'content-type': type };
    if (extra !== undefined) {
      for (const name in extra) {
        const value = extra[name];
        if (!isPlainHeader(name, value)) return undefined;
        headers[name] = value!;
      }
    }
    return new LazyReply(body, status, headers, false) as unknown as Response;
  }

  /** Bytes with a `Content-Length` that code can read. The object becomes part of the reply. */
  public static withLength(bytes: Uint8Array, status: number, headers: Record<string, string>): Response | undefined {
    if (!isBodyStatus(status)) return undefined;
    for (const name in headers) if (!isPlainHeader(name, headers[name])) return undefined;
    return new LazyReply(bytes, status, headers, true) as unknown as Response;
  }

  /** Adds what middleware set on `ctx`. The headers of the reply win. `false` when the real response has to do it. */
  public static adopt(res: Response, extra: Record<string, string> | undefined, cookies: string[] | undefined): boolean {
    if (!(#body in res) || res.#real || res.#sent || cookies) return false;
    const headers = res.#headers;
    let added: Record<string, string> | undefined;
    for (const name in extra) {
      const value = extra[name]!;
      const own = headers[name];
      if (own === value || (own !== undefined && name !== 'vary')) continue;
      if (own !== undefined || !isPlainHeader(name, value)) return false;
      (added ??= {})[name] = value;
    }
    if (added) Object.assign(headers, added);
    return true;
  }

  /** The reply for the socket, once. `undefined` when it is a real response by now. */
  public static send(res: unknown): { body: string | Uint8Array; status: number; headers: Record<string, string> } | undefined {
    if (typeof res !== 'object' || res === null || !(#body in res) || res.#real) return undefined;
    // Sending the same response twice is an error for a real one too
    if (res.#sent) return undefined;
    res.#sent = true;
    return { body: res.#body, status: res.#status, headers: res.#headers };
  }

  /** The real response, always the same one. */
  public static real(res: Response): Response {
    if (!(#body in res)) return res;
    if (res.#real) return res.#real;
    const headers = res.#showsLength ? { ...res.#headers, 'content-length': String(res.#body.length) } : res.#headers;
    const real = new Response(res.#body as any, { status: res.#status, headers });
    if (res.#sent) real.body!.cancel().catch(() => {});
    return (res.#real = real);
  }

  public get status(): number {
    return this.#real ? this.#real.status : this.#status;
  }

  /** Empty: this reply never comes from `fetch()`. */
  public get url(): string {
    return '';
  }
}

// Everything else, on any version of Node.js, goes to the real response
for (const name of Reflect.ownKeys(Response.prototype)) {
  if (Object.hasOwn(LazyReply.prototype, name) && name !== 'constructor') continue;
  const own = Object.getOwnPropertyDescriptor(Response.prototype, name)!;
  if (name === 'constructor') {
    Object.defineProperty(LazyReply.prototype, name, own);
  } else if (own.get) {
    Object.defineProperty(LazyReply.prototype, name, {
      configurable: true,
      enumerable: own.enumerable,
      get(this: Response) { return (LazyReply.real(this) as any)[name]; }
    });
  } else if (typeof own.value === 'function') {
    Object.defineProperty(LazyReply.prototype, name, {
      configurable: true,
      enumerable: own.enumerable,
      writable: true,
      value(this: Response, ...args: any[]) { return (LazyReply.real(this) as any)[name](...args); }
    });
  }
}
Object.setPrototypeOf(LazyReply.prototype, Response.prototype);

/** A copy, as a `Response` makes it: a handler may use its buffer again. `undefined` for data that only a `Response` knows. */
const copyOfBytes = (data: unknown): Uint8Array | undefined => {
  const view = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : undefined;
  // Not shared, resizable or detached memory
  if (!view || view.byteLength === 0 || !(view.buffer instanceof ArrayBuffer) || (view.buffer as { resizable?: boolean }).resizable) return undefined;
  return new Uint8Array(view);
};

/** The context of a request that came as a `LazyRequest`. */
export class LazyContext extends Context {
  /** @internal Gone once code has looked at `ctx.req`. */
  public _lazy: LazyRequest | undefined;

  constructor(trustProxy: boolean | string[], lazy: LazyRequest) {
    super(trustProxy);
    this._lazy = lazy;
  }

  public override get _src(): Request {
    return (this._lazy as unknown as Request | undefined) ?? this.req;
  }

  /** @internal The reply for a string or data that a handler returned. `undefined`: the usual code has to make it. */
  public _replyTo(value: unknown, status: number): Response | undefined {
    if (this._keepRawJson || this._setCookies) return undefined;
    if (typeof value === 'string') {
      return LazyReply.make(value, status, this._headers ? 'text/plain;charset=UTF-8' : 'text/plain', this._headers);
    }
    return this._jsonReply(value ?? null, status);
  }

  private _jsonReply(value: unknown, status: number): Response | undefined {
    if (!isBodyStatus(status)) return undefined;
    const text = JSON.stringify(value);
    if (text === undefined) return undefined;
    // Not again through `Response.json()`, because a `toJSON()` may count its calls
    return LazyReply.make(text, status, 'application/json', this._headers) ??
      new Response(text, { status, headers: { 'content-type': 'application/json', ...this._headers } });
  }

  public override json(data: any): Response {
    const reply = this._rFilter === undefined && !this._keepRawJson && !this._setCookies
      ? this._jsonReply(data === undefined ? null : data, this._status || 200)
      : undefined;
    return reply ?? super.json(data);
  }

  public override text(content: string, status?: number): Response {
    return this._textReply(content, status, 'text/plain; charset=utf-8') ?? super.text(content, status);
  }

  public override html(content: string, status?: number): Response {
    return this._textReply(content, status, 'text/html; charset=utf-8') ?? super.html(content, status);
  }

  public override bytes(data: Uint8Array | ArrayBuffer, contentType: string = 'application/octet-stream', status?: number): Response {
    const bytes = this._setCookies === undefined && isPlainHeader('content-type', contentType) ? copyOfBytes(data) : undefined;
    return (bytes && LazyReply.make(bytes, status ?? this._status, contentType, this._headers)) ?? super.bytes(data, contentType, status);
  }

  private _textReply(content: string, status: number | undefined, type: string): Response | undefined {
    if (typeof content !== 'string' || this._setCookies) return undefined;
    return LazyReply.make(content, status ?? this._status, type, this._headers);
  }
}

const define = (ctx: LazyContext, value: Request): Request => {
  ctx._lazy = undefined;
  // A plain field, as on any other context
  Object.defineProperty(ctx, 'req', { value, writable: true, enumerable: true, configurable: true });
  return value;
};
Object.defineProperty(LazyContext.prototype, 'req', {
  configurable: true,
  get(this: LazyContext) { return this._lazy && define(this, this._lazy.real()); },
  set(this: LazyContext, value: Request) { define(this, value); }
});
