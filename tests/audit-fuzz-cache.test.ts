/** Regression tests: cache() and what its key does not show, idempotency() with timeout(), and the hooks of mounted apps. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import { BareJS, BareRouter } from '../src/index';
import { BareEdge, idempotency as edgeIdempotency } from '../src/edge';
import { idempotency } from '../src/security/idempotency';
import { circuitBreaker } from '../src/security/resilience';
import { rateLimit } from '../src/security/rateLimit';
import { timeout } from '../src/security/timeout';
import { cache } from '../src/utils/cache';
import { compress } from '../src/utils/compress';
import { etag } from '../src/utils/etag';
import { toCacheStore, toIdempotencyStore, memoryStore } from '../src/utils/store';
import { tracing } from '../src/utils/tracing';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const engines: Array<[string, () => any]> = [['BareJS', () => new BareJS()], ['BareEdge', () => new BareEdge()]];
const fresh = (options: any = {}) => cache({ cache: toCacheStore(memoryStore(), 60_000), wait: true, ...options });
const get = (app: any, path: string, headers: Record<string, string> = {}) => app.fetch(new Request(`http://a${path}`, { headers }));
const text = async (app: any, path: string, headers?: Record<string, string>): Promise<string> => (await get(app, path, headers)).text();

describe('cache() sees every way to depend on the caller', () => {
  for (const [name, create] of engines) {
    const lang = { a: { 'accept-language': 'lo' }, b: { 'accept-language': 'en' } };
    const two = async (setup: (app: any) => void, path = '/x') => {
      const app = create();
      setup(app);
      return [await text(app, path, lang.a), await text(app, path, lang.b)];
    };
    const own = (headers: Headers) => headers.get('accept-language');

    it(`${name}: copies of the request`, async () => {
      const handlers: Array<[string, (ctx: any) => any]> = [
        ['clone', (ctx) => own(ctx.req.clone().headers)],
        ['clone of a clone', (ctx) => own(new Headers(ctx.req.clone().clone().headers))],
        ['new Request(req)', (ctx) => own(new Request(ctx.req).headers)],
        ['new Request(req, init)', (ctx) => own(new Request(ctx.req, { method: 'POST' }).headers)],
        ['new Request(url, req)', (ctx) => own(new Request('http://b/', ctx.req).headers)],
        ['new Request(clone)', (ctx) => own(new Request(ctx.req.clone()).headers)],
        ['new Headers()', (ctx) => own(new Headers(ctx.req.headers))],
        ['new Headers() after a harmless read', (ctx) => {
          const h = ctx.req.headers;
          h.get('if-none-match');
          return own(new Headers(h));
        }],
        ['forEach', (ctx) => { let out = ''; ctx.req.headers.forEach((v: string, k: string) => { if (k === 'accept-language') out = v; }); return out; }],
        ['spread', (ctx) => Object.fromEntries([...ctx.req.headers])['accept-language']]
      ];
      for (const path of ['/x', '//x']) {
        for (const [what, handler] of handlers) {
          const got = await two((app) => app.get('/x', fresh(), (ctx: any) => new Response(String(handler(ctx)))), path);
          expect([what, path, ...got]).toEqual([what, path, 'lo', 'en']);
        }
      }
    });

    it(`${name}: a proxy with fetch(ctx.req)`, async () => {
      const upstream = createServer((q, a) => { a.end(q.headers['accept-language'] ?? 'none'); });
      await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(upstream.address() as any).port}/x`;
      try {
        for (const handler of [
          (ctx: any) => fetch(ctx.req),
          (ctx: any) => fetch(url, ctx.req),
          (ctx: any) => fetch(url, { headers: ctx.req.headers }),
          (ctx: any) => fetch(new Request(url, ctx.req))
        ]) {
          const app = create();
          app.get('/x', fresh(), handler);
          const ask = async (h: any) => (await app.fetch(new Request(url, { headers: h }))).text();
          expect([await ask(lang.a), await ask(lang.b)]).toEqual(['lo', 'en']);
        }
      } finally {
        upstream.close();
      }
    });

    it(`${name}: still caches a handler that reads the url, the method or a copy without its headers`, async () => {
      let runs = 0;
      const app = create();
      app.get('/x', fresh(), (ctx: any) => new Response(`${ctx.req.method} ${new URL(ctx.req.url).pathname} ${ctx.req.clone().url.length} ${ctx.req.headers.get('if-match')} ${ctx.req.signal.aborted} ${++runs}`));
      const first = await text(app, '/x', lang.a);
      expect(first.endsWith(' 1')).toBe(true);
      expect(await text(app, '/x', lang.b)).toBe(first);
    });

    it(`${name}: another request on ctx`, async () => {
      expect(await two((app) => app.get('/x', (ctx: any, next: any) => { ctx.req = new Request(ctx.req, { headers: { 'accept-language': ctx.req.headers.get('accept-language') } }); return next(); },
        fresh(), (ctx: any) => new Response(own(ctx.req.headers))))).toEqual(['lo', 'en']);
    });

    it(`${name}: headers that middleware kept before cache()`, async () => {
      const kept = new WeakMap<object, Headers>();
      expect(await two((app) => app.get('/x', (ctx: any, next: any) => { kept.set(ctx, ctx.req.headers); return next(); }, fresh(), (ctx: any) => new Response(own(kept.get(ctx)!)))))
        .toEqual(['lo', 'en']);
    });

    it(`${name}: values that middleware puts in ctx.query, ctx.params, ctx.cookies and ctx.body`, async () => {
      for (const options of [{}, { keyGenerator: () => 'one' }]) {
        for (const [put, read] of [
          [(ctx: any, v: any) => { ctx.query.who = v; }, (ctx: any) => ctx.query.who],
          [(ctx: any, v: any) => { ctx.params = { ...ctx.params, who: { id: v } }; }, (ctx: any) => ctx.params.who.id],
          [(ctx: any, v: any) => { ctx.cookies.who = v; }, (ctx: any) => ctx.cookies.who],
          [(ctx: any, v: any) => { ctx.body = { who: v }; }, (ctx: any) => ctx.body.who]
        ] as any[]) {
          const app = create();
          let who = '';
          app.get('/x/:id', (ctx: any, next: any) => { put(ctx, who); return next(); }, fresh(options), (ctx: any) => new Response(read(ctx)));
          who = 'alice';
          expect(await text(app, '/x/1?a=1')).toBe('alice');
          who = 'bob';
          expect(await text(app, '/x/1?a=1')).toBe('bob');
        }
      }
    });

    it(`${name}: numbers in a query and unknown parameters do not split the cache of a keyGenerator`, async () => {
      const app = create();
      let runs = 0;
      app.get('/x', (ctx: any, next: any) => { ctx._query = { page: Number(ctx.query.page) }; return next(); }, fresh({ keyGenerator: (ctx: any) => `p${ctx.query.page}` }),
        (ctx: any) => new Response(`${ctx.query.page} ${++runs}`));
      expect([await text(app, '/x?page=1&utm=a'), await text(app, '/x?page=1&utm=b'), await text(app, '/x?page=2')]).toEqual(['1 1', '1 1', '2 2']);
    });

    it(`${name}: two cache() on one route`, async () => {
      const byLang = { keyGenerator: (ctx: any) => own(ctx.req.headers) ?? '' };
      const pairs: any[][] = [[{}, byLang], [byLang, {}], [{}, {}], [{ cacheControl: 'public, max-age=60' }, byLang], [{}, {}, byLang]];
      for (const options of pairs) {
        const app = create();
        let runs = 0;
        const all = options.map((o) => fresh(o));
        app.use(all[0]);
        app.get('/x', ...all.slice(1), (ctx: any) => new Response(`${own(ctx.req.headers)} ${++runs}`));
        const first = await get(app, '/x', lang.a);
        expect(first.headers.get('cache-control') ?? 'private').toContain('private');
        expect(await first.text()).toBe('lo 1');
        expect((await text(app, '/x', lang.b)).slice(0, 2)).toBe('en');
        expect((await text(app, '/x', lang.a)).slice(0, 2)).toBe('lo');
        if (options[options.length - 1] === byLang) expect(runs).toBe(2);
      }
    });

    it(`${name}: a generator or a stream that reads the request later`, async () => {
      const app = create();
      app.get('/gen', fresh({ cacheControl: 'public, max-age=60' }), async function* (ctx: any) { yield 'a '; await sleep(50); yield own(ctx.req.headers); });
      app.get('/quick', fresh(), function* (ctx: any) { yield own(ctx.req.headers); });
      app.get('/stream', fresh(), (ctx: any) => new Response(new ReadableStream({
        async pull(c) { await sleep(5); c.enqueue(new TextEncoder().encode(own(ctx.req.headers)!)); c.close(); }
      })));
      for (const [path, a, b] of [['/gen', 'a lo', 'a en'], ['/quick', 'lo', 'en'], ['/stream', 'lo', 'en']]) {
        const res = await get(app, path!, lang.a);
        if (path === '/gen') expect(res.headers.get('cache-control')).toBe('private, max-age=60');
        expect(await res.text()).toBe(a!);
        await sleep(5);
        expect(await text(app, path!, lang.b)).toBe(b!);
      }
    });

    it(`${name}: still caches streams, large and empty bodies and plain text, with their type`, async () => {
      const app = create();
      let runs = 0;
      const big = 'x'.repeat(3_000_000);
      app.get('/slow', fresh(), () => { runs++; return new Response(new ReadableStream({ async pull(c) { await sleep(5); c.enqueue(new TextEncoder().encode('s')); c.close(); } })); });
      app.get('/big', fresh(), () => { runs++; return new Response(big); });
      app.get('/none', fresh(), () => { runs++; return new Response(null); });
      app.get('/text', fresh(), () => { runs++; return new Response('hi'); });
      for (const [path, body] of [['/slow', 's'], ['/big', big], ['/none', ''], ['/text', 'hi']]) {
        runs = 0;
        const a = await get(app, path!);
        expect((await a.text()) === body).toBe(true);
        await sleep(5);
        const b = await get(app, path!);
        expect((await b.text()) === body).toBe(true);
        // Bun adds the type of a text when it sends the first reply, so app.fetch() does not show it there
        const type = path === '/big' || path === '/text' ? 'text/plain;charset=utf-8' : a.headers.get('content-type');
        expect([path, runs, b.headers.get('content-type')?.toLowerCase()]).toEqual([path, 1, type?.toLowerCase()]);
      }
    });

    it(`${name}: an endless generator does not block the server`, async () => {
      const app = create();
      app.get('/x', cache({ cache: toCacheStore(memoryStore(), 60_000, 1000) }), function* () { while (true) yield 'x'.repeat(100_000); });
      const start = performance.now();
      const res = await get(app, '/x');
      await res.body!.cancel();
      expect(performance.now() - start).toBeLessThan(2000);
    });

    it(`${name}: headers that earlier middleware set for the caller are not stored`, async () => {
      const app = create();
      let who = 'alice';
      app.use((ctx: any, next: any) => { ctx.setHeader('x-user', who); ctx.setHeader('x-frame-options', 'DENY'); return next(); });
      app.get('/x', fresh({ cacheControl: 'public, max-age=60' }), () => new Response('page', { headers: { 'x-page': '1' } }));
      expect((await get(app, '/x')).headers.get('x-user')).toBe('alice');
      who = 'bob';
      const res = await get(app, '/x');
      expect(['x-user', 'x-frame-options', 'x-page', 'cache-control'].map((h) => res.headers.get(h))).toEqual(['bob', 'DENY', '1', 'public, max-age=60']);
    });

    it(`${name}: middleware ahead of cache() that reads ctx.ip after the reply does not stop caching`, async () => {
      const app = create();
      let runs = 0;
      app.use(tracing({ onSpan: () => {} }));
      app.get('/x', fresh(), () => new Response(String(++runs)));
      await get(app, '/x');
      expect(await text(app, '/x')).toBe('1');
    });
  }

  it('ctx.req.cf of Cloudflare', async () => {
    Object.defineProperty(Request.prototype, 'cf', { configurable: true, get() { return { country: this.headers.get('cf-ipcountry') }; } });
    try {
      const app = new BareEdge();
      app.get('/x', fresh(), (ctx: any) => new Response(ctx.req.cf.country));
      expect([await text(app, '/x', { 'cf-ipcountry': 'LA' }), await text(app, '/x', { 'cf-ipcountry': 'TH' })]).toEqual(['LA', 'TH']);
    } finally {
      delete (Request.prototype as any).cf;
    }
  });
});

describe('cache() in development', () => {
  const env = process.env.NODE_ENV;
  const warn = console.warn;
  let warnings: string[] = [];
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => { rejections.push(e); };
  beforeEach(() => {
    process.env.NODE_ENV = '';
    warnings = [];
    rejections.length = 0;
    console.warn = (m: any) => { warnings.push(String(m)); };
    process.on('unhandledRejection', onRejection);
  });
  afterEach(() => {
    process.env.NODE_ENV = env;
    console.warn = warn;
    process.off('unhandledRejection', onRejection);
    expect(rejections).toEqual([]);
  });
  /** The check asks again after a second. On a slow machine, the `count` warnings that a test expects can come later. */
  const settle = async (count = 0) => {
    await sleep(1250);
    for (let i = 0; i < 100 && warnings.length < count; i++) await sleep(20);
  };

  for (const [name, create] of engines) {
    it(`${name}: finds a user in an AsyncLocalStorage, a module variable and a WeakMap`, async () => {
      const als = new AsyncLocalStorage<string>();
      const users = new WeakMap<object, string>();
      let current = '';
      const ways: Array<[(ctx: any, next: any) => any, (ctx: any) => any]> = [
        [(ctx, next) => als.run(ctx.req.headers.get('user-agent'), next), async () => { await sleep(1); return `for ${als.getStore()}`; }],
        [(ctx, next) => { current = ctx.req.headers.get('user-agent'); return next(); }, () => ({ user: current })],
        [(ctx, next) => { users.set(ctx.req, ctx.req.headers.get('user-agent')); return next(); }, (ctx) => ctx.text(users.get(ctx.req))]
      ];
      await Promise.all(ways.map(async ([login, handler], i) => {
        const app = create();
        // On main, the storage cannot wrap the rest of the chain
        if (name === 'BareJS' && i === 0) app.use((ctx: any) => { als.enterWith(ctx.req.headers.get('user-agent')); });
        else app.use(login);
        const caching = fresh({ ignoreHeaders: ['user-agent'] });
        app.get(`/me${i}/:id`, caching, handler);
        const alice = await text(app, `/me${i}/1?token=secret`, { 'user-agent': 'alice' });
        for (let n = 0; n < 3; n++) expect(await text(app, `/me${i}/1?token=secret`, { 'user-agent': 'bob' })).toBe(alice);
      }));
      await settle(3);
      expect(warnings.map((w) => /answered (GET \S+) from/.exec(w)?.[1]).sort()).toEqual(['GET /me0/1', 'GET /me1/1', 'GET /me2/1']);
      expect(warnings[0]).toContain('keyGenerator');
      expect(warnings.join()).not.toContain('secret');
    });

    it(`${name}: finds a variable that the end of the request clears, on the next visit`, async () => {
      const app = create();
      let current = 'none';
      app.use(tracing({ serverTiming: false }));
      app.get('/x', (ctx: any, next: any) => { current = ctx.req.headers.get('user-agent'); setTimeout(() => { current = 'none'; }, 1); return next(); },
        fresh({ ignoreHeaders: ['user-agent'] }), () => new Response(current));
      await get(app, '/x', { 'user-agent': 'alice' });
      await get(app, '/x', { 'user-agent': 'bob' });
      await settle();
      expect(warnings).toEqual([]);
      await get(app, '/x', { 'user-agent': 'bob' });
      for (let i = 0; i < 100 && warnings.length < 1; i++) await sleep(20);
      expect(warnings.length).toBe(1);
    });

    it(`${name}: finds a login check that refuses the second caller`, async () => {
      const app = create();
      let user = 'alice';
      app.get('/x', fresh(), () => { if (user !== 'alice') throw Object.assign(new Error('no'), { status: 403 }); return new Response('secret'); });
      app.get('/y', fresh(), () => (user === 'alice' ? new Response('secret') : new Response('no', { status: 401 })));
      await get(app, '/x');
      await get(app, '/y');
      user = 'bob';
      await get(app, '/x');
      await get(app, '/y');
      await settle(2);
      expect(warnings.length).toBe(2);
    });

    it(`${name}: is quiet about ordinary pages`, async () => {
      const app = create();
      let count = 0;
      let flips = 0;
      const o = () => fresh();
      app.get('/page', o(), () => ({ a: 1, list: [1, 2] }));
      app.get('/text', o(), (ctx: any) => ctx.text('hi'));
      app.get('/plain', o(), () => new Response('hi'));
      app.get('/html', o(), (ctx: any) => { ctx.setHeader('x-a', '1'); return ctx.html('<p>hi</p>'); });
      app.get('/count', o(), () => new Response(String(++count)));
      app.get('/now', o(), () => ({ at: Date.now() }));
      app.get('/second', o(), () => new Response(String(Math.floor(Date.now() / 1000))));
      app.get('/random', o(), () => new Response(String(Math.random())));
      app.get('/flip', o(), () => new Response(++flips === 1 ? 'a' : flips % 2 ? 'c' : 'b'));
      app.get('/id/:id', o(), (ctx: any) => ({ id: ctx.params.id, q: ctx.query }));
      app.get('/gen', o(), function* () { yield 'a'; yield 'b'; });
      app.get('/big', o(), () => new Response('x'.repeat(2_000_000) + Math.floor(count++ / 100)));
      app.get('/etag', o(), etag(), () => new Response('tagged', { headers: { 'x-a': '1' } }));
      app.get('/range', o(), (ctx: any) => (ctx.req.headers.get('range') ? new Response('t', { status: 206 }) : new Response('text')));
      app.get('/fails', o(), () => { if (++count > 0 && app.broken) throw new Error('db'); return new Response('ok'); });
      app.get('/fails2', o(), async () => (app.broken ? new Response('down', { status: 503 }) : new Response('ok')));
      const paths = ['/page', '/text', '/plain', '/html', '/count', '/now', '/second', '/random', '/flip', '/id/7?a=1', '/gen', '/big', '/etag', '/range', '/fails', '/fails2'];
      for (const p of paths) await get(app, p);
      app.broken = true;
      for (let round = 0; round < 2; round++) {
        await sleep(1050);
        for (const p of paths) await get(app, p, p === '/etag' ? { 'if-none-match': (await get(app, p)).headers.get('etag') ?? '"x"' } : { range: 'bytes=0-1' });
      }
      await settle();
      expect(warnings).toEqual([]);
    });

    it(`${name}: is quiet about a handler that alternates between two replies`, async () => {
      const app = create();
      let flips = 0;
      app.get('/flip', fresh(), () => new Response(++flips === 1 ? 'a' : flips % 2 ? 'c' : 'b'));
      for (let round = 0; round < 4; round++) {
        await get(app, '/flip');
        await sleep(1150);
      }
      expect(warnings).toEqual([]);
    });

    it(`${name}: nothing that the second run does reaches the reply`, async () => {
      const app = create();
      let runs = 0;
      const cleaned: number[] = [];
      let seen: any;
      app.use(async (ctx: any, next: any) => { ctx.set('n', { a: 1 }); ctx.setHeader('x-n', '0'); seen = ctx; const res = await next(); return res; });
      app.get('/x/:id', fresh({ ignoreValues: ['n'] }), async (ctx: any) => {
        const run = ++runs;
        if (run === 1) return new Response('page');
        ctx.setHeader('x-n', String(run));
        ctx.setCookie('sid', 'other');
        ctx.status(418);
        ctx.set('n', run);
        ctx.user = { id: run };
        ctx.params.id = 'changed';
        ctx.query.id = 'changed';
        ctx.detach?.();
        ctx.defer(() => { cleaned.push(run); });
        ctx.extra = run;
        return ctx.text('page');
      });
      await get(app, '/x/1');
      for (let i = 0; i < 2; i++) {
        const res = await get(app, '/x/1');
        const ctx = seen;
        expect([res.status, res.headers.get('x-n'), res.headers.get('set-cookie'), await res.text()]).toEqual([200, '0', null, 'page']);
        await sleep(30);
        expect([ctx._status, ctx.params.id, ctx.user, ctx.get('n').a, ctx.extra, ctx.query.id]).toEqual([200, '1', undefined, 1, undefined, undefined]);
      }
      expect(runs).toBeGreaterThan(1);
      expect(cleaned.length).toBe(runs - 1);
      await settle();
    });

    it(`${name}: handlers that never end, reject, stream for ever or fail later`, async () => {
      const app = create();
      let first = true;
      let cancelled = 0;
      let signal: AbortSignal | undefined;
      let hangs = 0;
      const once = (res: Response, later: (ctx: any) => any) => (ctx: any) => (first ? res : later(ctx));
      app.get('/hang', fresh(), once(new Response('a'), (ctx) => { hangs++; signal = ctx.signal; return new Promise(() => {}); }));
      app.get('/reject', fresh(), once(new Response('a'), async () => { await sleep(2); throw undefined; }));
      app.get('/endless', fresh(), once(new Response('a'), () => new Response(new ReadableStream({ async pull(c) { await sleep(20); c.enqueue(new Uint8Array(1)); }, cancel() { cancelled++; } }))));
      app.get('/sse', fresh(), once(new Response('a'), () => new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-type': 'text/event-stream' } })));
      app.get('/breaks', fresh(), once(new Response('a'), () => new Response(new ReadableStream({ async pull(c) { await sleep(2); c.error(new Error('x')); } }))));
      const paths = ['/hang', '/reject', '/endless', '/sse', '/breaks'];
      for (const p of paths) await get(app, p);
      first = false;
      const start = performance.now();
      for (const p of paths) expect(await text(app, p)).toBe('a');
      expect(performance.now() - start).toBeLessThan(500);
      await sleep(2200);
      expect(signal!.aborted).toBe(true);
      expect(cancelled).toBe(2);
      await get(app, '/hang');
      expect(hangs).toBe(1);
      expect(warnings).toEqual([]);
    });

    it(`${name}: does not run for HEAD, in tests or in production, and a few times per second at most`, async () => {
      for (const mode of ['test', 'production', '']) {
        process.env.NODE_ENV = mode;
        const app = create();
        let runs = 0;
        app.get('/x', fresh(), () => { runs++; return new Response('a'); });
        await get(app, '/x');
        await app.fetch(new Request('http://a/x', { method: 'HEAD' }));
        await sleep(5);
        // On main, HEAD reaches a GET route as GET
        if (mode || name === 'BareEdge') expect(runs).toBe(1);
        for (let i = 0; i < 40; i++) { await get(app, '/x'); await sleep(1); }
        if (mode) expect(runs).toBe(1);
        else {
          expect(runs).toBeGreaterThan(1);
          expect(runs).toBeLessThan(13);
        }
      }
    });

    it(`${name}: with rateLimit, timeout, circuitBreaker, compress, etag and idempotency around it`, async () => {
      const app = create();
      let user = 'alice';
      let opened = 0;
      app.use(tracing(), rateLimit({ max: 1000 }), etag(), compress({ threshold: 1 }));
      app.use(name === 'BareJS' ? idempotency() : edgeIdempotency());
      app.get('/x', timeout(1000), fresh({ keyGenerator: () => 'x', ignoreValues: ['traceId', 'spanId', 'traceparent', 'parentSpanId'] }),
        rateLimit({ max: 1, keyGenerator: () => 'one' }), circuitBreaker({ failureThreshold: 1, onStateChange: () => { opened++; } }), () => new Response(`${user} `.repeat(200), { headers: { 'content-type': 'text/plain' } }));
      const plain = async () => (await get(app, '/x', { 'accept-encoding': 'identity' })).text();
      const first = await plain();
      expect(first.startsWith('alice')).toBe(true);
      for (let i = 0; i < 3; i++) expect(await plain()).toBe(first);
      await sleep(20);
      expect(warnings).toEqual([]);
      user = 'bob';
      await sleep(300);
      expect(await plain()).toBe(first);
      await settle(1);
      expect([warnings.length, opened]).toEqual([1, 0]);
    });
  }

  it('counts no hook and no span for the second run', async () => {
    const seen: string[] = [];
    const sub = new BareJS().onResponse(() => { seen.push('hook'); });
    sub.get('/x', tracing({ onSpan: () => { seen.push('span'); } }), () => 'a');
    const app = new BareJS().use(fresh({ ignoreValues: ['traceId'] }));
    app.route('/s', sub);
    await get(app, '/s/x');
    await get(app, '/s/x');
    await sleep(20);
    expect(seen).toEqual(['span', 'hook']);
  });
});

describe('idempotency() with timeout()', () => {
  const pay = (app: any, key = 'k', path = '/pay', headers: Record<string, string> = {}, body = '{}') =>
    app.fetch(new Request(`http://a${path}`, { method: 'POST', body, headers: { 'idempotency-key': key, 'content-type': 'application/json', ...headers } }));
  const plainStore = () => {
    const kv = memoryStore();
    const store: any = toIdempotencyStore(kv);
    return { get: store.get, set: store.set, acquire: async (k: string, ttl: number) => Boolean(store.acquireToken ? await store.acquireToken(k, ttl) : await store.acquire(k, ttl)), release: (k: string) => kv.del(`idem:lock:${k}`) };
  };

  for (const [name, create] of engines) {
    const make = name === 'BareJS' ? idempotency : (edgeIdempotency as any);
    for (const [kind, store] of [['memory', () => undefined], ['store', () => toIdempotencyStore(memoryStore())]] as Array<[string, () => any]>) {
      for (const order of ['timeout first', 'idempotency first']) {
        it(`${name}, ${kind}, ${order}: a retry during the handler gets 409, and then the result`, async () => {
          const app = create();
          const idem = make({ store: store() });
          const all = order === 'timeout first' ? [timeout(20), idem] : [idem, timeout(20)];
          app.use(...all);
          let live = 0;
          let most = 0;
          let charged = 0;
          // The handlers end when the test says so: with sleeps, a slow machine asks again too late
          const [paid, failed, last] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
          app.post('/pay', async () => { charged++; most = Math.max(most, ++live); await paid.promise; live--; return { charged }; });
          let fails = 0;
          app.post('/fail', async () => { fails++; if (fails === 1) { await failed.promise; throw new Error('x'); } await last.promise; return { fails }; });
          expect((await pay(app)).status).toBe(408);
          expect((await pay(app)).status).toBe(409);
          paid.resolve();
          await sleep(20);
          const again = await pay(app);
          expect([again.status, again.headers.get('x-idempotent-replayed'), await again.json()]).toEqual([200, 'true', { charged: 1 }]);
          expect([charged, most]).toEqual([1, 1]);
          // An error later on frees the key
          expect((await pay(app, 'f', '/fail')).status).toBe(408);
          expect((await pay(app, 'f', '/fail')).status).toBe(409);
          failed.resolve();
          await sleep(20);
          expect((await pay(app, 'f', '/fail')).status).toBe(408);
          expect(fails).toBe(2);
          last.resolve();
          await sleep(20);
        });
      }

      it(`${name}, ${kind}: a handler that never ends holds its key until ttlMs`, async () => {
        const app = create();
        app.use(timeout(60), make({ store: store(), ttlMs: 300 }));
        let runs = 0;
        app.post('/pay', () => (++runs === 1 ? new Promise(() => {}) : { runs }));
        expect((await pay(app)).status).toBe(408);
        expect((await pay(app)).status).toBe(409);
        await sleep(320);
        expect(await (await pay(app)).json()).toEqual({ runs: 2 });
      });
    }

    it(`${name}: two timeout() around it, and a stream that is slower than both`, async () => {
      const app = create();
      app.use(timeout(15), make(), timeout(30));
      let runs = 0;
      app.post('/pay', async () => { runs++; await sleep(60); return new Response(new ReadableStream({ async pull(c) { await sleep(20); c.enqueue(new TextEncoder().encode('ok')); c.close(); } })); });
      expect((await pay(app)).status).toBe(408);
      await sleep(30);
      expect((await pay(app)).status).toBe(409);
      await sleep(80);
      expect(await (await pay(app)).text()).toBe('ok');
      expect(runs).toBe(1);
    });

    it(`${name}: a lock without a token that has expired is left to its new owner`, async () => {
      const app = create();
      let releases = 0;
      const base = plainStore();
      app.use(make({ store: { ...base, release: async (k: string) => { releases++; return base.release(k); } }, ttlMs: 20 }));
      app.post('/pay', async () => { await sleep(50); return new Response('no', { status: 400 }); });
      app.post('/quick', () => new Response('no', { status: 400 }));
      await pay(app);
      expect(releases).toBe(0);
      await pay(app, 'q', '/quick');
      expect(releases).toBe(1);
    });

    it(`${name}: compares the query of a multipart request, but not its body`, async () => {
      const app = create();
      app.use(make());
      app.post('/pay', (ctx: any) => ({ to: ctx.query.to ?? null }));
      const send = (query: string, boundary: string) => pay(app, 'm', `/pay${query}`, { 'content-type': `multipart/form-data; boundary=${boundary}` }, `--${boundary}--`);
      expect(await (await send('?to=bob', 'x')).json()).toEqual({ to: 'bob' });
      const same = await send('?to=bob', 'y');
      expect([same.headers.get('x-idempotent-replayed'), await same.json()]).toEqual(['true', { to: 'bob' }]);
      expect((await send('?to=eve', 'x')).status).toBe(422);
      expect((await send('', 'x')).status).toBe(422);
    });

    it(`${name}: ignoreHeaders`, async () => {
      const app = create();
      app.use(make({ ignoreHeaders: ['X-Attempt', 'cookie'] }));
      app.post('/pay', () => ({ ok: true }));
      expect((await pay(app, 'k', '/pay', { 'x-attempt': '1' })).status).toBe(200);
      expect((await pay(app, 'k', '/pay', { 'x-attempt': '2' })).headers.get('x-idempotent-replayed')).toBe('true');
      const other = await pay(app, 'k', '/pay', { 'x-attempt': '2', 'x-login': 'eve' });
      expect([other.status, (await other.json()).message]).toEqual([409, expect.stringContaining('ignoreHeaders')]);
      expect((await pay(app, 'k', '/pay', { cookie: 'sid=eve' })).status).toBe(409);
    });
  }

  it('the handler does not start when the timeout comes before the lock', async () => {
    const base = toIdempotencyStore(memoryStore());
    for (const slow of ['acquireToken', 'get']) {
      let runs = 0;
      const app = new BareJS().use(timeout(10)).use(idempotency({ store: { ...base, [slow]: async (...a: any[]) => { await sleep(30); return (base as any)[slow](...a); } } as any }));
      app.post('/pay', () => { runs++; return 'ok'; });
      expect((await pay(app, slow)).status).toBe(408);
      await sleep(80);
      expect(runs).toBe(0);
    }
  });

  it('a Worker is kept alive until the handler has ended', async () => {
    const app = new BareEdge();
    app.use(timeout(10) as any, edgeIdempotency());
    let ended = false;
    app.post('/pay', async () => { await sleep(40); ended = true; return { ok: true }; });
    const waits: Promise<any>[] = [];
    const res = await app.fetch(new Request('http://a/pay', { method: 'POST', headers: { 'idempotency-key': 'k' } }), {}, { waitUntil: (p: Promise<any>) => { waits.push(p); } });
    expect([res.status, ended]).toEqual([408, false]);
    await Promise.all(waits);
    expect(ended).toBe(true);
  });
});

describe('mounted apps', () => {
  const build = (create: () => any, name: string, seen: string[], mount: (app: any, sub: any) => void) => {
    const isMain = name === 'BareJS';
    const sub = create();
    sub.onRequest((x: any) => { seen.push('request'); if ((x.url ?? x.req.url).endsWith('/early')) return new Response('early'); });
    sub.onResponse((_x: any, res: Response, ms: number) => { seen.push(`response ${res.status}${isMain && typeof ms !== 'number' ? ' no time' : ''}`); });
    sub.onError((err: any) => ({ sub: err.message }));
    sub.get('/ok', () => ({ ok: true }));
    sub.get('/early', () => 'late');
    sub.get('/bad', () => { throw Object.assign(new Error('teapot'), { status: 418 }); });
    sub.get('/reject', async () => { throw new Error('boom'); });
    const app = create();
    app.use((ctx: any, next: any) => { ctx.setHeader('x-parent', '1'); if (ctx.req.headers.get('x-deny') && ctx.req.url.includes('/s/')) throw Object.assign(new Error('denied'), { status: 403 }); return next(); });
    app.onError((err: any) => ({ parent: err.message }));
    app.onResponse(() => { seen.push('parent'); });
    mount(app, sub);
    app.get('/own', () => { throw new Error('mine'); });
    return app;
  };

  for (const [name, create] of engines) {
    it(`${name}: onResponse and onError of a sub-app run for its routes, and only for those`, async () => {
      const seen: string[] = [];
      const app = build(create, name, seen, (a, s) => a.route('/s', s));
      const ask = async (path: string, headers = {}) => {
        seen.length = 0;
        const res = await get(app, path, headers);
        return [res.status, res.headers.get('x-parent'), await res.text(), ...seen];
      };
      expect(await ask('/s/ok')).toEqual([200, '1', '{"ok":true}', 'request', 'response 200', 'parent']);
      expect(await ask('/s/early')).toEqual([200, '1', 'early', 'request', 'response 200', 'parent']);
      expect(await ask('/s/bad')).toEqual([418, '1', '{"sub":"teapot"}', 'request', 'response 418', 'parent']);
      expect(await ask('/s/reject')).toEqual([500, '1', '{"sub":"boom"}', 'request', 'response 500', 'parent']);
      expect(await ask('/own')).toEqual([500, '1', '{"parent":"mine"}', 'parent']);
      // Middleware of the parent is not part of the sub-app
      expect(await ask('/s/ok', { 'x-deny': '1' })).toEqual([403, '1', '{"parent":"denied"}', 'parent']);
    });

    it(`${name}: without an onError of its own, the error goes to the parent, and the hook sees that reply`, async () => {
      const seen: any[] = [];
      const sub = create();
      sub.onResponse((_x: any, res: Response) => { seen.push(res.status); });
      sub.get('/bad', () => { throw Object.assign(new Error('x'), { status: 409 }); });
      const mid = create();
      mid.route('/m', sub);
      for (const own of [true, false]) {
        const app = create();
        if (own) app.onError((err: any) => ({ parent: err.message }));
        app.route('/s', mid);
        const res = await get(app, '/s/m/bad');
        expect([res.status, await res.json()]).toEqual([409, own ? { parent: 'x' } : { status: 409, message: 'x' }]);
      }
      expect(seen).toEqual([409, 409]);
    });
  }

  it('BareJS: with use(), group(), HEAD, timeout(), useLog() and a changed response', async () => {
    const seen: any[] = [];
    const log: any[] = [];
    const sub = new BareJS();
    sub.onResponse((_req, res) => { seen.push(res.status); return new Response('changed', { status: 201 }); });
    sub.get('/x', () => 'x');
    sub.get('/slow', timeout(10), async () => { await sleep(30); return 'x'; });
    sub.get('/bad', () => { throw new Error('x'); });
    const app = new BareJS().useLog({ onLog: (e) => { log.push([e.path, e.status]); } });
    app.use('/s', sub);
    app.group('/g', (g: any) => {
      g.onResponse((_req: Request, res: Response) => { seen.push(`g${res.status}`); });
      g.get('/x', () => 'x');
    });
    expect(await text(app, '/s/x')).toBe('changed');
    expect((await app.fetch(new Request('http://a/s/x', { method: 'HEAD' }))).status).toBe(201);
    expect((await get(app, '/s/slow')).status).toBe(201);
    expect((await get(app, '/s/bad')).status).toBe(201);
    expect(await text(app, '/g/x')).toBe('x');
    expect(seen).toEqual([200, 200, 408, 500, 'g200']);
    expect(log.length).toBe(5);
    expect(app.listRoutes().length).toBe(4);
    expect(new BareRouter()).toBeDefined();
  });

  it('docs(): excludePaths does not bring back the docs page itself', async () => {
    const app = new BareJS();
    app.get('/seen', () => 1).get('/hidden', () => 1).docs('/d', { excludePaths: ['/hidden'] });
    expect(Object.keys((await (await app.request('/d/json')).json() as any).paths)).toEqual(['/seen']);
  });
});
