/** Any mix and order of the built-in middlewares must give each user the answer that a plain app with only the guard would give. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import type { Rng } from '../../prng.ts';
import { fail, sleep, type Area, type Target } from '../core.ts';
import { exchange, parseResponses, rawRequest } from '../net.ts';

type Level = 'app' | 'group' | 'route';
const MIDDLEWARES = ['cache', 'compress', 'etag', 'cors', 'csrf', 'idempotency', 'rateLimit', 'timeout', 'securityHeaders', 'circuitBreaker', 'logger', 'tracing', 'staticFile'] as const;
type Name = (typeof MIDDLEWARES)[number];
const GUARDS = ['bearer', 'jwt', 'basic', 'apikey', 'cookie', 'authtoken', 'open'] as const;
type Guard = (typeof GUARDS)[number];
const ENDS = ['object', 'json', 'text', 'string', 'response', 'typed', 'bytes', 'stream', 'generator', 'html', 'null', 'empty', 'nobody', 'created', 'throw400', 'throw413', 'return422', 'throw500', 'tag', 'cookie', 'shared', 'redirect', 'nocache'] as const;
type End = (typeof ENDS)[number];
/** `wrap`: 0 for the middleware itself, else middleware of the app that calls it, see wrapped(). */
interface Layer { mw: Name; level: Level; opt: number; wrap?: number }
interface Req { user: number; route: number; method: string; id: number; q: string; body: string; enc: string; inm: 'no' | 'own' | 'other' | 'any'; origin: 'no' | 'same' | 'evil'; key: number; wave: number; range: boolean }
interface Case { net: boolean; plugins: Array<'metrics' | 'devtools'>; guard: Guard; guardLevel: Level; guardAt: number; layers: Layer[]; routes: Array<{ end: End; size: number; slow: boolean }>; reqs: Req[]; flood: number }

const SECRET = 'a-secret-that-is-long-enough-for-hs256';
const isSafe = (m: string): boolean => m === 'GET' || m === 'HEAD';
const clean = (s: string): string => encodeURIComponent((s as any).toWellFormed());
const nameOf = (user: number): string => `user-${user}`;
const wrapped = (mw: any, wrap: number): any => {
  if (wrap === 1) return (ctx: any, next: any) => mw(ctx, next);
  if (wrap === 2) return (ctx: any, next: any) => mw(ctx, () => next());
  if (wrap === 3) return async (ctx: any, next: any) => { await sleep(0); const out = await mw(ctx, async () => next()); return out; };
  return mw;
};

const guardOf = (type: Guard, M: any): any => {
  const deny = () => new Response('{"error":"login"}', { status: 401 });
  const check = (read: (h: Headers) => string | undefined) => (ctx: any, next: any) => (/^TOPSECRET-user-[1-9]$/.test(read(ctx.req.headers) ?? '') ? next() : deny());
  switch (type) {
    case 'jwt': return M.bareAuth(SECRET);
    case 'basic': return M.basicAuth({ user: 'shared', pass: 'TOPSECRET' });
    case 'bearer': return check((h) => h.get('authorization')?.replace(/^Bearer /, ''));
    case 'apikey': return check((h) => h.get('x-api-key') ?? undefined);
    case 'authtoken': return check((h) => h.get('x-auth-token') ?? undefined);
    case 'cookie': return check((h) => /(?:^|; )sid=([^;]*)/.exec(h.get('cookie') ?? '')?.[1]);
    default: return undefined;
  }
};
const jwts = new Map<number, string>();
/** User 0 is not logged in, user 9 sends a wrong token. */
const credentials = async (type: Guard, user: number, M: any): Promise<Array<[string, string]>> => {
  if (user === 0) return [];
  const token = `TOPSECRET-${user === 9 ? 'wrong' : nameOf(user)}`;
  switch (type) {
    case 'jwt': {
      if (!jwts.has(user)) jwts.set(user, await M.createToken({ sub: nameOf(user) }, user === 9 ? `${SECRET}!` : SECRET, { expiresIn: '1h' }));
      return [['Authorization', `Bearer ${jwts.get(user)}`]];
    }
    case 'basic': return [['Authorization', `Basic ${Buffer.from(user === 9 ? 'shared:TOPSECRET-wrong' : 'shared:TOPSECRET').toString('base64')}`]];
    case 'apikey': return [['X-API-Key', token]];
    case 'authtoken': return [['X-Auth-Token', token]];
    case 'cookie': return [['Cookie', `sid=${token}`]];
    default: return [['Authorization', `Bearer ${token}`]];
  }
};
const whoIs = (ctx: any): string => {
  const h = ctx.req.headers;
  const all = `${ctx.user?.sub ?? ''} ${h.get('authorization') ?? ''} ${h.get('x-api-key') ?? ''} ${h.get('x-auth-token') ?? ''} ${h.get('cookie') ?? ''}`;
  return /user-\d/.exec(all)?.[0] ?? (/TOPSECRET-wrong/.test(all) ? 'none' : /Basic/.test(all) ? 'shared' : 'anon');
};

const handlerOf = (route: Case['routes'][number], i: number, onRun: (ctx: any) => void): any => {
  const shared = new Response(null, { status: 204 });
  return async (ctx: any) => {
    onRun(ctx);
    if (route.slow) await sleep(25);
    const who = whoIs(ctx);
    const url = new URL(ctx.req.url);
    const sent = isSafe(ctx.req.method) ? '' : await ctx.req.text();
    const out = { who: `<${who}>`, route: i, id: ctx.params.id, q: url.search, sent, pad: 'ab '.repeat(Math.min(route.size, 400_000) / 3) };
    ctx.setHeader('x-who', who);
    const s = JSON.stringify(out);
    const fault = (status: number) => Object.assign(new Error(`problem ${who}`), { status });
    switch (route.end) {
      case 'json': return ctx.json(out);
      case 'text': return ctx.text(s);
      case 'string': return s;
      case 'response': return new Response(s);
      case 'typed': return new Response(s, { headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(s)) } });
      case 'bytes': return new Response(Buffer.from(s), { headers: { 'content-type': 'application/octet-stream' } });
      case 'stream': return new Response(new ReadableStream({ start(k) { k.enqueue(Buffer.from(s.slice(0, 9))); k.enqueue(Buffer.from(s.slice(9))); k.close(); } }), { headers: { 'content-type': 'text/plain' } });
      case 'generator': return (async function* () { yield s.slice(0, 9); yield s.slice(9); })();
      case 'html': return ctx.html ? ctx.html(`<p>${s}</p>`) : new Response(`<p>${s}</p>`, { headers: { 'content-type': 'text/html' } });
      case 'null': return null;
      case 'empty': return ctx.text('');
      case 'nobody': return new Response(null, { status: 204 });
      case 'created': return ctx.status(201).json(out);
      case 'throw400': throw fault(400);
      case 'throw413': throw fault(413);
      case 'return422': return new Response(s, { status: 422 });
      case 'throw500': throw fault(500);
      case 'tag': return new Response(s, { headers: { 'content-type': 'text/plain', etag: `"${zlib.crc32 ? zlib.crc32(s) : s.length}-${who}-${ctx.params.id}"` } });
      case 'cookie': ctx.setCookie('mark', who); return out;
      case 'shared': return shared;
      case 'redirect': return Response.redirect(`http://localhost/to/${who}`, 302);
      case 'nocache': return new Response(s, { headers: { 'cache-control': 'private, no-store' } });
      default: return out;
    }
  };
};

const middlewareOf = (l: Layer, x: { M: any; X: any; dir: string; logs: unknown[]; guard: Guard }): any => {
  const { M, X } = x;
  const o = l.opt % 3;
  switch (l.mw) {
    case 'cache': {
      const store = new Map<string, Response>();
      const plain = { match: async (q: Request) => store.get(q.url)?.clone(), put: async (q: Request, r: Response) => { const body = await r.arrayBuffer(); store.set(q.url, new Response(body, r)); } };
      return X.cache.cache({ cache: o === 1 ? X.store.toCacheStore(X.store.memoryStore()) : plain, wait: o !== 2, cacheControl: 'public, max-age=60', ...(o === 2 ? { vary: 'Accept-Encoding', cacheableStatuses: [200, 401, 404] } : {}) });
    }
    case 'compress': return M.compress(o === 0 ? {} : o === 1 ? { minSize: 0, encodings: ['gzip'] } : { minSize: 0, level: 1 });
    case 'etag': return M.etag({ weak: o !== 1, ...(o === 2 ? { maxSize: 1000 } : {}) });
    case 'cors': return M.cors(o === 0 ? {} : { origin: o === 1 ? ['https://ok.test'] : (s: string) => s === 'https://ok.test', credentials: true });
    case 'csrf': return M.csrf(o === 0 ? {} : { allowMissingOrigin: true });
    // `x-auth-token` is not part of the default scope, and the docs ask for a `keyScope` then
    case 'idempotency': return M.idempotency({ ...(x.guard === 'authtoken' ? { keyScope: (ctx: any) => ctx.req.headers.get('x-auth-token') ?? '' } : {}), ...(o === 1 ? { store: X.store.toIdempotencyStore(X.store.memoryStore()) } : {}) });
    case 'rateLimit': return M.rateLimit({ max: o === 1 ? 3 : 100_000 });
    case 'timeout': return M.timeout(o === 1 ? 8 : 9000);
    case 'securityHeaders': return M.securityHeaders(o === 1 ? { contentSecurityPolicy: 'strict-api' } : {});
    case 'circuitBreaker': return M.circuitBreaker({ failureThreshold: o === 0 ? 1 : 3 });
    case 'logger': return M.logger({ onLog: (e: unknown) => { x.logs.push(e); } });
    case 'tracing': return M.tracing({ onSpan: (e: unknown) => { x.logs.push(e); } });
    default: return M.staticFile(x.dir, { spa: o === 1, cacheMetadata: o === 2 });
  }
};

interface Got { status: number; headers: Array<[string, string]>; body: Buffer }
const one = (g: { headers: Array<[string, string]> }, name: string): string | undefined => g.headers.filter(([k]) => k.toLowerCase() === name).map(([, v]) => v).join(', ') || undefined;

/** The body as the client sees it after Content-Encoding. */
const decoded = (g: Got): Buffer => {
  const enc = one(g, 'content-encoding');
  if (!enc || g.body.length === 0) return g.body;
  if (enc === 'gzip') return zlib.gunzipSync(g.body);
  if (enc === 'br') return zlib.brotliDecompressSync(g.body);
  if (enc === 'zstd') return Buffer.from((globalThis as any).Bun?.zstdDecompressSync?.(g.body) ?? (zlib as any).zstdDecompressSync(g.body));
  throw new Error(`Content-Encoding is ${enc}`);
};
const bare = (tag: string): string => tag.trim().replace(/^W\//, '');
const sameType = (a?: string): string => (a ?? '').toLowerCase().replace(/;\s*charset=utf-8/, '');


/*
 * Kind `fetched`: a handler forwards a reply of fetch(). Decoding the answer by its Content-Encoding must give the body
 * of the upstream. Only Web APIs and node: modules that Bun, Node.js and Deno all have, so the case runs on each.
 *
 * Known limits, not generated: raw deflate (no zlib header) together with a second coding or with `decompress: false`
 * (documented), and short random plain text that decodes as brotli or has a zlib header (bodies are JSON or HTML).
 */
const CODES = ['gzip', 'x-gzip', 'deflate', 'br', 'zstd', 'rawdeflate'] as const;
const VIAS = ['direct', 'awaited', 'kept', 'resolved', 'async', 'zero', 'zeroAsync', 'zeroFetch', 'post'] as const;
const THROUGH = ['header', 'cookie', 'compress', 'etag', 'cache', 'idempotency', 'cors', 'securityHeaders'] as const;
interface Call { via: (typeof VIAS)[number]; through: Array<(typeof THROUGH)[number]>; param: boolean; head: boolean; raw: boolean; quit: 'no' | 'atOnce' | 'midway' }
interface Fetched {
  kind: 'fetched'; wire: boolean; codes: Array<(typeof CODES)[number]>; shape: 'json' | 'html' | 'sse'; total: number; first: number; piece: number; gapMs: number;
  declared: boolean; answer: 200 | 404 | 304 | 204; tag: 'none' | 'strong' | 'weak'; damage: 'no' | 'flip' | 'tail' | 'plain' | 'cut'; calls: Call[];
}

const hasZstd = typeof (zlib as any).zstdCompressSync === 'function';
const encode = (code: string, b: Buffer): Buffer => {
  switch (code) {
    case 'deflate': return zlib.deflateSync(b);
    case 'rawdeflate': return zlib.deflateRawSync(b);
    case 'br': return zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    case 'zstd': return (zlib as any).zstdCompressSync(b);
    default: return zlib.gzipSync(b);
  }
};
/** `partial` reads the start of a stream that has not ended. */
const decode = (header: string | undefined, b: Buffer, partial = false): Buffer => {
  if (b.length === 0) return b;
  const flush = partial ? { finishFlush: zlib.constants.Z_SYNC_FLUSH } : {};
  for (const code of (header ?? '').split(',').map((c) => c.trim().toLowerCase()).filter(Boolean).reverse()) {
    if (code === 'gzip' || code === 'x-gzip') b = zlib.gunzipSync(b, flush);
    else if (code === 'br') b = zlib.brotliDecompressSync(b, partial ? { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH } : {});
    else if (code === 'zstd') b = Buffer.from((globalThis as any).Bun?.zstdDecompressSync?.(b) ?? (zlib as any).zstdDecompressSync(b));
    else if (code === 'deflate') { try { b = zlib.inflateSync(b, flush); } catch { b = zlib.inflateRawSync(b, flush); } }
    else throw new Error(`Content-Encoding ${code}`);
  }
  return b;
};
const original = (shape: Fetched['shape'], total: number): Buffer => {
  if (total === 0) return Buffer.alloc(0);
  // Part noise, so that the compressed length also varies and large bodies stay large
  let x = total;
  let s = '';
  while (s.length < total) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; s += (x & 1) === 0 ? 'world ສະ 😀 ' : x.toString(36); }
  s = s.slice(0, total).toWellFormed();
  return Buffer.from(shape === 'html' ? `<p>${s}</p>` : `{"d":"${s}"}`);
};
const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.trunc(n) || 0));

/** `codes` as this runtime and this case can use them. */
const usable = (c: Fetched, raw: boolean): string[] => {
  const list = c.codes.slice(0, 2).map((x) => (x === 'zstd' && !hasZstd ? 'gzip' : x));
  // An empty body has no text to tell raw deflate by, and `decompress: false` leaves one byte of brotli
  const rawOk = list.length === 1 && !raw && c.shape !== 'sse' && c.total > 0;
  return list.map((x) => (x === 'rawdeflate' && !rawOk ? 'deflate' : x === 'br' && raw && c.total === 0 ? 'gzip' : x));
};

interface Reply { status: number; headers: Array<[string, string]>; body: Buffer; complete: boolean; why?: string }
const fromRaw = (data: Buffer, method: string, closed: boolean): Reply & { rest: number } => {
  const { list, rest } = parseResponses(data, [method], closed);
  const r = list[0];
  return r ? { status: r.status, headers: r.headers, body: r.body, complete: r.complete, rest: rest.length } : { status: 0, headers: [], body: Buffer.alloc(0), complete: false, rest: 0 };
};
const headersOf = (h: Headers): Array<[string, string]> => { const out: Array<[string, string]> = []; h.forEach((v, k) => out.push([k, v])); return out; };

/** Reads the answer while it arrives, until `done` says it has enough, the answer ends, or `ms`. */
const follow = async (app: any, port: number, method: string, path: string, headers: Array<[string, string]>, done: (r: Reply) => boolean, ms: number): Promise<boolean> => {
  if (port) {
    return new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      let data = Buffer.alloc(0);
      const end = (ok: boolean) => { clearTimeout(timer); socket.destroy(); resolve(ok); };
      const timer = setTimeout(() => end(false), ms);
      socket.on('data', (d) => {
        data = Buffer.concat([data, d as Buffer]);
        const at = data.indexOf('\r\n\r\n');
        if (at === -1) return;
        const r = fromRaw(data, method, false);
        // The chunks that are already complete, also when the answer goes on
        const parts: Buffer[] = [];
        if (/\r\ntransfer-encoding: *chunked/i.test(data.toString('latin1', 0, at))) {
          for (let p = at + 4; ;) {
            const nl = data.indexOf('\r\n', p);
            const size = nl === -1 ? NaN : parseInt(data.toString('latin1', p, nl), 16);
            if (!(size > 0)) break;
            parts.push(data.subarray(nl + 2, nl + 2 + size));
            p = nl + 4 + size;
          }
          r.body = Buffer.concat(parts);
        } else r.body = data.subarray(at + 4);
        if (done(r)) end(true);
      });
      socket.on('error', () => end(false));
      socket.on('close', () => end(false));
      socket.on('connect', () => socket.write(rawRequest(method, path, headers)));
    });
  }
  let reader: any;
  let timer: any;
  const read = (async () => {
    const res: Response = await app.fetch(new Request(`http://localhost${path}`, { method, headers }));
    const got: Reply = { status: res.status, headers: headersOf(res.headers), body: Buffer.alloc(0), complete: false };
    reader = res.body?.getReader();
    while (reader) {
      const x = await reader.read();
      if (x.done) break;
      got.body = Buffer.concat([got.body, x.value]);
      if (done(got)) return true;
    }
    return done(got);
  })().catch(() => false);
  const ok = await Promise.race([read, new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); })]);
  clearTimeout(timer);
  reader?.cancel().catch(() => {});
  return ok;
};

const fetched = async (c: Fetched, t: Target): Promise<string[]> => {
  const M = await t.lib();
  const isBun = typeof (globalThis as any).Bun !== 'undefined';
  const live = c.shape === 'sse';
  const answer = live ? 200 : ([200, 404, 304, 204].includes(c.answer) ? c.answer : 200);
  const nobody = answer === 304 || answer === 204;
  const tag = c.tag === 'strong' ? '"v1-abc"' : c.tag === 'weak' ? 'W/"v1-abc"' : '';
  const total = clamp(c.total, 0, 100_000);
  const first = clamp(c.first, 1, 200_000);
  const piece = clamp(c.piece, 1, 200_000);
  const gap = clamp(c.gapMs, 1, 20);
  const plain = nobody ? Buffer.alloc(0) : live ? Buffer.from(`data: one ${'x'.repeat(total % 1000)}\n\n`) : original(c.shape, total);
  const held = new Set<() => void>();
  const release = () => { for (const f of held) f(); held.clear(); };

  const bytesFor = (codes: string[], damage: string): Buffer => {
    let b = codes.reduce((x, code) => encode(code, x), plain);
    if (damage === 'plain') return plain;
    if (damage === 'tail') b = b.subarray(0, Math.max(1, b.length - 1 - (first % b.length)));
    if (damage === 'flip') { b = Buffer.from(b); b[first % b.length]! ^= 0x55; }
    return b;
  };
  const server = http.createServer(async (q, s) => {
    s.on('error', () => {});
    const u = new URL(q.url!, 'http://x');
    const codes = u.searchParams.get('c')!.split(',').filter(Boolean);
    const damage = u.searchParams.get('d')!;
    s.statusCode = answer;
    s.setHeader('content-type', live ? 'text/event-stream' : c.shape === 'html' ? 'text/html' : 'application/json');
    if (codes.length > 0) s.setHeader('content-encoding', codes.map((x) => (x === 'rawdeflate' ? 'deflate' : x)).join(', '));
    if (tag) s.setHeader('etag', tag);
    if (nobody) return s.end();
    let b = bytesFor(codes, damage);
    if (live) {
      // One event with a sync flush, then the stream stays open
      const code = codes[0];
      const z: any = !code ? undefined : code === 'br' ? zlib.createBrotliCompress() : code === 'deflate' ? zlib.createDeflate() : zlib.createGzip();
      if (z) {
        const parts: Buffer[] = [];
        z.on('data', (d: Buffer) => parts.push(d));
        await new Promise<void>((r) => { z.write(plain); z.flush(() => r()); });
        b = Buffer.concat(parts);
      }
    }
    if (c.declared && !live) s.setHeader('content-length', String(b.length));
    s.setHeader('connection', 'close');
    s.flushHeaders();
    s.socket?.setNoDelay(true);
    const sizes = [Math.min(first, b.length)];
    const step = Math.max(piece, Math.ceil((b.length - sizes[0]!) / 4));
    for (let at = sizes[0]!; at < b.length; at += step) sizes.push(Math.min(step, b.length - at));
    let at = 0;
    for (const [i, n] of sizes.entries()) {
      if (s.destroyed) return;
      if (damage === 'cut' && i === sizes.length - 1) {
        s.write(b.subarray(at, at + (n >> 1)));
        await sleep(gap);
        return s.destroy();
      }
      s.write(b.subarray(at, at + n));
      at += n;
      if (i < sizes.length - 1) await sleep(i === 0 ? gap : 1);
    }
    if (live) await new Promise<void>((r) => { held.add(r); s.on('close', () => r()); });
    s.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.cleanup(() => { release(); server.closeAllConnections?.(); server.close(); });
  const upstream = `http://127.0.0.1:${(server.address() as any).port}/`;

  const X = { cache: await t.lib('cache') };
  const seen: string[] = [];
  for (const call of c.calls.slice(0, 3)) {
    const raw = isBun && call.raw;
    const codes = usable(c, raw);
    const damage = nobody || live || (codes.length === 0 && c.damage !== 'cut') ? 'no' : c.damage;
    const url = `${upstream}?c=${codes.join(',')}&d=${damage}`;
    const options: any = { headers: { connection: 'close' }, ...(raw ? { decompress: false } : {}) };
    const get = () => fetch(url, options);
    let through = [...new Set(call.through)].slice(0, 2);
    // A store needs the end of the body, and etag() may hold a body back to hash it
    if (live) through = through.filter((x) => x !== 'cache' && x !== 'idempotency' && x !== 'etag');
    const zero = call.via.startsWith('zero');
    const early = ['kept', 'resolved', 'async', 'zero', 'zeroAsync'].includes(call.via);
    const method = call.via === 'post' || (through.includes('idempotency') && !zero) ? 'POST' : 'GET';
    const head = call.head && method === 'GET' && !live;
    let kept: Response | undefined;
    t.cleanup(() => kept?.body?.cancel().catch(() => {}));
    const before = (ctx: any) => { if (through.includes('header')) ctx.setHeader('x-mine', '1'); if (through.includes('cookie')) ctx.setCookie('a', 'b'); };
    const handler: any = call.via === 'zero' ? () => kept : call.via === 'zeroAsync' ? async () => kept : call.via === 'zeroFetch' ? () => get()
      : call.via === 'awaited' ? async (ctx: any) => { before(ctx); return await get(); }
      : call.via === 'kept' ? (ctx: any) => { before(ctx); return kept; }
      : call.via === 'resolved' ? (ctx: any) => { before(ctx); return Promise.resolve(kept); }
      : call.via === 'async' ? async (ctx: any) => { before(ctx); return kept; }
      : (ctx: any) => { before(ctx); return get(); };
    const store = new Map<string, Response>();
    const middleware = through.flatMap((x) => {
      if (x === 'compress') return [M.compress({ minSize: 0 })];
      if (x === 'etag') return [M.etag()];
      if (x === 'cache') return [X.cache.cache({ cache: { match: async (q: Request) => store.get(q.url)?.clone(), put: async (q: Request, r: Response) => { const body = await r.arrayBuffer(); store.set(q.url, new Response(body, r)); } }, wait: true, cacheControl: 'public, max-age=60' })];
      if (x === 'idempotency') return [M.idempotency()];
      if (x === 'cors') return [M.cors()];
      if (x === 'securityHeaders') return [M.securityHeaders()];
      return [];
    });
    const app = new M.BareJS();
    const route = call.param ? '/p/:id' : '/p';
    app[method === 'POST' ? 'post' : 'get'](route, ...middleware, handler);
    const port = c.wire ? await t.serve(app) : 0;
    const path = call.param ? '/p/1' : '/p';
    const headers: Array<[string, string]> = [['Accept-Encoding', through.includes('compress') ? 'gzip, br' : 'identity']];
    if (method === 'POST' && through.includes('idempotency')) headers.push(['Idempotency-Key', 'key-1']);
    // A kept response is good for one reply: take a new one before each request
    // Without waiting: `cancel()` of a body that was cloned does not end while the copy is still read
    const prepare = async () => { if (early) { kept?.body?.cancel().catch(() => {}); kept = await get(); } };
    const ways = [call.via, ...through].join('+');
    const info = { via: call.via, through, method: head ? 'HEAD' : method, wire: c.wire, codes, raw, answer, total, first, piece, declared: c.declared, tag: c.tag, damage, live };
    seen.push(`${c.wire ? 'w' : 'm'}:${ways}:${codes.join(',')}:${answer}:${damage}${raw ? ':raw' : ''}`);

    if (live) {
      const hasEvent = (header: string | undefined, b: Buffer) => { try { return decode(header, b, true).includes('data: one'); } catch { return false; } };
      // What the runtime itself holds back is not a finding
      const own = await get();
      // Bun and Deno give a body with several codings as it came
      const isCoded = raw || ((t.engine === 'bun' || t.engine === 'deno') && codes.length > 1);
      const reader = own.body!.getReader();
      let start = Buffer.alloc(0);
      let timer: any;
      const passes = await Promise.race([
        (async () => { while (!hasEvent(isCoded ? own.headers.get('content-encoding') ?? undefined : undefined, start)) { const x = await reader.read(); if (x.done) return false; start = Buffer.concat([start, x.value]); } return true; })().catch(() => false),
        new Promise<boolean>((r) => { timer = setTimeout(() => r(false), 1500); })
      ]);
      clearTimeout(timer);
      reader.cancel().catch(() => {});
      release();
      if (!passes) { seen.push('runtime-holds-stream'); continue; }
      await prepare();
      let last: Reply | undefined;
      const ok = await follow(app, port, method, path, headers, (r) => { last = r; return hasEvent(one(r, 'content-encoding'), r.body); }, 2500);
      release();
      if (!ok) {
        const header = last && one(last, 'content-encoding');
        fail(header === undefined && codes.length > 0 && raw ? 'fetched: compressed bytes are sent without Content-Encoding (live stream)' : 'fetched: a live stream does not arrive before the next chunk', { ...info, status: last?.status, contentEncoding: header, got: last?.body.subarray(0, 40).toString('hex') });
      }
      continue;
    }

    // What fetch() itself makes of a broken upstream
    let direct: Buffer | undefined;
    if (damage !== 'no') { try { direct = Buffer.from(await (await get()).arrayBuffer()); } catch {} }

    const send = async (verb: string): Promise<Reply> => {
      if (port) {
        const x = await exchange(port, [rawRequest(verb, path, headers)], [verb], { ms: 2500 });
        const r = fromRaw(x.data, verb, x.closed);
        return { ...r, complete: r.complete && r.rest === 0, why: r.complete ? `bytes after the reply: ${r.rest}` : `reply is not complete, ${r.body.length} bytes` };
      }
      let status = 0;
      try {
        const res: Response = await app.fetch(new Request(`http://localhost${path}`, { method: verb, headers }));
        status = res.status;
        const got: Reply = { status, headers: headersOf(res.headers), body: Buffer.from(await res.arrayBuffer()), complete: true };
        const length = one(got, 'content-length');
        if (length !== undefined && verb !== 'HEAD' && status !== 304 && Number(length) !== got.body.length) return { ...got, complete: false, why: `Content-Length ${length}, body ${got.body.length}` };
        return got;
      } catch (e: any) {
        return { status, headers: [], body: Buffer.alloc(0), complete: false, why: String(e?.message ?? e) };
      }
    };

    const check = (got: Reply, verb: string) => {
      const header = one(got, 'content-encoding');
      const more = { ...info, status: got.status, contentEncoding: header, contentLength: one(got, 'content-length'), bytes: got.body.length, start: got.body.subarray(0, 24).toString('hex') };
      if (damage !== 'no') {
        if (!got.complete || got.status >= 500 || got.status === 0 || verb === 'HEAD') return;
        let body: Buffer;
        try { body = decode(header, got.body); } catch { return; }
        if (!body.equals(plain) && !(direct && (body.equals(direct) || got.body.equals(direct)))) fail('fetched: a broken upstream reply arrives as a complete but wrong body', { ...more, expected: plain.length, fetchGave: direct?.length ?? 'an error' });
        return;
      }
      if (!got.complete) fail('fetched: broken HTTP answer (length of the body)', { ...more, why: got.why });
      const keptReply = early ? 'kept response' : 'fetch() in the handler';
      if (got.status !== answer) fail(`fetched: another status than the upstream (${keptReply})`, { ...more, body: got.body.subarray(0, 200).toString() });
      if (nobody) { if (got.body.length > 0) fail('fetched: 204 or 304 with a body', more); return; }
      const length = one(got, 'content-length');
      if (verb === 'HEAD') {
        if (got.body.length > 0) fail('fetched: HEAD answer has a body', more);
        // The length must be that of the reply to GET: decoded, or still encoded together with its header
        const want = header === undefined ? plain.length : header === codes.map((x) => (x === 'rawdeflate' ? 'deflate' : x)).join(', ') ? bytesFor(codes, 'no').length : undefined;
        if (length !== undefined && want !== undefined && Number(length) !== want && !through.includes('compress')) fail('fetched: HEAD answer has a wrong Content-Length', { ...more, want });
        return;
      }
      let body: Buffer | undefined;
      try { body = decode(header, got.body); } catch {}
      if (!body || !body.equals(plain)) {
        if (header !== undefined && got.body.equals(plain)) fail(`fetched: Content-Encoding stays on a decoded body (${keptReply})`, more);
        if (header === undefined && codes.length > 0) fail(`fetched: compressed bytes are sent without Content-Encoding (${first < 4 ? 'short first chunk' : 'long first chunk'})`, more);
        fail(`fetched: the client gets another body (${keptReply})`, { ...more, expected: plain.length, decodes: body?.length ?? 'error' });
      }
      const removed = codes.length > 0 && header === undefined;
      if (removed && c.tag === 'strong' && one(got, 'etag') === tag) fail('fetched: strong ETag stays strong after the Content-Encoding was removed', { ...more, etag: tag });
    };

    if (call.quit !== 'no' && port) {
      await prepare();
      await new Promise<void>((resolve) => {
        const socket = net.connect({ port, host: '127.0.0.1' });
        const end = () => { clearTimeout(timer); socket.destroy(); resolve(); };
        const timer = setTimeout(end, 500);
        socket.on('error', end);
        socket.on('data', end);
        socket.on('connect', () => socket.write(rawRequest(method, path, headers), () => { if (call.quit === 'atOnce') setTimeout(end, 1); }));
      });
      // Another key, or the retry is refused while the first request still runs
      const key = headers.find(([k]) => k === 'Idempotency-Key');
      if (key) key[1] = 'key-2';
    }
    const verb = head ? 'HEAD' : method;
    const times = through.includes('cache') || through.includes('idempotency') ? 2 : 1;
    for (let i = 0; i < times; i++) {
      await prepare();
      const got = await send(verb);
      check(got, verb);
      seen.push(`${got.status}${got.complete ? '' : ':cut'}:${one(got, 'content-encoding') ?? '-'}`);
    }
  }
  return seen;
};

const genFetched = (r: Rng): Fetched => {
  const codes = Array.from({ length: r.pick([0, 1, 1, 1, 1, 2]) }, () => r.pick(CODES));
  const shape = r.bool(0.08) ? 'sse' as const : r.pick(['json', 'json', 'html'] as const);
  return {
    kind: 'fetched', wire: r.bool(0.5), codes: shape === 'sse' ? codes.slice(0, 1) : codes, shape,
    total: r.bool(0.1) ? 0 : r.bool(0.1) ? r.int(20_000, 100_000) : r.int(1, r.pick([8, 80, 800, 6000])),
    first: r.pick([1, 1, 2, 3, 4, 5, r.int(6, 80), 200_000]), piece: r.pick([1, 7, 1000, 200_000]), gapMs: r.int(2, 8),
    declared: r.bool(), answer: r.pick([200, 200, 200, 200, 200, 404, 304, 204] as const), tag: r.pick(['none', 'strong', 'strong', 'weak'] as const),
    damage: r.bool(0.12) ? r.pick(['flip', 'tail', 'plain', 'cut'] as const) : 'no',
    calls: Array.from({ length: r.int(1, 2) }, (): Call => ({
      via: r.pick(VIAS), through: r.bool(0.55) ? [] : Array.from({ length: r.int(1, 2) }, () => r.pick(THROUGH)), param: r.bool(0.3), head: r.bool(0.1), raw: r.bool(0.35), quit: r.bool(0.08) ? r.pick(['atOnce', 'midway'] as const) : 'no'
    }))
  };
};

const call = (via: Call['via'], more: Partial<Call> = {}): Call => ({ via, through: [], param: false, head: false, raw: false, quit: 'no', ...more });
const fetchedSeed = (more: Partial<Fetched>): Fetched => ({ kind: 'fetched', wire: true, codes: ['gzip'], shape: 'json', total: 400, first: 200_000, piece: 200_000, gapMs: 4, declared: true, answer: 200, tag: 'strong', damage: 'no', calls: [call('direct')], ...more });
const FETCHED_SEEDS: Fetched[] = [
  ...CODES.map((code) => fetchedSeed({ codes: [code], calls: [call('awaited'), call('kept')] })),
  fetchedSeed({ codes: ['gzip', 'br'], first: 1, calls: [call('direct', { raw: true }), call('zero')] }),
  fetchedSeed({ codes: ['zstd'], first: 1, wire: false, calls: [call('awaited', { raw: true })] }),
  fetchedSeed({ total: 0, calls: [call('resolved'), call('zeroAsync')] }),
  fetchedSeed({ total: 90_000, declared: false, calls: [call('post', { through: ['idempotency'] }), call('direct', { through: ['cache', 'compress'] })] }),
  fetchedSeed({ calls: [call('kept', { through: ['etag', 'header'] }), call('zeroFetch', { head: true })] }),
  fetchedSeed({ calls: [call('async', { through: ['cookie', 'cors'], param: true }), call('direct', { through: ['securityHeaders'], quit: 'midway' })] }),
  ...([404, 304, 204] as const).map((answer) => fetchedSeed({ answer, calls: [call('awaited'), call('kept')] })),
  ...(['flip', 'tail', 'plain', 'cut'] as const).map((damage) => fetchedSeed({ damage, total: 5000, piece: 1000, calls: [call('awaited'), call('direct', { raw: true })] })),
  ...(['gzip', 'br'] as const).map((code) => fetchedSeed({ shape: 'sse', codes: [code], first: 1, calls: [call('direct'), call('awaited', { raw: true })] }))
];

const area: Area<any> = {
  id: 15, name: 'middleware-mix', title: 'Every mix and order of the built-in middlewares', engines: ['bun', 'http', 'uws'],
  free: ['q', 'body', 'id', 'user', 'key', 'wave', 'size', 'flood', 'guardAt', 'opt', 'total', 'first', 'piece', 'gapMs'],
  seeds: [
    ...FETCHED_SEEDS,
    ...MIDDLEWARES.flatMap((mw) => (['app', 'route'] as const).map((level, n): Case => ({
      net: n === 1, plugins: [], guard: 'bearer', guardLevel: 'route', guardAt: n, layers: [{ mw, level, opt: 0 }], flood: 0,
      routes: [{ end: 'object', size: 2100, slow: false }, { end: 'text', size: 0, slow: false }, { end: 'throw400', size: 0, slow: false }],
      reqs: [1, 1, 2, 0, 9, 1].flatMap((user, i) => [0, 1, 2].map((route) => ({ user, route, method: i === 5 ? 'HEAD' : 'GET', id: 1, q: '', body: '', enc: 'gzip', inm: i === 1 ? 'own' as const : i === 2 ? 'other' as const : 'no' as const, origin: 'same' as const, key: 0, wave: i, range: false })))
    }))),
    {
      net: false, plugins: ['metrics', 'devtools'], guard: 'apikey', guardLevel: 'app', guardAt: 0, layers: [{ mw: 'cache', level: 'route', opt: 0 }, { mw: 'compress', level: 'app', opt: 1 }, { mw: 'etag', level: 'app', opt: 0 }], flood: 250,
      routes: [{ end: 'object', size: 0, slow: false }], reqs: [1, 2, 0].map((user, wave) => ({ user, route: 0, method: 'GET', id: 1, q: '', body: '', enc: 'gzip', inm: 'no' as const, origin: 'no' as const, key: 0, wave, range: false }))
    },
    {
      net: true, plugins: [], guard: 'apikey', guardLevel: 'app', guardAt: 0, layers: [{ mw: 'circuitBreaker', level: 'app', opt: 1 }, { mw: 'idempotency', level: 'route', opt: 0 }], flood: 0, routes: [{ end: 'object', size: 0, slow: false }, { end: 'throw413', size: 0, slow: false }],
      reqs: [1, 1, 1, 0].flatMap((route, w) => [1, 2].map((user, n) => ({ user, route, method: 'POST', id: 1, q: '', body: 'x', enc: '', inm: 'no' as const, origin: 'same' as const, key: route === 0 ? 1 : 0, wave: w * 2 + n, range: false })))
    },
    {
      net: false, plugins: [], guard: 'open', guardLevel: 'app', guardAt: 0, layers: [{ mw: 'idempotency', level: 'app', opt: 0 }, { mw: 'idempotency', level: 'route', opt: 0 }], flood: 0, routes: [{ end: 'throw400', size: 0, slow: false }],
      reqs: [0, 1].map((wave) => ({ user: 1, route: 0, method: 'POST', id: 1, q: '', body: 'x', enc: '', inm: 'no' as const, origin: 'same' as const, key: 1, wave, range: false }))
    },
    // One key several times, with idempotency() called by middleware of the app
    ...[1, 2, 3].flatMap((wrap) => (['app', 'group', 'route'] as const).map((level) => ({
      net: wrap === 1, plugins: [], guard: 'open' as const, guardLevel: 'app' as const, guardAt: 0, layers: [{ mw: 'idempotency' as const, level, opt: 0, wrap }], flood: 0, routes: [{ end: 'object' as const, size: 0, slow: false }],
      reqs: [0, 1, 1].map((wave) => ({ user: 1, route: 0, method: 'POST', id: 1, q: '', body: 'x', enc: '', inm: 'no' as const, origin: 'same' as const, key: 1, wave, range: false }))
    })))
  ],
  gen(r: Rng) {
    if (r.bool(0.35)) return genFetched(r);
    const routes = Array.from({ length: r.int(1, 3) }, () => ({ end: r.pick(ENDS), size: r.pick([0, 0, 90, 1500, 5000, r.bool(0.1) ? 300_000 : 0]), slow: r.bool(0.03) }));
    const waves = r.int(1, 8);
    return {
      net: r.bool(0.45), plugins: (['metrics', 'devtools'] as const).filter(() => r.bool(0.2)), guard: r.pick(GUARDS), guardLevel: r.pick(['app', 'group', 'route'] as const), guardAt: r.int(0, 5),
      layers: Array.from({ length: r.int(1, 6) }, () => ({ mw: r.pick(MIDDLEWARES), level: r.pick(['app', 'group', 'route'] as const), opt: r.int(0, 2), wrap: r.bool(0.4) ? r.int(1, 3) : 0 })), routes, flood: r.bool(0.08) ? 230 : 0,
      reqs: Array.from({ length: r.int(2, 16) }, () => ({
        user: r.pick([0, 1, 1, 2, 2, 3, 9]), route: r.int(0, routes.length - 1), method: r.pick(['GET', 'GET', 'GET', 'POST', 'POST', 'HEAD']), id: r.int(1, 2), q: r.pick(['', '', '', 'a=1', 'a=2']), body: r.pick(['', 'x', 'y']),
        enc: r.pick(['', 'gzip', 'gzip', 'br', 'zstd', 'gzip;q=0, br', '*', 'identity']), inm: r.pick(['no', 'no', 'own', 'other', 'any'] as const), origin: r.pick(['no', 'same', 'same', 'evil'] as const), key: r.bool(0.4) ? r.int(1, 2) : 0, wave: r.int(0, waves), range: r.bool(0.05)
      }))
    };
  },
  async run(c: Case, t) {
    if ((c as any).kind === 'fetched') return fetched(c as any, t);
    const M = await t.lib();
    const X = { cache: await t.lib('cache'), store: await t.lib('store') };
    const logs: unknown[] = [];
    const has = (mw: Name, opt?: number) => c.layers.some((l) => l.mw === mw && (opt === undefined || l.opt % 3 === opt));
    let dir = '';
    if (has('staticFile')) {
      dir = mkdtempSync(join(tmpdir(), 'fuzz-mix-'));
      t.cleanup(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(join(dir, 'index.html'), 'STATIC');
    }
    const runs = new Map<string, number>();
    const onRun = (ctx: any) => { const k = `${whoIs(ctx)} ${ctx.req.method} ${ctx.req.url} ${ctx.req.headers.get('idempotency-key')}`; runs.set(k, (runs.get(k) ?? 0) + 1); };

    const build = (layers: Layer[], plugins: string[], count: (ctx: any) => void): any => {
      const app = new M.BareJS();
      for (const p of plugins) app.use(p === 'metrics' ? X2.metrics.metrics() : X2.devtools.devtools({ enabled: true, maxEntries: 20, redactHeaders: ['x-mine'] }));
      const at = (level: Level): any[] => {
        const list = layers.filter((l) => l.level === level).map((l) => wrapped(middlewareOf(l, { M, X, dir, logs, guard: c.guard }), (l.wrap ?? 0) % 4));
        const g = c.guardLevel === level ? guardOf(c.guard, M) : undefined;
        if (g) list.splice(Math.min(c.guardAt, list.length), 0, g);
        return list;
      };
      for (const m of at('app')) app.use(m);
      app.group('/g', ...at('group'), (g: any) => {
        c.routes.forEach((route, i) => { for (const m of ['get', 'post']) g[m](`/r${i}/:id`, ...at('route'), handlerOf(route, i, count)); });
      });
      return app;
    };
    const X2 = { metrics: await t.lib('metrics'), devtools: await t.lib('devtools') };
    const reference = build([], [], () => {});
    const app = build(c.layers, c.plugins, onRun);
    const port = c.net ? await t.serve(app) : 0;
    const refPort = c.net ? await t.serve(reference) : 0;

    const send = async (to: any, on: number, method: string, path: string, headers: Array<[string, string]>, body?: string): Promise<Got> => {
      if (on) {
        const x = await exchange(on, [rawRequest(method, path, headers, body)], [method], { ms: 4000 });
        const r = x.list[0];
        if (!r?.complete || x.rest.length > 0) return fail('mix: broken HTTP answer (length of the body)', { method, path, status: r?.status, headers: r?.headers, got: r?.body.length, rest: x.rest.toString().slice(0, 100), layers: c.layers.map((l) => l.mw) });
        return { status: r!.status, headers: r!.headers, body: r!.body };
      }
      const res: Response = await to.fetch(new Request(`http://localhost${path}`, { method, headers, body }));
      const bytes = Buffer.from(await res.arrayBuffer());
      const length = res.headers.get('content-length');
      if (length !== null && method !== 'HEAD' && res.status !== 304 && Number(length) !== bytes.length) fail('mix: broken HTTP answer (length of the body)', { method, path, status: res.status, length, got: bytes.length, layers: c.layers.map((l) => l.mw) });
      const list: Array<[string, string]> = [];
      res.headers.forEach((v, k) => { if (k !== 'set-cookie') list.push([k, v]); });
      for (const v of res.headers.getSetCookie()) list.push(['set-cookie', v]);
      return { status: res.status, headers: list, body: bytes };
    };

    const seen: string[] = [];
    const tagBody = new Map<string, string>();
    const lastTag = new Map<string, string>();
    const keyUse = new Map<string, { what: string; failed: boolean; waves: Set<number> }>();
    // Errors that may open the circuit: a 5xx of a handler, or a timeout
    let faults = false;
    let sent = 0;
    // Unknown paths come first: they must not use up what the real routes need
    for (let i = 0; i < Math.min(c.flood, 260); i++) { sent++; await send(app, 0, 'GET', `/zz${i}?token=TOPSECRET-in-url`, []); }
    const layers = c.layers.map((l) => `${l.mw}/${l.level}/${l.opt % 3}${(l.wrap ?? 0) % 4 ? '/wrapped' : ''}`);
    const waves = [...new Set(c.reqs.map((q) => q.wave))].sort((a, b) => a - b);
    for (const w of waves) {
      await Promise.all(c.reqs.filter((q) => q.wave === w).map(async (q) => {
        const route = c.routes[Math.trunc(q.route)];
        if (!route) return;
        const user = q.user === 9 ? 9 : Math.min(8, Math.max(0, Math.trunc(q.user)));
        const method = ['GET', 'POST', 'HEAD'].includes(q.method) ? q.method : 'GET';
        const path = `/g/r${q.route}/${Math.trunc(q.id)}?token=TOPSECRET-in-url${q.q ? `&${clean(q.q)}` : ''}`;
        const login = await credentials(c.guard, user, M);
        const body = method === 'POST' ? (q.body as any).toWellFormed() : undefined;
        const headers = [...login];
        if (q.enc) headers.push(['Accept-Encoding', q.enc]);
        if (q.origin !== 'no') headers.push(['Origin', q.origin === 'same' ? 'http://localhost' : 'https://evil.test']);
        const key = method === 'POST' && q.key > 0 ? `key-${q.key}` : '';
        if (key) headers.push(['Idempotency-Key', key]);
        if (q.range) headers.push(['Range', 'bytes=0-3']);
        const tagKey = `${method === 'HEAD' ? 'GET' : method} ${path}`;
        const inm = q.inm === 'any' ? '*' : q.inm === 'own' ? lastTag.get(`${user} ${tagKey}`) : q.inm === 'other' ? [...lastTag].find(([k]) => k.endsWith(` ${tagKey}`) && !k.startsWith(`${user} `))?.[1] : undefined;
        if (inm) headers.push(['If-None-Match', inm]);

        const want = await send(reference, refPort, method, path, login, body);
        if (route.end === 'throw500' && want.status >= 500) faults = true;
        const mine = c.guard === 'basic' && user > 0 && user < 9 ? 'shared' : user === 0 ? 'anon' : user === 9 ? 'none' : nameOf(user);
        const keyId = `${mine} ${path.split('?')[0]} ${key}`;
        const what = `${path} ${body}`;
        const before = key ? keyUse.get(keyId) : undefined;
        if (key) { const u = before ?? { what, failed: false, waves: new Set<number>() }; u.waves.add(w); if (u.what !== what) u.what = 'mixed'; keyUse.set(keyId, u); }
        sent++;
        const got = await send(app, port, method, path, headers, body);
        const loggedIn = c.guard === 'open' || (user > 0 && user < 9);
        const info = { user, method, path, status: got.status, want: want.status, end: route.end, guard: `${c.guard}/${c.guardLevel}/${c.guardAt}`, layers, headers: got.headers.map((h) => h.join(': ')).join(' | ').slice(0, 500) };
        let plain: string;
        try { plain = decoded(got).toString(); } catch (e: any) { return fail('mix: body does not match its Content-Encoding', { ...info, error: String(e?.message) }); }
        seen.push(`${got.status}/${want.status}:${route.end}:${[...new Set(c.layers.map((l) => l.mw))].sort().join('+').slice(0, 60)}`);

        // Nobody gets the data of somebody else
        const strangers = (s: string) => (s.match(/user-\d|shared(?=>)/g) ?? []).find((x) => x !== mine);
        const other = strangers(plain) ?? strangers(got.headers.map(([k, v]) => (/^(?:etag)$/i.test(k) && got.status === 304 ? '' : v)).join('\n'));
        if (other) fail(`mix: ${route.end === 'shared' ? 'shared empty' : one(got, 'x-idempotent-replayed') ? 'replayed' : has('cache') ? 'cached' : 'fresh'} answer holds data of another user (${loggedIn ? 'logged in' : 'not logged in'})`, { ...info, other, body: plain.slice(0, 200) });
        if (!loggedIn && c.guard !== 'open' && (/"route":|STATIC-NO/.test(plain) || (got.status < 400 && got.status !== 304 && plain !== 'STATIC'))) fail('mix: answer without a valid token', { ...info, body: plain.slice(0, 200) });
        if (method === 'HEAD' && got.body.length > 0) fail('mix: HEAD answer has a body', info);

        // ETag and 304
        const tag = one(got, 'etag');
        if (got.status === 304) {
          if (!inm) fail('mix: 304 without If-None-Match', info);
          if (inm !== '*' && tagBody.has(bare(inm!)) && want.status === 200 && method !== 'HEAD' && tagBody.get(bare(inm!)) !== want.body.toString()) fail('mix: 304 for content that the client does not have', info);
          if (!loggedIn) fail('mix: 304 without a valid token', info);
          if (want.status >= 400) fail('mix: 304 for an error', info);
          return;
        }
        if (tag && got.status === 200 && method !== 'HEAD') {
          if (tagBody.has(bare(tag)) && tagBody.get(bare(tag)) !== plain) fail('mix: one ETag for two different bodies', info);
          tagBody.set(bare(tag), plain);
          lastTag.set(`${user} ${tagKey}`, tag);
        }
        if (one(got, 'content-encoding') && !/accept-encoding|\*/i.test(one(got, 'vary') ?? '')) fail('mix: compressed answer without Vary: Accept-Encoding', info);

        // Refusals that the developer asked for
        const s = got.status;
        if (s === 408 && has('timeout', 1)) { faults = true; if (before) before.failed = true; const u = keyUse.get(keyId); if (u) u.failed = true; return; }
        if (s === 429 && has('rateLimit', 1)) return;
        if (s === 403 && has('csrf') && method === 'POST' && (q.origin === 'evil' || q.origin === 'no')) return;
        if (s === 503 && has('circuitBreaker')) { if (!faults) fail('mix: client errors open the circuit', { ...info, before: seen.slice(-8) }); return; }
        if (key && has('idempotency')) {
          const u = keyUse.get(keyId)!;
          if (s === 409 && /SCOPE_MISMATCH/.test(plain) && c.guard === 'cookie') return;
          if (s === 422 && u.what === 'mixed' && /REUSED/.test(plain)) return;
          if (s === 422 && /REUSED/.test(plain)) fail('mix: idempotency key of one user is in use for another', info);
          if (s === 409 && /IN_FLIGHT/.test(plain)) {
            const together = c.reqs.filter((x) => x.wave === w && x.key > 0 && x.method === 'POST').length > 1;
            if (together || u.failed) return;
            fail('mix: idempotency key stays locked after the first request ended', { ...info, times: c.layers.filter((l) => l.mw === 'idempotency').length });
          }
        }
        // The rest must be what the plain app says
        if (s !== want.status) fail(`mix: another status than the plain app (${s >= 500 ? 'server error' : want.status === 401 ? 'login' : 'other'})`, { ...info, body: plain.slice(0, 200) });
        if (method !== 'HEAD' && plain !== want.body.toString()) {
          if (s >= 400 && plain.length > 0) { seen.push('other-error-text'); return; }
          fail('mix: another body than the plain app', { ...info, body: plain.slice(0, 200), wantBody: want.body.toString().slice(0, 200) });
        }
        const replayed = one(got, 'x-idempotent-replayed') !== undefined;
        if (s < 400 && !replayed) {
          // Bun adds text/plain to a string body only when it is sent, so a missing type in the plain app is the same
          const untyped = !one(want, 'content-type') && sameType(one(got, 'content-type')) === 'text/plain';
          if (method !== 'HEAD' && !untyped && sameType(one(got, 'content-type')) !== sameType(one(want, 'content-type'))) fail('mix: another Content-Type than the plain app', { ...info, wantType: one(want, 'content-type') });
          for (const h of ['x-who', 'location', 'set-cookie']) if (one(got, h) !== one(want, h)) fail(`mix: header of the handler is lost or doubled (${h})`, { ...info, got: one(got, h), wantHeader: one(want, h) });
        }
        if (method === 'HEAD' && s === 200 && one(got, 'content-length') === '0' && Number(one(want, 'content-length') ?? 0) > 0) fail('mix: HEAD answer says Content-Length: 0 for a page with a body', { ...info, plainApp: one(want, 'content-length') });
        if (key && has('idempotency') && s < 300 && !['stream', 'generator'].includes(route.end) && !has('timeout', 1)) {
          const n = [...runs].filter(([k]) => k.startsWith(`${mine} `) && k.includes(path.split('?')[0]! + '?') && k.endsWith(` ${key}`)).reduce((sum, [, v]) => sum + v, 0);
          if (n > 1) fail('mix: handler runs twice for one idempotency key', { ...info, n });
        }
      }));
      await sleep(0);
    }

    if (/TOPSECRET|eyJ/.test(JSON.stringify(logs))) fail('mix: logger or tracing gets a credential', JSON.stringify(logs).slice(0, 500));
    const admin = await credentials(c.guard, 1, M);
    if (c.plugins.includes('metrics')) {
      const g = await send(app, 0, 'GET', '/metrics', admin);
      const page = decoded(g).toString();
      if (g.status === 200 && page.includes('http_requests_total')) {
        if (/TOPSECRET|eyJ/.test(page)) fail('metrics: page holds a credential', page.slice(0, 500));
        const lines = page.split('\n').filter((l) => /_http_requests_total\{/.test(l));
        const paths = new Set(lines.map((l) => /path="([^"]*)"/.exec(l)?.[1]));
        if (paths.size > 215) fail('metrics: labels grow without a limit', { paths: paths.size });
        const total = lines.reduce((n, l) => n + Number(l.slice(l.lastIndexOf(' '))), 0);
        if (total !== sent) fail('metrics: number of requests is wrong', { total, sent, lines: lines.slice(0, 8) });
        const flight = /http_requests_in_flight (\d+)/.exec(page)?.[1];
        if (flight !== '0') fail('metrics: requests stay in flight', { flight, sent });
        if (c.flood > 0) {
          await send(app, 0, 'GET', '/g/r0/123', admin);
          const again = decoded(await send(app, 0, 'GET', '/metrics', admin)).toString();
          if (c.routes.length > 0 && again.includes('http_requests_total') && !again.includes('path="/g/r0/:id"')) fail('metrics: a flood of unknown paths takes the label of real routes', { lines: again.split('\n').filter((l) => /requests_total/.test(l)).slice(-4) });
        }
      }
    }
    if (c.plugins.includes('devtools')) {
      const g = await send(app, 0, 'GET', '/__bare/api/state', admin);
      const page = decoded(g).toString();
      if (g.status === 200 && page.startsWith('{')) {
        if (/TOPSECRET|eyJ|c2hhcmVkOlRPUFNFQ1JFV/.test(page)) fail(`devtools: shows a credential (${c.guard === 'authtoken' ? 'X-Auth-Token' : 'Authorization, Cookie or X-API-Key'})`, page.slice(0, 700));
        const j = JSON.parse(page);
        if (j.requests.length > 20 || j.metrics.length > 20) fail('devtools: list grows without a limit', { requests: j.requests.length, metrics: j.metrics.length });
      }
    }
    return seen;
  }
};
export default area;
