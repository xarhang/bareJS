/**
 * Pure Web-Standard request/response Context for Edge runtimes (`barejs/edge`).
 * Zero `node:*` imports.
 */
import { checkLimits } from '../core/check-limit';
import { hmacSha256Base64Url, hmacSha256VerifyBase64Url, requireSecret } from '../core/web-crypto';
import { readLimited } from '../core/read-body';
import { isJsonType } from '../core/json-type';
import { parseSafeJson } from '../core/safe-json';
import { extractPeerIp, isTrustedProxyIp, stripForwardedPort } from '../core/proxy-ip';
import { encodeLocation, encodeText } from '../core/encode';
import { NOT_IN_COOKIE_DOMAIN, NOT_IN_COOKIE_NAME, NOT_IN_COOKIE_PATH, trimSpace } from '../core/cookie-text';
import { formParams, queryValues } from '../utils/form-params';

/** BareJS exported `FORBIDDEN_KEYS`. */
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** BareJS exported `EMPTY_PARAMS`. */
export const EMPTY_PARAMS: Record<string, string> = Object.freeze(Object.create(null));
const _edgeEncoder = new TextEncoder();
const JSON_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } };
const TEXT_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } };
const HTML_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } };

/** Type definition for `EdgeNext`. */
export type EdgeNext = () => Promise<any> | any;
/** Type definition for `EdgeMiddleware`. */
export type EdgeMiddleware<Env = Record<string, any>, Derived = {}> = (ctx: EdgeContext<Env> & Derived, next: EdgeNext) => Promise<any> | any;
/** Type definition for `EdgeCompatMiddleware`. */
export type EdgeCompatMiddleware = (ctx: any, next?: any) => any;
/** Type definition for `EdgeHandler`. */
export type EdgeHandler<Env = Record<string, any>, Derived = {}> = (ctx: EdgeContext<Env> & Derived) => Promise<any> | any;

/**
 * Pure Web-Standard request/response Context for Edge runtimes
 * (Cloudflare Workers, Vercel Edge, Deno Deploy, Fastly Compute, Bun).
 * Zero `node:*` imports.
 */
export class EdgeContext<Env = Record<string, any>> {
  public req: Request;
  public params: Record<string, string>;
  public env: Env;
  public executionCtx: any;
  private _store: Map<string, any> | null = null;
  public body: any = undefined;

  public _status: number = 200;
  public _headers: Record<string, string> | undefined = undefined;
  public _setCookies: string[] | undefined = undefined;
  public _trustProxy: boolean | string[] = false;
  /** @internal */
  public _query: Record<string, string> | undefined = undefined;
  /** @internal */
  public _cookies: Record<string, string> | undefined = undefined;
  /** @internal The `response` schema of the route, while its handler runs. */
  public _rFilter: ((data: any, status?: number) => any) | undefined = undefined;
  private _jsonCache: any = undefined;
  private _jsonParsed: boolean = false;
  private _requestId: string | null = null;
  private _peerIp: string | undefined;
  private _onCloudflare = false;
  /** @internal Response hooks of the mounted sub-apps that handle this request. */
  public _mountedHooks: Array<Array<(ctx: any, res: Response) => Promise<void> | void>> | undefined = undefined;

  constructor(
    req: Request,
    params: Record<string, string> = EMPTY_PARAMS,
    env: Env = {} as Env,
    executionCtx?: any,
    trustProxy: boolean | string[] = false
  ) {
    this.req = req;
    this.params = params;
    // Workers and Pages pass no socket address, but Cloudflare sets `request.cf` (which a client cannot send)
    // and overwrites `CF-Connecting-IP` with the address that connected to it.
    if ((req as any).cf) {
      this._peerIp = req.headers.get('cf-connecting-ip')?.trim() || undefined;
      this._onCloudflare = this._peerIp !== undefined;
    }
    this._peerIp ??= extractPeerIp(req, env);
    this.env = typeof (env as any) === 'string' ? ({} as Env) : env;
    this.executionCtx = executionCtx;
    this._trustProxy = trustProxy;
  }

  public get store(): Map<string, any> {
    if (!this._store) this._store = new Map();
    return this._store;
  }

  public get user(): any {
    return this._store ? this._store.get('user') : undefined;
  }

  public set user(value: any) {
    if (value === undefined) this._store?.delete('user');
    else this.store.set('user', value);
  }

  public get requestId(): string {
    if (!this._requestId) {
      const incoming = this.req.headers.get('x-request-id');
      const cleaned = incoming ? incoming.replace(/[^\x20-\x7e]+/g, '').slice(0, 128) : '';
      this._requestId = cleaned || crypto.randomUUID();
    }
    return this._requestId;
  }

  public get ip(): string {
    // `trustProxy: true` reads the first `X-Forwarded-For` entry, which a client can set: Cloudflare only appends to it
    if (this._onCloudflare && this._trustProxy === true) return this._peerIp!;
    if (isTrustedProxyIp(this._peerIp, this._trustProxy)) {
      const xff = this.req.headers.get('x-forwarded-for');
      if (xff) {
        const parts = xff.split(',').map((s) => stripForwardedPort(s.trim())).filter(Boolean);
        if (parts.length > 0) {
          if (Array.isArray(this._trustProxy)) {
            for (let i = parts.length - 1; i >= 0; i--) {
              if (!isTrustedProxyIp(parts[i], this._trustProxy)) {
                return parts[i]!;
              }
            }
            return parts[0]!;
          }
          return parts[0]!;
        }
      }
      const forwarded =
        this.req.headers.get('cf-connecting-ip')?.trim() ||
        this.req.headers.get('x-real-ip')?.trim();
      if (forwarded) return stripForwardedPort(forwarded);
    }
    return this._peerIp || '0.0.0.0';
  }

  public get query(): Record<string, string> {
    if (this._query !== undefined) return this._query;
    const out: Record<string, string> = Object.create(null);
    const url = this.req.url;
    const hIdx = url.indexOf('#');
    const searchUrl = hIdx === -1 ? url : url.slice(0, hIdx);
    const qIdx = searchUrl.indexOf('?');
    if (qIdx !== -1) {
      // With its `?`, because `URLSearchParams` drops the first one and a name can start with another
      const sp = formParams(searchUrl.slice(qIdx));
      for (const [k, v] of sp) {
        if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
      }
    }
    this._query = out;
    return out;
  }

  /** Every value of a query parameter that can come more than once. */
  public queryAll(key: string): string[] {
    return queryValues(this.req.url, key);
  }

  public get cookies(): Record<string, string> {
    if (this._cookies !== undefined) return this._cookies;
    const out: Record<string, string> = Object.create(null);
    const header = this.req.headers.get('cookie');
    if (header) {
      for (const pair of header.split(';')) {
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        const k = trimSpace(pair.slice(0, eq));
        if (!k || FORBIDDEN_KEYS.has(k)) continue;
        const rawV = trimSpace(pair.slice(eq + 1));
        if (rawV.indexOf('%') !== -1) {
          try {
            out[k] = decodeURIComponent(rawV);
          } catch {
            out[k] = rawV;
          }
        } else {
          out[k] = rawV;
        }
      }
    }
    this._cookies = out;
    return out;
  }

  public get(key: string): any {
    return this._store ? this._store.get(key) : undefined;
  }

  public set(key: string, value: any): this {
    this.store.set(key, value);
    return this;
  }

  public status(code: number): this {
    this._status = code;
    return this;
  }

  public setHeader(name: string, value: string): this {
    if (!this._headers) this._headers = Object.create(null);
    else if (Object.getPrototypeOf(this._headers) === Object.prototype || Object.isFrozen(this._headers)) {
      this._headers = Object.assign(Object.create(null), this._headers);
    }
    const safeName = (name.indexOf('\r') !== -1 || name.indexOf('\n') !== -1 || name.indexOf('\0') !== -1) ? name.replace(/[\r\n\0]+/g, '') : name;
    const safeVal = (value.indexOf('\r') !== -1 || value.indexOf('\n') !== -1 || value.indexOf('\0') !== -1) ? value.replace(/[\r\n\0]+/g, '') : value;
    const lower = safeName.toLowerCase();
    if (lower === 'vary' && this._headers!['vary']) {
      const existing = this._headers!['vary'];
      const parts = existing.toLowerCase().split(',').map((v) => v.trim());
      const toAdd = safeVal.split(',').map((v) => v.trim()).filter((v) => v && !parts.includes(v.toLowerCase()));
      if (toAdd.length > 0) {
        this._headers!['vary'] = `${existing}, ${toAdd.join(', ')}`;
      }
      return this;
    }
    this._headers![lower] = safeVal;
    return this;
  }

  public appendHeader(name: string, value: string): this {
    const safeName = (name.indexOf('\r') !== -1 || name.indexOf('\n') !== -1 || name.indexOf('\0') !== -1) ? name.replace(/[\r\n\0]+/g, '') : name;
    const safeVal = (value.indexOf('\r') !== -1 || value.indexOf('\n') !== -1 || value.indexOf('\0') !== -1) ? value.replace(/[\r\n\0]+/g, '') : value;
    const lower = safeName.toLowerCase();
    if (lower === 'set-cookie') {
      if (!this._setCookies) this._setCookies = [];
      this._setCookies.push(safeVal);
      return this;
    }
    if (lower === 'vary') {
      return this.setHeader(lower, safeVal);
    }
    if (this._headers && Object.hasOwn(this._headers, lower)) {
      if (Object.getPrototypeOf(this._headers) === Object.prototype || Object.isFrozen(this._headers)) {
        this._headers = Object.assign(Object.create(null), this._headers);
      }
      const existing = this._headers![lower];
      this._headers![lower] = existing ? `${existing}, ${safeVal}` : safeVal;
      return this;
    }
    return this.setHeader(lower, safeVal);
  }

  public setCookie(
    name: string,
    value: string,
    opts?: { maxAge?: number; expires?: Date; path?: string; domain?: string; httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' }
  ): this;
  public setCookie(
    name: string,
    value: string,
    opts: { secret: string; maxAge?: number; expires?: Date; path?: string; domain?: string; httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' }
  ): Promise<this>;
  public setCookie(
    name: string,
    value: string,
    opts: { secret?: string; maxAge?: number; expires?: Date; path?: string; domain?: string; httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' } = {}
  ): this | Promise<this> {
    if (!name || NOT_IN_COOKIE_NAME.test(name)) throw new Error('Invalid cookie name');
    const path = opts.path ?? '/';
    if (NOT_IN_COOKIE_PATH.test(path)) throw new Error('Invalid cookie path');
    if (opts.domain && NOT_IN_COOKIE_DOMAIN.test(opts.domain)) throw new Error('Invalid cookie domain');
    const finish = (finalVal: string): this => {
      const parts = [`${name}=${encodeText(finalVal)}`];
      parts.push(`Path=${path}`);
      if (opts.maxAge !== undefined && Number.isFinite(opts.maxAge)) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
      if (opts.expires && !Number.isNaN(opts.expires.getTime())) parts.push(`Expires=${opts.expires.toUTCString()}`);
      if (opts.domain) parts.push(`Domain=${opts.domain}`);
      if (opts.httpOnly !== false) parts.push('HttpOnly');
      if (opts.secure) parts.push('Secure');
      const sameSite = opts.sameSite === 'Strict' || opts.sameSite === 'None' || opts.sameSite === 'Lax' ? opts.sameSite : 'Lax';
      parts.push(`SameSite=${sameSite}`);
      return this.appendHeader('Set-Cookie', parts.join('; '));
    };
    // `secret: undefined` (an unset environment variable) must not write an unsigned cookie
    if ('secret' in opts) {
      return hmacSha256Base64Url(requireSecret(opts.secret, 'Cookie'), `${name}=${value}`).then((sig) => finish(`${value}.${sig}`));
    }
    return finish(value);
  }

  public async getSignedCookie(name: string, secret: string): Promise<string | null> {
    requireSecret(secret, 'Cookie');
    const cookies = this.cookies;
    if (!Object.hasOwn(cookies, name)) return null;
    const raw = cookies[name];
    if (typeof raw !== 'string' || !raw) return null;
    const dotIdx = raw.lastIndexOf('.');
    if (dotIdx < 0) return null;
    const value = raw.slice(0, dotIdx);
    const sigB64 = raw.slice(dotIdx + 1);
    const ok = await hmacSha256VerifyBase64Url(secret, `${name}=${value}`, sigB64);
    return ok ? value : null;
  }

  public deleteCookie(
    name: string,
    pathOrOpts: string | { path?: string; domain?: string; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' } = '/'
  ): this {
    const opts = typeof pathOrOpts === 'string' ? { path: pathOrOpts } : pathOrOpts;
    return this.setCookie(name, '', { maxAge: 0, path: opts.path ?? '/', domain: opts.domain, secure: opts.secure, sameSite: opts.sameSite });
  }

  /** @internal The body for the schemas of a route: `null` when it is empty or its `Content-Type` is not JSON. */
  public jsonBodySyncOrAsync(maxBytes?: number): any {
    if (this.body === undefined && !isJsonType(this.req.headers.get('content-type'))) return null;
    return this.jsonBody(maxBytes);
  }

  /** The JSON body. After the `body` schema of a route, this is `ctx.body`, so without the fields that the schema removed. */
  public async jsonBody(maxBytes: number = 1024 * 1024): Promise<any> {
    if (this.body !== undefined) return this.body;
    if (!(maxBytes >= 0)) checkLimits('ctx.jsonBody()', { maxBytes });
    if (this._jsonParsed) return this._jsonCache;
    const clHeader = this.req.headers.get('content-length');
    if (clHeader !== null) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) {
        const err: any = new Error('Payload Too Large');
        err.status = 413;
        throw err;
      }
    }
    let raw: string;
    let empty: boolean;
    if (this.req.body) {
      const bytes = await readLimited(this.req.body, maxBytes);
      raw = new TextDecoder().decode(bytes);
      // Not `raw === ''`: a byte order mark alone is no JSON
      empty = bytes.byteLength === 0;
    } else {
      raw = await this.req.text();
      empty = raw === '';
    }
    if (raw.length > maxBytes || (raw.length * 3 > maxBytes && _edgeEncoder.encode(raw).byteLength > maxBytes)) {
      const err: any = new Error('Payload Too Large');
      err.status = 413;
      throw err;
    }
    try {
      this._jsonCache = empty ? null : parseSafeJson(raw);
    } catch {
      const err: any = new Error('Malformed JSON payload');
      err.status = 400;
      throw err;
    }
    this._jsonParsed = true;
    return this._jsonCache;
  }

  public async textBody(): Promise<string> {
    return this.req.text();
  }

  private buildHeaders(defaultContentType: string): Headers {
    const h = new Headers();
    if (this._headers) {
      for (const k in this._headers) {
        h.set(k, this._headers[k]!);
      }
    }
    if (this._setCookies) {
      for (let i = 0; i < this._setCookies.length; i++) {
        h.append('set-cookie', this._setCookies[i]!);
      }
      this._setCookies = undefined;
    }
    if (!h.has('content-type')) h.set('content-type', defaultContentType);
    return h;
  }

  public json(data: any, status?: number): Response {
    const code = status ?? this._status;
    if (this._rFilter === undefined) return this.writeJson(data, code);
    const write = (out: any): Response => (out instanceof Response ? out : this.writeJson(out, code));
    const out = this._rFilter(data, code);
    // The handler awaits it or returns it
    return typeof out?.then === 'function' ? out.then(write) : write(out);
  }

  private writeJson(data: any, code: number): Response {
    if (code === 204 || code === 205 || code === 304) {
      const h = new Headers();
      if (this._headers) {
        for (const k in this._headers) h.set(k, this._headers[k]!);
      }
      if (this._setCookies) {
        for (let i = 0; i < this._setCookies.length; i++) {
          h.append('set-cookie', this._setCookies[i]!);
        }
        this._setCookies = undefined;
      }
      return new Response(null, { status: code, headers: h });
    }
    if (!this._headers && !this._setCookies && code === 200) {
      return new Response(JSON.stringify(data), JSON_200_INIT);
    }
    return new Response(JSON.stringify(data), {
      status: code,
      headers: this.buildHeaders('application/json; charset=utf-8')
    });
  }

  public text(data: string, status?: number): Response {
    const code = status ?? this._status;
    if (!this._headers && !this._setCookies && code === 200) {
      return new Response(data, TEXT_200_INIT);
    }
    const body = code === 204 || code === 205 || code === 304 ? null : data;
    return new Response(body, {
      status: code,
      headers: this.buildHeaders('text/plain; charset=utf-8')
    });
  }

  public html(data: string, status?: number): Response {
    const code = status ?? this._status;
    if (!this._headers && !this._setCookies && code === 200) {
      return new Response(data, HTML_200_INIT);
    }
    const body = code === 204 || code === 205 || code === 304 ? null : data;
    return new Response(body, {
      status: code,
      headers: this.buildHeaders('text/html; charset=utf-8')
    });
  }

  public send(msg: string, extra?: Record<string, any>): Response {
    return this.json({ status: this._status >= 400 ? 'error' : 'success', msg, ...extra });
  }

  public _defers: Array<() => any> | undefined = undefined;

  public redirect(url: string, status: number = 302): Response {
    const h = new Headers();
    if (this._headers) {
      for (const k in this._headers) h.set(k, this._headers[k]!);
    }
    if (this._setCookies) {
      for (let i = 0; i < this._setCookies.length; i++) {
        h.append('set-cookie', this._setCookies[i]!);
      }
      this._setCookies = undefined;
    }
    h.set('location', encodeLocation(url.replace(/[\r\n]+/g, '')));
    return new Response(null, { status, headers: h });
  }

  /** RFC 9457 Problem Details JSON response (`application/problem+json`). */
  public problem(status: number, detailOrOpts?: string | Record<string, any>): Response {
    const opts: Record<string, any> = typeof detailOrOpts === 'string'
      ? { detail: detailOrOpts }
      : (detailOrOpts ?? {});
    const url = this.req?.url;
    let instance = opts.instance;
    if (instance === undefined && url) {
      const pathStart = url.indexOf('/', 8);
      if (pathStart !== -1) {
        let pathEnd = url.length;
        const qStart = url.indexOf('?', pathStart);
        const hStart = url.indexOf('#', pathStart);
        if (qStart !== -1 && qStart < pathEnd) pathEnd = qStart;
        if (hStart !== -1 && hStart < pathEnd) pathEnd = hStart;
        instance = url.slice(pathStart, pathEnd);
      }
    }
    const payload: Record<string, any> = {
      type: opts.type ?? 'about:blank',
      title: opts.title ?? (status === 404 ? 'Not Found' : status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : status === 422 ? 'Unprocessable Entity' : status === 429 ? 'Too Many Requests' : status === 503 ? 'Service Unavailable' : status >= 500 ? 'Internal Server Error' : 'Error'),
      status,
      ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
      ...(instance !== undefined ? { instance } : {}),
      ...opts
    };
    payload.status = status;
    const h = this.buildHeaders('application/problem+json; charset=utf-8');
    h.set('content-type', 'application/problem+json; charset=utf-8');
    return new Response(JSON.stringify(payload), { status, headers: h });
  }

  /** Registers a request-scoped cleanup callback executed in LIFO order after the handler completes. */
  public defer(fn: () => Promise<void> | void): this {
    if (typeof fn === 'function') {
      if (!this._defers) this._defers = [];
      this._defers.push(fn);
    }
    return this;
  }

  /** AbortSignal that fires when the client disconnects or aborts the request. */
  public get signal(): AbortSignal {
    if (this.req && this.req.signal) return this.req.signal;
    return new AbortController().signal;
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

  /** @internal Runs registered `defer()` callbacks in LIFO order with error isolation. */
  public _runDefers(): Promise<void> | void {
    const fns = this._defers;
    if (!fns || fns.length === 0) return;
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
          })();
        }
      } catch {}
    }
  }
}

let blank: EdgeContext | undefined;
/** True for a name of `EdgeContext` itself, which `derive()` and macros cannot set. */
export const isContextName = (key: string): boolean => key in (blank ??= new EdgeContext(new Request('http://localhost')));
