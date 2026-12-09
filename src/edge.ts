import { bareClient, bareTreaty, bareTransformer, type BareTransformer } from './client/index';
import { cors } from './security/cors';
import { securityHeaders } from './security/headers';
import { rateLimit } from './security/rateLimit';
import { timeout } from './security/timeout';
import { circuitBreaker } from './security/resilience';
import { redisStore } from './security/store';
import { healthcheck } from './utils/health';
import { logger } from './utils/logger';
import { generateOpenAPISpec, renderDocsHTML } from './utils/openapi';

export type EdgeNext = () => Promise<any> | any;
export type EdgeMiddleware<Env = Record<string, any>> = (ctx: EdgeContext<Env>, next: EdgeNext) => Promise<any> | any;
export type EdgeCompatMiddleware = (ctx: any, next?: any) => any;
export type EdgeHandler<Env = Record<string, any>> = (ctx: EdgeContext<Env>) => Promise<any> | any;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EMPTY_PARAMS: Record<string, string> = Object.freeze(Object.create(null));
const _edgeEncoder = new TextEncoder();
const JSON_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } };
const TEXT_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } };
const HTML_200_INIT: ResponseInit = { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } };
const safeJsonReviver = (key: string, value: any) => (FORBIDDEN_KEYS.has(key) ? undefined : value);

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
  private _query: Record<string, string> | null = null;
  private _cookies: Record<string, string> | null = null;
  private _jsonCache: any = undefined;
  private _jsonParsed: boolean = false;
  private _requestId: string | null = null;
  private _peerIp: string | undefined;

  constructor(req: Request, params: Record<string, string> = EMPTY_PARAMS, env: Env = {} as Env, executionCtx?: any) {
    this.req = req;
    this.params = params;
    this._peerIp = typeof (env as any) === 'string'
      ? (env as unknown as string)
      : (typeof (env as any)?.ip === 'string' ? (env as any).ip : undefined);
    this.env = typeof (env as any) === 'string' ? ({} as Env) : env;
    this.executionCtx = executionCtx;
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
    return (
      this.req.headers.get('cf-connecting-ip') ||
      this.req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      this.req.headers.get('x-real-ip') ||
      this._peerIp ||
      '127.0.0.1'
    );
  }

  public get query(): Record<string, string> {
    if (this._query) return this._query;
    const out: Record<string, string> = Object.create(null);
    const qIdx = this.req.url.indexOf('?');
    if (qIdx !== -1) {
      const sp = new URLSearchParams(this.req.url.slice(qIdx + 1));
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
    else if (Object.getPrototypeOf(this._headers) === Object.prototype) {
      this._headers = { ...this._headers };
    }
    const safeName = (name.indexOf('\r') !== -1 || name.indexOf('\n') !== -1) ? name.replace(/[\r\n]+/g, '') : name;
    const safeVal = (value.indexOf('\r') !== -1 || value.indexOf('\n') !== -1) ? value.replace(/[\r\n]+/g, '') : value;
    this._headers![safeName.toLowerCase()] = safeVal;
    return this;
  }

  public appendHeader(name: string, value: string): this {
    if (name.toLowerCase() === 'set-cookie') {
      if (!this._setCookies) this._setCookies = [];
      this._setCookies.push(value);
      return this;
    }
    return this.setHeader(name, value);
  }

  public setCookie(
    name: string,
    value: string,
    opts: { maxAge?: number; path?: string; domain?: string; httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' } = {}
  ): this {
    const cleanName = name.replace(/[\r\n;= ]+/g, '');
    const parts = [`${cleanName}=${encodeURIComponent(value)}`];
    parts.push(`Path=${(opts.path ?? '/').replace(/[\r\n;]+/g, '')}`);
    if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
    if (opts.domain) parts.push(`Domain=${opts.domain.replace(/[\r\n;]+/g, '')}`);
    if (opts.httpOnly !== false) parts.push('HttpOnly');
    if (opts.secure) parts.push('Secure');
    parts.push(`SameSite=${opts.sameSite ?? 'Lax'}`);
    return this.appendHeader('Set-Cookie', parts.join('; '));
  }

  public deleteCookie(name: string, path: string = '/'): this {
    return this.setCookie(name, '', { maxAge: 0, path });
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
    const raw = await this.req.text();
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
        const qStart = url.indexOf('?', pathStart);
        instance = qStart === -1 ? url.slice(pathStart) : url.slice(pathStart, qStart);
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

interface EdgeRouteEntry<Env> {
  middlewares: EdgeMiddleware<Env>[];
  handler: EdgeHandler<Env>;
}

class EdgeRadixNode<Env> {
  children: Record<string, EdgeRadixNode<Env>> = Object.create(null);
  regexNodes: Array<{ pattern: string; regex: RegExp; target: EdgeRadixNode<Env> }> = [];
  paramNode: EdgeRadixNode<Env> | null = null;
  wildcardNode: EdgeRadixNode<Env> | null = null;
  entry: EdgeRouteEntry<Env> | null = null;
  paramNames: string[] = [];

  insert(path: string, entry: EdgeRouteEntry<Env>): void {
    let node: EdgeRadixNode<Env> = this;
    const parts = path.split('/').filter(Boolean);
    const paramNames: string[] = [];
    for (const part of parts) {
      if (part === '*') {
        if (!node.wildcardNode) node.wildcardNode = new EdgeRadixNode<Env>();
        node = node.wildcardNode;
        break;
      } else if (part.startsWith(':')) {
        const braceStart = part.indexOf('{');
        if (braceStart > 1 && part.endsWith('}')) {
          const paramName = part.slice(1, braceStart);
          const pattern = part.slice(braceStart + 1, -1);
          let rNode = node.regexNodes.find((r) => r.pattern === pattern);
          if (!rNode) {
            rNode = { pattern, regex: new RegExp(`^(?:${pattern})$`), target: new EdgeRadixNode<Env>() };
            node.regexNodes.push(rNode);
          }
          paramNames.push(paramName);
          node = rNode.target;
        } else {
          if (!node.paramNode) node.paramNode = new EdgeRadixNode<Env>();
          paramNames.push(part.slice(1));
          node = node.paramNode;
        }
      } else {
        if (!node.children[part]) node.children[part] = new EdgeRadixNode<Env>();
        node = node.children[part]!;
      }
    }
    node.entry = entry;
    node.paramNames = paramNames;
  }

  search(pathname: string): { entry: EdgeRouteEntry<Env>; params: Record<string, string> } | null {
    const safeDecode = (v: string): string => {
      if (v.indexOf('%') === -1) return v;
      try { return decodeURIComponent(v); } catch { return v; }
    };
    const parts = pathname.split('/').filter(Boolean);
    const match = (
      node: EdgeRadixNode<Env>,
      idx: number,
      vals: string[]
    ): { entry: EdgeRouteEntry<Env>; params: Record<string, string> } | null => {
      if (idx === parts.length) {
        if (!node.entry) return null;
        const params: Record<string, string> = Object.create(null);
        for (let i = 0; i < node.paramNames.length; i++) {
          const name = node.paramNames[i]!;
          if (!FORBIDDEN_KEYS.has(name)) params[name] = safeDecode(vals[i]!);
        }
        return { entry: node.entry, params };
      }
      const seg = parts[idx]!;
      const child = node.children[seg];
      if (child) {
        const res = match(child, idx + 1, vals);
        if (res) return res;
      }
      for (let i = 0; i < node.regexNodes.length; i++) {
        const rn = node.regexNodes[i]!;
        if (rn.regex.test(seg)) {
          vals.push(seg);
          const res = match(rn.target, idx + 1, vals);
          if (res) return res;
          vals.pop();
        }
      }
      if (node.paramNode) {
        vals.push(seg);
        const res = match(node.paramNode, idx + 1, vals);
        if (res) return res;
        vals.pop();
      }
      if (node.wildcardNode && node.wildcardNode.entry) {
        const params: Record<string, string> = Object.create(null);
        for (let i = 0; i < node.wildcardNode.paramNames.length; i++) {
          const name = node.wildcardNode.paramNames[i]!;
          if (!FORBIDDEN_KEYS.has(name)) params[name] = safeDecode(vals[i]!);
        }
        params['*'] = safeDecode(parts.slice(idx).join('/'));
        return { entry: node.wildcardNode.entry, params };
      }
      return null;
    };
    return match(this, 0, []);
  }
}

export interface BareEdgeOptions {
  /** Base path prefix applied to all registered routes (e.g. '/api'). */
  prefix?: string;
}

/**
 * Zero-Node Edge Web Framework (`barejs/edge`).
 * Drop-in `export default app` for Cloudflare Workers, Vercel Edge, Deno Deploy, and Bun.
 */
export class BareEdge<Env = Record<string, any>> {
  private prefix: string = '';
  private staticRoutes: Map<string, EdgeRouteEntry<Env>> = new Map();
  private dynamicTrees: Map<string, EdgeRadixNode<Env>> = new Map();
  private middlewares: EdgeMiddleware<Env>[] = [];
  private requestHooks: Array<(ctx: EdgeContext<Env>) => Promise<void> | void> = [];
  private responseHooks: Array<(ctx: EdgeContext<Env>, res: Response) => Promise<void> | void> = [];
  private errorHandler: ((err: any, ctx: EdgeContext<Env>) => Response | Promise<Response>) | null = null;

  constructor(options?: BareEdgeOptions) {
    if (options?.prefix) {
      this.prefix = ('/' + options.prefix).replace(/\/+/g, '/').replace(/\/$/, '');
    }
  }

  /**
   * Set or append a base path prefix for all subsequently registered routes
   * (e.g. `new BareEdge().basePath('/api')` for Next.js Edge / Astro / SvelteKit).
   */
  public basePath(path: string): this {
    const clean = ('/' + path).replace(/\/+/g, '/').replace(/\/$/, '');
    if (clean) {
      this.prefix = (this.prefix + clean).replace(/\/+/g, '/').replace(/\/$/, '');
    }
    return this;
  }

  private _installedPlugins?: Set<string>;

  public use(mw: EdgeMiddleware<Env>): this;
  public use(...mws: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware | { name?: string; seed?: unknown; install: (app: any) => any }>): this;
  public use(...mws: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware | { name?: string; seed?: unknown; install: (app: any) => any }>): this {
    for (let i = 0; i < mws.length; i++) {
      const mw = mws[i] as any;
      if (mw && typeof mw.install === 'function') {
        if (typeof mw.name === 'string' && mw.name) {
          let seedKey = '';
          if (mw.seed !== undefined) {
            try { seedKey = JSON.stringify(mw.seed); } catch { seedKey = String(mw.seed); }
          }
          const key = `${mw.name}::${seedKey}`;
          if (!this._installedPlugins) this._installedPlugins = new Set();
          if (this._installedPlugins.has(key)) continue;
          this._installedPlugins.add(key);
        }
        mw.install(this);
        continue;
      }
      if (typeof mw === 'function') {
        this.middlewares.push(mw as EdgeMiddleware<Env>);
      }
    }
    return this;
  }

  public onRequest(fn: (ctx: EdgeContext<Env>) => Promise<void> | void): this {
    this.requestHooks.push(fn);
    return this;
  }

  public onResponse(fn: (ctx: EdgeContext<Env>, res: Response) => Promise<void> | void): this {
    this.responseHooks.push(fn);
    return this;
  }

  public onError(fn: (err: any, ctx: EdgeContext<Env>) => Response | Promise<Response>): this {
    this.errorHandler = fn;
    return this;
  }

  private registeredRoutes: Array<{ method: string; path: string; middlewares: EdgeMiddleware<Env>[]; handler: EdgeHandler<Env> }> = [];

  /** Mounts a sub-BareEdge router under `prefix`, inheriting its routes and middlewares. */
  public route(prefix: string, subApp: BareEdge<Env>): this {
    const cleanPrefix = ('/' + prefix).replace(/\/+/g, '/').replace(/\/$/, '');
    const subMws = subApp.middlewares;
    for (let i = 0; i < subApp.registeredRoutes.length; i++) {
      const r = subApp.registeredRoutes[i]!;
      const joined = (cleanPrefix + '/' + r.path).replace(/\/+/g, '/');
      this.add(r.method, joined, ...subMws, ...r.middlewares, r.handler as any);
    }
    return this;
  }

  /** Groups routes and middlewares under a shared path prefix. */
  public group(prefix: string, fn: (sub: BareEdge<Env>) => void): this {
    const sub = new BareEdge<Env>();
    fn(sub);
    return this.route(prefix, sub);
  }

  private add(method: string, path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this {
    if (fns.length === 0) return this;
    const handler = fns[fns.length - 1] as EdgeHandler<Env>;
    const middlewares = fns.slice(0, -1) as EdgeMiddleware<Env>[];
    const joined = (this.prefix + '/' + path).replace(/\/+/g, '/');
    const cleanPath = joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : (joined || '/');
    this.registeredRoutes.push({ method, path: cleanPath, middlewares, handler });
    const entry: EdgeRouteEntry<Env> = { middlewares, handler };

    // Expand optional `:param?` segments anywhere in the path (e.g. `/:lang?/docs` -> `/docs` and `/:lang/docs`)
    const expandOptional = (p: string): string[] => {
      const segs = p.split('/').filter(Boolean);
      const optIdx = segs.findIndex((s) => s.startsWith(':') && s.endsWith('?'));
      if (optIdx === -1) return [p];
      const withoutSegs = segs.filter((_, i) => i !== optIdx);
      const without = '/' + withoutSegs.join('/');
      const withParam = '/' + segs.map((s, i) => (i === optIdx ? s.slice(0, -1) : s)).join('/');
      return [...expandOptional(without), ...expandOptional(withParam)];
    };

    for (const expandedPath of expandOptional(cleanPath)) {
      if (!expandedPath.includes(':') && !expandedPath.includes('*')) {
        this.staticRoutes.set(`${method}:${expandedPath}`, entry);
      } else {
        let tree = this.dynamicTrees.get(method);
        if (!tree) {
          tree = new EdgeRadixNode<Env>();
          this.dynamicTrees.set(method, tree);
        }
        tree.insert(expandedPath, entry);
      }
    }
    return this;
  }

  public get(path: string, handler: EdgeHandler<Env>): this;
  public get(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public get(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this { return this.add('GET', path, ...fns); }

  public post(path: string, handler: EdgeHandler<Env>): this;
  public post(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public post(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this { return this.add('POST', path, ...fns); }

  public put(path: string, handler: EdgeHandler<Env>): this;
  public put(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public put(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this { return this.add('PUT', path, ...fns); }

  public patch(path: string, handler: EdgeHandler<Env>): this;
  public patch(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public patch(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this { return this.add('PATCH', path, ...fns); }

  public delete(path: string, handler: EdgeHandler<Env>): this;
  public delete(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public delete(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this { return this.add('DELETE', path, ...fns); }

  public options(path: string, handler: EdgeHandler<Env>): this;
  public options(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public options(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this { return this.add('OPTIONS', path, ...fns); }

  public head(path: string, handler: EdgeHandler<Env>): this;
  public head(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public head(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this { return this.add('HEAD', path, ...fns); }

  public all(path: string, handler: EdgeHandler<Env>): this;
  public all(path: string, ...fns: [...Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>, EdgeHandler<Env>]): this;
  public all(path: string, ...fns: Array<EdgeMiddleware<Env> | EdgeCompatMiddleware>): this {
    for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
      this.add(m, path, ...fns);
    }
    return this;
  }

  private applyCtxHeaders(res: Response, ctx: EdgeContext<Env>): Response {
    if (!ctx._headers && !ctx._setCookies) return res;
    try {
      if (ctx._headers) {
        for (const k in ctx._headers) {
          if (!res.headers.has(k)) res.headers.set(k, ctx._headers[k]!);
        }
      }
      if (ctx._setCookies) {
        for (let i = 0; i < ctx._setCookies.length; i++) {
          res.headers.append('set-cookie', ctx._setCookies[i]!);
        }
      }
      return res;
    } catch {
      const h = new Headers(res.headers);
      if (ctx._headers) {
        for (const k in ctx._headers) {
          if (!h.has(k)) h.set(k, ctx._headers[k]!);
        }
      }
      if (ctx._setCookies) {
        for (let i = 0; i < ctx._setCookies.length; i++) {
          h.append('set-cookie', ctx._setCookies[i]!);
        }
      }
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }
  }

  private normalizeResponse(ctx: EdgeContext<Env>, out: any): Response {
    if (out instanceof Response) return this.applyCtxHeaders(out, ctx);
    if (ctx._status === 204 || ctx._status === 205 || ctx._status === 304) {
      return this.applyCtxHeaders(new Response(null, { status: ctx._status }), ctx);
    }
    if (typeof out === 'string') return ctx.text(out);
    if (out === null || out === undefined) {
      const code = ctx._status !== 200 ? ctx._status : 204;
      return this.applyCtxHeaders(new Response(null, { status: code }), ctx);
    }
    return ctx.json(out);
  }

  public fetch = async (req: Request, env?: Env, executionCtx?: any): Promise<Response> => {
    const url = req.url;
    const pathStart = url.indexOf('/', 8);
    const qStart = pathStart === -1 ? -1 : url.indexOf('?', pathStart);
    const rawPathname = pathStart === -1 ? '/' : (qStart === -1 ? url.slice(pathStart) : url.slice(pathStart, qStart));
    const pathname = rawPathname.length > 1 && rawPathname.endsWith('/') ? rawPathname.slice(0, -1) : rawPathname;
    const method = req.method;

    let entry: EdgeRouteEntry<Env> | undefined = this.staticRoutes.get(`${method}:${pathname}`);
    let params: Record<string, string> = EMPTY_PARAMS;

    if (!entry) {
      const tree = this.dynamicTrees.get(method);
      if (tree) {
        const matched = tree.search(pathname);
        if (matched) {
          entry = matched.entry;
          params = matched.params;
        }
      }
    }

    if (!entry && method === 'HEAD') {
      entry = this.staticRoutes.get(`GET:${pathname}`);
      if (!entry) {
        const getTree = this.dynamicTrees.get('GET');
        if (getTree) {
          const matched = getTree.search(pathname);
          if (matched) {
            entry = matched.entry;
            params = matched.params;
          }
        }
      }
    }

    const ctx = new EdgeContext<Env>(req, params, env ?? ({} as Env), executionCtx);

    try {
      for (let i = 0; i < this.requestHooks.length; i++) {
        await this.requestHooks[i]!(ctx);
      }

      let raw: any;
      if (entry && this.middlewares.length === 0 && entry.middlewares.length === 0) {
        raw = await entry.handler(ctx);
      } else {
        const chain: EdgeMiddleware<Env>[] = entry
          ? [
              ...this.middlewares,
              ...entry.middlewares,
              (c) => {
                const out = entry!.handler(c);
                return out && typeof out.then === 'function'
                  ? out.then((v: any) => this.normalizeResponse(c, v))
                  : this.normalizeResponse(c, out);
              }
            ]
          : [...this.middlewares, () => new Response(JSON.stringify({ status: 404, message: 'Not Found' }), {
              status: 404,
              headers: { 'content-type': 'application/json; charset=utf-8' }
            })];

        let idx = -1;
        const dispatch = async (i: number): Promise<any> => {
          if (i <= idx) throw new Error('next() called multiple times');
          idx = i;
          const fn = chain[i];
          if (!fn) return undefined;
          return fn(ctx, () => dispatch(i + 1));
        };

        raw = await dispatch(0);
      }
      let res = this.normalizeResponse(ctx, raw);
      if (method === 'HEAD') {
        try { res.body?.cancel?.().catch?.(() => {}); } catch {}
        res = new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
      }

      for (let i = 0; i < this.responseHooks.length; i++) {
        await this.responseHooks[i]!(ctx, res);
      }
      return res;
    } catch (err: any) {
      let errFinal: Response | undefined;
      if (this.errorHandler) {
        try {
          const errRes = await this.errorHandler(err, ctx);
          errFinal = this.applyCtxHeaders(errRes, ctx);
        } catch {}
      }
      if (!errFinal) {
        const status = err?.status >= 400 && err?.status < 600 ? err.status : 500;
        const fallback = new Response(
          JSON.stringify({ status, message: status < 500 ? (err?.message || 'Bad Request') : 'Internal Server Error' }),
          { status, headers: { 'content-type': 'application/json; charset=utf-8' } }
        );
        errFinal = this.applyCtxHeaders(fallback, ctx);
      }
      for (let i = 0; i < this.responseHooks.length; i++) {
        try {
          await this.responseHooks[i]!(ctx, errFinal);
        } catch {}
      }
      return errFinal;
    } finally {
      if (ctx._defers) {
        const dp = ctx._runDefers();
        if (dp && typeof (dp as any).then === 'function') await dp;
      }
    }
  };

  public request(path: string, init?: RequestInit, env?: Env): Promise<Response> {
    const url = path.startsWith('http://') || path.startsWith('https://')
      ? path
      : `http://localhost${path.startsWith('/') ? path : `/${path}`}`;
    return this.fetch(new Request(url, init), env);
  }
}

export function createSingleflight() {
  const inflight = new Map<string, Promise<any>>();
  const run = async <T>(key: string, fn: () => Promise<T>): Promise<{ data: T; shared: boolean }> => {
    const existing = inflight.get(key);
    if (existing) {
      const data = await existing;
      return { data, shared: true };
    }
    const p = Promise.resolve()
      .then(fn)
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, p);
    const data = await p;
    return { data, shared: false };
  };
  return Object.assign(run, {
    do<T>(key: string, fn: () => Promise<T>): Promise<T> {
      return run(key, fn).then((r) => r.data);
    },
    size(): number {
      return inflight.size;
    }
  });
}

export { tracing, serverTiming, type TracingOptions, type TracingSpan } from './utils/tracing';
export { html, raw, escapeHtml, type HtmlString } from './utils/html';
export { etag, type EtagOptions } from './utils/etag';

export {
  BareEdge as BareJS,
  bareClient,
  bareTreaty,
  bareTransformer,
  type BareTransformer,
  cors,
  securityHeaders,
  rateLimit,
  timeout,
  circuitBreaker,
  redisStore,
  healthcheck,
  logger,
  generateOpenAPISpec,
  renderDocsHTML
};
