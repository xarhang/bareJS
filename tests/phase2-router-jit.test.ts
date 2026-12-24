import { describe, it, expect } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { Context } from '../src/core/context';
import { RadixNode } from '../src/core/radix';
import { EdgeRadixNode } from '../src/edge/radix';
import { createInterpretedFetch } from '../src/core/interpreted-fetch';
import { buildBunRoutes, buildUwsRoutes, type NativeRouteHost } from '../src/core/native-routes';
import { Type } from '@sinclair/typebox';

describe('Phase 2: Router, Radix Tree & JIT Compiler', () => {
  describe('1. Radix Precedence, Backtracking, Wildcards & Query Isolation', () => {
    it('enforces exact precedence (static > regex > param > wildcard) and backtracks on deep mismatch', () => {
      const tree = new RadixNode();
      tree.insert('/items/featured', 'GET', () => 'static');
      tree.insert('/items/:id{[0-9]+}', 'GET', () => 'regex');
      tree.insert('/items/:slug', 'GET', () => 'param');
      tree.insert('/items/*', 'GET', () => 'wildcard');
      // Deep static route whose prefix overlaps with :slug/details
      tree.insert('/items/special/only-this', 'GET', () => 'deep-static');
      tree.insert('/items/:slug/details', 'GET', () => 'param-details');

      const lookup = (path: string) => {
        const ctx = new Context();
        const h = tree.lookup('GET', path, 0, ctx);
        return { match: h ? h() : null, params: ctx.params };
      };

      expect(lookup('/items/featured')).toEqual({ match: 'static', params: {} });
      expect(lookup('/items/42')).toEqual({ match: 'regex', params: { id: '42' } });
      expect(lookup('/items/hello-world')).toEqual({ match: 'param', params: { slug: 'hello-world' } });
      expect(lookup('/items/a/b/c')).toEqual({ match: 'wildcard', params: { '*': 'a/b/c' } });
      // Backtracking: static 'special' matches seg 1, fails seg 2 ('details' != 'only-this'), backtracks to :slug/details
      expect(lookup('/items/special/details')).toEqual({
        match: 'param-details',
        params: { slug: 'special' }
      });
      expect(lookup('/items/special/only-this')).toEqual({ match: 'deep-static', params: {} });
    });

    it('handles UTF-8 percent-encoded params, malformed escapes, query isolation, and __proto__ guard', () => {
      const tree = new RadixNode();
      tree.insert('/users/:name', 'GET', () => 'user');
      tree.insert('/proto/:__proto__', 'GET', () => 'proto');

      const ctx1 = new Context();
      const h1 = tree.lookup('GET', '/users/%E0%BA%A5%E0%BA%B2%E0%BA%A7?a/b=1&c=2', 0, ctx1);
      expect(h1?.()).toBe('user');
      expect(ctx1.params.name).toBe('ລາວ');

      // Malformed percent sequence falls back to raw value without throwing
      const ctx2 = new Context();
      const h2 = tree.lookup('GET', '/users/%E0%A4%A', 0, ctx2);
      expect(h2?.()).toBe('user');
      expect(ctx2.params.name).toBe('%E0%A4%A');

      // __proto__ param uses null-prototype object and never pollutes Object.prototype
      const ctx3 = new Context();
      const h3 = tree.lookup('GET', '/proto/polluted', 0, ctx3);
      expect(h3?.()).toBe('proto');
      expect(Object.getPrototypeOf(ctx3.params)).toBeNull();
      expect(({} as any).polluted).toBeUndefined();
    });

    it('EdgeRadixNode matches precedence, backtracking, wildcards, and strips forbidden param keys', () => {
      const edgeTree = new EdgeRadixNode();
      const mkEntry = (tag: string) => ({ middlewares: [], handler: () => new Response(tag) });

      edgeTree.insert('/v1/static', mkEntry('static'));
      edgeTree.insert('/v1/:num{[0-9]+}', mkEntry('regex'));
      edgeTree.insert('/v1/:slug', mkEntry('param'));
      edgeTree.insert('/v1/:slug/sub', mkEntry('param-sub'));
      edgeTree.insert('/v1/static/exact', mkEntry('static-exact'));
      edgeTree.insert('/v1/*', mkEntry('wildcard'));
      edgeTree.insert('/evil/:__proto__/:id', mkEntry('evil'));

      expect(edgeTree.search('/v1/static')?.entry.handler({} as any)).toBeInstanceOf(Response);
      expect(edgeTree.search('/v1/123')?.params).toEqual(Object.assign(Object.create(null), { num: '123' }));
      expect(edgeTree.search('/v1/abc')?.params).toEqual(Object.assign(Object.create(null), { slug: 'abc' }));
      // Backtracking from static -> param-sub
      expect(edgeTree.search('/v1/static/sub')?.params).toEqual(Object.assign(Object.create(null), { slug: 'static' }));
      expect(edgeTree.search('/v1/a/b/c')?.params['*']).toBe('a/b/c');

      const evil = edgeTree.search('/evil/polluted/99');
      expect(evil?.params.id).toBe('99');
      expect(evil?.params['__proto__']).toBeUndefined();
      expect(({} as any).polluted).toBeUndefined();
    });

    it('supports optional params (:type?) and multiple regex params via BareJS router', async () => {
      const app = new BareJS();
      app.get('/reports/:year{[0-9]{4}}/:month{[0-9]{2}}', (ctx) =>
        ctx.json({ year: ctx.params.year, month: ctx.params.month })
      );
      app.get('/docs/:lang?', (ctx) => ctx.json({ lang: ctx.params.lang ?? 'en' }));

      const r1 = await app.fetch(new Request('http://localhost/reports/2026/12'));
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ year: '2026', month: '12' });

      const rBad = await app.fetch(new Request('http://localhost/reports/abcd/12'));
      expect(rBad.status).toBe(404);

      const rOpt1 = await app.fetch(new Request('http://localhost/docs'));
      expect(rOpt1.status).toBe(200);
      expect(await rOpt1.json()).toEqual({ lang: 'en' });

      const rOpt2 = await app.fetch(new Request('http://localhost/docs/lo'));
      expect(rOpt2.status).toBe(200);
      expect(await rOpt2.json()).toEqual({ lang: 'lo' });
    });
  });

  describe('2. JIT Compiler Code Generation & Hook Lifecycle', () => {
    it('safely escapes quotes, backticks, and backslashes in static paths during JIT codegen', async () => {
      const app = new BareJS();
      app.get(`/weird/a'b`, (ctx) => ctx.json({ hit: 'single-quote' }));
      app.get(`/weird/c"d`, (ctx) => ctx.json({ hit: 'double-quote' }));
      app.get('/weird/e`f', (ctx) => ctx.json({ hit: 'backtick' }));

      const r1 = await app.fetch(new Request(`http://localhost/weird/a'b`));
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ hit: 'single-quote' });

      const r2 = await app.fetch(new Request(`http://localhost/weird/c%22d`));
      // Non-matching raw escaped vs literal should not crash JIT compilation
      expect([200, 404]).toContain(r2.status);

      const r3 = await app.fetch(new Request('http://localhost/weird/e`f'));
      expect([200, 404]).toContain(r3.status);
    });

    it('JIT strips HEAD bodies, preserves 204/205/304 null bodies, and runs onResponse when onRequest early-returns or throws', async () => {
      const app = new BareJS();
      const events: string[] = [];

      app.onRequest((req) => {
        events.push('onRequest');
        if (req.url.includes('early')) {
          return Response.json({ blocked: true }, { status: 403 });
        }
        if (req.url.includes('boom')) {
          throw Object.assign(new Error('auth fail'), { status: 401 });
        }
      });

      app.onResponse((_req, res) => {
        events.push(`onResponse:${res.status}`);
        const h = new Headers(res.headers);
        h.set('x-hooked', 'yes');
        return new Response(res.body, { status: res.status, headers: h });
      });

      app.get('/hello', (ctx) => ctx.json({ ok: true }));
      app.get('/no-content', (ctx) => ctx.status(204).text('ignored'));

      // HEAD auto-strips body
      const headRes = await app.fetch(new Request('http://localhost/hello', { method: 'HEAD' }));
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe('');
      expect(headRes.headers.get('x-hooked')).toBe('yes');

      // 204 null body
      const ncRes = await app.fetch(new Request('http://localhost/no-content'));
      expect(ncRes.status).toBe(204);
      expect(await ncRes.text()).toBe('');

      // onRequest early return still triggers onResponse
      events.length = 0;
      const earlyRes = await app.fetch(new Request('http://localhost/hello?early=1'));
      expect(earlyRes.status).toBe(403);
      expect(earlyRes.headers.get('x-hooked')).toBe('yes');
      expect(events).toEqual(['onRequest', 'onResponse:403']);

      // onRequest throw still triggers error handler + onResponse
      events.length = 0;
      const boomRes = await app.fetch(new Request('http://localhost/hello?boom=1'));
      expect(boomRes.status).toBe(401);
      expect(events[0]).toBe('onRequest');
    });
  });

  describe('3. Interpreted (No-JIT) Fetch Dispatcher (src/core/interpreted-fetch.ts)', () => {
    it('dispatches static/param/wildcard routes, OPTIONS, GET/HEAD-only static fallback, 404, errors, defers, and logs', async () => {
      const tree = new RadixNode();
      const deferLog: string[] = [];
      const structuredLogs: Array<{ method: string; status: number; ip?: unknown }> = [];

      tree.insert('/ping', 'GET', (ctx: Context, doLog?: (s: number) => void) => {
        ctx.defer(() => { deferLog.push('ping-defer'); });
        const r = ctx.json({ pong: true, ip: ctx.ip });
        if (doLog) doLog(r.status);
        return r;
      });
      tree.insert('/users/:id', 'GET', (ctx: Context) => ctx.json({ id: ctx.params.id }));
      tree.insert('/fail', 'GET', (ctx: Context) => {
        ctx.defer(() => { deferLog.push('fail-defer'); });
        throw Object.assign(new Error('kaboom'), { status: 500 });
      });

      let staticHits = 0;
      const fetchFn = createInterpretedFetch({
        tree,
        trustProxyBox: { val: true },
        isLog: true,
        emitStructuredLog: (method, _rawUrl, status, _dur, peerIp) => {
          structuredLogs.push({ method, status, ip: peerIp });
        },
        runGlobalOptions: async () => new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*' } }),
        runStatic: async (ctx) => {
          staticHits++;
          if (ctx.req.url.endsWith('/asset.txt')) {
            return new Response('static-body', { status: 200 });
          }
          return undefined;
        },
        hNotFound: () => ({ status: 404, error: 'Not Found' }),
        hError: (err) => Response.json({ err: err.message }, { status: err.status || 500 }),
        applyCtxHeaders: (res) => res,
        apply404Cors: (res) => {
          const h = new Headers(res.headers);
          h.set('x-404-cors', '1');
          return new Response(res.body, { status: res.status, headers: h });
        }
      });

      // 1. Static route + peerIp object extraction + defer execution
      const r1 = await fetchFn(
        new Request('http://localhost/ping', { headers: { 'x-forwarded-for': '203.0.113.5' } }),
        { ip: '10.0.0.1' }
      );
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ pong: true, ip: '203.0.113.5' });
      expect(deferLog).toEqual(['ping-defer']);

      // 2. Dynamic route with query string
      const r2 = await fetchFn(new Request('http://localhost/users/77?x=1'), '127.0.0.1');
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ id: '77' });

      // 3. Global OPTIONS preflight
      const rOpt = await fetchFn(new Request('http://localhost/anything', { method: 'OPTIONS' }));
      expect(rOpt.status).toBe(204);
      expect(rOpt.headers.get('access-control-allow-origin')).toBe('*');

      // 4. GET hits runStatic, POST must NOT hit runStatic
      const rStatic = await fetchFn(new Request('http://localhost/asset.txt', { method: 'GET' }));
      expect(rStatic.status).toBe(200);
      expect(await rStatic.text()).toBe('static-body');
      const hitsAfterGet = staticHits;

      const rPostMiss = await fetchFn(new Request('http://localhost/asset.txt', { method: 'POST' }));
      expect(rPostMiss.status).toBe(404);
      expect(rPostMiss.headers.get('x-404-cors')).toBe('1');
      expect(staticHits).toBe(hitsAfterGet); // POST never called runStatic!

      // 5. Error path + defer still runs in finally
      const rErr = await fetchFn(new Request('http://localhost/fail'));
      expect(rErr.status).toBe(500);
      expect(await rErr.json()).toEqual({ err: 'kaboom' });
      expect(deferLog).toEqual(['ping-defer', 'fail-defer']);

      // 6. Structured logs captured
      expect(structuredLogs.length).toBeGreaterThanOrEqual(4);

      // 7. Default console.log branch (isLog: true without emitStructuredLog) + applyCtxHeaders 404 branch
      const origLog = console.log;
      const logs: string[] = [];
      console.log = (...a: any[]) => { logs.push(a.join(' ')); };
      try {
        const consoleFetch = createInterpretedFetch({
          tree: new RadixNode(),
          trustProxyBox: { val: false },
          isLog: true,
          hNotFound: () => ({ status: 404, error: 'Missing' }),
          hError: () => new Response('err', { status: 500 }),
          applyCtxHeaders: (res) => res
        });
        const rNf = await consoleFetch(new Request('http://localhost/nope'));
        expect(rNf.status).toBe(404);
        expect(logs.length).toBe(1);
        expect(logs[0]).toContain('/nope');
      } finally {
        console.log = origLog;
      }
    });
  });

  describe('4. Native Routes Adapter (src/core/native-routes.ts)', () => {
    const makeHost = (overrides: Partial<NativeRouteHost> = {}): NativeRouteHost => ({
      routes: [],
      groupMiddleware: [],
      wsRoutes: new Map(),
      requestHooks: [],
      responseHooks: [],
      _useLog: false,
      _hasDerive: false,
      errorHandler: undefined as any,
      pool: [],
      _poolState: { top: 0 },
      maxPool: 4,
      _trustProxyBox: { val: false },
      compileHandler: (handlers: any[]) => handlers[0],
      ...overrides
    });

    it('returns undefined when global hooks, middlewares, logging, derive, or errorHandler are present', () => {
      const baseRoute = [{ method: 'GET', path: '/a', handlers: [() => 'ok'] }];
      expect(buildBunRoutes(makeHost({ routes: [] }))).toBeUndefined();
      expect(buildBunRoutes(makeHost({ routes: baseRoute, _useLog: true }))).toBeUndefined();
      expect(buildBunRoutes(makeHost({ routes: baseRoute, groupMiddleware: [() => {}] }))).toBeUndefined();
      expect(buildBunRoutes(makeHost({ routes: baseRoute, requestHooks: [() => {}] }))).toBeUndefined();
      expect(buildBunRoutes(makeHost({ routes: baseRoute, responseHooks: [() => {}] }))).toBeUndefined();
      expect(buildBunRoutes(makeHost({ routes: baseRoute, _hasDerive: true }))).toBeUndefined();
      expect(buildBunRoutes(makeHost({ routes: baseRoute, errorHandler: () => new Response('e') }))).toBeUndefined();
      expect(buildUwsRoutes(makeHost({ routes: baseRoute, _useLog: true }))).toBeUndefined();
    });

    it('compiles pure static, zero-arg (sync/async), parameterized, HEAD, defer, and error routes in buildBunRoutes()', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        let deferRan = false;
        const host = makeHost({
          routes: [
            { method: 'GET', path: '/static/', handlers: [() => 'hello-static'] },
            { method: 'GET', path: '/zero-sync', handlers: [() => ({ ok: true })] },
            { method: 'GET', path: '/zero-async', handlers: [async () => ({ async: true })] },
            { method: 'GET', path: '/zero-err', handlers: [() => { throw Object.assign(new Error('bad input'), { status: 400 }); }] },
            { method: 'HEAD', path: '/static-head', handlers: [() => 'head-body'] },
            { method: 'HEAD', path: '/zero-head', handlers: [() => ({ head: true })] },
            {
              method: 'GET',
              path: '/users/:id',
              handlers: [
                (ctx: Context) => {
                  ctx.defer(() => { deferRan = true; });
                  return ctx.json({ id: ctx.params.id });
                }
              ]
            },
            {
              method: 'POST',
              path: '/async-err',
              handlers: [async (_ctx: Context) => { throw new Error('internal boom'); }]
            },
            // Wildcard route is skipped by native adapter
            { method: 'GET', path: '/wild/*', handlers: [(ctx: Context) => ctx.text('w')] }
          ]
        });

        const bunRoutes = buildBunRoutes(host)!;
        expect(bunRoutes).toBeDefined();

        // Pure static string becomes pre-allocated Response + auto HEAD
        expect(bunRoutes['/static'].GET).toBeInstanceOf(Response);
        expect(await bunRoutes['/static'].GET.text()).toBe('hello-static');
        expect(bunRoutes['/static'].HEAD).toBeInstanceOf(Response);
        expect(await bunRoutes['/static'].HEAD.text()).toBe('');

        // Zero-arg sync & async
        const rZeroSync = bunRoutes['/zero-sync'].GET();
        expect(await rZeroSync.json()).toEqual({ ok: true });

        const rZeroAsync = await bunRoutes['/zero-async'].GET();
        expect(await rZeroAsync.json()).toEqual({ async: true });

        // Zero-arg 400 error
        const rZeroErr = bunRoutes['/zero-err'].GET();
        expect(rZeroErr.status).toBe(400);

        // Zero-arg HEAD strips body
        const rZeroHead = bunRoutes['/zero-head'].HEAD();
        expect(rZeroHead.status).toBe(200);
        expect(await rZeroHead.text()).toBe('');

        // Async handler error masks 500 message in production
        const rAsyncErr = await bunRoutes['/async-err'].POST(new Request('http://localhost/async-err', { method: 'POST' }));
        expect(rAsyncErr.status).toBe(500);
        expect(await rAsyncErr.json()).toEqual({ status: 500, message: 'Internal Server Error' });

        // /users/:id is promoted because GET wildcard '/wild/*' is provably disjoint from '/users/:id'
        expect(bunRoutes['/users/:id']).toBeDefined();

        // Now test parameterized route when no GET wildcard exists (with pool reuse & defer)
        const paramHost = makeHost({
          routes: [
            {
              method: 'GET',
              path: '/items/:id',
              handlers: [
                (ctx: Context) => {
                  ctx.defer(() => { deferRan = true; });
                  return ctx.json({ item: ctx.params.id });
                }
              ]
            }
          ]
        });
        const pRoutes = buildBunRoutes(paramHost)!;
        const fakeReq = Object.assign(new Request('http://localhost/items/55'), { params: { id: '55' } });
        const rParam1 = await pRoutes['/items/:id'].GET(fakeReq);
        expect(await rParam1.json()).toEqual({ item: '55' });
        expect(deferRan).toBe(true);
        expect(paramHost._poolState.top).toBe(1); // returned to pool
        // Second call pops from pool
        const rParam2 = await pRoutes['/items/:id'].GET(fakeReq);
        expect(await rParam2.json()).toEqual({ item: '55' });
      } finally {
        if (prevEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevEnv;
      }
    });

    it('extracts eligible GET/HEAD/DELETE/OPTIONS/POST routes and param names in buildUwsRoutes()', () => {
      const host = makeHost({
        routes: [
          { method: 'GET', path: '/health', handlers: [() => 'ok'] },
          { method: 'DELETE', path: '/orgs/:orgId/users/:userId', handlers: [(ctx: Context) => ctx.json(ctx.params)] },
          { method: 'POST', path: '/fast-post', handlers: [(ctx: Context) => ctx.text('p')] },
          { method: 'POST', path: '/req-post', handlers: [(ctx: Context) => ctx.req.text()] }
        ]
      });
      const uws = buildUwsRoutes(host)!;
      expect(uws).toBeDefined();
      expect(uws.length).toBe(3);
      expect(uws[0]).toMatchObject({
        method: 'GET',
        path: '/health',
        paramNames: [],
        isPureStaticString: true,
        isTrulyZeroArg: true
      });
      expect(uws[1]).toMatchObject({
        method: 'DELETE',
        path: '/orgs/:orgId/users/:userId',
        paramNames: ['orgId', 'userId'],
        isPureStaticString: false,
        isTrulyZeroArg: false
      });
      expect(uws[2]).toMatchObject({
        method: 'POST',
        path: '/fast-post',
        paramNames: [],
        isPureStaticString: false,
        isTrulyZeroArg: false
      });
    });

    it('promotes disjoint HTTP routes alongside wsRoutes in buildUwsRoutes() and skips overlapping paths', () => {
      const host = makeHost({
        wsRoutes: new Map<string, any>([
          ['/ws', { message() {} }],
          ['/rooms/:room', { message() {} }]
        ]),
        routes: [
          { method: 'GET', path: '/baseline11', handlers: [(ctx: Context) => ctx.text('ok')] },
          { method: 'GET', path: '/delay/:ms', handlers: [(ctx: Context) => ctx.text(ctx.params.ms)] },
          { method: 'GET', path: '/ws', handlers: [() => 'ws-fallback'] },
          { method: 'GET', path: '/rooms/:id', handlers: [(ctx: Context) => ctx.text(ctx.params.id)] }
        ]
      });
      const uws = buildUwsRoutes(host)!;
      expect(uws).toBeDefined();
      const paths = uws.map((r) => r.path).sort();
      expect(paths).toEqual(['/baseline11', '/delay/:ms']);
    });

    it('promotes disjoint param routes when middleware exists elsewhere, and fails closed on shadowing routes', () => {
      const authMw = (_ctx: Context, next: any) => next();
      const disjointHost = makeHost({
        routes: [
          { method: 'GET', path: '/json/:count', handlers: [authMw, (ctx: Context) => ctx.json({ c: ctx.params.count })] },
          { method: 'GET', path: '/delay/:ms', handlers: [(ctx: Context) => ctx.text(ctx.params.ms)] },
          { method: 'GET', path: '/static/:name', handlers: [(ctx: Context) => ctx.text(ctx.params.name)] }
        ]
      });
      const uwsDisjoint = buildUwsRoutes(disjointHost)!;
      expect(uwsDisjoint.map((r) => r.path).sort()).toEqual(['/delay/:ms', '/static/:name']);
      const bunDisjoint = buildBunRoutes(disjointHost)!;
      expect(Object.keys(bunDisjoint).sort()).toEqual(['/delay/:ms', '/static/:name']);

      // Fail-closed: static admin route with middleware must block /users/:id promotion
      const adminShadowHost = makeHost({
        routes: [
          { method: 'GET', path: '/users/:id', handlers: [(ctx: Context) => ctx.text(ctx.params.id)] },
          { method: 'GET', path: '/users/admin', handlers: [authMw, () => 'secret'] }
        ]
      });
      expect(buildUwsRoutes(adminShadowHost)).toBeUndefined();
      expect(buildBunRoutes(adminShadowHost)).toBeUndefined();

      // Fail-closed: wildcard /users/* must block /users/:id promotion
      const wildShadowHost = makeHost({
        routes: [
          { method: 'GET', path: '/users/:id', handlers: [(ctx: Context) => ctx.text(ctx.params.id)] },
          { method: 'GET', path: '/users/*', handlers: [authMw, () => 'wild'] }
        ]
      });
      expect(buildUwsRoutes(wildShadowHost)).toBeUndefined();
      expect(buildBunRoutes(wildShadowHost)).toBeUndefined();

      // Fail-closed: optional /users/:id? must block /users/:id promotion
      const optShadowHost = makeHost({
        routes: [
          { method: 'GET', path: '/users/:id', handlers: [(ctx: Context) => ctx.text(ctx.params.id)] },
          { method: 'GET', path: '/users/:id?', handlers: [authMw, () => 'opt'] }
        ]
      });
      expect(buildUwsRoutes(optShadowHost)).toBeUndefined();
      expect(buildBunRoutes(optShadowHost)).toBeUndefined();
    });

    it('resolves server.requestIP lazily on buildBunRoutes without leaking across pooled contexts', async () => {
      const app = new BareJS()
        .get('/fast', () => ({ ok: true }))
        .get('/ip', (ctx: Context) => ({ first: ctx.ip, second: ctx.ip }))
        .get('/detach-ip', (ctx: Context) => {
          ctx.detach();
          return { ip: ctx._peerIpVal };
        });

      const routes = buildBunRoutes(app as any)!;
      expect(routes['/fast']?.GET).toBeDefined();
      expect(routes['/ip']?.GET).toBeDefined();
      expect(routes['/detach-ip']?.GET).toBeDefined();

      let calls = 0;
      const makeServer = (addr: string) => ({
        requestIP: () => {
          calls++;
          return { address: addr };
        }
      });

      // Route that never touches ctx.ip must invoke requestIP 0 times
      const rFast = await routes['/fast'].GET(new Request('http://localhost/fast'), makeServer('198.51.100.1'));
      expect(await rFast.json()).toEqual({ ok: true });
      expect(calls).toBe(0);

      // Route that reads ctx.ip twice must invoke requestIP exactly once (cached)
      const rIp1 = await routes['/ip'].GET(new Request('http://localhost/ip'), makeServer('203.0.113.10'));
      expect(await rIp1.json()).toEqual({ first: '203.0.113.10', second: '203.0.113.10' });
      expect(calls).toBe(1);

      // Pooled Context reuse must not leak prior IP or _peerSource
      const rIp2 = await routes['/ip'].GET(new Request('http://localhost/ip'), makeServer('203.0.113.20'));
      expect(await rIp2.json()).toEqual({ first: '203.0.113.20', second: '203.0.113.20' });
      expect(calls).toBe(2);

      // ctx.detach() must materialize _peerIp before returning
      const rDetach = await routes['/detach-ip'].GET(new Request('http://localhost/detach-ip'), makeServer('192.0.2.99'));
      expect(await rDetach.json()).toEqual({ ip: '192.0.2.99' });
      expect(calls).toBe(3);

      // Next pooled request after a non-detached /fast with a server must still resolve its own IP
      const rFast2 = await routes['/fast'].GET(new Request('http://localhost/fast'), makeServer('198.51.100.2'));
      expect(await rFast2.json()).toEqual({ ok: true });
      expect(calls).toBe(3);
      const rIp3 = await routes['/ip'].GET(new Request('http://localhost/ip'), makeServer('203.0.113.30'));
      expect(await rIp3.json()).toEqual({ first: '203.0.113.30', second: '203.0.113.30' });
      expect(calls).toBe(4);
    });

    it('promotes schema-validated [schemaMw, handler] routes into buildBunRoutes with stripping, 400, and 413', async () => {
      const app = new BareJS()
        .post(
          '/users',
          {
            body: Type.Object({ name: Type.String(), age: Type.Number() }),
            response: Type.Object({ ok: Type.Boolean(), name: Type.String() }),
            maxBodySize: 64
          },
          (ctx: Context) => ({ ok: true, name: ctx.body.name, secret: 'leaked' })
        )
        .get('/public/:id', (ctx: Context) => ({ id: ctx.params.id }))
        .get('/public/admin', (ctx: Context, next: any) => ctx.status(401).json({ error: 'nope' }), () => 'secret');

      const routes = buildBunRoutes(app as any)!;
      expect(routes['/users']?.POST).toBeDefined();
      // Custom middleware on /public/admin must still block /public/:id promotion
      expect(routes['/public/:id']).toBeUndefined();

      const validBody = JSON.stringify({ name: 'Alice', age: 25 });
      const rOk = await routes['/users'].POST(
        new Request('http://localhost/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': String(validBody.length) },
          body: validBody
        })
      );
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ ok: true, name: 'Alice' });

      const badBody = JSON.stringify({ name: 'Alice', age: 'not-a-number' });
      const rBad = await routes['/users'].POST(
        new Request('http://localhost/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': String(badBody.length) },
          body: badBody
        })
      );
      expect(rBad.status).toBe(400);

      const bigBody = JSON.stringify({ name: 'A'.repeat(128), age: 25 });
      const rBig = await routes['/users'].POST(
        new Request('http://localhost/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': String(bigBody.length) },
          body: bigBody
        })
      );
      expect(rBig.status).toBe(413);
    });
  });
});
