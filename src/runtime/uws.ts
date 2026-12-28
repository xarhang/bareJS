import { checkLimits } from '../core/check-limit';
import { readFileSync } from 'node:fs';
import { createWsRelay } from '../core/ws-relay';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { ServeOptions, ServerHandle } from './types';
import { BODY_BYTES, Context, TRUSTED_FRAMING } from '../core/context';
import { isJsonType } from '../core/json-type';
import { parseSafeJson } from '../core/safe-json';
import { authorizeWsUpgrade } from '../core/ws-adapter';
import { matchWsRoute, type WebSocketRouteHandler } from '../core/ws-match';
import { isDevEnv, isProdEnv } from '../core/env';
import { generatorToResponse, isRawBody, rawBodyResponse } from '../core/raw-body';
import { finishFetched, keepFetched } from '../core/fetched';
import { isValidHostHeader } from '../core/proxy-ip';
import { readBodyStart, type BodyStart } from './body-start';
import { readyOf } from './ready';
import { isOtherPath, LAZY_METHODS, originOf, PLAIN_TARGET_RE } from './plain-target';
import { LazyReply, LazyRequest } from '../core/lazy-request';
import { MAX_WS_BUFFERED } from './node-ws';
import { formParams } from '../utils/form-params';

/** Configuration and type contract for `UwsRouteEntry`. */
export interface UwsRouteEntry {
  method: string;
  path: string;
  paramNames: string[];
  rawHandler: Function;
  isPureStaticString: boolean;
  isTrulyZeroArg: boolean;
  usesIp?: boolean;
  usesHeaders?: boolean;
  usesReq?: boolean;
  /** Checks the body with the schema of the route, and then calls `next`. */
  validate?: Function;
  /** Checks and strips what the handler returns with the response schema of the route. */
  responseFilter?: Function;
  /** Middleware that only sets headers on `ctx`. */
  before?: Function[];
  compressRaw?: (acceptEncoding: string | null, raw: Uint8Array, contentType: string) => { encoding: string; data: Uint8Array } | null;
  /** The `compress()` step for a handler that returns a `Response`. */
  compressResponse?: (ctx: any, res: Response) => Response | Promise<Response>;
}

const EMPTY_U8 = new Uint8Array(0);
const utf8 = new TextDecoder();
const noop = () => {};
const STANDARD_HTTP_METHODS = new Set([
  'GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'CONNECT', 'TRACE'
]);

const HTTP_STATUS_TEXT: Record<number, string> = {
  200: '200 OK',
  201: '201 Created',
  202: '202 Accepted',
  204: '204 No Content',
  206: '206 Partial Content',
  301: '301 Moved Permanently',
  302: '302 Found',
  304: '304 Not Modified',
  400: '400 Bad Request',
  401: '401 Unauthorized',
  403: '403 Forbidden',
  404: '404 Not Found',
  405: '405 Method Not Allowed',
  409: '409 Conflict',
  413: '413 Payload Too Large',
  415: '415 Unsupported Media Type',
  422: '422 Unprocessable Entity',
  429: '429 Too Many Requests',
  500: '500 Internal Server Error',
  501: '501 Not Implemented',
  502: '502 Bad Gateway',
  503: '503 Service Unavailable'
};

/** uWebSockets.js writes this text as is, so only a real status code may reach it (the same range as `new Response()`). */
function statusLine(code: number): string {
  const known = HTTP_STATUS_TEXT[code];
  if (known !== undefined) return known;
  const n = Number(code);
  if (!Number.isInteger(n) || n < 200 || n > 599) throw new RangeError('[BareJS] Invalid response status code');
  return `${n}`;
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Same rule as `Headers`: repeated request headers become one joined value. */
function collectHeaders(req: any): Record<string, string> {
  const h: Record<string, string> = Object.create(null);
  req.forEach((k: string, v: string) => {
    const seen = h[k];
    h[k] = seen === undefined ? v : `${seen}${k === 'cookie' ? '; ' : ', '}${v}`;
  });
  return h;
}

/** `getHeader()` only gives the first value of a repeated header. */
const acceptEncodingOf = (req: any): string | undefined => {
  if (typeof req?.getHeader !== 'function') return undefined;
  const first: string = req.getHeader('accept-encoding');
  if (!first || typeof req.forEach !== 'function') return first || undefined;
  const all: string[] = [];
  req.forEach((name: string, value: string) => { if (name === 'accept-encoding') all.push(value); });
  return all.length > 1 ? all.join(', ') : first;
};

/** The query without a fragment, which the slow path drops too. */
const queryOf = (req: any): string => {
  const qs: string = req.getQuery();
  if (!qs) return '';
  const hash = qs.indexOf('#');
  return hash === -1 ? qs : qs.slice(0, hash);
};

const HEADER_LINE_RE = /^[a-z0-9_-]+:(?:[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?)?$/;
/** The host of an earlier request that made a valid url. */
let knownHost = 'localhost';

/** Whether a host has only valid characters and makes a valid url, which `1.2.3.999` does not. */
const isUsableHost = (host: string): boolean => {
  if (host === knownHost) return true;
  if (!isValidHostHeader(host) || !URL.canParse(`http://${host}/`)) return false;
  knownHost = host;
  return true;
};

/**
 * `Content-Length: 0`. uWebSockets.js does not call `onData()` for it when the headers came in more than one packet, so
 * waiting for the body would never end.
 */
const hasEmptyBody = (req: any): boolean => {
  const length = typeof req?.getHeader === 'function' ? req.getHeader('content-length') : '';
  if (!/^0{1,18}$/.test(length)) return false;
  // uWebSockets.js refuses other lengths, and two that differ, only after it has called the route. Then `onData()` is not
  // called, and the handler must not run.
  let isPlain = true;
  req.forEach((name: string, value: string) => {
    if (name === 'transfer-encoding' || (name === 'content-length' && value !== length)) isPlain = false;
  });
  return isPlain;
};

/**
 * The headers of a request for a route with a body schema, or `undefined` when something about them is unusual: two
 * hosts, a host that makes no valid url, or a value that `Headers` could change or refuse. `dispatchWeb` decides on those.
 */
function collectPlainHeaders(req: any): Record<string, string> | undefined {
  const h: Record<string, string> = Object.create(null);
  let plain = true;
  req.forEach((k: string, v: string) => {
    if (h[k] !== undefined || !HEADER_LINE_RE.test(`${k}:${v}`)) plain = false;
    h[k] = v;
  });
  if (!plain) return undefined;
  const { host } = h;
  return host === undefined || isUsableHost(host) ? h : undefined;
}

/** Runs the steps around a handler in the order of the slow path: middleware, body schema, handler, response schema. */
function withSteps({ rawHandler, before, validate, responseFilter }: UwsRouteEntry): Function {
  if (!before && !validate && !responseFilter) return rawHandler;
  const filter = (ctx: UwsContext, out: any): any => {
    // What is sent now was checked, so `ctx.json()` must not do it again
    ctx._rFilter = undefined;
    return out instanceof UwsReply || isRawBody(out) ? out : responseFilter!(out, ctx._status || 200);
  };
  const run = !responseFilter ? rawHandler : (ctx: UwsContext) => {
    ctx._rFilter = responseFilter;
    const out = rawHandler(ctx);
    return out && typeof out.then === 'function' ? out.then((v: any) => filter(ctx, v)) : filter(ctx, out);
  };
  return (ctx: UwsContext) => {
    ctx._sameAsContext = true;
    if (before) for (const mw of before) mw(ctx, noop);
    return validate ? validate(ctx, () => run(ctx)) : run(ctx);
  };
}

/** Tracks a client disconnect. After it, `res` must not be used. */
class AbortWatch {
  public aborted: boolean = false;
  private _cb: (() => void) | null = null;
  private _controller: AbortController | undefined = undefined;

  constructor(res: any) {
    res.onAborted(() => {
      this.aborted = true;
      const cb = this._cb;
      this._cb = null;
      if (cb) { try { cb(); } catch {} }
      this._controller?.abort();
    });
  }

  /** Sets the one callback for a disconnect. It runs at once if the client is already gone. */
  public onAbort(cb: () => void): void {
    if (this.aborted) { try { cb(); } catch {} }
    else this._cb = cb;
  }

  get signal(): AbortSignal {
    if (!this._controller) {
      this._controller = new AbortController();
      if (this.aborted) this._controller.abort();
    }
    return this._controller.signal;
  }
}

/** A `Request` with a disconnect signal that is created on first use, because most handlers never look at it. */
class UwsRequest extends Request {
  /** @internal */
  declare _watch: AbortWatch;
}
Object.defineProperty(UwsRequest.prototype, 'signal', {
  get(this: UwsRequest) { return this._watch.signal; },
  configurable: true
});

const notUsed = (): never => { throw new Error('[BareJS] The body of this request is in memory'); };

/** A request that becomes a real one only when code looks at `ctx.req`. The body is in memory already. */
class UwsLazyRequest extends LazyRequest {
  constructor(url: string, method: string, rawHeaders: string[], body: Uint8Array, maxBody: number, private readonly _watch: AbortWatch) {
    super(url, method, { rawHeaders } as any, LAZY_METHODS[method]!, body.byteLength > 0, maxBody, notUsed, notUsed);
    if (body.byteLength > 0) this.hold(body);
  }

  public override get signal(): AbortSignal {
    return this._watch.signal;
  }

  public override real(): Request {
    if (this._real) return this._real;
    const raw = this.incoming.rawHeaders;
    const headers = new Headers();
    for (let i = 0; i < raw.length; i += 2) headers.append(raw[i]!, raw[i + 1]!);
    const body = this._held;
    const real = new UwsRequest(this.url, { method: this.method, headers, body: body as any });
    real._watch = this._watch;
    (real as any)[TRUSTED_FRAMING] = true;
    if (body) {
      // Read already: locked too, because a body that is only cancelled would read as empty
      if (this._taken) real.body!.getReader().cancel().catch(noop);
      else (real as any)[BODY_BYTES] = body;
    }
    return (this._real = real);
  }
}

const PLAIN_NAME_RE = /^[a-z0-9_-]+$/;
const ODD_VALUE_RE = /[^\t\x20-\x7e]/;

/** The url and headers of a request that needs no more checks. `undefined`: anything unusual, which `dispatchWeb` checks and answers. */
function plainRequest(req: any, method: string, path: string, query: string, isTls: boolean): { url: string; rawHeaders: string[] } | undefined {
  const target = query ? `${path}?${query}` : path;
  if (LAZY_METHODS[method] === undefined || !PLAIN_TARGET_RE.test(target)) return undefined;
  const rawHeaders: string[] = [];
  let host: string | undefined;
  let isPlain = true;
  req.forEach((name: string, value: string) => {
    if (name === 'host') {
      if (host !== undefined) isPlain = false;
      host = value;
    } else if (ODD_VALUE_RE.test(value) || !PLAIN_NAME_RE.test(name)) isPlain = false;
    rawHeaders.push(name, value);
  });
  if (!isPlain || host === undefined) return undefined;
  const origin = originOf(host);
  return origin === undefined ? undefined : { url: `${isTls ? 'https' : 'http'}${origin}${target}`, rawHeaders };
}

const isGenerator = (out: any): boolean => out !== null && typeof out === 'object' && typeof out.next === 'function';

/** Tells the source of a body that nobody will read it, so it can stop its timers and free its handles. */
function discardBody(out: any): void {
  const body = out instanceof Response ? out.body : out;
  if (!(body instanceof ReadableStream) || body.locked) return;
  try { body.cancel().catch(() => {}); } catch {}
}

/** A response made by a `UwsContext` helper. It is sent when the handler returns it, as on the other engines. */
class UwsReply {
  constructor(
    public readonly code: number,
    public readonly contentType: string,
    public readonly body: string | Uint8Array | ArrayBuffer,
    public readonly headers: Record<string, string> | undefined
  ) {
    if (code !== 200) statusLine(code);
  }

  /** Nested in other data it looks like a nested `Response`. */
  public toJSON(): object {
    return {};
  }
}

/** Converts like `new Response(data)`; uWebSockets.js throws on anything but a string or bytes. */
function toReplyBody(data: any): string | Uint8Array | ArrayBuffer {
  if (typeof data === 'string' || data instanceof Uint8Array || data instanceof ArrayBuffer) return data;
  if (data === undefined || data === null) return '';
  return ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : String(data);
}

/** Adds a chunk to a growing buffer, so a body sent in tiny chunks does not cost an object per chunk. */
function appendChunk(buf: Uint8Array, used: number, ab: ArrayBuffer): Uint8Array {
  const need = used + ab.byteLength;
  let out = buf;
  if (need > buf.byteLength) {
    out = new Uint8Array(used === 0 ? need : Math.max(need, buf.byteLength * 2));
    out.set(buf.subarray(0, used));
  }
  out.set(new Uint8Array(ab), used);
  return out;
}

/** Older versions take the first of two different `Content-Length` headers, so a proxy that takes the other one lets a second request through. */
const OLDEST_SAFE_UWS = [20, 70] as const;

/** The module and, unless its files were moved, its version. */
const loadUws = (from: string | URL): { mod: any; version?: string } => {
  const require = createRequire(from);
  const mod = require('uWebSockets.js');
  try {
    // `exports` hides package.json from `require()`
    const file = join(dirname(require.resolve('uWebSockets.js')), 'package.json');
    return { mod, version: JSON.parse(readFileSync(file, 'utf8')).version };
  } catch {
    return { mod };
  }
};

/**
 * uWebSockets.js, or `null` when it is not installed. A version with the request smuggling problem throws when the app
 * asked for `engine: 'uws'`, and otherwise gives a warning and `null`, so that `node:http` serves.
 */
export function tryLoadUws(isRequired = false): any | null {
  if (typeof (globalThis as any).Bun !== 'undefined' || typeof (globalThis as any).Deno !== 'undefined') {
    return null;
  }
  let found: { mod: any; version?: string };
  try {
    found = loadUws(join(process.cwd(), 'package.json'));
  } catch {
    try {
      found = loadUws(import.meta.url);
    } catch {
      return null;
    }
  }
  // Without a version, both are NaN and the module is used
  const [major, minor] = (found.version ?? '?').split('.').map(Number);
  if (major! < OLDEST_SAFE_UWS[0] || (major === OLDEST_SAFE_UWS[0] && minor! < OLDEST_SAFE_UWS[1])) {
    const problem = `uWebSockets.js ${found.version} accepts requests with two different Content-Length headers (request smuggling). Install ${OLDEST_SAFE_UWS.join('.')} or later`;
    if (isRequired) throw new Error(`[BareJS] ${problem}.`);
    console.warn(`[BareJS] ${problem}. Using node:http until then.`);
    return null;
  }
  return found.mod;
}

class UwsContext {
  public res: any = null;
  public params: Record<string, string> = {};
  public _store: Map<string, any> | undefined = undefined;
  public _status: number = 200;
  public _headers: Record<string, string> | undefined = undefined;
  public _setCookies: string[] | undefined = undefined;
  public _queryStr: string = '';
  public _query: Record<string, any> | undefined = undefined;
  public _url: string = '/';
  public _method: string = 'GET';
  public _isTls: boolean = false;
  public _uwsReq: any = null;
  public _reqHeadersObj: Record<string, string> | undefined = undefined;
  public _req: Request | undefined = undefined;
  public _peerIp: string | undefined = undefined;
  public _rawBody: Uint8Array | undefined = undefined;
  /** Only set on a route with a body schema. */
  public body: any = undefined;
  public _rFilter: Function | undefined = undefined;
  public _compressRaw: UwsRouteEntry['compressRaw'] = undefined;
  public _compressResponse: UwsRouteEntry['compressResponse'] = undefined;
  public _acceptEnc: string | undefined = undefined;
  public _inSync: boolean = false;
  /** A route that ran on the slow path in earlier versions: headers and errors must come out as they do there. */
  public _sameAsContext: boolean = false;

  get store(): Map<string, any> {
    if (!this._store) this._store = new Map();
    return this._store;
  }

  get _reqHeaders(): Record<string, string> | undefined {
    if (this._reqHeadersObj === undefined && this._inSync && this._uwsReq && typeof this._uwsReq.forEach === 'function') {
      this._reqHeadersObj = collectHeaders(this._uwsReq);
    }
    return this._reqHeadersObj;
  }

  set _reqHeaders(v: Record<string, string> | undefined) {
    this._reqHeadersObj = v;
  }

  public _snapshotHeaders(): void {
    if (this._reqHeadersObj === undefined && this._uwsReq && typeof this._uwsReq.forEach === 'function') {
      this._reqHeadersObj = collectHeaders(this._uwsReq);
    }
  }

  get req(): Request {
    if (!this._req) {
      const qs = this._queryStr ? `?${this._queryStr}` : '';
      const hdrs = this._reqHeaders;
      const rawHost = (hdrs?.host || 'localhost').trim();
      const host = isValidHostHeader(rawHost) ? rawHost : 'localhost';
      try {
        this._req = new Request(`${this._isTls ? 'https' : 'http'}://${host}${this._url}${qs}`, {
          method: this._method,
          headers: hdrs
        });
      } catch {
        // For example a Host such as `1.2.3.999`, or a header value that `Headers` does not take
        throw Object.assign(new Error('Bad Request'), { status: 400 });
      }
    }
    return this._req;
  }

  get query(): Record<string, any> {
    if (!this._query) {
      const q: Record<string, any> = Object.create(null);
      const qs = this._queryStr;
      if (qs) {
        let start = 0;
        const len = qs.length;
        const hasPlus = qs.indexOf('+') !== -1;
        const hasPct = qs.indexOf('%') !== -1;
        let eq = -1;
        while (start < len) {
          let amp = qs.indexOf('&', start);
          if (amp === -1) amp = len;
          if (amp > start) {
            if (eq < start) {
              eq = qs.indexOf('=', start);
              if (eq === -1) eq = len;
            }
            let k: string;
            let v: string;
            if (eq < amp) {
              k = qs.slice(start, eq);
              v = qs.slice(eq + 1, amp);
            } else {
              k = qs.slice(start, amp);
              v = '';
            }
            if (hasPlus) {
              if (k.indexOf('+') !== -1) k = k.replaceAll('+', ' ');
              if (v.indexOf('+') !== -1) v = v.replaceAll('+', ' ');
            }
            if (hasPct) {
              if (k.indexOf('%') !== -1) {
                try { k = decodeURIComponent(k); } catch { /* keep raw */ }
              }
              if (v.indexOf('%') !== -1) {
                try { v = decodeURIComponent(v); } catch { /* keep raw */ }
              }
            }
            if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
              q[k] = v;
            }
          }
          start = amp + 1;
        }
      }
      this._query = q;
    }
    return this._query;
  }

  /** All values for a (possibly repeated) query key, in order. */
  public queryAll(key: string): string[] {
    const out: string[] = [];
    const qs = this._queryStr;
    if (!qs) return out;
    if (qs.indexOf('%') !== -1) {
      // Broken encoding must come out as in `Context.queryAll()`
      for (const [k, v] of formParams(`?${qs}`)) if (k === key) out.push(v);
      return out;
    }
    const hasPlus = qs.indexOf('+') !== -1;
    const len = qs.length;
    let start = 0;
    let eq = -1;
    while (start < len) {
      let amp = qs.indexOf('&', start);
      if (amp === -1) amp = len;
      if (amp > start) {
        if (eq < start) {
          eq = qs.indexOf('=', start);
          if (eq === -1) eq = len;
        }
        const keyEnd = eq < amp ? eq : amp;
        let k = qs.slice(start, keyEnd);
        if (hasPlus) k = k.replaceAll('+', ' ');
        if (k === key) {
          const v = keyEnd < amp ? qs.slice(keyEnd + 1, amp) : '';
          out.push(hasPlus ? v.replaceAll('+', ' ') : v);
        }
      }
      start = amp + 1;
    }
    return out;
  }

  get ip(): string {
    if (this._peerIp === undefined && this._inSync && this.res) {
      try {
        this._peerIp = Buffer.from(this.res.getRemoteAddressAsText()).toString() || '0.0.0.0';
      } catch {
        this._peerIp = '0.0.0.0';
      }
    }
    return this._peerIp || '0.0.0.0';
  }

  public status(code: number): this {
    this._status = code;
    return this;
  }

  public setHeader(key: string, val: string): this {
    if (this._sameAsContext) {
      // `Headers` refuses these on the slow path
      if (!HEADER_NAME_RE.test(key.replace(/[\r\n\0]+/g, '')) || /[^\0-\xff]/.test(val)) throw new TypeError('[BareJS] Invalid header');
      // Copied, because a reply keeps the object that it was made with, and `securityHeaders()` sets one object for all requests
      this._headers = { ...this._headers };
      return Context.prototype.setHeader.call(this as any, key, val) as any;
    }
    const k = String(key);
    const v = String(val);
    if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) {
      throw new Error('[BareJS] Invalid header containing CR/LF/NUL characters');
    }
    if (!HEADER_NAME_RE.test(k)) throw new TypeError('[BareJS] Invalid header name');
    if (!this._headers) this._headers = {};
    const lower = k.toLowerCase();
    if (lower === 'vary' && this._headers['vary']) {
      const existing = this._headers['vary'];
      const seen = existing.toLowerCase().split(',').map((s) => s.trim());
      const added = v.split(',').map((s) => s.trim()).filter((s) => s && !seen.includes(s.toLowerCase()));
      if (added.length > 0) this._headers['vary'] = `${existing}, ${added.join(', ')}`;
      return this;
    }
    this._headers[lower] = v;
    return this;
  }

  public getHeader(key: string): string | undefined {
    const lower = key.toLowerCase();
    // `cache()` watches the reads on `req.headers`
    if ((this as any)._readLog) return this.req.headers.get(lower) || undefined;
    // Not `uwsReq.getHeader()`: it only gives the first value of a repeated header
    return this._reqHeaders?.[lower] || undefined;
  }

  public header(key: string): string | undefined {
    return this.getHeader(key);
  }

  public rawBytes(maxBytes: number = 10 * 1024 * 1024): Uint8Array {
    if (!(maxBytes >= 0)) checkLimits('ctx.rawBytes()', { maxBytes });
    const b = this._rawBody ?? EMPTY_U8;
    if (b.byteLength > maxBytes) throw Object.assign(new Error('Payload Too Large'), { status: 413 });
    return b;
  }

  public rawText(maxBytes: number = 10 * 1024 * 1024): string {
    const b = this.rawBytes(maxBytes);
    if (b.byteLength === 0) return '';
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
  }

  /** @internal For the validator of a body schema. The same rules as `Context`, for a body that is in memory already. */
  public jsonBodySyncOrAsync(maxBytes: number): any {
    if (!(maxBytes >= 0)) checkLimits('ctx.jsonBody()', { maxBytes });
    const bytes = this._rawBody ?? EMPTY_U8;
    if (!isJsonType(this._reqHeadersObj?.['content-type'])) return null;
    if (bytes.byteLength > maxBytes) throw Object.assign(new Error('Payload Too Large'), { status: 413 });
    if (bytes.byteLength === 0) return null;
    try {
      return parseSafeJson(utf8.decode(bytes));
    } catch {
      throw Object.assign(new Error('Malformed JSON payload'), { status: 400 });
    }
  }

  public set(key: string, val: any): this {
    this.store.set(key, val);
    return this;
  }

  public get<T = any>(key: string): T | undefined {
    return this._store ? this._store.get(key) : undefined;
  }

  /** Same skip rules as the Web-Standard `compress()` path. */
  private _compress(raw: Uint8Array, contentType: string, code: number, h: Record<string, string> | undefined) {
    if (code === 206 || h?.['content-encoding']) return null;
    if (h?.['cache-control']?.toLowerCase().includes('no-transform')) return null;
    if (contentType.toLowerCase().includes('text/event-stream')) return null;
    return this._compressRaw!(this._acceptEnc!, raw, contentType);
  }

  /** What the reply was made with, plus the headers that were set after it. */
  private _withLateHeaders({ headers, contentType, code }: UwsReply): Record<string, string> | undefined {
    const late = this._headers;
    if (!late || late === headers) return headers;
    const all: Record<string, string> = { ...late, ...headers };
    if (headers?.['content-type'] === undefined && contentType && code !== 204 && code !== 205 && code !== 304) delete all['content-type'];
    if (headers?.['vary'] && late['vary']) {
      const seen = headers['vary'].toLowerCase().split(',').map((v) => v.trim());
      const added = late['vary'].split(',').map((v) => v.trim()).filter((v) => v && !seen.includes(v.toLowerCase()));
      if (added.length > 0) all['vary'] = `${headers['vary']}, ${added.join(', ')}`;
    }
    return all;
  }

  /** Writes a reply. Everything that can throw runs before the first write. */
  public _send(res: any, reply: UwsReply): void {
    const { code, body } = reply;
    const headers = this._sameAsContext ? this._withLateHeaders(reply) : reply.headers ?? this._headers;
    const contentType = headers?.['content-type'] || reply.contentType;
    const isNullBody = code === 204 || code === 205 || code === 304;
    const isHead = this._method === 'HEAD';
    let comp: ReturnType<UwsContext['_compress']> = null;
    if (!isNullBody && !isHead && this._compressRaw && this._acceptEnc) {
      const raw = typeof body === 'string' ? Buffer.from(body) : body instanceof Uint8Array ? body : new Uint8Array(body);
      comp = this._compress(raw, contentType, code, headers);
    }
    if (code !== 200) res.writeStatus(statusLine(code));
    if (comp) {
      res.writeHeader('content-encoding', comp.encoding);
      const vary = headers?.['vary'];
      if (!vary) res.writeHeader('vary', 'Accept-Encoding');
      else if (!vary.toLowerCase().split(',').some((s) => s.trim() === 'accept-encoding')) {
        res.writeHeader('vary', `${vary}, Accept-Encoding`);
      } else res.writeHeader('vary', vary);
    }
    if (!isNullBody && contentType && !headers?.['content-type']) res.writeHeader('content-type', contentType);
    if (headers) {
      for (const k in headers) {
        let v = headers[k]!;
        if (comp) {
          if (k === 'vary') continue;
          if (k === 'etag' && !v.startsWith('W/')) v = `W/${v}`;
        }
        res.writeHeader(k, v);
      }
    }
    if (isNullBody) res.end();
    else if (isHead) endHead(res, typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
    else res.end(comp ? comp.data : wellFormed(body));
  }

  public json(data: any): any {
    const status = this._status || 200;
    const headers = this._headers;
    const toReply = (val: any) => new UwsReply(status, 'application/json', JSON.stringify(val === undefined ? null : val) ?? 'null', headers);
    if (this._rFilter === undefined) return toReply(data);
    const send = (val: any) => val instanceof Response ? val : toReply(val);
    const filtered = this._rFilter(data, status);
    return filtered && typeof filtered.then === 'function' ? filtered.then(send) : send(filtered);
  }

  public text(data: string, status?: number): UwsReply {
    return new UwsReply(status ?? this._status, 'text/plain; charset=utf-8', toReplyBody(data), this._headers);
  }

  public bytes(
    data: Uint8Array | ArrayBuffer,
    contentType: string = 'application/octet-stream',
    status?: number
  ): UwsReply {
    return new UwsReply(status ?? this._status, contentType, toReplyBody(data), this._headers);
  }

  public html(data: string, status?: number): UwsReply {
    return new UwsReply(status ?? this._status, 'text/html; charset=utf-8', toReplyBody(data), this._headers);
  }

  public redirect(url: string, status: number = 302): UwsReply {
    if (/[\r\n\0]/.test(url)) {
      throw new Error('[BareJS] Invalid redirect URL containing CR/LF/NUL characters');
    }
    return new UwsReply(status, '', '', { ...this._headers, location: String(url) });
  }
}

const peerIpOf = (res: any): string => {
  try {
    return Buffer.from(res.getRemoteAddressAsText()).toString() || '0.0.0.0';
  } catch {
    return '0.0.0.0';
  }
};

/** Ends a `HEAD` response. Without a known length no `Content-Length` is sent. */
function endHead(res: any, byteLength?: number): void {
  if (typeof res.endWithoutBody !== 'function') res.end();
  else if (byteLength === undefined) res.endWithoutBody();
  else res.endWithoutBody(byteLength);
}

/** Answers to HEAD requests. A body in one would be read as the start of the next answer on the connection. */
const headReplies = new WeakSet<object>();

const endJson = (res: any, json: string): void => {
  if (headReplies.has(res)) endHead(res, Buffer.byteLength(json));
  else res.end(json);
};

const sendJson = (res: any, status: string, json: string): void => {
  res.writeStatus(status);
  res.writeHeader('content-type', 'application/json');
  endJson(res, json);
};

/** uWebSockets.js would send half of a surrogate pair as invalid UTF-8. */
const wellFormed = (body: any): any =>
  typeof body === 'string' && !(body as any).isWellFormed() ? (body as any).toWellFormed() : body;

function writeUwsHeaders(res: any, webRes: Response): void {
  const status = webRes.status;
  if (status !== 200) res.writeStatus(statusLine(status));
  const { headers } = webRes;
  let hasCookies = false;
  headers.forEach((value, key) => {
    if (key === 'set-cookie') hasCookies = true;
    else if (key !== 'content-length' && key !== 'transfer-encoding') res.writeHeader(key, value);
  });
  if (hasCookies) for (const cookie of headers.getSetCookie()) res.writeHeader('set-cookie', cookie);
}

/** A smaller reply fits in the buffers of the system, so it is gone at once. */
const LARGE_REPLY = 256 * 1024;

/** Ends a reply inside `res.cork()`. `finish` runs once the system has all of a large one, so that `stop()` waits for a slow client. */
function endWhole(res: any, bytes: Uint8Array, finish: () => void): void {
  const all = asBuffer(bytes);
  if (all.byteLength <= LARGE_REPLY || typeof res.tryEnd !== 'function') {
    res.end(all);
    return finish();
  }
  if (res.tryEnd(all, all.byteLength)[0]) return finish();
  res.onWritable((offset: number) => {
    const [ok] = res.tryEnd(all.subarray(offset), all.byteLength);
    if (ok) finish();
    return ok;
  });
}

const asBuffer = (u8: Uint8Array): Buffer => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);

/** Writes a streamed `Response` body. A class, because closures would be created again for every reply. */
class BodyWriter {
  private readonly _reader: { read(): Promise<any>; cancel(): Promise<void> };
  private _headersSent: boolean = false;
  private _finished: boolean = false;
  /** The read that `readBodyStart()` left open while the socket was full. */
  private _pendingRead: Promise<any> | undefined = undefined;

  constructor(
    private readonly _res: any,
    private readonly _webRes: Response,
    private readonly _abort: AbortWatch,
    private readonly _onComplete: (() => void) | undefined
  ) {
    this._reader = _webRes.body!.getReader();
  }

  public start(isHead: boolean): void {
    this._abort.onAbort(() => this._cancel());
    if (this._finished) return;
    readBodyStart(this._reader).then((start) => this._onStart(start, isHead)).catch(() => this._fail());
  }

  private _finish(): void {
    if (this._finished) return;
    this._finished = true;
    this._onComplete?.();
  }

  private _cancel(): void {
    if (this._finished) return;
    try { this._reader.cancel().catch(() => {}); } catch {}
    this._finish();
  }

  private _fail(): void {
    if (this._finished) return;
    if (!this._abort.aborted) { try { this._res.close(); } catch {} }
    this._cancel();
  }

  /** Call inside `res.cork()`. */
  private _writeHeaders(): void {
    if (this._headersSent) return;
    this._headersSent = true;
    writeUwsHeaders(this._res, this._webRes);
  }

  private _onStart(start: BodyStart, isHead: boolean): void {
    if (this._finished) return;
    const res = this._res;
    const { chunk } = start;
    if (isHead) {
      res.cork(() => {
        this._writeHeaders();
        endHead(res, start.complete ? (chunk?.byteLength ?? 0) : undefined);
      });
      if (start.complete) this._finish();
      else this._cancel();
      return;
    }
    if (start.complete) {
      res.cork(() => {
        this._writeHeaders();
        if (chunk) return endWhole(res, chunk, () => this._finish());
        res.end();
        this._finish();
      });
      return;
    }
    if (!chunk) {
      // The client of a stream that has nothing to send yet should know that it is open
      if (typeof res.beginWrite === 'function') {
        res.cork(() => {
          this._writeHeaders();
          res.beginWrite();
        });
      }
      this._pump(start.next!);
    } else if (this._write(chunk, start.second)) {
      this._pump(start.next ?? this._reader.read());
    } else {
      this._pendingRead = start.next;
    }
  }

  /** Returns `false` when the socket is full. The body then goes on once the client has read enough. */
  private _write(value: Uint8Array, second?: Uint8Array): boolean {
    const res = this._res;
    let ok = true;
    res.cork(() => {
      this._writeHeaders();
      ok = res.write(asBuffer(value));
      if (second) ok = res.write(asBuffer(second));
    });
    if (ok || typeof res.onWritable !== 'function') return true;
    let waiting = true;
    res.onWritable(() => {
      if (!waiting || this._finished) return true;
      waiting = false;
      const next = this._pendingRead ?? this._reader.read();
      this._pendingRead = undefined;
      this._pump(next);
      return true;
    });
    return false;
  }

  private _pump(next: Promise<any>): void {
    next.then((read) => this._onRead(read)).catch(() => this._fail());
  }

  private _onRead({ value, done }: { value?: Uint8Array; done: boolean }): void {
    if (this._finished) return;
    if (done) {
      this._res.cork(() => {
        this._writeHeaders();
        this._res.end();
      });
      this._finish();
    } else if (!(value!.byteLength > 0) || this._write(value!)) {
      this._pump(this._reader.read());
    }
  }
}

function writeWebResponseToUws(
  res: any,
  webRes: Response,
  watch?: AbortWatch,
  onComplete?: () => void,
  method?: string
): void {
  const isHead = method === 'HEAD';
  const declared = isHead ? webRes.headers.get('content-length') : null;
  if (!webRes.body || declared !== null) {
    discardBody(webRes);
    if (!watch?.aborted) {
      res.cork(() => {
        writeUwsHeaders(res, webRes);
        // A HEAD reply may have lost its body before it got here, so without a declared length there is none to give
        if (isHead) endHead(res, declared !== null && Number(declared) >= 0 ? Number(declared) : undefined);
        else res.end();
      });
    }
    onComplete?.();
    return;
  }

  new BodyWriter(res, webRes, watch ?? new AbortWatch(res), onComplete).start(isHead);
}

/** Adds headers set through `ctx` to a returned `Response`, whose own headers win (except `vary`, which is merged). */
function withCtxHeaders(webRes: Response, ctx: UwsContext | null): Response {
  if (!ctx?._headers) return webRes;
  const headers = new Headers(webRes.headers);
  for (const [name, value] of Object.entries(ctx._headers)) {
    const own = headers.get(name);
    if (own === null) headers.set(name, value);
    else if (name === 'vary') {
      const seen = own.toLowerCase().split(',').map((v) => v.trim());
      for (const v of value.split(',')) if (!seen.includes(v.trim().toLowerCase())) headers.append('vary', v.trim());
    }
  }
  return keepFetched(webRes, new Response(webRes.body, { status: webRes.status, statusText: webRes.statusText, headers }));
}

/** Sends a `Response` returned on the fast path, with the headers set on `ctx` and the route's `compress()`. */
function writeCtxResponse(
  res: any,
  out: Response,
  ctx: UwsContext | null,
  watch?: AbortWatch,
  onComplete?: () => void,
  method?: string
): void {
  const webRes = withCtxHeaders(out, ctx);
  const compress = ctx?._compressResponse;
  const accept = ctx?._acceptEnc;
  if (!compress || !accept) {
    writeWebResponseToUws(res, webRes, watch, onComplete, method);
    return;
  }
  let abort = watch;
  const req = {
    method,
    headers: new Headers({ 'accept-encoding': accept }),
    get signal() { return (abort ??= new AbortWatch(res)).signal; }
  };
  const done = compress({ req }, webRes);
  if (done instanceof Response) {
    writeWebResponseToUws(res, done, watch, onComplete, method);
    return;
  }
  const gone = (abort ??= new AbortWatch(res));
  done
    .then((compressed) => sendOrFail(res, gone, onComplete, () => {
      if (gone.aborted) { discardBody(compressed); onComplete?.(); }
      else writeWebResponseToUws(res, compressed, gone, onComplete, method);
    }))
    .catch((err) => sendOrFail(res, gone, onComplete, () => { throw err; }));
}

/** Sends what a handler returned. It may throw, so call it through `sendOrFail()`. */
function writeOutToUws(
  res: any,
  ctx: UwsContext | null,
  out: any,
  watch?: AbortWatch,
  onComplete?: () => void,
  method?: string
): void {
  if (watch?.aborted) {
    discardBody(out);
    onComplete?.();
    return;
  }
  if (out instanceof Response) {
    writeCtxResponse(res, out, ctx, watch, onComplete, method);
    return;
  }
  const isBytes = out instanceof Uint8Array || out instanceof ArrayBuffer;
  if (!isBytes && isRawBody(out)) {
    const raw = rawBodyResponse(out, ctx?._status, ctx?._headers);
    writeWebResponseToUws(res, withCtxHeaders(raw, ctx), watch, onComplete, method);
    return;
  }
  if (isGenerator(out)) {
    writeWebResponseToUws(res, generatorToResponse(out, ctx?._status || 200, ctx?._headers), watch, onComplete, method);
    return;
  }
  if (ctx) {
    const reply = out instanceof UwsReply ? out
      : isBytes ? ctx.bytes(out)
      : typeof out === 'string' ? ctx.text(out)
      : ctx.json(out);
    if (watch) res.cork(() => ctx._send(res, reply));
    else ctx._send(res, reply);
  } else {
    const body = isBytes || typeof out === 'string' ? out : (JSON.stringify(out ?? null) ?? 'null');
    const type = isBytes ? 'application/octet-stream' : typeof out === 'string' ? 'text/plain;charset=utf-8' : 'application/json';
    const write = () => {
      res.writeHeader('content-type', type);
      if (method === 'HEAD') endHead(res, typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
      else res.end(wellFormed(body));
    };
    if (watch) res.cork(write);
    else write();
  }
  onComplete?.();
}

/**
 * Runs a write and answers with an error if it throws. A throw must not get out of here: in a request callback
 * uWebSockets.js ends the process, and in a promise callback Node.js does.
 */
function sendOrFail(res: any, watch: AbortWatch | undefined, onComplete: (() => void) | undefined, write: () => void, ctx?: UwsContext | null): void {
  try {
    write();
  } catch (err) {
    if (!watch?.aborted) {
      try {
        res.cork(() => writeUwsError(res, err, ctx));
      } catch {
        try { res.close(); } catch {}
      }
    }
    onComplete?.();
  }
}

function writeUwsError(res: any, err: any, ctx?: UwsContext | null): void {
  // As in `Response.json(…, { status })`, which also takes the text '404'
  const code = err?.status >= 400 && err.status < 500 ? Math.trunc(Number(err.status)) : 500;
  const msg =
    code === 500
      ? (isDevEnv() ? (err?.message || 'Internal Server Error') : 'Internal Server Error')
      : (err?.message || 'Bad Request');
  const stack = code === 500 && ctx?._sameAsContext && isDevEnv() ? err?.stack : undefined;
  const payload = JSON.stringify({ status: code, message: String(msg), stack });
  res.writeStatus(statusLine(code));
  res.writeHeader('content-type', 'application/json');
  // What the handler set before it threw, such as `Retry-After`
  for (const name in ctx?._headers) {
    if (!/^(?:content-type|content-length|transfer-encoding)$/i.test(name)) res.writeHeader(name, ctx!._headers![name]!);
  }
  endJson(res, payload);
}

const UWS_METHOD_MAP: Record<string, string> = {
  GET: 'get',
  HEAD: 'head',
  DELETE: 'del',
  OPTIONS: 'options',
  POST: 'post',
  PUT: 'put',
  PATCH: 'patch'
};

/** uWebSockets.js only loads TLS material from disk, so inline PEM would otherwise be used as a file name. */
function assertUwsTlsFiles(tls: NonNullable<ServeOptions['tls']>): void {
  for (const [name, value] of [['key', tls.keyFileName ?? tls.key], ['cert', tls.certFileName ?? tls.cert], ['ca', tls.ca]] as const) {
    if (value !== undefined && (typeof value !== 'string' || value.includes('-----BEGIN'))) {
      throw new Error(
        `[BareJS] uWebSockets.js needs a file path for tls.${name}, not inline PEM. Write it to a file, or use engine: 'http'.`
      );
    }
  }
}

/** BareJS `serveUws` helper function. */
export function serveUws(
  opts: ServeOptions & { uwsRoutes?: UwsRouteEntry[] },
  uwsMod: any
): ServerHandle {
  const isTls = Boolean(opts.tls);
  const isNativeUws = typeof uwsMod?.SHARED_COMPRESSOR === 'number' || typeof uwsMod?.DISABLED === 'number';
  if (opts.tls) assertUwsTlsFiles(opts.tls);
  const app = opts.tls
    ? uwsMod.SSLApp({
        key_file_name: opts.tls.keyFileName ?? (typeof opts.tls.key === 'string' ? opts.tls.key : undefined),
        cert_file_name: opts.tls.certFileName ?? (typeof opts.tls.cert === 'string' ? opts.tls.cert : undefined),
        ...(opts.tls.passphrase ? { passphrase: opts.tls.passphrase } : {}),
        ...(opts.tls.ca && typeof opts.tls.ca === 'string' ? { ca_file_name: opts.tls.ca } : {})
      })
    : uwsMod.App();
  const isProd = isProdEnv();
  let inFlight = 0;
  /** Counts one running request. The returned function may be called more than once. */
  const track = (): (() => void) => {
    inFlight++;
    let running = true;
    return () => {
      if (running) {
        running = false;
        inFlight--;
      }
    };
  };
  const release = (ctx: UwsContext | null): void => {
    // Not reused: code that still holds `ctx` after the reply must never touch the next request
    if (ctx) ctx._uwsReq = ctx.res = null;
  };
  /** Sends the result of an async handler. `ctx` stays with the request until the handler has settled. */
  const settle = (res: any, ctx: UwsContext | null, out: any, watch: AbortWatch, method: string): void => {
    const done = track();
    // A throw in finishFetched() must reach the second function below: an unhandled rejection ends the process
    Promise.resolve(out).then(finishFetched).then(
      (reply: any) => {
        sendOrFail(res, watch, done, () => writeOutToUws(res, ctx, reply, watch, done, method));
        release(ctx);
      },
      (e: any) => {
        sendOrFail(res, watch, done, () => { throw e; }, ctx);
        release(ctx);
      }
    );
  };

  /**
   * Sends the result of a sync handler. Only a `Response` or a stream can still be on its way after this call, so the
   * other results are not counted.
   */
  const reply = (res: any, ctx: UwsContext | null, out: any, method: string): void => {
    const fixed = finishFetched(out);
    // Not `!==`: a handler can return NaN
    if (!Object.is(fixed, out)) return settle(res, ctx, fixed, new AbortWatch(res), method);
    if (out instanceof Response || (typeof out === 'object' && !(out instanceof UwsReply) && (isRawBody(out) || isGenerator(out)))) {
      const watch = new AbortWatch(res);
      const done = track();
      sendOrFail(res, watch, done, () => writeOutToUws(res, ctx, out, watch, done, method), ctx);
    } else {
      writeOutToUws(res, ctx, out, undefined, undefined, method);
    }
  };

  const isHostValid = (req: any): boolean => {
    if (!req) return true;
    if (isNativeUws && typeof req.getHeader === 'function') {
      const rawHost = req.getHeader('host');
      if (rawHost && !isUsableHost(rawHost.trim())) return false;
      return true;
    }
    if (typeof req.forEach === 'function') {
      let host = 'localhost';
      let hostCount = 0;
      req.forEach((k: string, v: string) => {
        if (k === 'host') {
          hostCount++;
          host = v.trim();
        }
      });
      if (hostCount > 1 || (hostCount === 1 && !isUsableHost(host))) return false;
    }
    return true;
  };

  /** For routes that do not read their parameters. */
  const hasOtherPath = (req: any, count: number): boolean => {
    for (let i = 0; i < count; i++) {
      const value = req.getParameter(i);
      if (isOtherPath(value) || (value?.length <= 6 && /^(?:\.|%2e){1,2}$/i.test(value))) return true;
    }
    return false;
  };

  const maxBody = opts.maxRequestBodySize ?? 10 * 1024 * 1024;

  // Set once hooks or routes were added after listen(): the routes below do not know about them
  let routesDropped = false;
  let stopping = false;
  /** All requests have ended, and the `onStop` hooks may have closed what the handlers need. */
  let stopped = false;

  // Tier 1: Direct uWS fast-path (GET, HEAD, DELETE, OPTIONS, POST, PUT, PATCH)
  if (opts.uwsRoutes) {
    for (const r of opts.uwsRoutes) {
      const uwsMethod = UWS_METHOD_MAP[r.method];
      if (!uwsMethod) continue;
      const isHeadRoute = r.method === 'HEAD';
      const isBodyMethod = r.method === 'POST' || r.method === 'PUT' || r.method === 'PATCH';

      const strict = Boolean(r.before || r.validate || r.responseFilter);
      if (!strict && isProd && r.isPureStaticString && !isBodyMethod && !r.compressRaw) {
        const buf = Buffer.from(r.rawHandler());
        app[uwsMethod](r.path, (res: any, req: any) => {
          if (routesDropped || hasOtherPath(req, r.paramNames.length)) return dispatchWeb(res, req);
          if (isHeadRoute) headReplies.add(res);
          if (!isHostValid(req)) {
            sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
            return;
          }
          res.writeHeader('content-type', 'text/plain;charset=utf-8');
          if (r.method === 'HEAD' && typeof res.endWithoutBody === 'function') {
            res.endWithoutBody(buf.byteLength);
          } else {
            res.end(buf);
          }
        });
        continue;
      }

      if (!strict && isProd && r.isTrulyZeroArg && !isBodyMethod && !r.compressRaw) {
        const fn = r.rawHandler;
        app[uwsMethod](r.path, (res: any, req: any) => {
          if (routesDropped || hasOtherPath(req, r.paramNames.length)) return dispatchWeb(res, req);
          if (isHeadRoute) headReplies.add(res);
          if (!isHostValid(req)) {
            sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
            return;
          }
          try {
            const out = fn();
            if (out && typeof out.then === 'function') {
              settle(res, null, out, new AbortWatch(res), r.method);
              return;
            }
            reply(res, null, out, r.method);
          } catch (e) {
            sendOrFail(res, undefined, undefined, () => { throw e; });
          }
        });
        continue;
      }

      const fn = withSteps(r);
      const paramNames = r.paramNames;
      const pLen = paramNames.length;
      const compressRaw = r.compressRaw;
      const needsAsyncIp = r.usesIp !== false;
      const needsAsyncHeaders = r.usesHeaders !== false;

      if (isBodyMethod) {
        app[uwsMethod](r.path, (res: any, req: any) => {
          if (routesDropped) return dispatchWeb(res, req);
          let snapHeaders: Record<string, string> | undefined;
          if (strict) {
            snapHeaders = collectPlainHeaders(req);
            if (!snapHeaders) return dispatchWeb(res, req);
          } else if (!isHostValid(req)) {
            sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
            return;
          }
          const queryStr = req && typeof req.getQuery === 'function' ? queryOf(req) : '';
          const urlPath = req && typeof req.getUrl === 'function' ? req.getUrl() : r.path;
          let params: Record<string, string> | undefined;
          if (req && pLen > 0) {
            params = {};
            for (let i = 0; i < pLen; i++) {
              const rawVal = req.getParameter(i);
              if (typeof rawVal === 'string' && rawVal.indexOf('%') !== -1) {
                try { params[paramNames[i]] = decodeURIComponent(rawVal); } catch { params[paramNames[i]] = rawVal; }
              } else {
                params[paramNames[i]] = rawVal;
              }
              if (isOtherPath(params[paramNames[i]])) return dispatchWeb(res, req);
            }
          }
          const acceptEnc = compressRaw ? acceptEncodingOf(req) : undefined;
          if (!snapHeaders && needsAsyncHeaders && req && typeof req.forEach === 'function') {
            snapHeaders = collectHeaders(req);
          }
          let snapPeerIp: string | undefined;
          if (needsAsyncIp) {
            try {
              snapPeerIp = Buffer.from(res.getRemoteAddressAsText()).toString() || '0.0.0.0';
            } catch {
              snapPeerIp = '0.0.0.0';
            }
          }

          const watch = new AbortWatch(res);
          let rejected = false;
          let body: Uint8Array = EMPTY_U8;
          let totalLen = 0;

          const runHandler = (bodyBytes: Uint8Array) => {
            const ctx = new UwsContext();
            ctx.res = res;
            ctx._isTls = isTls;
            ctx._method = r.method;
            ctx._queryStr = queryStr;
            ctx._url = urlPath;
            ctx._rawBody = bodyBytes;
            if (params) ctx.params = params;
            if (snapHeaders) ctx._reqHeadersObj = snapHeaders;
            if (snapPeerIp !== undefined) ctx._peerIp = snapPeerIp;
            if (compressRaw) {
              ctx._compressRaw = compressRaw;
              ctx._compressResponse = r.compressResponse;
              ctx._acceptEnc = acceptEnc;
            }
            ctx._inSync = true;
            try {
              const out = finishFetched(fn(ctx));
              ctx._inSync = false;
              if (out && typeof out.then === 'function') {
                settle(res, ctx, out, watch, r.method);
                return;
              }
              const done = track();
              sendOrFail(res, watch, done, () => writeOutToUws(res, ctx, out, watch, done, r.method));
            } catch (e) {
              sendOrFail(res, watch, undefined, () => { throw e; }, ctx);
            }
            release(ctx);
          };

          if (hasEmptyBody(req)) return runHandler(EMPTY_U8);
          res.onData((ab: ArrayBuffer, isLast: boolean) => {
            if (watch.aborted || rejected) return;
            totalLen += ab.byteLength;
            if (totalLen > maxBody) {
              rejected = true;
              res.cork(() => {
                sendJson(res, '413 Payload Too Large', JSON.stringify({ status: 413, message: 'Payload Too Large' }));
              });
              return;
            }
            // Copied, because uWebSockets.js reuses the memory of `ab`
            if (ab.byteLength > 0) body = appendChunk(body, totalLen - ab.byteLength, ab);
            if (isLast) runHandler(totalLen === body.byteLength ? body : body.slice(0, totalLen));
          });
        });
        continue;
      }

      app[uwsMethod](r.path, (res: any, req: any) => {
        if (routesDropped) return dispatchWeb(res, req);
        if (isHeadRoute) headReplies.add(res);
        const plainHeaders = strict ? collectPlainHeaders(req) : undefined;
        if (strict && !plainHeaders) return dispatchWeb(res, req);
        if (!strict && !isHostValid(req)) {
          sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
          return;
        }

        const ctx = new UwsContext();
        ctx._reqHeadersObj = plainHeaders;
        ctx.res = res;
        ctx._isTls = isTls;
        ctx._uwsReq = req;
        ctx._method = r.method;
        if (compressRaw) {
          ctx._compressRaw = compressRaw;
          ctx._compressResponse = r.compressResponse;
          ctx._acceptEnc = acceptEncodingOf(req);
        }
        if (req) {
          if (typeof req.getQuery === 'function') ctx._queryStr = queryOf(req);
          if (typeof req.getUrl === 'function') {
            const rawPath = req.getUrl();
            ctx._url = r.method === 'OPTIONS' && rawPath === '*' ? '/' : rawPath;
          }
          if (pLen > 0) {
            const p: Record<string, string> = {};
            for (let i = 0; i < pLen; i++) {
              const rawVal = req.getParameter(i);
              if (typeof rawVal === 'string' && rawVal.indexOf('%') !== -1) {
                try { p[paramNames[i]] = decodeURIComponent(rawVal); } catch { p[paramNames[i]] = rawVal; }
              } else {
                p[paramNames[i]] = rawVal;
              }
              if (isOtherPath(p[paramNames[i]])) return dispatchWeb(res, req);
            }
            ctx.params = p;
          }
        }
        ctx._inSync = true;
        try {
          const out = fn(ctx);
          ctx._inSync = false;
          if (out && typeof out.then === 'function') {
            if (needsAsyncHeaders) {
              ctx._snapshotHeaders();
            }
            if (needsAsyncIp && ctx._peerIp === undefined) {
              try {
                ctx._peerIp = Buffer.from(res.getRemoteAddressAsText()).toString() || '0.0.0.0';
              } catch {
                ctx._peerIp = '0.0.0.0';
              }
            }
            ctx._uwsReq = null;
            settle(res, ctx, out, new AbortWatch(res), r.method);
            return;
          }
          reply(res, ctx, out, r.method);
        } catch (e) {
          ctx._inSync = false;
          sendOrFail(res, undefined, undefined, () => { throw e; }, ctx);
        }
        release(ctx);
      });
    }
  }

  /** Calls `run` with the whole body, at once when there is none. */
  const withBody = (res: any, req: any, method: string, watch: AbortWatch, run: (body: Uint8Array) => void): void => {
    if (method === 'GET' || method === 'HEAD' || hasEmptyBody(req)) return run(EMPTY_U8);
    let body: Uint8Array = EMPTY_U8;
    let totalLen = 0;
    let rejected = false;
    res.onData((ab: ArrayBuffer, isLast: boolean) => {
      if (watch.aborted || rejected) return;
      totalLen += ab.byteLength;
      if (totalLen > maxBody) {
        rejected = true;
        res.cork(() => {
          sendJson(res, '413 Payload Too Large', JSON.stringify({ status: 413, message: 'Payload Too Large' }));
        });
        return;
      }
      if (ab.byteLength > 0) body = appendChunk(body, totalLen - ab.byteLength, ab);
      if (isLast) run(totalLen === body.byteLength ? body : body.slice(0, totalLen));
    });
  };

  /** Runs the app without a web `Request`, and without a `Response` when nothing needed one. */
  const dispatchLazy = (res: any, lazy: LazyRequest, fetch: (req: LazyRequest, peerIp?: string) => any, peerIp: string, watch: AbortWatch): void => {
    const done = track();
    const fail = (e: any) => sendOrFail(res, watch, done, () => { throw e; });
    const send = (out: any) => sendOrFail(res, watch, done, () => {
      const light = watch.aborted ? undefined : LazyReply.send(out);
      if (!light) return writeOutToUws(res, null, LazyReply.real(out), watch, done, lazy.method);
      res.cork(() => {
        if (light.status !== 200) res.writeStatus(statusLine(light.status));
        for (const name in light.headers) res.writeHeader(name, light.headers[name]);
        const { body } = light;
        if (typeof body !== 'string' || body.length > LARGE_REPLY) {
          watch.onAbort(done);
          return endWhole(res, typeof body === 'string' ? Buffer.from(body) : body, done);
        }
        res.end(wellFormed(body));
        done();
      });
    });
    let out: any;
    try {
      out = fetch(lazy, peerIp);
    } catch (e) {
      return fail(e);
    }
    if (typeof out?.then === 'function') out.then(send, fail);
    else send(out);
  };

  // Tier 2: Full Web-Standard Request/Response fallback for complex middlewares, 404, absolute-form URIs, etc.
  const dispatchWeb = (res: any, req: any): void => {
    // On a connection that was idle when the server stopped
    if (stopped) {
      res.close();
      return;
    }
    const watch = new AbortWatch(res);

    const method = req.getMethod().toUpperCase();
    if (method === 'HEAD') headReplies.add(res);
    if (!STANDARD_HTTP_METHODS.has(method)) {
      if (!watch.aborted) {
        res.cork(() => {
          sendJson(res, '501 Not Implemented', '{"status":"error","message":"Not Implemented"}');
        });
      }
      return;
    }

    const rawUrlPath = req.getUrl();
    let urlPath: string;
    let queryStr = req.getQuery();
    let fallbackHost: string | undefined;
    if (method === 'OPTIONS' && rawUrlPath === '*') {
      urlPath = '/';
    } else if (rawUrlPath.startsWith('/')) {
      urlPath = rawUrlPath;
    } else if (rawUrlPath.startsWith('http://') || rawUrlPath.startsWith('https://')) {
      try {
        const parsed = new URL(rawUrlPath);
        urlPath = parsed.pathname || '/';
        if (!queryStr && parsed.search) queryStr = parsed.search.slice(1);
        fallbackHost = parsed.host;
      } catch {
        if (!watch.aborted) {
          res.cork(() => {
            sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
          });
        }
        return;
      }
    } else {
      if (!watch.aborted) {
        res.cork(() => {
          sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
        });
      }
      return;
    }

    const lazyFetch = opts.lazyFetch?.();
    const plain = lazyFetch ? plainRequest(req, method, rawUrlPath, queryStr, isTls) : undefined;
    if (plain) {
      const peerIp = peerIpOf(res);
      const { url, rawHeaders } = plain;
      withBody(res, req, method, watch, (body) => dispatchLazy(res, new UwsLazyRequest(url, method, rawHeaders, body, maxBody, watch), lazyFetch!, peerIp, watch));
      return;
    }

    const headers = new Headers();
    let host = fallbackHost || 'localhost';
    let hostCount = 0;
    let invalidHeader = false;
    req.forEach((k: string, v: string) => {
      if (k === 'host') {
        hostCount++;
        host = v.trim();
      }
      try {
        headers.append(k, v);
      } catch {
        invalidHeader = true;
      }
    });
    // Before the body: a request with a bad host is refused for that, also when its body is too large
    if (invalidHeader || hostCount > 1 || !isUsableHost(host)) {
      if (!watch.aborted) {
        res.cork(() => {
          sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
        });
      }
      return;
    }
    const fullUrl = `${isTls ? 'https' : 'http'}://${host}${urlPath}${queryStr ? `?${queryStr}` : ''}`;
    const peerIp = peerIpOf(res);

    withBody(res, req, method, watch, (bodyBuf) => {
      if (watch.aborted) return;
      let webReq: UwsRequest;
      try {
        webReq = new UwsRequest(fullUrl, {
          method,
          headers,
          body: bodyBuf.length > 0 ? (bodyBuf as any) : undefined
        });
        (webReq as any)[TRUSTED_FRAMING] = true;
        if (bodyBuf.length > 0) (webReq as any)[BODY_BYTES] = bodyBuf;
        webReq._watch = watch;
      } catch {
        if (!watch.aborted) {
          res.cork(() => {
            sendJson(res, '400 Bad Request', '{"status":"error","message":"Bad Request"}');
          });
        }
        return;
      }
      const done = track();
      new Promise<Response>((resolve) => resolve(opts.fetch(webReq, peerIp))).then(
        (webRes) => sendOrFail(res, watch, done, () => writeOutToUws(res, null, webRes, watch, done, method)),
        (e) => sendOrFail(res, watch, done, () => { throw e; })
      );
    });
  };
  app.any('/*', dispatchWeb);

  const openSockets = new Set<any>();
  const closeSocket = (ws: any) => ws.end(1001, 'Server is shutting down');
  if (opts.ws) {
    const wsCfg = opts.ws;
    const publish = app.publish;
    const relay = createWsRelay(opts, (topic, data) => { publish.call(app, topic, wellFormed(data), typeof data !== 'string'); });
    if (publish) {
      app.publish = (topic: string, data: any, isBinary?: boolean, compress?: boolean) => {
        const isSent = publish.call(app, topic, wellFormed(data), isBinary, compress);
        // Without `isBinary`, uWebSockets.js sends text
        relay?.(topic, data, Boolean(isBinary));
        return isSent;
      };
    }
    const getWrapped = (ws: any) => {
      const ud = ws.getUserData();
      if (!ud.wrapped) {
        ud.wrapped = {
          data: ud.handler,
          /** Positive when sent, `-1` when queued (wait for `drain`), `0` when dropped, as on Bun. */
          send(data: any, isBinary?: boolean) {
            // uWebSockets.js throws on a closed socket, and a client can close at any time
            if (ud.closed) return 0;
            // A text that is not valid UTF-8 makes the client close the connection
            const status = ws.send(wellFormed(data), isBinary ?? (typeof data !== 'string'));
            return status === 0 ? -1 : status === 2 ? 0 : 1;
          },
          subscribe(topic: string) {
            return !ud.closed && typeof ws.subscribe === 'function' ? ws.subscribe(topic) : false;
          },
          unsubscribe(topic: string) {
            return !ud.closed && typeof ws.unsubscribe === 'function' ? ws.unsubscribe(topic) : false;
          },
          publish(topic: string, data: any, isBinary?: boolean) {
            if (ud.closed || typeof ws.publish !== 'function') return false;
            const isSent = ws.publish(topic, wellFormed(data), isBinary ?? (typeof data !== 'string'));
            relay?.(topic, data, isBinary);
            return isSent;
          },
          close(code?: number, reason?: string) {
            if (ud.closed) return;
            if (typeof ws.end === 'function') ws.end(code, wellFormed(reason));
            else if (typeof ws.close === 'function') ws.close();
          },
          raw: ws
        };
      }
      return ud.wrapped;
    };

    app.ws('/*', {
      maxPayloadLength: opts.wsMaxPayloadLength ?? 16 * 1024 * 1024,
      // As in node-ws.ts: a client that does not read is dropped, instead of missing some of the messages
      maxBackpressure: MAX_WS_BUFFERED,
      closeOnBackpressureLimit: true,
      upgrade(res: any, req: any, context: any) {
        const urlPath = req.getUrl();
        const queryStr = req.getQuery();
        const pathAndQuery = `${urlPath}${queryStr ? `?${queryStr}` : ''}`;
        const matched = matchWsRoute(wsCfg.routes, pathAndQuery);
        if (!matched) {
          res.writeStatus('404 Not Found').end();
          return;
        }
        const wsKey = req.getHeader('sec-websocket-key');
        const wsProto = req.getHeader('sec-websocket-protocol');
        const wsExt = req.getHeader('sec-websocket-extensions');
        const host = req.getHeader('host') || 'localhost';
        let webReq: Request;
        let peerIp = '0.0.0.0';
        try {
          if (!isValidHostHeader(host)) throw new TypeError('Invalid Host header');
          const headers = new Headers();
          req.forEach((k: string, v: string) => { headers.append(k, v); });
          webReq = new Request(`${opts.tls ? 'https' : 'http'}://${host}${pathAndQuery}`, { headers });
        } catch {
          res.writeStatus('400 Bad Request').end();
          return;
        }
        try {
          peerIp = Buffer.from(res.getRemoteAddressAsText()).toString() || peerIp;
        } catch {}

        const doUp = (data: any) => res.upgrade({ handler: data, wrapped: null }, wsKey, wsProto, wsExt, context);
        const result = wsCfg.authorize ? wsCfg.authorize(matched, webReq, peerIp) : authorizeWsUpgrade(matched, webReq);
        if (!(result instanceof Promise) && result.ok) {
          doUp(result.data);
          return;
        }

        const watch = new AbortWatch(res);
        Promise.resolve(result).then(
          (r) => sendOrFail(res, watch, undefined, () => {
            if (r.ok && !watch.aborted) res.cork(() => doUp(r.data));
            else if (!r.ok) writeOutToUws(res, null, r.response, watch);
          }),
          (e) => sendOrFail(res, watch, undefined, () => { throw e; })
        );
      },
      open(ws: any) {
        // The upgrade was still being checked when stop() was called
        if (stopping) return closeSocket(ws);
        openSockets.add(ws);
        wsCfg.adapter.open(getWrapped(ws));
      },
      message(ws: any, msg: ArrayBuffer, isBinary: boolean) {
        const payload = isBinary
          ? Buffer.from(new Uint8Array(msg)) // copied: uWebSockets.js reuses the memory
          : Buffer.from(msg).toString('utf8');
        wsCfg.adapter.message(getWrapped(ws), payload);
      },
      drain(ws: any) {
        wsCfg.adapter.drain(getWrapped(ws));
      },
      close(ws: any, code: number, message: ArrayBuffer) {
        const reason = message && message.byteLength > 0 ? Buffer.from(message).toString('utf8') : '';
        const wrapped = getWrapped(ws);
        ws.getUserData().closed = true;
        if (openSockets.delete(ws)) wsCfg.adapter.close(wrapped, code, reason);
      }
    });
  }

  let listenSocket: any = null;
  let boundPort = opts.port;

  const ready = readyOf(app, (resolve, reject) => {
    app.listen(opts.hostname, opts.port, (token: any) => {
      if (!token) {
        reject(new Error(`[BareJS] uWebSockets.js failed to listen on ${opts.hostname}:${opts.port}`));
        return;
      }
      listenSocket = token;
      try {
        boundPort = uwsMod.us_socket_local_port(token) || opts.port;
      } catch {
        boundPort = opts.port;
      }
      resolve();
    });
  });

  const closeListenSocket = () => {
    if (listenSocket) {
      try {
        uwsMod.us_listen_socket_close(listenSocket);
      } catch {}
      listenSocket = null;
    }
  };

  const drainFn = async (timeoutMs: number = 5000) => {
    stopping = true;
    closeListenSocket();
    for (const ws of [...openSockets]) closeSocket(ws);
    const deadline = performance.now() + timeoutMs;
    while (inFlight > 0 && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    stopped = routesDropped = true;
  };

  const stopFn = (closeActiveConnections: boolean = false) => {
    if (closeActiveConnections) {
      stopping = true;
      // First, because uWebSockets.js crashes when it closes this socket a second time
      closeListenSocket();
      for (const ws of [...openSockets]) ws.close();
      app.close?.();
      return;
    }
    return drainFn(5000);
  };

  Object.defineProperty(app, 'port', {
    get: () => boundPort,
    configurable: true
  });
  app.stop = stopFn;
  app.drain = drainFn;
  app.ready = ready;

  return {
    get port() {
      return boundPort;
    },
    dropRoutes() {
      routesDropped = true;
    },
    stop: stopFn,
    drain: drainFn,
    raw: app,
    ready
  } as ServerHandle & { ready: Promise<void>; drain: (timeoutMs?: number) => Promise<void> };
}
