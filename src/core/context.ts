import { checkLimits } from './check-limit';
import { okInit } from './ok-init';
import { createHmac, timingSafeEqual } from 'node:crypto';

const _peek: ((p: any) => any) | undefined = (globalThis as any).Bun?.peek;
/** @internal Marks Requests framed by a real HTTP server driver (Bun, Node, uWS) where Content-Length is enforced at the socket layer. */
export const TRUSTED_FRAMING = Symbol('barejs.trustedFraming');
/** @internal Whether a `Content-Type` header is JSON: `application/json`, or any type that ends in `+json`. */
export const isJsonType = (contentType: string | null | undefined): boolean => {
  if (!contentType) return false;
  if (contentType === "application/json") return true;
  const semi = contentType.indexOf(';');
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  if (mime === "application/json") return true;
  if (!mime.endsWith("+json")) return false;
  const slash = mime.indexOf('/');
  return slash > 0 && slash < mime.length - 6;
};

/** @internal The whole body of a Request, set by a driver that has it in memory already, so that nothing has to read it from a stream. */
export const BODY_BYTES = Symbol('barejs.bodyBytes');

const _sharedTextDecoder = new TextDecoder();
const limitRaw = (bytes: Uint8Array, maxBytes: number): Uint8Array => {
  if (bytes.byteLength > maxBytes) throw Object.assign(new Error('Payload Too Large'), { status: 413 });
  return bytes;
};
const EMPTY_PARAMS: Params = Object.freeze({});
const TEXT_200_INIT = okInit('text/plain; charset=utf-8');
const HTML_200_INIT = okInit('text/html; charset=utf-8');
const BYTES_200_INIT = okInit('application/octet-stream');


/** Type definition for `Params`. */
export type Params = Record<string, string>;
/** Type definition for `Next`. */
export type Next = () => Promise<any> | any;
/** Type definition for `Middleware`. */
export type Middleware = (ctx: Context, next: Next) => Promise<any> | any;
/** Type definition for `Handler`. */
export type Handler = (ctx: Context) => Promise<any> | any;
/** Type definition for `GroupCallback`. */
export type GroupCallback = (router: any) => void;
/** Type definition for `AuthUser`. */
export type AuthUser = Record<string, any>;
/** Type definition for `SseResponse`. */
export type SseResponse<T = any> = Response & { readonly __bareSse?: T };

/** Configuration and type contract for `ProblemDetails`. */
export interface ProblemDetails {
  /** URI reference identifying the problem type (default: `'about:blank'`) */
  type?: string;
  /** Short, human-readable summary of the problem type (auto-filled from HTTP status if omitted) */
  title?: string;
  /** HTTP status code (auto-filled from the `status` argument) */
  status?: number;
  /** Human-readable explanation specific to this occurrence */
  detail?: string;
  /** URI reference identifying the specific occurrence (auto-filled from request path if omitted) */
  instance?: string;
  /** Additional RFC 9457 extension members (e.g. `code`, `errors`, `traceId`) */
  [key: string]: any;
}

const HTTP_STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout'
};

/** Configuration and type contract for `CookieOptions`. */
export interface CookieOptions {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  secret?: string;
}

/** Configuration and type contract for `UploadOptions`. */
export interface UploadOptions {
  /** Max size per file in bytes (default: 5MB) */
  maxFileSize?: number;
  /** Max number of uploaded files (default: 10) */
  maxFiles?: number;
  /** Allowed MIME types (e.g. ['image/png', 'image/jpeg', 'application/pdf']) */
  allowedTypes?: string[];
}

/** Configuration and type contract for `UploadedFile`. */
export interface UploadedFile {
  fieldName: string;
  filename: string;
  safeName: string;
  type: string;
  size: number;
  file: File;
}

/** Configuration and type contract for `UploadResult`. */
export interface UploadResult {
  fields: Record<string, string>;
  files: UploadedFile[];
}

/** Configuration and type contract for `UploadStreamOptions`. */
export interface UploadStreamOptions {
  /** Max size per file in bytes (default: 100MB) */
  maxFileSize?: number;
  /** Max number of uploaded files (default: 10) */
  maxFiles?: number;
  /** Max size per text field in bytes (default: 1MB) */
  maxFieldSize?: number;
  /** Max number of text fields (default: 1000) */
  maxFields?: number;
  /** Allowed MIME types (e.g. ['image/png', 'application/octet-stream']) */
  allowedTypes?: string[];
}

/** Configuration and type contract for `UploadStreamPart`. */
export interface UploadStreamPart {
  type: 'file' | 'field';
  fieldName: string;
  filename?: string;
  safeName?: string;
  contentType?: string;
  stream?: ReadableStream<Uint8Array>;
  value?: string;
}

import { extractPeerIp, isTrustedProxyIp, stripForwardedPort } from './proxy-ip';
import { parseSafeJson } from './safe-json';
import { formParams } from '../utils/form-params';
import { requireSecret } from './web-crypto';
import { readLimited } from './read-body';
import { createSseResponse } from './sse';
import { parseMultipartUpload, streamMultipartUpload } from './multipart';
import { encodeText } from './encode';
import { NOT_IN_COOKIE_DOMAIN, NOT_IN_COOKIE_NAME, NOT_IN_COOKIE_PATH, trimSpace } from './cookie-text';
export { isTrustedProxyIp };

function parseStrictNonNegInt(raw: string): number {
  let start = 0;
  let end = raw.length;
  while (start < end) {
    const c = raw.charCodeAt(start);
    if (c === 32 || c === 9) start++;
    else break;
  }
  while (end > start) {
    const c = raw.charCodeAt(end - 1);
    if (c === 32 || c === 9) end--;
    else break;
  }
  if (start === end) return NaN;
  let n = 0;
  for (let i = start; i < end; i++) {
    const c = raw.charCodeAt(i);
    if (c < 48 || c > 57) return NaN;
    n = n * 10 + (c - 48);
  }
  return n;
}

/** BareJS `Context` class. */
export class Context {
  declare public req: Request;
  public params: Params;
  public _status = 200;
  public _headers?: Record<string, string> | undefined = undefined;
  /** @internal Created on first use, because most requests never need it. */
  declare public _store: Map<string, any> | undefined;
  public body: any = undefined;
  declare public _query: Record<string, string> | undefined;
  declare public _cookies: Record<string, string> | undefined;
  declare public _setCookies: string[] | undefined;
  declare public _requestId: string | undefined;
  declare public _peerIpVal: string | undefined;
  public _peerSource: any = undefined;
  /**
   * @internal The request as the framework reads it. The `node:http` engine gives a light one here, and makes the real
   * `Request` when code looks at `ctx.req`.
   */
  public get _src(): Request {
    return this.req;
  }
  /** Request-scoped values, also available through `ctx.set()` / `ctx.get()`. */
  public get store(): Map<string, any> {
    return (this._store ??= new Map<string, any>());
  }
  public set store(v: Map<string, any>) {
    this._store = v;
  }
  public get _peerIp(): string | undefined {
    if (this._peerIpVal === undefined && this._peerSource !== undefined) {
      this._peerIpVal = typeof this._peerSource === 'string' ? this._peerSource || undefined : extractPeerIp(this.req, this._peerSource);
      this._peerSource = undefined;
    }
    return this._peerIpVal;
  }
  public set _peerIp(v: string | undefined) {
    this._peerIpVal = v;
    this._peerSource = undefined;
  }
  public _trustProxy: boolean | string[] = false;
  declare public _detached: boolean;
  declare public _poolDetached: boolean;
  declare public _defers: Array<() => any> | undefined;
  declare public _abortController: AbortController | undefined;
  declare public _abortCleanup: (() => void) | undefined;
  declare public _aborted: boolean;
  declare public _rFilter: ((data: any, status?: number) => any) | undefined;
  /** @internal Middleware is running, and the handler has not started. */
  declare public _inPipeline: boolean;
  /** @internal Built-in middleware that middleware of the app has called, to put around the rest of the pipeline. */
  declare public _around: any[] | undefined;
  /** @internal Stores the reply for the key that `idempotency()` holds. */
  declare public _idemCommit: ((ctx: any, res: any, status: number) => any) | undefined;
  /** @internal Gives up the key that `idempotency()` holds. With two of them on a route, only one holds it. */
  declare public _idemRelease: ((ctx: any) => void) | undefined;
  /** @internal The response filter of a schema that middleware of the app has called. */
  declare public _schemaFilter: ((data: any, status?: number) => any) | undefined;
  /** @internal Set by `compress()` routes so `json()` keeps the serialized body for `_rawJson`. */
  declare public _keepRawJson: boolean;
  /** @internal The last kept `json()` response and its body, so `compress()` need not read it back. */
  declare public _rawJson: { res: Response; text: string } | undefined;
  /** @internal The body read by `rawText()`/`rawBytes()`, so both can be called again. */
  declare public _rawBody: Promise<ArrayBuffer | Uint8Array> | undefined;
  constructor(trustProxy: boolean | string[] = false, params: Params = {}) {
    this.params = params;
    this._trustProxy = trustProxy;
  }

  /**
   * AbortSignal that fires when the client disconnects or aborts the request.
   * Zero-allocation when unused — lazily creates an internal `AbortController` bridged to `req.signal`.
   */
  public get signal(): AbortSignal {
    if (this._abortController) return this._abortController.signal;
    const ac = new AbortController();
    this._abortController = ac;
    const reqSig = this._src?.signal;
    if (this._aborted || reqSig?.aborted) {
      ac.abort();
    } else if (reqSig) {
      const forward = () => {
        this._aborted = true;
        this._abortCleanup = undefined;
        if (!ac.signal.aborted) ac.abort();
      };
      reqSig.addEventListener('abort', forward, { once: true });
      this._abortCleanup = () => reqSig.removeEventListener('abort', forward);
    }
    return ac.signal;
  }

  /** Registers a callback invoked if the client disconnects. Returns an unsubscribe function. */
  public onAbort(cb: () => void): () => void {
    const sig = this.signal;
    if (sig.aborted) {
      try { cb(); } catch { /* ignore */ }
      return () => {};
    }
    sig.addEventListener('abort', cb, { once: true });
    return () => sig.removeEventListener('abort', cb);
  }

  /** @internal Detaches any forwarded `req.signal` listener when the request is done. */
  public _cleanupAbort(): void {
    if (this._abortCleanup) {
      this._abortCleanup();
      this._abortCleanup = undefined;
    }
  }

  /** @internal Signals client disconnect from Node HTTP / uWebSockets adapters. */
  public _triggerAbort(): void {
    (this as any)._aborted = true;
    this._cleanupAbort();
    if (this._abortController && !this._abortController.signal.aborted) {
      this._abortController.abort();
    }
  }

  public get query(): Record<string, string> {
    if (this._query !== undefined) return this._query;
    const result: Record<string, string> = {};
    const url = this._src?.url;
    if (url) {
      const qIdx = url.indexOf('?');
      if (qIdx !== -1) {
        const hashIdx = url.indexOf('#', qIdx);
        let start = qIdx + 1;
        const len = hashIdx === -1 ? url.length : hashIdx;
        const hasPlus = url.indexOf('+', start) !== -1;
        const hasPct = url.indexOf('%', start) !== -1;
        let eq = start - 1;
        while (start < len) {
          let amp = url.indexOf('&', start);
          if (amp === -1 || amp > len) amp = len;
          if (amp > start) {
            if (eq < start) {
              eq = url.indexOf('=', start);
              if (eq === -1) eq = url.length;
            }
            let k: string;
            let v: string;
            if (eq < amp) {
              k = url.slice(start, eq);
              v = url.slice(eq + 1, amp);
            } else {
              k = url.slice(start, amp);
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
              result[k] = v;
            }
          }
          start = amp + 1;
        }
      }
    }
    this._query = result;
    return result;
  }

  /** All values for a (possibly repeated) query key, in order. */
  public queryAll(key: string): string[] {
    const url = this._src?.url;
    const qIdx = url ? url.indexOf('?') : -1;
    if (qIdx === -1) return [];
    const hashIdx = url!.indexOf('#', qIdx);
    // With its `?`, because `URLSearchParams` drops the first one and a name can start with another
    const search = hashIdx === -1 ? url!.slice(qIdx) : url!.slice(qIdx, hashIdx);
    const out: string[] = [];
    const sp = formParams(search);
    for (const [k, v] of sp) if (k === key) out.push(v);
    return out;
  }

  public getQuery(key: string): string | undefined {
    const q = this.query;
    return Object.hasOwn(q, key) ? q[key] : undefined;
  }

  public get cookies(): Record<string, string> {
    if (this._cookies !== undefined) return this._cookies;
    const result: Record<string, string> = Object.create(null);
    const header = this._src?.headers?.get('cookie');
    if (header) {
      let start = 0;
      const len = header.length;
      let eq = -1;
      while (start < len) {
        let semi = header.indexOf(';', start);
        if (semi === -1) semi = len;
        if (eq < start) {
          eq = header.indexOf('=', start);
          if (eq === -1) eq = len;
        }
        if (eq < semi) {
          const k = trimSpace(header.slice(start, eq));
          let v = trimSpace(header.slice(eq + 1, semi));
          if (v.indexOf('%') !== -1) {
            try {
              v = decodeURIComponent(v);
            } catch { /* keep raw */ }
          }
          if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
            result[k] = v;
          }
        }
        start = semi + 1;
      }
    }
    this._cookies = result;
    return result;
  }

  public setCookie(name: string, value: string, options: CookieOptions = {}): this {
    if (!name || NOT_IN_COOKIE_NAME.test(name)) {
      throw new Error('Invalid cookie name');
    }
    const path = options.path ?? '/';
    if (NOT_IN_COOKIE_PATH.test(path)) {
      throw new Error('Invalid cookie path');
    }
    if (options.domain && NOT_IN_COOKIE_DOMAIN.test(options.domain)) {
      throw new Error('Invalid cookie domain');
    }
    const sameSite = options.sameSite ?? 'Lax';
    if (sameSite !== 'Strict' && sameSite !== 'Lax' && sameSite !== 'None') {
      throw new Error('Invalid cookie sameSite');
    }
    let finalVal = value;
    // `secret: undefined` (an unset environment variable) must not write an unsigned cookie
    if ('secret' in options) {
      const sig = createHmac('sha256', requireSecret(options.secret, 'Cookie')).update(`${name}=${value}`).digest('base64url');
      finalVal = `${value}.${sig}`;
    }
    let cookieStr = `${name}=${encodeText(finalVal)}`;
    cookieStr += `; Path=${path}`;
    if (options.domain) cookieStr += `; Domain=${options.domain}`;
    if (options.maxAge !== undefined && Number.isFinite(options.maxAge)) {
      cookieStr += `; Max-Age=${Math.floor(options.maxAge)}`;
    }
    if (options.expires && !Number.isNaN(options.expires.getTime())) {
      cookieStr += `; Expires=${options.expires.toUTCString()}`;
    }
    if (options.httpOnly !== false) cookieStr += '; HttpOnly';
    if (options.secure) cookieStr += '; Secure';
    cookieStr += `; SameSite=${sameSite}`;

    if (!this._setCookies) this._setCookies = [];
    this._setCookies.push(cookieStr);
    return this;
  }

  public getSignedCookie(name: string, secret: string): string | null {
    requireSecret(secret, 'Cookie');
    const cookies = this.cookies;
    if (!Object.hasOwn(cookies, name)) return null;
    const raw = cookies[name];
    if (typeof raw !== 'string' || !raw) return null;
    const dotIdx = raw.lastIndexOf('.');
    if (dotIdx < 0) return null;
    const value = raw.slice(0, dotIdx);
    const sigB64 = raw.slice(dotIdx + 1);
    if (!/^[A-Za-z0-9_-]{43}$/.test(sigB64)) return null;
    const expected = createHmac('sha256', secret).update(`${name}=${value}`).digest();
    const actual = Buffer.from(sigB64, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return null;
    }
    return value;
  }

  public deleteCookie(name: string, options: Pick<CookieOptions, 'path' | 'domain' | 'secure' | 'sameSite'> = {}): this {
    return this.setCookie(name, '', {
      ...options,
      maxAge: 0,
      expires: new Date(0)
    });
  }

  /** `Content-Length` when a real HTTP server enforces it (same rule as the `jsonBody` fast path), otherwise -1. */
  private _trustedLength(): number {
    if ((this._src as any)[TRUSTED_FRAMING] !== true) return -1;
    const headers = this._src.headers;
    const raw = headers.get('content-length');
    if (raw === null || headers.get('transfer-encoding') !== null) return -1;
    const len = parseStrictNonNegInt(raw);
    return Number.isSafeInteger(len) ? len : -1;
  }

  private readBodyWithLimit(maxBytes: number): Promise<Uint8Array> {
    return readLimited(this._src.body!, maxBytes);
  }

  private _parseAndSanitizeJson(text: string, maxBytes: number): any {
    if (text.length > maxBytes || (text.length * 3 > maxBytes && Buffer.byteLength(text, 'utf-8') > maxBytes)) {
      const err: any = new Error("Payload Too Large");
      err.status = 413;
      throw err;
    }
    return this.body = parseSafeJson(text);
  }

  public jsonBodySyncOrAsync(maxBytes: number = 1048576, throwOnSyntaxError: boolean = true): any {
    if (this.body !== undefined) return this.body;
    if (!(maxBytes >= 0)) checkLimits('ctx.jsonBody()', { maxBytes });

    const headers = this._src.headers;
    if (isJsonType(headers.get("content-type"))) {
      const lenHeader = headers.get("content-length");
      let lenNum = NaN;
      if (lenHeader !== null) {
        lenNum = parseStrictNonNegInt(lenHeader);
        if (Number.isInteger(lenNum) && lenNum > maxBytes) {
          const err: any = new Error("Payload Too Large");
          err.status = 413;
          throw err;
        }
      }
      const held: Uint8Array | undefined = (this._src as any)[BODY_BYTES];
      // A body that was read or locked already goes on below and fails there, as on the other engines
      if (held !== undefined && !this.req.bodyUsed && !this.req.body!.locked) {
        if (held.byteLength > maxBytes) throw Object.assign(new Error('Payload Too Large'), { status: 413 });
        (this.req as any)[BODY_BYTES] = undefined;
        // Marks the body as read and keeps it locked, so that `ctx.req.text()` and `ctx.rawText()` after this fail as they
        // do on the other engines. A body that is only cancelled would read as empty.
        this.req.body!.getReader().cancel().catch(() => {});
        try {
          return this._parseAndSanitizeJson(_sharedTextDecoder.decode(held), maxBytes);
        } catch (e: any) {
          if (e?.status === 413 || throwOnSyntaxError) throw e?.status ? e : Object.assign(new Error('Malformed JSON payload'), { status: 400 });
          return (this.body = null);
        }
      }
      // Fast-path only when framed by a real HTTP server driver (socket enforces Content-Length)
      // with an exact numeric Content-Length <= maxBytes and no Transfer-Encoding.
      if (
        (this._src as any)[TRUSTED_FRAMING] === true &&
        lenHeader !== null &&
        Number.isInteger(lenNum) &&
        lenNum >= 0 &&
        lenNum <= maxBytes &&
        headers.get("transfer-encoding") === null
      ) {
        if (lenNum === 0) return (this.body = null);
        const tp = this._src.text();
        const peeked = _peek !== undefined ? _peek(tp) : tp;
        if (typeof peeked === "string") {
          try {
            return this._parseAndSanitizeJson(peeked, maxBytes);
          } catch (e: any) {
            if (e?.status === 413 || throwOnSyntaxError) throw e?.status ? e : Object.assign(new Error('Malformed JSON payload'), { status: 400 });
            return (this.body = null);
          }
        }
        return tp.then(
          (text) => {
            try {
              return this._parseAndSanitizeJson(text, maxBytes);
            } catch (e: any) {
              if (e?.status === 413 || throwOnSyntaxError) throw e?.status ? e : Object.assign(new Error('Malformed JSON payload'), { status: 400 });
              return (this.body = null);
            }
          },
          (e: any) => {
            if (e?.status === 413 || throwOnSyntaxError) throw e?.status ? e : Object.assign(new Error('Malformed JSON payload'), { status: 400 });
            return (this.body = null);
          }
        );
      }
      if (!this._src.body) return (this.body = null);
      return this.readBodyWithLimit(maxBytes).then(
        (bytes) => {
          if (bytes.byteLength === 0) return (this.body = null);
          try {
            return this._parseAndSanitizeJson(_sharedTextDecoder.decode(bytes), maxBytes);
          } catch (e: any) {
            if (e?.status === 413 || throwOnSyntaxError) throw e?.status ? e : Object.assign(new Error('Malformed JSON payload'), { status: 400 });
            return (this.body = null);
          }
        },
        (e: any) => {
          if (e?.status === 413 || throwOnSyntaxError) throw e?.status ? e : Object.assign(new Error('Malformed JSON payload'), { status: 400 });
          return (this.body = null);
        }
      );
    }
    return (this.body = null);
  }

  /**
   * The JSON body, or `null` when it is empty or the `Content-Type` is not JSON.
   * Malformed JSON throws `400`; with `throwOnSyntaxError: false` it gives `null`.
   */
  public async jsonBody(maxBytes: number = 1048576, throwOnSyntaxError: boolean = true): Promise<any> {
    return this.jsonBodySyncOrAsync(maxBytes, throwOnSyntaxError);
  }

  public reset(req: Request): this {
    this._cleanupAbort();
    this.req = req;
    this._status = 200;
    this._headers = undefined;
    this._store?.clear();
    this.params = EMPTY_PARAMS;
    this._query = undefined;
    this._cookies = undefined;
    this._setCookies = undefined;
    this.body = undefined;
    this._requestId = undefined;
    this._peerIpVal = undefined;
    this._peerSource = undefined;
    this._detached = false;
    this._poolDetached = false;
    this._defers = undefined;
    this._abortController = undefined;
    this._aborted = false;
    this._rFilter = undefined;
    this._inPipeline = false;
    this._around = undefined;
    this._idemCommit = undefined;
    this._idemRelease = undefined;
    this._schemaFilter = undefined;
    this._keepRawJson = false;
    this._rawJson = undefined;
    this._rawBody = undefined;
    return this;
  }

  /**
   * Keeps `ctx.ip`, `ctx.params` and `ctx.signal` usable in a background task after the reply.
   */
  public detach(): this {
    this._poolDetached = true;
    void this._peerIp;
    if (this.params && this.params !== EMPTY_PARAMS) {
      this.params = { ...this.params };
    }
    return this;
  }

  public status(code: number): this {
    this._status = code;
    return this;
  }

  private _applyCookies(res: Response): Response {
    if (this._setCookies) {
      for (let i = 0; i < this._setCookies.length; i++) {
        res.headers.append('Set-Cookie', this._setCookies[i]!);
      }
      this._setCookies = undefined;
    }
    return res;
  }

  public json(data: any): Response {
    const status = this._status || 200;
    const isNullBody = status === 204 || status === 205 || status === 304;
    if (this._rFilter !== undefined) {
      const filtered = this._rFilter(data, status);
      if (filtered && typeof filtered.then === 'function') {
        const headersSnap = this._headers;
        const cookiesSnap = this._setCookies;
        this._setCookies = undefined;
        return filtered.then((val: any) => {
          if (val instanceof Response) return val;
          let r: Response;
          if (isNullBody) {
            r = new Response(null, headersSnap ? { status, headers: headersSnap as any } : { status });
          } else if (!headersSnap) {
            r = status === 200 ? Response.json(val) : Response.json(val, { status });
          } else {
            const headers = headersSnap["content-type"] === undefined
              ? { ...headersSnap, "content-type": "application/json" }
              : headersSnap;
            r = Response.json(val, { status, headers: headers as any });
          }
          if (cookiesSnap) {
            for (let i = 0; i < cookiesSnap.length; i++) r.headers.append('Set-Cookie', cookiesSnap[i]!);
          }
          return r;
        }) as any;
      }
      if (filtered instanceof Response) return filtered;
      data = filtered;
    }
    if (isNullBody) {
      return this._applyCookies(new Response(null, this._headers ? { status, headers: this._headers as any } : { status }));
    }
    let res: Response;

    const jsonVal = data === undefined ? null : data;
    if (this._keepRawJson && this._needsRawJson(jsonVal)) {
      res = this._jsonKeepingRaw(jsonVal, status);
    } else if (!this._headers) {
      res = status === 200
        ? Response.json(jsonVal)
        : Response.json(jsonVal, { status });
    } else {
      const headers = this._headers["content-type"] === undefined
        ? { ...this._headers, "content-type": "application/json" }
        : this._headers;
      res = Response.json(jsonVal, {
        status,
        headers: headers as any
      });
    }

    return this._applyCookies(res);
  }

  /**
   * @internal False when `compress()` will not use the text, so the faster `Response.json()` can make the reply. That one
   * fails for a function, and writes a `toJSON()` without a result in another way.
   */
  public _needsRawJson(data: any): boolean {
    return typeof data !== 'object' || typeof data?.toJSON === 'function' || this._src.headers.get('accept-encoding') !== null;
  }

  /** @internal `Response.json()` that also records the serialized body for `compress()`. */
  public _jsonKeepingRaw(data: any, status: number): Response {
    const text = JSON.stringify(data) ?? 'null';
    const headers: Record<string, string> = this._headers?.['content-type'] === undefined
      ? { ...this._headers, 'content-type': 'application/json' }
      : this._headers;
    const res = new Response(text, { status, headers });
    this._rawJson = { res, text };
    return res;
  }

  public set(key: string, value: any): this {
    this.store.set(key, value);
    return this;
  }

  public get(key: string): any {
    return this._store?.get(key);
  }

  /** Reads a request header. Returns `undefined` when it is missing or empty. */
  public getHeader(name: string): string | undefined {
    return this._src.headers.get(name) || undefined;
  }

  /** Same as `getHeader()`. */
  public header(name: string): string | undefined {
    return this.getHeader(name);
  }

  public setHeader(name: string, value: string): this {
    if (!this._headers) this._headers = {};
    else if (Object.isFrozen(this._headers)) this._headers = { ...this._headers };
    const safeName = (name.indexOf('\r') !== -1 || name.indexOf('\n') !== -1 || name.indexOf('\0') !== -1) ? name.replace(/[\r\n\0]+/g, '') : name;
    const safeVal = (value.indexOf('\r') !== -1 || value.indexOf('\n') !== -1 || value.indexOf('\0') !== -1) ? value.replace(/[\r\n\0]+/g, '') : value;
    const lower = safeName.toLowerCase();
    if (lower === 'vary' && this._headers['vary']) {
      const existing = this._headers['vary'];
      const parts = existing.toLowerCase().split(',').map((s) => s.trim());
      const toAdd = safeVal.split(',').map((s) => s.trim()).filter((s) => s && !parts.includes(s.toLowerCase()));
      this._headers['vary'] = toAdd.length > 0 ? `${existing}, ${toAdd.join(', ')}` : existing;
    } else {
      this._headers[lower] = safeVal;
    }
    return this;
  }

  public get user(): AuthUser | undefined {
    return this._store?.get('user');
  }

  public set user(value: AuthUser | undefined) {
    if (value === undefined) this._store?.delete('user');
    else this.store.set('user', value);
  }
  

  public send(message: string, extra: Record<string, any> = {}): Response {
    const isError = this._status >= 400;
    
    return this.json({
      status: isError ? "error" : "success",
      msg: message,
      ...extra
    });
  }

  public html(content: string, status?: number): Response {
    const code = status ?? this._status;
    if (!this._headers && !this._setCookies && code === 200) {
      return new Response(content, HTML_200_INIT);
    }
    const headers: Record<string, string> = this._headers
      ? { 'content-type': 'text/html; charset=utf-8', ...this._headers }
      : { 'content-type': 'text/html; charset=utf-8' };
    const body = code === 204 || code === 205 || code === 304 ? null : content;
    return this._applyCookies(new Response(body, { status: code, headers }));
  }

  public text(content: string, status?: number): Response {
    const code = status ?? this._status;
    if (!this._headers && !this._setCookies && code === 200) {
      return new Response(content, TEXT_200_INIT);
    }
    const headers: Record<string, string> = this._headers
      ? { 'content-type': 'text/plain; charset=utf-8', ...this._headers }
      : { 'content-type': 'text/plain; charset=utf-8' };
    const body = code === 204 || code === 205 || code === 304 ? null : content;
    return this._applyCookies(new Response(body, { status: code, headers }));
  }

  /**
   * Returns a binary response with the given `contentType` (default `'application/octet-stream'`).
   * On the uWebSockets.js Tier-1 fast path this writes directly via `res.end(buf)` without streaming overhead.
   */
  public bytes(
    data: Uint8Array | ArrayBuffer,
    contentType: string = 'application/octet-stream',
    status?: number
  ): Response {
    const code = status ?? this._status;
    if (!this._headers && !this._setCookies && code === 200 && contentType === 'application/octet-stream') {
      return new Response(data as any, BYTES_200_INIT);
    }
    const headers: Record<string, string> = this._headers
      ? { ...this._headers }
      : {};
    if (!headers['content-type']) headers['content-type'] = contentType;
    const body = code === 204 || code === 205 || code === 304 ? null : (data as any);
    return this._applyCookies(new Response(body, { status: code, headers }));
  }

  /**
   * Reads the raw request body bytes with a size limit (default 10 MiB, throwing status 413 if exceeded).
   * Synchronous on the uWebSockets.js Tier-1 fast path; returns a Promise on Web-Standard runtimes.
   */
  public rawBytes(maxBytes: number = 10 * 1024 * 1024): Uint8Array | Promise<Uint8Array> {
    if (!(maxBytes >= 0)) checkLimits('ctx.rawBytes()', { maxBytes });
    const len = this._trustedLength();
    if (len > maxBytes) return Promise.reject(Object.assign(new Error('Payload Too Large'), { status: 413 }));
    if (this._rawBody !== undefined) {
      return this._rawBody.then((raw) => limitRaw(raw instanceof Uint8Array ? raw : new Uint8Array(raw), maxBytes));
    }
    if (len <= 0 && !this._src.body) return Promise.resolve(new Uint8Array(0));
    const body = len > 0
      ? this._src.arrayBuffer().then((ab) => new Uint8Array(ab))
      : this.readBodyWithLimit(maxBytes);
    this._rawBody = body;
    return body;
  }

  /**
   * Reads the raw request body as a UTF-8 string with a size limit (default 10 MiB, throwing status 413 if exceeded).
   * Synchronous on the uWebSockets.js Tier-1 fast path; returns a Promise on Web-Standard runtimes.
   */
  public rawText(maxBytes: number = 10 * 1024 * 1024): string | Promise<string> {
    // Keep the bytes, not the string: decoding drops a BOM and invalid UTF-8, so rawBytes() could not restore them
    const len = this._trustedLength();
    if (len > 0 && len <= maxBytes && this._rawBody === undefined) {
      const body = this._src.arrayBuffer();
      this._rawBody = body;
      return body.then((bytes) => _sharedTextDecoder.decode(bytes));
    }
    return Promise.resolve(this.rawBytes(maxBytes)).then((bytes) => _sharedTextDecoder.decode(bytes));
  }

  public redirect(url: string, status: number = 302): Response {
    if (/[\r\n]/.test(url)) {
      throw new Error('Invalid redirect URL');
    }
    const headers: Record<string, string> = this._headers
      ? { ...this._headers, 'location': url }
      : { 'location': url };
    return this._applyCookies(new Response(null, { status, headers }));
  }

  /**
   * Returns an RFC 9457 Problem Details JSON response (`application/problem+json`).
   * Auto-fills `title` from standard HTTP status phrases and `instance` from request pathname.
   */
  public problem(status: number, detailOrOpts?: string | ProblemDetails): Response {
    const opts: ProblemDetails = typeof detailOrOpts === 'string'
      ? { detail: detailOrOpts }
      : (detailOrOpts ?? {});
    const url = this._src?.url;
    let instance = opts.instance;
    if (instance === undefined && url) {
      const pathStart = url.indexOf('/', 8);
      if (pathStart !== -1) {
        const qStart = url.indexOf('?', pathStart);
        instance = qStart === -1 ? url.slice(pathStart) : url.slice(pathStart, qStart);
      }
    }
    const payload: Record<string, any> = {
      type: opts.type ?? 'about:blank',
      title: opts.title ?? HTTP_STATUS_TITLES[status] ?? 'Error',
      status,
      ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
      ...(instance !== undefined ? { instance } : {}),
      ...opts
    };
    payload.status = status;
    if (!payload.type) payload.type = 'about:blank';
    if (!payload.title) payload.title = HTTP_STATUS_TITLES[status] ?? 'Error';
    const headers: Record<string, string> = this._headers
      ? { ...this._headers, 'content-type': 'application/problem+json; charset=utf-8' }
      : { 'content-type': 'application/problem+json; charset=utf-8' };
    return this._applyCookies(new Response(JSON.stringify(payload), { status, headers }));
  }

  /**
   * Registers a request-scoped cleanup callback executed in LIFO order after the handler completes
   * (even if an error is thrown). Zero overhead on routes that never call `defer()`.
   */
  public defer(fn: () => Promise<void> | void): this {
    if (typeof fn === 'function') {
      if (!this._defers) this._defers = [];
      this._defers.push(fn);
    }
    return this;
  }

  /** @internal Runs registered `defer()` callbacks in LIFO order with error isolation, draining nested defers. */
  public _runDefers(): Promise<void> | void {
    const MAX_ROUNDS = 32;
    let round = 0;
    while (this._defers && this._defers.length > 0 && round < MAX_ROUNDS) {
      round++;
      const fns = this._defers;
      this._defers = undefined;
      for (let i = fns.length - 1; i >= 0; i--) {
        try {
          const ret = fns[i]!();
          if (ret && typeof ret.then === 'function') {
            return (async () => {
              try { await ret; } catch {}
              for (let j = i - 1; j >= 0; j--) {
                try { await fns[j]!(); } catch {}
              }
              while (this._defers && this._defers.length > 0 && round < MAX_ROUNDS) {
                round++;
                const nextFns = this._defers;
                this._defers = undefined;
                for (let k = nextFns.length - 1; k >= 0; k--) {
                  try { await nextFns[k]!(); } catch {}
                }
              }
              this._defers = undefined;
            })();
          }
        } catch {
          // isolate cleanup errors so remaining defers still execute
        }
      }
    }
    this._defers = undefined;
  }

  public sse<T = any>(
    source:
      | ((send: (data: T, event?: string, id?: string) => void, close: () => void) => void | Promise<void>)
      | AsyncIterable<T>,
    init?: { status?: number; headers?: Record<string, string> }
  ): SseResponse<T> {
    return createSseResponse(this as any, source, init);
  }

  public get requestId(): string {
    if (this._requestId !== undefined) return this._requestId;
    const raw = this._src?.headers?.get('x-request-id');
    const hdr = raw ? raw.replace(/[^\x20-\x7e]/g, '') : '';
    this._requestId = hdr.length > 0 && hdr.length <= 128 ? hdr : crypto.randomUUID();
    return this._requestId;
  }

  public get ip(): string {
    if (isTrustedProxyIp(this._peerIp, this._trustProxy)) {
      const xff = this._src?.headers?.get('x-forwarded-for');
      if (xff) {
        const parts = xff.split(',');
        if (Array.isArray(this._trustProxy)) {
          let leftmost: string | undefined;
          for (let i = parts.length - 1; i >= 0; i--) {
            const seg = stripForwardedPort(parts[i]!.trim());
            if (!seg) continue;
            leftmost = seg;
            if (!isTrustedProxyIp(seg, this._trustProxy)) return seg;
          }
          if (leftmost) return leftmost;
        } else {
          for (let i = 0; i < parts.length; i++) {
            const seg = stripForwardedPort(parts[i]!.trim());
            if (seg) return seg;
          }
        }
      }
      const forwarded =
        this._src?.headers?.get('x-real-ip')?.trim() ||
        this._src?.headers?.get('cf-connecting-ip')?.trim();
      if (forwarded) return stripForwardedPort(forwarded);
    }
    return this._peerIp || '0.0.0.0';
  }

  public async upload(options: UploadOptions = {}): Promise<UploadResult> {
    return parseMultipartUpload(this.req, (max) => this.readBodyWithLimit(max), options);
  }

  public uploadStream(options: UploadStreamOptions = {}): AsyncGenerator<UploadStreamPart> {
    return streamMultipartUpload(this.req, options);
  }
}

/** Defaults of the fields that most requests never set. On the prototype they cost nothing per request. */
Object.assign(Context.prototype, {
  _store: undefined,
  _query: undefined,
  _cookies: undefined,
  _setCookies: undefined,
  _requestId: undefined,
  _peerIpVal: undefined,
  _detached: false,
  _poolDetached: false,
  _defers: undefined,
  _abortController: undefined,
  _abortCleanup: undefined,
  _aborted: false,
  _rFilter: undefined,
  _inPipeline: false,
  _around: undefined,
  _idemCommit: undefined,
  _idemRelease: undefined,
  _schemaFilter: undefined,
  _keepRawJson: false,
  _rawJson: undefined,
  _rawBody: undefined
});
