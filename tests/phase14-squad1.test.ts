import { describe, it, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
import { BareJS, Context } from '../src/core/bare';
import { buildBunRoutes, buildUwsRoutes } from '../src/core/native-routes';
import { isValidHostHeader, isTrustedProxyIp } from '../src/core/proxy-ip';
import { BARE_CONFIG, initConfig } from '../src/core/config';
import { staticFile } from '../src/utils/static';

describe('Phase 14 Squad 1 — Exhaustive Audit Fixes (F1-F19)', () => {
  it('F1: async ctx.defer() does not recycle ctx to pool before defer settles (normal, compact, options, static, 404)', async () => {
    // 1. Concurrent requests with poolSize=1: async defer reads ctx.store & ctx.params safely without UAF
    const app = new BareJS({ poolSize: 1 });
    const observed: string[] = [];
    app.get('/work/:id', (ctx) => {
      const id = ctx.params.id;
      ctx.set('tag', `req-${id}`);
      ctx.defer(async () => {
        await sleep(20);
        observed.push(`${id}:${ctx.get('tag')}:${ctx.params.id}`);
      });
      return { id };
    });

    const [r1, r2] = await Promise.all([
      app.request('/work/A'),
      app.request('/work/B')
    ]);
    expect(await r1.json()).toEqual({ id: 'A' });
    expect(await r2.json()).toEqual({ id: 'B' });
    expect(observed.sort()).toEqual(['A:req-A:A', 'B:req-B:B']);

    // 2. Compact emit (>16 routes) also awaits async defer before recycling
    const bigApp = new BareJS({ poolSize: 1 });
    let compactObserved = '';
    for (let i = 0; i < 18; i++) {
      bigApp.get(`/r${i}`, (ctx) => {
        ctx.set('k', `v${i}`);
        ctx.defer(async () => {
          await sleep(10);
          compactObserved = String(ctx.get('k'));
        });
        return { i };
      });
    }
    const rCompact = await bigApp.request('/r17');
    expect(rCompact.status).toBe(200);
    expect(compactObserved).toBe('v17');

    // 3. optionsFallback awaits async defer before resolving
    const optApp = new BareJS({ poolSize: 1 });
    let optDeferDone = false;
    optApp.use((ctx, next) => {
      ctx.defer(async () => {
        await sleep(15);
        optDeferDone = true;
      });
      if (ctx.req.method === 'OPTIONS') return new Response(null, { status: 204 });
      return next();
    });
    optApp.get('/ping', () => 'ok');
    const optRes = await optApp.request('/missing-opt', { method: 'OPTIONS' });
    expect(optRes.status).toBe(204);
    expect(optDeferDone).toBe(true);

    // 4. staticFallback awaits async defer before resolving (both hit and 404)
    const dir = mkdtempSync(join(tmpdir(), 'bare-f1-static-'));
    try {
      writeFileSync(join(dir, 'hello.txt'), 'hi');
      const staticApp = new BareJS({ poolSize: 1 });
      const staticDeferEvents: string[] = [];
      staticApp.use((ctx, next) => {
        const p = new URL(ctx.req.url).pathname;
        ctx.defer(async () => {
          await sleep(10);
          staticDeferEvents.push(p);
        });
        return next();
      });
      staticApp.use(staticFile(dir));
      staticApp.get('/api', () => 'api');

      const sHit = await staticApp.request('/hello.txt');
      expect(sHit.status).toBe(200);
      expect(staticDeferEvents).toContain('/hello.txt');

      const sMiss = await staticApp.request('/nope.txt');
      expect(sMiss.status).toBe(404);
      expect(staticDeferEvents).toContain('/nope.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F2: nested ctx.defer() drains cleanly (sync & async, capped at 32) and never leaks to recycled ctx', async () => {
    const order: string[] = [];
    const app = new BareJS({ poolSize: 1 });
    app.get('/nested', (ctx) => {
      ctx.defer(() => {
        order.push('outer');
        ctx.defer(async () => {
          await sleep(5);
          order.push('inner-async');
          ctx.defer(() => {
            order.push('deep-sync');
          });
        });
      });
      return 'ok';
    });
    app.get('/clean', () => 'clean');

    expect((await app.request('/nested')).status).toBe(200);
    expect(order).toEqual(['outer', 'inner-async', 'deep-sync']);

    // Next request reuses pooled ctx — must not re-run any stale defers
    order.length = 0;
    expect((await app.request('/clean')).status).toBe(200);
    expect(order).toEqual([]);

    // Infinite recursive defer terminates cleanly at cap (32 rounds) and clears _defers
    const ctx = new Context();
    let rounds = 0;
    const recurse = () => {
      rounds++;
      ctx.defer(recurse);
    };
    ctx.defer(recurse);
    await ctx._runDefers();
    expect(rounds).toBe(32);
    expect(ctx._defers).toBeUndefined();
  });

  it('F3: explicit HEAD returning 404 never re-dispatches as GET, and HEAD->GET fallback avoids double notFound/logging', async () => {
    let getCalls = 0;
    let headCalls = 0;
    let notFoundCalls = 0;
    const logs: Array<{ method: string; path: string; status: number }> = [];

    const app = new BareJS()
      .useLog({
        enabled: true,
        onLog: (e) => logs.push({ method: e.method, path: e.path, status: e.status })
      })
      .setNotFound(() => {
        notFoundCalls++;
        return { status: 404, message: 'Not Found' };
      })
      .head('/items/:id', (ctx) => {
        headCalls++;
        return ctx.status(404).text('head missing');
      })
      .get('/items/:id', () => {
        getCalls++;
        return 'secret-get-body';
      })
      .get('/only-get', () => 'hello-get');

    // 1. Explicit HEAD returning 404 MUST NOT call GET
    const rHead404 = await app.request('/items/99', { method: 'HEAD' });
    expect(rHead404.status).toBe(404);
    expect(await rHead404.text()).toBe('');
    expect(headCalls).toBe(1);
    expect(getCalls).toBe(0);
    expect(notFoundCalls).toBe(0);
    expect(logs.length).toBe(1);

    // 2. Implicit HEAD -> GET fallback calls GET once, notFound 0 times, logs ONCE
    logs.length = 0;
    const rAutoHead = await app.request('/only-get', { method: 'HEAD' });
    expect(rAutoHead.status).toBe(200);
    expect(await rAutoHead.text()).toBe('');
    expect(notFoundCalls).toBe(0);
    expect(logs.length).toBe(1);

    // 3. Truly missing HEAD calls notFound ONCE and logs ONCE
    logs.length = 0;
    const rMissingHead = await app.request('/totally-missing', { method: 'HEAD' });
    expect(rMissingHead.status).toBe(404);
    expect(await rMissingHead.text()).toBe('');
    expect(notFoundCalls).toBe(1);
    expect(logs.length).toBe(1);
  });

  it('F4: onResponse hook errors delegate to app.onError with safe 500 fallback', async () => {
    // 1. Delegates to custom app.onError
    const app1 = new BareJS()
      .onError((err, ctx) => ctx.status(502).json({ caught: err.message, path: new URL(ctx.req.url).pathname }))
      .onResponse(() => {
        throw new Error('res-hook-boom');
      })
      .get('/ok', () => ({ ok: true }));

    const r1 = await app1.request('/ok');
    expect(r1.status).toBe(502);
    expect(await r1.json()).toEqual({ caught: 'res-hook-boom', path: '/ok' });

    // 2. Async onResponse rejection + throwing onError falls back to 500 safely
    const app2 = new BareJS()
      .onError(() => {
        throw new Error('error-handler-also-broke');
      })
      .onResponse(async () => {
        await sleep(5);
        throw new Error('async-res-hook-fail');
      })
      .get('/ok', () => 'ok');

    const r2 = await app2.request('/ok');
    expect(r2.status).toBe(500);
  });

  it('F5: buildBunRoutes waits for async ctx.defer()', async () => {
    const app = new BareJS({ poolSize: 1 });
    let deferDone = false;
    const seen: string[] = [];
    app.get('/native/:id', (ctx) => {
      const id = ctx.params.id;
      ctx.set('owner', id);
      ctx.defer(async () => {
        await sleep(20);
        deferDone = true;
        seen.push(`${id}:${ctx.get('owner')}`);
      });
      return ctx.json({ id });
    });

    const bunRoutes = buildBunRoutes(app as any)!;
    expect(bunRoutes['/native/:id']?.GET).toBeDefined();
    const mkReq = (id: string) => Object.assign(new Request(`http://localhost/native/${id}`), { params: { id } });

    // 1. Single request: the reply waits for the async defer
    const rSingle = await bunRoutes['/native/:id'].GET(mkReq('0'));
    expect(await rSingle.json()).toEqual({ id: '0' });
    expect(deferDone).toBe(true);

    // 2. Concurrent requests: ctx state stays isolated during async defers (no UAF)
    seen.length = 0;
    const [r1, r2] = await Promise.all([
      bunRoutes['/native/:id'].GET(mkReq('1')),
      bunRoutes['/native/:id'].GET(mkReq('2'))
    ]);
    expect(await r1.json()).toEqual({ id: '1' });
    expect(await r2.json()).toEqual({ id: '2' });
    expect(seen.sort()).toEqual(['1:1', '2:2']);
  });

  it('F6: route override with middleware deletes stale native entry in buildBunRoutes and buildUwsRoutes', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const authMw = (ctx: Context, next: () => any) => {
        if (ctx.req.headers.get('authorization') !== 'Bearer secret') {
          return ctx.status(401).json({ error: 'unauthorized' });
        }
        return next();
      };

      const app = new BareJS();
      app.get('/secret', () => 'public-stale');
      app.get('/secret', authMw, () => 'private-protected');
      app.get('/open', () => 'open');

      const bunRoutes = buildBunRoutes(app as any)!;
      expect(bunRoutes['/open']?.GET).toBeDefined();
      expect(bunRoutes['/secret']).toBeUndefined();

      const uwsRoutes = buildUwsRoutes(app as any)!;
      expect(uwsRoutes.some((r) => r.path === '/open')).toBe(true);
      expect(uwsRoutes.some((r) => r.path === '/secret')).toBe(false);

      // Verify live server enforces authMw instead of serving stale native route
      const srv = app.listen(0, '127.0.0.1');
      for (let i = 0; i < 40 && !srv.port; i++) await sleep(10);
      await sleep(20);
      try {
        const unauth = await fetch(`http://127.0.0.1:${srv.port}/secret`);
        expect(unauth.status).toBe(401);
        const authed = await fetch(`http://127.0.0.1:${srv.port}/secret`, {
          headers: { authorization: 'Bearer secret' }
        });
        expect(authed.status).toBe(200);
        expect(await authed.text()).toBe('private-protected');
      } finally {
        await app.stop(true);
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('F7: buildBunRoutes never answers HEAD from a static GET when an explicit HEAD route exists', async () => {
    // Without a HEAD entry Bun would use the GET one, so it must be there and run the guard
    const expectGuarded = async (entry: any) => {
      const res = await entry(new Request('http://localhost/data', { method: 'HEAD' }));
      expect(res.status).toBe(403);
    };
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const guardMw = (ctx: Context, next: () => any) => {
        if (!ctx.req.headers.get('x-key')) return ctx.status(403).text('');
        return next();
      };

      // Order 1: GET first, then guarded HEAD
      const app1 = new BareJS();
      app1.get('/data', () => 'static-get');
      app1.head('/data', guardMw, (ctx) => ctx.status(200).text(''));
      const r1 = buildBunRoutes(app1 as any)!;
      expect(r1['/data']?.GET).toBeInstanceOf(Response);
      await expectGuarded(r1['/data']?.HEAD);

      // Order 2: guarded HEAD first, then static GET
      const app2 = new BareJS();
      app2.head('/data', guardMw, (ctx) => ctx.status(200).text(''));
      app2.get('/data', () => 'static-get');
      const r2 = buildBunRoutes(app2 as any)!;
      expect(r2['/data']?.GET).toBeInstanceOf(Response);
      await expectGuarded(r2['/data']?.HEAD);
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('F8: zero-arg generator and iterator-returning handlers stream properly in production buildBunRoutes', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      function* makeIter() {
        yield 'chunk1-';
        yield null;
        yield 'chunk2';
      }
      const app = new BareJS();
      app.get('/gen-sync', function* () {
        yield 'a';
        yield 'b';
      });
      app.get('/gen-async', async function* () {
        await sleep(1);
        yield 'x';
        yield 'y';
      });
      app.get('/arrow-iter', () => makeIter());

      const bunRoutes = buildBunRoutes(app as any)!;
      const r1 = await bunRoutes['/gen-sync'].GET(new Request('http://localhost/gen-sync'));
      expect(await r1.text()).toBe('ab');
      const r2 = await bunRoutes['/gen-async'].GET(new Request('http://localhost/gen-async'));
      expect(await r2.text()).toBe('xy');
      const r3 = await bunRoutes['/arrow-iter'].GET();
      expect(await r3.text()).toBe('chunk1-chunk2');
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('F9: ctx.jsonBody() strictly parses MIME essence and rejects CORS simple-request spoofed Content-Type', async () => {
    const parseCt = async (ct: string) => {
      const ctx = new Context();
      ctx.req = new Request('http://localhost/test', {
        method: 'POST',
        headers: { 'content-type': ct },
        body: JSON.stringify({ ok: 1 })
      });
      return ctx.jsonBody();
    };

    // Valid JSON MIME types
    expect(await parseCt('application/json')).toEqual({ ok: 1 });
    expect(await parseCt('APPLICATION/JSON; charset=utf-8')).toEqual({ ok: 1 });
    expect(await parseCt('application/problem+json')).toEqual({ ok: 1 });
    expect(await parseCt('application/vnd.api+json; charset=utf-8')).toEqual({ ok: 1 });

    // CORS simple-request bypasses MUST be rejected (return null)
    expect(await parseCt('text/plain; x=application/json')).toBeNull();
    expect(await parseCt('text/plain; application/json')).toBeNull();
    expect(await parseCt('application/x-www-form-urlencoded; foo=application/json')).toBeNull();
    expect(await parseCt('+json')).toBeNull();
    expect(await parseCt('application/+json')).toBeNull();
  });

  it('F10: ctx.ip parses X-Forwarded-For right-to-left under CIDR/IP allowlist to prevent IP spoofing', () => {
    const makeCtx = (trustProxy: boolean | string[], peerIp: string, xff: string) => {
      const ctx = new Context(trustProxy);
      ctx.req = new Request('http://localhost/', { headers: { 'x-forwarded-for': xff } });
      ctx._peerIp = peerIp;
      return ctx;
    };

    // Attacker prepends spoofed 1.2.3.4; real client is 203.0.113.9 behind trusted LB 10.0.0.2
    expect(
      makeCtx(['10.0.0.0/8', '127.0.0.1'], '10.0.0.5', '1.2.3.4, 203.0.113.9, 10.0.0.2').ip
    ).toBe('203.0.113.9');

    // All hops trusted -> falls back to leftmost non-empty
    expect(
      makeCtx(['10.0.0.0/8'], '10.0.0.5', '10.0.0.99, 10.0.0.2').ip
    ).toBe('10.0.0.99');

    // trustProxy === true retains leftmost non-empty for backwards compatibility
    expect(
      makeCtx(true, '10.0.0.5', '1.2.3.4, 203.0.113.9').ip
    ).toBe('1.2.3.4');
  });

  it('F11: streaming JSON body with spoofed small Content-Length aborts early with 413', async () => {
    let chunksPulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled <= 100) {
          controller.enqueue(new Uint8Array(1024).fill(65)); // 1KB chunks
        } else {
          controller.close();
        }
      }
    });

    const app = new BareJS().post('/upload-json', async (ctx) => {
      return await ctx.jsonBody(2048);
    });

    const req = new Request('http://localhost/upload-json', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': '10'
      },
      body: stream,
      duplex: 'half'
    } as any);

    const res = await app.fetch(req);
    expect(res.status).toBe(413);
    // Reader cancelled early — did not pull all 100 chunks!
    expect(chunksPulled).toBeLessThan(10);
  });

  it('F12: Context.onAbort() and signal fire on _triggerAbort() and clean up forwarded listeners on reset()', () => {
    const ac = new AbortController();
    const ctx = new Context();
    ctx.req = new Request('http://localhost/', { signal: ac.signal });

    let fired = 0;
    ctx.onAbort(() => { fired++; });
    expect(ctx.signal.aborted).toBe(false);

    ctx._triggerAbort();
    expect(ctx.signal.aborted).toBe(true);
    expect(fired).toBe(1);

    // Calling _triggerAbort again does not double-fire
    ctx._triggerAbort();
    expect(fired).toBe(1);

    // Forwarded req.signal abort also works and reset() cleans up listener
    const ac2 = new AbortController();
    ctx.reset(new Request('http://localhost/2', { signal: ac2.signal }));
    let fired2 = 0;
    ctx.onAbort(() => { fired2++; });
    expect(ctx._abortCleanup).toBeDefined();
    ctx.reset(new Request('http://localhost/3'));
    expect(ctx._abortCleanup).toBeUndefined();
    ac2.abort();
    expect(fired2).toBe(0);
  });

  it('F13: app.use(prefix, subApp) does not leak derive() globally and never executes derive() twice', async () => {
    let adminDeriveRuns = 0;
    const adminApp = new BareJS()
      .derive(() => {
        adminDeriveRuns++;
        return { role: 'admin' };
      })
      .get('/dash', (ctx) => ({ role: ctx.role }));

    const app = new BareJS()
      .use('/admin', adminApp)
      .get('/public', (ctx) => ({ role: (ctx as any).role ?? null }));

    const rDash = await app.request('/admin/dash');
    expect(await rDash.json()).toEqual({ role: 'admin' });
    expect(adminDeriveRuns).toBe(1);

    const rPub = await app.request('/public');
    expect(await rPub.json()).toEqual({ role: null });
    expect(adminDeriveRuns).toBe(1);

    // Unprefixed plugin propagates derive() to host routes and runs ONCE on both plugin and host routes
    let pluginDeriveRuns = 0;
    const plugin = new BareJS()
      .derive(() => {
        pluginDeriveRuns++;
        return { tenant: 'acme' };
      })
      .get('/from-plugin', (ctx) => ({ tenant: ctx.tenant }));

    const host = new BareJS()
      .use(plugin)
      .get('/from-host', (ctx) => ({ tenant: ctx.tenant }));

    expect(await (await host.request('/from-plugin')).json()).toEqual({ tenant: 'acme' });
    expect(pluginDeriveRuns).toBe(1);

    expect(await (await host.request('/from-host')).json()).toEqual({ tenant: 'acme' });
    expect(pluginDeriveRuns).toBe(2);
  });

  it('F14: No-JIT (--disallow-code-generation-from-strings) finalizes Set/Map, generator Set-Cookie, and custom string Content-Type accurately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-f14-nojit-'));
    try {
      let bundlePath = join(process.cwd(), 'dist/node.js');
      if (typeof (globalThis as any).Bun?.build === 'function') {
        const built = await Bun.build({
          entrypoints: [join(process.cwd(), 'src/core/bare.ts')],
          outdir: dir,
          target: 'node',
          format: 'esm',
          naming: 'bare.mjs'
        });
        expect(built.success).toBe(true);
        bundlePath = join(dir, 'bare.mjs');
      }
      const runnerPath = join(dir, 'run.mjs');
      writeFileSync(
        runnerPath,
        `
        import { BareJS } from ${JSON.stringify(pathToFileURL(bundlePath).href)};
        const app = new BareJS()
          .get('/set', () => new Set([1, 2]))
          .get('/xml', (ctx) => {
            ctx.setHeader('Content-Type', 'application/xml');
            return '<ok/>';
          })
          .get('/gen', (ctx) => {
            ctx.setCookie('sid', 'abc', { path: '/' });
            return (function* () { yield 'p1-'; yield null; yield 'p2'; })();
          });
        const rSet = await app.request('/set');
        const rXml = await app.request('/xml');
        const rGen = await app.request('/gen');
        console.log(JSON.stringify({
          setStatus: rSet.status,
          setBody: await rSet.text(),
          xmlCt: rXml.headers.get('content-type'),
          xmlBody: await rXml.text(),
          genCookie: rGen.headers.get('set-cookie'),
          genBody: await rGen.text()
        }));
      `
      );
      const res = spawnSync(
        'node',
        ['--disallow-code-generation-from-strings', runnerPath],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 15000 }
      );
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
      const out = JSON.parse(res.stdout.trim().split('\n').pop()!);
      expect(out.setStatus).toBe(200);
      expect(out.setBody).toBe('{}');
      expect(out.xmlCt).toBe('application/xml');
      expect(out.xmlBody).toBe('<ok/>');
      expect(out.genCookie).toContain('sid=abc');
      expect(out.genBody).toBe('p1-p2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F15: generatorToResponse skips null/undefined yields without hanging', async () => {
    const app = new BareJS().get('/stream', async function* () {
      yield null;
      yield undefined;
      yield 'hello';
      yield null;
      yield ' world';
      yield undefined;
    });

    const res = await app.request('/stream');
    expect(res.status).toBe(200);
    const text = await Promise.race([
      res.text(),
      sleep(1000).then(() => 'TIMEOUT')
    ]);
    expect(text).toBe('hello world');
  });

  it('F16: app.listen() restart resets shutdownSignal.aborted back to false', async () => {
    const app = new BareJS().get('/ping', () => 'pong');
    app.listen(0);
    expect(app.shutdownSignal.aborted).toBe(false);
    await app.stop(true);
    expect(app.shutdownSignal.aborted).toBe(true);

    let abortedInStart = true;
    app.onStart(() => {
      abortedInStart = app.shutdownSignal.aborted;
    });
    app.listen(0);
    try {
      expect(app.shutdownSignal.aborted).toBe(false);
      expect(abortedInStart).toBe(false);
    } finally {
      await app.stop(true);
    }
  });

  it('F17: app.group() and new BareJS() preserve programmatic initConfig()', () => {
    const prevPort = BARE_CONFIG.port;
    try {
      initConfig({ port: 4321 });
      expect(BARE_CONFIG.port).toBe(4321);

      const app = new BareJS();
      expect(BARE_CONFIG.port).toBe(4321);

      app.group('/api', (g) => {
        g.get('/ok', () => 'ok');
      });
      expect(BARE_CONFIG.port).toBe(4321);
    } finally {
      initConfig({ port: prevPort });
    }
  });

  it('F18: Radix JIT staticKeys > 8 does not collide with literal __H0__ segments or param names', async () => {
    const app = new BareJS();
    for (let i = 0; i < 10; i++) {
      app.get(`/s${i}/__H0__`, () => ({ route: `s${i}` }));
      app.get(`/p${i}/:__H0__`, (ctx) => ({ route: `p${i}`, val: ctx.params['__H0__'] }));
    }

    const rStatic = await app.request('/s5/__H0__');
    expect(rStatic.status).toBe(200);
    expect(await rStatic.json()).toEqual({ route: 's5' });

    const rParam = await app.request('/p7/hello-world');
    expect(rParam.status).toBe(200);
    expect(await rParam.json()).toEqual({ route: 'p7', val: 'hello-world' });
  });

  it('F19: isValidHostHeader validates IPv6 strictly and isTrustedProxyIp normalizes IPv6 case & ::ffff: on both sides', () => {
    // Reject malformed IPv6 Host headers
    expect(isValidHostHeader('[:]')).toBe(false);
    expect(isValidHostHeader('[:::]')).toBe(false);
    expect(isValidHostHeader('[:1]')).toBe(false);
    expect(isValidHostHeader('[1:]')).toBe(false);
    expect(isValidHostHeader('[1::2::3]')).toBe(false);
    expect(isValidHostHeader('[12345::1]')).toBe(false);
    expect(isValidHostHeader('[::ffff:999.0.0.1]')).toBe(false);
    expect(isValidHostHeader('[1:2:3:4:5:6:7:8:9]')).toBe(false);

    // Accept valid IPv6 & IPv4-mapped IPv6 Host headers
    expect(isValidHostHeader('[::1]')).toBe(true);
    expect(isValidHostHeader('[::1]:8080')).toBe(true);
    expect(isValidHostHeader('[::ffff:127.0.0.1]')).toBe(true);
    expect(isValidHostHeader('[::ffff:127.0.0.1]:3000')).toBe(true);
    expect(isValidHostHeader('[2001:db8::1]:443')).toBe(true);

    // isTrustedProxyIp IPv6 case, canonical form, IPv4-mapped normalization on BOTH peerIp & rule, and IPv6 CIDR
    expect(isTrustedProxyIp('2001:DB8::1', ['2001:db8::1'])).toBe(true);
    expect(isTrustedProxyIp('2001:db8::1', ['2001:DB8::1'])).toBe(true);
    expect(isTrustedProxyIp('0:0:0:0:0:0:0:1', ['::1'])).toBe(true);
    expect(isTrustedProxyIp('127.0.0.1', ['::FFFF:127.0.0.1'])).toBe(true);
    expect(isTrustedProxyIp('::FFFF:127.0.0.1', ['127.0.0.1'])).toBe(true);
    expect(isTrustedProxyIp('::FFFF:10.0.0.5', ['10.0.0.0/8'])).toBe(true);
    expect(isTrustedProxyIp('10.0.0.5', ['::ffff:10.0.0.0/8'])).toBe(true);
    expect(isTrustedProxyIp('2001:DB8::abcd', ['2001:db8::/32'])).toBe(true);
    expect(isTrustedProxyIp('2001:db9::1', ['2001:db8::/32'])).toBe(false);
  });
});
