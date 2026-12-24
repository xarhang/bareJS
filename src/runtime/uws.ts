import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { ServeOptions, ServerHandle } from './types';
import { TRUSTED_FRAMING } from '../core/context';
import { authorizeWsUpgrade } from '../core/ws-adapter';
import { matchWsRoute, type WebSocketRouteHandler } from '../core/ws-match';
import { isDevEnv, isProdEnv } from '../core/env';
import { isRawBody, rawBodyResponse } from '../core/raw-body';
import { isValidHostHeader } from '../core/proxy-ip';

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
  compressRaw?: (acceptEncoding: string | null, raw: Uint8Array, contentType: string) => { encoding: string; data: Uint8Array } | null;
  /** The `compress()` step for a handler that returns a `Response`. */
  compressResponse?: (ctx: any, res: Response) => Response | Promise<Response>;
}

const EMPTY_U8 = new Uint8Array(0);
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

function statusLine(code: number): string {
  return HTTP_STATUS_TEXT[code] || `${code}`;
}

/** BareJS `tryLoadUws` helper function. */
export function tryLoadUws(): any | null {
  if (typeof (globalThis as any).Bun !== 'undefined' || typeof (globalThis as any).Deno !== 'undefined') {
    return null;
  }
  try {
    return createRequire(join(process.cwd(), 'package.json'))('uWebSockets.js');
  } catch {
    try {
      return createRequire(import.meta.url)('uWebSockets.js');
    } catch {
      return null;
    }
  }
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
  public _compressRaw: UwsRouteEntry['compressRaw'] = undefined;
  public _compressResponse: UwsRouteEntry['compressResponse'] = undefined;
  public _acceptEnc: string | undefined = undefined;
  public _responded: boolean = false;
  public _inSync: boolean = false;
  public _aborted: boolean = false;

  get store(): Map<string, any> {
    if (!this._store) this._store = new Map();
    return this._store;
  }

  get _reqHeaders(): Record<string, string> | undefined {
    if (this._reqHeadersObj === undefined && this._inSync && this._uwsReq && typeof this._uwsReq.forEach === 'function') {
      const h: Record<string, string> = Object.create(null);
      this._uwsReq.forEach((k: string, v: string) => {
        h[k] = v;
      });
      this._reqHeadersObj = h;
    }
    return this._reqHeadersObj;
  }

  set _reqHeaders(v: Record<string, string> | undefined) {
    this._reqHeadersObj = v;
  }

  public _snapshotHeaders(): void {
    if (this._reqHeadersObj === undefined && this._uwsReq && typeof this._uwsReq.forEach === 'function') {
      const h: Record<string, string> = Object.create(null);
      this._uwsReq.forEach((k: string, v: string) => {
        h[k] = v;
      });
      this._reqHeadersObj = h;
    }
  }

  public reset(): void {
    this.res = null;
    this.params = {};
    if (this._store && this._store.size > 0) this._store.clear();
    this._status = 200;
    this._headers = undefined;
    this._setCookies = undefined;
    this._queryStr = '';
    this._query = undefined;
    this._url = '/';
    this._method = 'GET';
    this._isTls = false;
    this._uwsReq = null;
    this._reqHeadersObj = undefined;
    this._req = undefined;
    this._peerIp = undefined;
    this._rawBody = undefined;
    this._compressRaw = undefined;
    this._compressResponse = undefined;
    this._acceptEnc = undefined;
    this._responded = false;
    this._inSync = false;
    this._aborted = false;
  }

  get req(): Request {
    if (!this._req) {
      const qs = this._queryStr ? `?${this._queryStr}` : '';
      const hdrs = this._reqHeaders;
      const rawHost = (hdrs?.host || 'localhost').trim();
      const host = isValidHostHeader(rawHost) ? rawHost : 'localhost';
      this._req = new Request(`${this._isTls ? 'https' : 'http'}://${host}${this._url}${qs}`, {
        method: this._method,
        headers: hdrs
      });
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
        while (start < len) {
          let amp = qs.indexOf('&', start);
          if (amp === -1) amp = len;
          if (amp > start) {
            const eq = qs.indexOf('=', start);
            let k: string;
            let v: string;
            if (eq !== -1 && eq < amp) {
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
    let start = 0;
    const len = qs.length;
    const hasPlus = qs.indexOf('+') !== -1;
    const hasPct = qs.indexOf('%') !== -1;
    while (start < len) {
      let amp = qs.indexOf('&', start);
      if (amp === -1) amp = len;
      if (amp > start) {
        const eq = qs.indexOf('=', start);
        let k: string;
        let v: string;
        if (eq !== -1 && eq < amp) {
          k = qs.slice(start, eq);
          v = qs.slice(eq + 1, amp);
        } else {
          k = qs.slice(start, amp);
          v = '';
        }
        if (hasPlus && k.indexOf('+') !== -1) k = k.replaceAll('+', ' ');
        if (hasPct && k.indexOf('%') !== -1) {
          try { k = decodeURIComponent(k); } catch { /* keep raw */ }
        }
        if (k === key) {
          if (hasPlus && v.indexOf('+') !== -1) v = v.replaceAll('+', ' ');
          if (hasPct && v.indexOf('%') !== -1) {
            try { v = decodeURIComponent(v); } catch { /* keep raw */ }
          }
          out.push(v);
        }
      }
      start = amp + 1;
    }
    return out;
  }

  get ip(): string {
    if (this._peerIp === undefined && this._inSync && this.res && !this._aborted) {
      try {
        this._peerIp = Buffer.from(this.res.getRemoteAddressAsText()).toString() || '127.0.0.1';
      } catch {
        this._peerIp = '127.0.0.1';
      }
    }
    return this._peerIp || '127.0.0.1';
  }

  public status(code: number): this {
    this._status = code;
    return this;
  }

  public setHeader(key: string, val: string): this {
    const k = String(key);
    const v = String(val);
    if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) {
      throw new Error('[BareJS] Invalid header containing CR/LF/NUL characters');
    }
    if (!this._headers) this._headers = {};
    const lower = k.toLowerCase();
    if (lower === 'vary' && this._headers['vary']) {
      const existing = this._headers['vary'];
      const parts = existing.toLowerCase().split(',').map((s) => s.trim());
      if (!parts.includes(v.trim().toLowerCase())) {
        this._headers['vary'] = `${existing}, ${v}`;
      }
      return this;
    }
    this._headers[lower] = v;
    return this;
  }

  public getHeader(key: string): string | undefined {
    const lower = key.toLowerCase();
    if (this._reqHeadersObj !== undefined) return this._reqHeadersObj[lower];
    if (this._inSync && this._uwsReq && typeof this._uwsReq.getHeader === 'function') {
      const v = this._uwsReq.getHeader(lower);
      return v === '' ? undefined : v;
    }
    return undefined;
  }

  public header(key: string): string | undefined {
    return this.getHeader(key);
  }

  public rawBytes(maxBytes: number = 10 * 1024 * 1024): Uint8Array {
    const b = this._rawBody ?? EMPTY_U8;
    if (b.byteLength > maxBytes) throw Object.assign(new Error('Payload Too Large'), { status: 413 });
    return b;
  }

  public rawText(maxBytes: number = 10 * 1024 * 1024): string {
    const b = this.rawBytes(maxBytes);
    if (b.byteLength === 0) return '';
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
  }

  public set(key: string, val: any): this {
    this.store.set(key, val);
    return this;
  }

  public get<T = any>(key: string): T | undefined {
    return this._store ? this._store.get(key) : undefined;
  }

  /** Same skip rules as the Web-Standard `compress()` path. */
  private _tryCompress(res: any, raw: Uint8Array, defaultContentType: string, code: number): boolean {
    const h = this._headers;
    if (!this._compressRaw || !this._acceptEnc || code === 206 || h?.['content-encoding']) return false;
    if (h?.['cache-control']?.toLowerCase().includes('no-transform')) return false;
    const ct = h?.['content-type'] || defaultContentType;
    if (ct.toLowerCase().includes('text/event-stream')) return false;
    const comp = this._compressRaw(this._acceptEnc, raw, ct);
    if (!comp) return false;
    const etag = h?.['etag'];
    if (etag && !etag.startsWith('W/')) h!['etag'] = `W/${etag}`;
    res.writeHeader('content-encoding', comp.encoding);
    this._writeVaryAcceptEncoding(res);
    this._flushHeaders(res, false, defaultContentType, true);
    res.end(comp.data);
    return true;
  }

  private _writeVaryAcceptEncoding(res: any): void {
    const existing = this._headers?.['vary'];
    if (!existing) {
      res.writeHeader('vary', 'Accept-Encoding');
    } else if (!existing.toLowerCase().split(',').some((s) => s.trim() === 'accept-encoding')) {
      res.writeHeader('vary', `${existing}, Accept-Encoding`);
    }
  }

  private _flushHeaders(res: any, isNullBody: boolean, defaultContentType: string, skipVary: boolean): void {
    if (!isNullBody && !this._headers?.['content-type']) {
      res.writeHeader('content-type', defaultContentType);
    }
    if (this._headers) {
      for (const k in this._headers) {
        if (skipVary && k === 'vary') continue;
        res.writeHeader(k, this._headers[k]);
      }
    }
    if (this._setCookies) {
      for (let i = 0; i < this._setCookies.length; i++) {
        res.writeHeader('set-cookie', this._setCookies[i]);
      }
    }
  }

  private _endHead(res: any, byteLength: number): void {
    if (typeof res.endWithoutBody === 'function') {
      res.endWithoutBody(byteLength);
    } else {
      res.end();
    }
  }

  private _flushJson(res: any, payload: string): void {
    const code = this._status;
    if (code !== 200) res.writeStatus(statusLine(code));
    const isNullBody = code === 204 || code === 205 || code === 304;
    if (isNullBody) {
      this._flushHeaders(res, true, 'application/json', false);
      res.end();
      return;
    }
    if (this._method === 'HEAD') {
      this._flushHeaders(res, false, 'application/json', false);
      this._endHead(res, Buffer.byteLength(payload));
      return;
    }
    if (this._compressRaw && this._acceptEnc && this._tryCompress(res, Buffer.from(payload), 'application/json', code)) return;
    this._flushHeaders(res, false, 'application/json', false);
    res.end(payload);
  }

  public json(data: any): undefined {
    const res = this.res;
    if (!res || this._responded || this._aborted) return undefined;
    const payload = JSON.stringify(data === undefined ? null : data);
    this._responded = true;
    if (this._inSync) {
      this._flushJson(res, payload);
    } else {
      res.cork(() => this._flushJson(res, payload));
    }
    return undefined;
  }

  private _flushText(res: any, data: string, code: number): void {
    if (code !== 200) res.writeStatus(statusLine(code));
    const isNullBody = code === 204 || code === 205 || code === 304;
    if (isNullBody) {
      this._flushHeaders(res, true, 'text/plain; charset=utf-8', false);
      res.end();
      return;
    }
    if (this._method === 'HEAD') {
      this._flushHeaders(res, false, 'text/plain; charset=utf-8', false);
      this._endHead(res, Buffer.byteLength(data));
      return;
    }
    if (this._compressRaw && this._acceptEnc && this._tryCompress(res, Buffer.from(data), 'text/plain; charset=utf-8', code)) return;
    this._flushHeaders(res, false, 'text/plain; charset=utf-8', false);
    res.end(data);
  }

  public text(data: string, status?: number): undefined {
    const res = this.res;
    if (!res || this._responded || this._aborted) return undefined;
    this._responded = true;
    const code = status ?? this._status;
    if (this._inSync) {
      this._flushText(res, data, code);
    } else {
      res.cork(() => this._flushText(res, data, code));
    }
    return undefined;
  }

  private _flushBytes(res: any, buf: Uint8Array | ArrayBuffer, contentType: string, code: number): void {
    if (code !== 200) res.writeStatus(statusLine(code));
    const isNullBody = code === 204 || code === 205 || code === 304;
    if (isNullBody) {
      this._flushHeaders(res, true, contentType, false);
      res.end();
      return;
    }
    if (this._method === 'HEAD') {
      this._flushHeaders(res, false, contentType, false);
      this._endHead(res, buf.byteLength);
      return;
    }
    if (this._compressRaw && this._acceptEnc) {
      const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      if (this._tryCompress(res, u8, contentType, code)) return;
    }
    this._flushHeaders(res, false, contentType, false);
    res.end(buf);
  }

  public bytes(
    data: Uint8Array | ArrayBuffer,
    contentType: string = 'application/octet-stream',
    status?: number
  ): undefined {
    const res = this.res;
    if (!res || this._responded || this._aborted) return undefined;
    this._responded = true;
    const code = status ?? this._status;
    if (this._inSync) {
      this._flushBytes(res, data, contentType, code);
    } else {
      res.cork(() => this._flushBytes(res, data, contentType, code));
    }
    return undefined;
  }

  public html(data: string, status?: number): undefined {
    if (!this._headers?.['content-type']) this.setHeader('content-type', 'text/html; charset=utf-8');
    return this.text(data, status);
  }

  public redirect(url: string, status: number = 302): undefined {
    if (/[\r\n\0]/.test(url)) {
      throw new Error('[BareJS] Invalid redirect URL containing CR/LF/NUL characters');
    }
    this.setHeader('location', url);
    return this.text('', status);
  }
}

function writeUwsHeaders(res: any, webRes: Response): void {
  const status = webRes.status;
  if (status !== 200) res.writeStatus(statusLine(status));
  const anyHeaders = webRes.headers as any;
  const hasGetSetCookie = typeof anyHeaders.getSetCookie === 'function';
  webRes.headers.forEach((value, key) => {
    if (key !== 'content-length' && key !== 'transfer-encoding' && !(hasGetSetCookie && key === 'set-cookie')) {
      res.writeHeader(key, value);
    }
  });
  if (hasGetSetCookie) {
    const cookies: string[] = anyHeaders.getSetCookie();
    for (let i = 0; i < cookies.length; i++) {
      res.writeHeader('set-cookie', cookies[i]!);
    }
  }
}

function writeWebResponseToUws(
  res: any,
  webRes: Response,
  isAborted?: () => boolean,
  onAbort?: (cb: () => void) => void,
  onComplete?: () => void,
  method?: string
): void {
  let completed = false;
  const finish = () => {
    if (completed) return;
    completed = true;
    onComplete?.();
  };
  if (method === 'HEAD') {
    const endHeadLen = (len: number) => {
      if (isAborted?.()) { finish(); return; }
      res.cork(() => {
        writeUwsHeaders(res, webRes);
        if (typeof res.endWithoutBody === 'function') res.endWithoutBody(len);
        else res.end();
      });
      finish();
    };
    const clHeader = webRes.headers.get('content-length');
    if (clHeader !== null) {
      const cl = Number.parseInt(clHeader, 10);
      if (webRes.body) { try { webRes.body.cancel().catch(() => {}); } catch {} }
      endHeadLen(Number.isFinite(cl) && cl >= 0 ? cl : 0);
      return;
    }
    if (!webRes.body) {
      endHeadLen(0);
      return;
    }
    webRes.arrayBuffer().then(
      (ab) => endHeadLen(ab.byteLength),
      () => endHeadLen(0)
    );
    return;
  }
  if (!webRes.body) {
    if (isAborted?.()) { finish(); return; }
    res.cork(() => {
      writeUwsHeaders(res, webRes);
      res.end();
    });
    finish();
    return;
  }

  const reader = webRes.body.getReader();
  let headersSent = false;
  let finished = false;
  let waitingForDrain = false;
  const cancelReader = () => {
    if (finished) return;
    finished = true;
    waitingForDrain = false;
    try { reader.cancel().catch(() => {}); } catch {}
    finish();
  };

  if (onAbort) {
    onAbort(cancelReader);
  } else if (!isAborted && typeof res.onAborted === 'function') {
    let localAborted = false;
    res.onAborted(() => {
      localAborted = true;
      cancelReader();
    });
    isAborted = () => localAborted;
  }

  if (isAborted?.()) {
    cancelReader();
    return;
  }

  const pump = (): void => {
    if (finished || waitingForDrain) return;
    reader.read().then(
      ({ value, done }) => {
        if (finished || isAborted?.()) {
          cancelReader();
          return;
        }
        if (done) {
          finished = true;
          res.cork(() => {
            if (!headersSent) {
              writeUwsHeaders(res, webRes);
              headersSent = true;
            }
            res.end();
          });
          finish();
          return;
        }
        if (value && value.byteLength > 0) {
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          let ok = true;
          res.cork(() => {
            if (!headersSent) {
              writeUwsHeaders(res, webRes);
              headersSent = true;
            }
            ok = res.write(chunk);
          });
          if (!ok && typeof res.onWritable === 'function') {
            waitingForDrain = true;
            res.onWritable(() => {
              if (!waitingForDrain || finished) return true;
              waitingForDrain = false;
              if (!isAborted?.()) pump();
              return true;
            });
            return;
          }
        }
        pump();
      },
      () => {
        finished = true;
        waitingForDrain = false;
        if (!isAborted?.()) {
          try { res.close(); } catch {}
        }
        finish();
      }
    );
  };

  pump();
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
  return new Response(webRes.body, { status: webRes.status, statusText: webRes.statusText, headers });
}

/** Sends a `Response` returned on the fast path, with the headers set on `ctx` and the route's `compress()`. */
function writeCtxResponse(
  res: any,
  out: Response,
  ctx: UwsContext | null,
  isAborted?: () => boolean,
  onAbort?: (cb: () => void) => void,
  onComplete?: () => void,
  method?: string
): void {
  const webRes = withCtxHeaders(out, ctx);
  const compress = ctx?._compressResponse;
  const accept = ctx?._acceptEnc;
  if (!compress || !accept) {
    writeWebResponseToUws(res, webRes, isAborted, onAbort, onComplete, method);
    return;
  }
  const done = compress({ req: { method, headers: new Headers({ 'accept-encoding': accept }) } }, webRes);
  if (done instanceof Response) {
    writeWebResponseToUws(res, done, isAborted, onAbort, onComplete, method);
    return;
  }
  let aborted = isAborted;
  if (!aborted) {
    let gone = false;
    res.onAborted(() => { gone = true; });
    aborted = () => gone;
  }
  done.then(
    (compressed) => {
      if (aborted!()) onComplete?.();
      else writeWebResponseToUws(res, compressed, aborted, onAbort, onComplete, method);
    },
    (err) => {
      if (!aborted!()) res.cork(() => writeUwsError(res, err));
      onComplete?.();
    }
  );
}

function writeOutToUws(
  res: any,
  ctx: UwsContext | null,
  out: any,
  isAborted?: () => boolean,
  onAbort?: (cb: () => void) => void,
  onComplete?: () => void,
  method?: string
): void {
  if (ctx?._responded) { onComplete?.(); return; }
  if (out instanceof Response) {
    writeCtxResponse(res, out, ctx, isAborted, onAbort, onComplete, method ?? ctx?._method);
    return;
  }
  if (out instanceof Uint8Array || out instanceof ArrayBuffer) {
    if (ctx) {
      ctx.bytes(out);
    } else if ((method ?? '') === 'HEAD' && typeof res.endWithoutBody === 'function') {
      res.writeHeader('content-type', 'application/octet-stream');
      res.endWithoutBody(out.byteLength);
    } else {
      res.writeHeader('content-type', 'application/octet-stream');
      res.end(out);
    }
    onComplete?.();
    return;
  }
  if (isRawBody(out)) {
    const raw = rawBodyResponse(out, ctx?._status, ctx?._headers);
    writeWebResponseToUws(res, withCtxHeaders(raw, ctx), isAborted, onAbort, onComplete, method ?? ctx?._method);
    return;
  }
  if (typeof out === 'string') {
    if (!ctx) res.writeHeader('content-type', 'text/plain;charset=utf-8');
    if (ctx) {
      ctx.text(out);
    } else if ((method ?? '') === 'HEAD' && typeof res.endWithoutBody === 'function') {
      res.endWithoutBody(Buffer.byteLength(out));
    } else {
      res.end(out);
    }
    onComplete?.();
    return;
  }
  if (ctx) {
    ctx.json(out ?? null);
  } else {
    const payload = JSON.stringify(out ?? null);
    res.writeHeader('content-type', 'application/json');
    if ((method ?? '') === 'HEAD' && typeof res.endWithoutBody === 'function') {
      res.endWithoutBody(Buffer.byteLength(payload));
    } else {
      res.end(payload);
    }
  }
  onComplete?.();
}

function writeUwsError(res: any, err: any): void {
  const code = err?.status >= 400 && err?.status < 500 ? err.status : 500;
  res.writeStatus(statusLine(code));
  res.writeHeader('content-type', 'application/json');
  const msg =
    code === 500
      ? (isDevEnv() ? (err?.message || 'Internal Server Error') : 'Internal Server Error')
      : (err?.message || 'Bad Request');
  res.end(JSON.stringify({ status: code, message: msg }));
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
  const pool: UwsContext[] = [];
  const maxPool = 4096;
  let inFlight = 0;

  const isHostValid = (req: any): boolean => {
    if (!req) return true;
    if (isNativeUws && typeof req.getHeader === 'function') {
      const rawHost = req.getHeader('host');
      if (rawHost && !isValidHostHeader(rawHost.trim())) return false;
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
      if (hostCount > 1 || (hostCount === 1 && !isValidHostHeader(host))) return false;
    }
    return true;
  };

  const maxBody = opts.maxRequestBodySize ?? 10 * 1024 * 1024;

  // Tier 1: Direct uWS fast-path (GET, HEAD, DELETE, OPTIONS, POST, PUT, PATCH)
  if (opts.uwsRoutes) {
    for (const r of opts.uwsRoutes) {
      const uwsMethod = UWS_METHOD_MAP[r.method];
      if (!uwsMethod) continue;
      const isBodyMethod = r.method === 'POST' || r.method === 'PUT' || r.method === 'PATCH';

      if (isProd && r.isPureStaticString && !isBodyMethod && !r.compressRaw) {
        const buf = Buffer.from(r.rawHandler());
        app[uwsMethod](r.path, (res: any, req: any) => {
          if (!isHostValid(req)) {
            res.writeStatus('400 Bad Request');
            res.writeHeader('content-type', 'application/json');
            res.end('{"status":"error","message":"Bad Request"}');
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

      if (isProd && r.isTrulyZeroArg && !isBodyMethod && !r.compressRaw) {
        const fn = r.rawHandler;
        app[uwsMethod](r.path, (res: any, req: any) => {
          if (!isHostValid(req)) {
            res.writeStatus('400 Bad Request');
            res.writeHeader('content-type', 'application/json');
            res.end('{"status":"error","message":"Bad Request"}');
            return;
          }
          try {
            const out = fn();
            if (out && typeof out.then === 'function') {
              let aborted = false;
              let abortCb: (() => void) | null = null;
              res.onAborted(() => {
                aborted = true;
                const cb = abortCb;
                abortCb = null;
                if (cb) { try { cb(); } catch {} }
              });
              const onAbort = (cb: () => void) => {
                if (aborted) { try { cb(); } catch {} }
                else abortCb = cb;
              };
              inFlight++;
              const decInFlight = () => { inFlight = Math.max(0, inFlight - 1); };
              out.then(
                (v: any) => {
                  if (aborted) { decInFlight(); return; }
                  if (v instanceof Response) {
                    writeWebResponseToUws(res, v, () => aborted, onAbort, decInFlight, r.method);
                  } else {
                    res.cork(() => writeOutToUws(res, null, v, () => aborted, onAbort, undefined, r.method));
                    decInFlight();
                  }
                },
                (e: any) => {
                  if (!aborted) res.cork(() => writeUwsError(res, e));
                  decInFlight();
                }
              );
              return;
            }
            writeOutToUws(res, null, out, undefined, undefined, undefined, r.method);
          } catch (e) {
            writeUwsError(res, e);
          }
        });
        continue;
      }

      const fn = r.rawHandler;
      const paramNames = r.paramNames;
      const pLen = paramNames.length;
      const compressRaw = r.compressRaw;
      const needsAsyncIp = r.usesIp !== false;
      const needsAsyncHeaders = r.usesHeaders !== false;

      if (isBodyMethod) {
        app[uwsMethod](r.path, (res: any, req: any) => {
          if (!isHostValid(req)) {
            res.writeStatus('400 Bad Request');
            res.writeHeader('content-type', 'application/json');
            res.end('{"status":"error","message":"Bad Request"}');
            return;
          }
          const queryStr = req && typeof req.getQuery === 'function' ? req.getQuery() : '';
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
            }
          }
          const acceptEnc = compressRaw && req && typeof req.getHeader === 'function'
            ? (req.getHeader('accept-encoding') || undefined)
            : undefined;
          let snapHeaders: Record<string, string> | undefined;
          if (needsAsyncHeaders && req && typeof req.forEach === 'function') {
            snapHeaders = Object.create(null);
            req.forEach((k: string, v: string) => {
              snapHeaders![k] = v;
            });
          }
          let snapPeerIp: string | undefined;
          if (needsAsyncIp) {
            try {
              snapPeerIp = Buffer.from(res.getRemoteAddressAsText()).toString() || '127.0.0.1';
            } catch {
              snapPeerIp = '127.0.0.1';
            }
          }

          let aborted = false;
          let released = false;
          let rejected = false;
          let abortCb: (() => void) | null = null;
          let activeCtx: UwsContext | null = null;
          res.onAborted(() => {
            aborted = true;
            if (activeCtx && !released) activeCtx._aborted = true;
            const cb = abortCb;
            abortCb = null;
            if (cb) { try { cb(); } catch {} }
          });
          const onAbort = (cb: () => void) => {
            if (aborted) { try { cb(); } catch {} }
            else abortCb = cb;
          };

          let chunks: Buffer[] | null = null;
          let totalLen = 0;

          const runHandler = (bodyBytes: Uint8Array) => {
            if (aborted) return;
            const ctx = pool.length > 0 ? pool.pop()! : new UwsContext();
            activeCtx = ctx;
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
              const out = fn(ctx);
              ctx._inSync = false;
              if (out && typeof out.then === 'function') {
                inFlight++;
                const decInFlight = () => { inFlight = Math.max(0, inFlight - 1); };
                out.then(
                  (v: any) => {
                    if (!aborted && !ctx._responded) {
                      if (v instanceof Response) {
                        writeCtxResponse(res, v, ctx, () => aborted, onAbort, decInFlight, r.method);
                      } else {
                        res.cork(() => writeOutToUws(res, ctx, v, () => aborted, onAbort, undefined, r.method));
                        decInFlight();
                      }
                    } else {
                      decInFlight();
                    }
                    released = true;
                    activeCtx = null;
                    ctx.reset();
                    if (pool.length < maxPool) pool.push(ctx);
                  },
                  (e: any) => {
                    if (!aborted && !ctx._responded) {
                      res.cork(() => writeUwsError(res, e));
                    }
                    decInFlight();
                    released = true;
                    activeCtx = null;
                    ctx.reset();
                    if (pool.length < maxPool) pool.push(ctx);
                  }
                );
                return;
              }
              if (!ctx._responded) {
                res.cork(() => writeOutToUws(res, ctx, out, () => aborted, onAbort, undefined, r.method));
              }
              released = true;
              activeCtx = null;
              ctx.reset();
              if (pool.length < maxPool) pool.push(ctx);
            } catch (e) {
              ctx._inSync = false;
              if (!aborted && !ctx._responded) {
                res.cork(() => writeUwsError(res, e));
              }
              released = true;
              activeCtx = null;
              ctx.reset();
              if (pool.length < maxPool) pool.push(ctx);
            }
          };

          res.onData((ab: ArrayBuffer, isLast: boolean) => {
            if (aborted || rejected) return;
            totalLen += ab.byteLength;
            if (totalLen > maxBody) {
              rejected = true;
              res.cork(() => {
                res.writeStatus('413 Payload Too Large');
                res.writeHeader('content-type', 'application/json');
                res.end(JSON.stringify({ status: 413, message: 'Payload Too Large' }));
              });
              return;
            }
            if (isLast && chunks === null) {
              // Single-chunk fast path: copy owned bytes so async/closure usage can never UAF
              const bodyBytes = ab.byteLength > 0 ? new Uint8Array(ab.slice(0)) : EMPTY_U8;
              runHandler(bodyBytes);
              return;
            }
            if (ab.byteLength > 0) {
              const copy = Buffer.from(new Uint8Array(ab.slice(0)));
              if (chunks === null) chunks = [copy];
              else chunks.push(copy);
            }
            if (isLast) {
              const bodyBytes = chunks === null || chunks.length === 0
                ? EMPTY_U8
                : chunks.length === 1
                  ? chunks[0]!
                  : Buffer.concat(chunks);
              chunks = null;
              runHandler(bodyBytes);
            }
          });
        });
        continue;
      }

      app[uwsMethod](r.path, (res: any, req: any) => {
        if (!isHostValid(req)) {
          res.writeStatus('400 Bad Request');
          res.writeHeader('content-type', 'application/json');
          res.end('{"status":"error","message":"Bad Request"}');
          return;
        }

        const ctx = pool.length > 0 ? pool.pop()! : new UwsContext();
        ctx.res = res;
        ctx._isTls = isTls;
        ctx._uwsReq = req;
        ctx._method = r.method;
        if (compressRaw) {
          ctx._compressRaw = compressRaw;
          ctx._compressResponse = r.compressResponse;
          ctx._acceptEnc = req && typeof req.getHeader === 'function'
            ? (req.getHeader('accept-encoding') || undefined)
            : undefined;
        }
        if (req) {
          if (typeof req.getQuery === 'function') ctx._queryStr = req.getQuery();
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
                ctx._peerIp = Buffer.from(res.getRemoteAddressAsText()).toString() || '127.0.0.1';
              } catch {
                ctx._peerIp = '127.0.0.1';
              }
            }
            ctx._uwsReq = null;
            let aborted = false;
            let released = false;
            let abortCb: (() => void) | null = null;
            res.onAborted(() => {
              aborted = true;
              if (!released) ctx._aborted = true;
              const cb = abortCb;
              abortCb = null;
              if (cb) { try { cb(); } catch {} }
            });
            const onAbort = (cb: () => void) => {
              if (aborted) { try { cb(); } catch {} }
              else abortCb = cb;
            };
            inFlight++;
            const decInFlight = () => { inFlight = Math.max(0, inFlight - 1); };
            out.then(
              (v: any) => {
                if (!aborted && !ctx._responded) {
                  if (v instanceof Response) {
                    writeCtxResponse(res, v, ctx, () => aborted, onAbort, decInFlight, r.method);
                  } else {
                    res.cork(() => writeOutToUws(res, ctx, v, () => aborted, onAbort, undefined, r.method));
                    decInFlight();
                  }
                } else {
                  decInFlight();
                }
                released = true;
                ctx.reset();
                if (pool.length < maxPool) pool.push(ctx);
              },
              (e: any) => {
                if (!aborted && !ctx._responded) {
                  res.cork(() => writeUwsError(res, e));
                }
                decInFlight();
                released = true;
                ctx.reset();
                if (pool.length < maxPool) pool.push(ctx);
              }
            );
            return;
          }
          if (!ctx._responded) writeOutToUws(res, ctx, out, undefined, undefined, undefined, r.method);
          ctx.reset();
          if (pool.length < maxPool) pool.push(ctx);
        } catch (e) {
          ctx._inSync = false;
          if (!ctx._responded) writeUwsError(res, e);
          ctx.reset();
          if (pool.length < maxPool) pool.push(ctx);
        }
      });
    }
  }

  // Tier 2: Full Web-Standard Request/Response fallback for complex middlewares, 404, absolute-form URIs, etc.
  app.any('/*', (res: any, req: any) => {
    let aborted = false;
    let abortCb: (() => void) | null = null;
    res.onAborted(() => {
      aborted = true;
      const cb = abortCb;
      abortCb = null;
      if (cb) { try { cb(); } catch {} }
    });
    const onAbort = (cb: () => void) => {
      if (aborted) { try { cb(); } catch {} }
      else abortCb = cb;
    };

    const method = req.getMethod().toUpperCase();
    if (!STANDARD_HTTP_METHODS.has(method)) {
      if (!aborted) {
        res.cork(() => {
          res.writeStatus('501 Not Implemented');
          res.writeHeader('content-type', 'application/json');
          res.end('{"status":"error","message":"Not Implemented"}');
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
        if (!aborted) {
          res.cork(() => {
            res.writeStatus('400 Bad Request');
            res.writeHeader('content-type', 'application/json');
            res.end('{"status":"error","message":"Bad Request"}');
          });
        }
        return;
      }
    } else {
      if (!aborted) {
        res.cork(() => {
          res.writeStatus('400 Bad Request');
          res.writeHeader('content-type', 'application/json');
          res.end('{"status":"error","message":"Bad Request"}');
        });
      }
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
    if (invalidHeader || hostCount > 1 || !isValidHostHeader(host)) {
      if (!aborted) {
        res.cork(() => {
          res.writeStatus('400 Bad Request');
          res.writeHeader('content-type', 'application/json');
          res.end('{"status":"error","message":"Bad Request"}');
        });
      }
      return;
    }
    const fullUrl = `${isTls ? 'https' : 'http'}://${host}${urlPath}${queryStr ? `?${queryStr}` : ''}`;
    let peerIp = '127.0.0.1';
    try {
      peerIp = Buffer.from(res.getRemoteAddressAsText()).toString() || '127.0.0.1';
    } catch {}

    const dispatchFetch = (bodyBuf?: Buffer) => {
      if (aborted) return;
      let webReq: Request;
      try {
        webReq = new Request(fullUrl, {
          method,
          headers,
          body: bodyBuf && bodyBuf.length > 0 ? (bodyBuf as any) : undefined
        });
        (webReq as any)[TRUSTED_FRAMING] = true;
      } catch {
        if (!aborted) {
          res.cork(() => {
            res.writeStatus('400 Bad Request');
            res.writeHeader('content-type', 'application/json');
            res.end('{"status":"error","message":"Bad Request"}');
          });
        }
        return;
      }
      inFlight++;
      const decInFlight = () => { inFlight = Math.max(0, inFlight - 1); };
      Promise.resolve(opts.fetch(webReq, peerIp)).then(
        (webRes) => {
          if (aborted) { decInFlight(); return; }
          writeWebResponseToUws(res, webRes, () => aborted, onAbort, decInFlight, method);
        },
        (e) => {
          if (!aborted) res.cork(() => writeUwsError(res, e));
          decInFlight();
        }
      );
    };

    if (method === 'GET' || method === 'HEAD') {
      dispatchFetch();
      return;
    }

    const chunks: Buffer[] = [];
    let totalLen = 0;
    let rejected = false;

    res.onData((ab: ArrayBuffer, isLast: boolean) => {
      if (aborted || rejected) return;
      const chunk = Buffer.from(new Uint8Array(ab));
      totalLen += chunk.length;
      if (totalLen > maxBody) {
        rejected = true;
        res.cork(() => {
          res.writeStatus('413 Payload Too Large');
          res.writeHeader('content-type', 'application/json');
          res.end(JSON.stringify({ status: 413, message: 'Payload Too Large' }));
        });
        return;
      }
      if (chunk.length > 0) chunks.push(chunk);
      if (isLast) {
        dispatchFetch(chunks.length === 0 ? undefined : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
      }
    });
  });

  if (opts.ws) {
    const wsCfg = opts.ws;
    const getWrapped = (ws: any) => {
      const ud = ws.getUserData();
      if (!ud.wrapped) {
        ud.wrapped = {
          data: ud.handler,
          send(data: any, isBinary?: boolean) {
            return ws.send(data, isBinary ?? (typeof data !== 'string'));
          },
          subscribe(topic: string) {
            return typeof ws.subscribe === 'function' ? ws.subscribe(topic) : false;
          },
          unsubscribe(topic: string) {
            return typeof ws.unsubscribe === 'function' ? ws.unsubscribe(topic) : false;
          },
          publish(topic: string, data: any, isBinary?: boolean) {
            return typeof ws.publish === 'function' ? ws.publish(topic, data, isBinary ?? (typeof data !== 'string')) : false;
          },
          close(code?: number, reason?: string) {
            if (typeof ws.end === 'function') ws.end(code, reason);
            else if (typeof ws.close === 'function') ws.close();
          },
          raw: ws
        };
      }
      return ud.wrapped;
    };

    app.ws('/*', {
      maxPayloadLength: opts.wsMaxPayloadLength ?? 16 * 1024 * 1024,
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
        let peerIp = '127.0.0.1';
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

        let aborted = false;
        res.onAborted(() => { aborted = true; });
        Promise.resolve(result)
          .then((r) => {
            if (aborted) return;
            if (r.ok) res.cork(() => doUp(r.data));
            else writeWebResponseToUws(res, r.response, () => aborted);
          })
          .catch((e) => {
            if (!aborted) res.cork(() => writeUwsError(res, e));
          });
      },
      open(ws: any) {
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
        wsCfg.adapter.close(getWrapped(ws), code, reason);
      }
    });
  }

  let listenSocket: any = null;
  let boundPort = opts.port;

  const ready = new Promise<void>((resolve, reject) => {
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
    closeListenSocket();
    const deadline = Date.now() + timeoutMs;
    while (inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const stopFn = (closeActiveConnections: boolean = false) => {
    if (closeActiveConnections) {
      closeListenSocket();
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
    stop: stopFn,
    drain: drainFn,
    raw: app,
    ready
  } as ServerHandle & { ready: Promise<void>; drain: (timeoutMs?: number) => Promise<void> };
}
