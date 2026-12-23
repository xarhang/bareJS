/**
 * Pure Web-Standard request/response Context for Edge runtimes (`barejs/edge`).
 * Zero `node:*` imports.
 */
import { hmacSha256Base64Url, hmacSha256VerifyBase64Url } from '../core/web-crypto';
import { extractPeerIp, isTrustedProxyIp } from '../core/proxy-ip';

/** BareJS exported `FORBIDDEN_KEYS`. */
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** BareJS exported `EMPTY_PARAMS`. */
export const EMPTY_PARAMS: Record<string, string> = Object.freeze(Object.create(null));
const _edgeEncoder = new TextEncoder();
const JSON_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } };
const TEXT_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } };
const HTML_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } };
const safeJsonReviver = (key: string, value: any) => (FORBIDDEN_KEYS.has(key) ? undefined : value);

/** Type definition for `EdgeNext`. */
export type EdgeNext = () => Promise<any> | any;
/** Type definition for `EdgeMiddleware`. */
export type EdgeMiddleware<Env = Record<string, any>> = (ctx: EdgeContext<Env>, next: EdgeNext) => Promise<any> | any;
/** Type definition for `EdgeCompatMiddleware`. */
export type EdgeCompatMiddleware = (ctx: any, next?: any) => any;
/** Type definition for `EdgeHandler`. */
export type EdgeHandler<Env = Record<string, any>> = (ctx: EdgeContext<Env>) => Promise<any> | any;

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
  private _query: Record<string, string> | null = null;
  private _cookies: Record<string, string> | null = null;
  private _jsonCache: any = undefined;
  private _jsonParsed: boolean = false;
  private _requestId: string | null = null;
  private _peerIp: string | undefined;

  constructor(
    req: Request,
    params: Record<string, string> = EMPTY_PARAMS,
    env: Env = {} as Env,
    executionCtx?: any,
    trustProxy: boolean | string[] = false
  ) {
    this.req = req;
    this.params = params;
    this._peerIp = extractPeerIp(req, env);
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
      const cleaned = incoming ? incoming.replace(/[\r\n\x00-\x1f\x7f]+/g, '').slice(0, 128) : '';
      this._requestId = cleaned || crypto.randomUUID();
    }
    return this._requestId;
  }

  public get ip(): string {
    if (isTrustedProxyIp(this._peerIp, this._trustProxy)) {
      const xff = this.req.headers.get('x-forwarded-for');
      if (xff) {
        const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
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
      if (forwarded) return forwarded;
    }
    return this._peerIp || '127.0.0.1';
  }

  public get query(): Record<string, string> {
    if (this._query) return this._query;
    const out: Record<string, string> = Object.create(null);
    const url = this.req.url;
    const hIdx = url.indexOf('#');
    const searchUrl = hIdx === -1 ? url : url.slice(0, hIdx);
    const qIdx = searchUrl.indexOf('?');
    if (qIdx !== -1) {
      const sp = new URLSearchParams(searchUrl.slice(qIdx + 1));
      for (const [k, v] of sp) {
        if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
      }
    }
    this._query = out;
    return out;
  }

  public get cookies(): Record<string, string> {
    if (this._cookies) return this._cookies;
    const out: Record<string, string> = Object.create(null);
    const header = this.req.headers.get('cookie');
    if (header) {
      for (const pair of header.split(';')) {
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        const k = pair.slice(0, eq).trim();
        if (!k || FORBIDDEN_KEYS.has(k)) continue;
        const rawV = pair.slice(eq + 1).trim();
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
    const cleanName = name.replace(/[\r\n;= ]+/g, '');
    const finish = (finalVal: string): this => {
      const parts = [`${cleanName}=${encodeURIComponent(finalVal)}`];
      parts.push(`Path=${(opts.path ?? '/').replace(/[\r\n;]+/g, '')}`);
      if (opts.maxAge !== undefined && Number.isFinite(opts.maxAge)) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
      if (opts.expires && !Number.isNaN(opts.expires.getTime())) parts.push(`Expires=${opts.expires.toUTCString()}`);
      if (opts.domain) parts.push(`Domain=${opts.domain.replace(/[\r\n;]+/g, '')}`);
      if (opts.httpOnly !== false) parts.push('HttpOnly');
      if (opts.secure) parts.push('Secure');
      const sameSite = opts.sameSite === 'Strict' || opts.sameSite === 'None' || opts.sameSite === 'Lax' ? opts.sameSite : 'Lax';
      parts.push(`SameSite=${sameSite}`);
      return this.appendHeader('Set-Cookie', parts.join('; '));
    };
    if (opts.secret) {
      return hmacSha256Base64Url(opts.secret, value).then((sig) => finish(`${value}.${sig}`));
    }
    return finish(value);
  }

  public async getSignedCookie(name: string, secret: string): Promise<string | null> {
    const cookies = this.cookies;
    if (!Object.hasOwn(cookies, name)) return null;
    const raw = cookies[name];
    if (typeof raw !== 'string' || !raw) return null;
    const dotIdx = raw.lastIndexOf('.');
    if (dotIdx < 0) return null;
    const value = raw.slice(0, dotIdx);
    const sigB64 = raw.slice(dotIdx + 1);
    const ok = await hmacSha256VerifyBase64Url(secret, value, sigB64);
    return ok ? value : null;
  }

  public deleteCookie(
    name: string,
    pathOrOpts: string | { path?: string; domain?: string; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' } = '/'
  ): this {
    const opts = typeof pathOrOpts === 'string' ? { path: pathOrOpts } : pathOrOpts;
    return this.setCookie(name, '', { maxAge: 0, path: opts.path ?? '/', domain: opts.domain, secure: opts.secure, sameSite: opts.sameSite });
  }

  public async jsonBody(maxBytes: number = 1024 * 1024): Promise<any> {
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
    if (this.req.body) {
      const reader = this.req.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          received += value.byteLength;
          if (received > maxBytes) {
            try { await reader.cancel(); } catch {}
            const err: any = new Error('Payload Too Large');
            err.status = 413;
            throw err;
          }
          chunks.push(value);
        }
      }
      if (received === 0) {
        raw = '';
      } else if (chunks.length === 1) {
        raw = new TextDecoder().decode(chunks[0]!);
      } else {
        const combined = new Uint8Array(received);
        let offset = 0;
        for (let i = 0; i < chunks.length; i++) {
          combined.set(chunks[i]!, offset);
          offset += chunks[i]!.byteLength;
        }
        raw = new TextDecoder().decode(combined);
      }
    } else {
      raw = await this.req.text();
    }
    if (raw.length > maxBytes || (raw.length * 3 > maxBytes && _edgeEncoder.encode(raw).byteLength > maxBytes)) {
      const err: any = new Error('Payload Too Large');
      err.status = 413;
      throw err;
    }
    try {
      this._jsonCache = raw ? JSON.parse(raw, safeJsonReviver) : null;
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
    return this.json({ status: this._status, msg, ...extra });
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
    h.set('location', url.replace(/[\r\n]+/g, ''));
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
