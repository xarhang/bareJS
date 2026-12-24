import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { BareJS } from '../src/core/bare';
import { createQueue } from '../src/utils/queue';
import { memoryStore } from '../src/utils/store';

describe('Enterprise Scale: Distributed Cron, Persistent Queue, Shutdown Signal & No-JIT Fallback', () => {
  it('app.cron() with shared BareStore executes only once per tick across multiple instances', async () => {
    const sharedStore = memoryStore();
    let runs = 0;

    const app1 = new BareJS();
    const app2 = new BareJS();

    app1.cron('sync-metrics', 30, () => {
      runs++;
    }, { store: sharedStore, lockTtlMs: 200 });

    app2.cron('sync-metrics', 30, () => {
      runs++;
    }, { store: sharedStore, lockTtlMs: 200 });

    // Start both cron timers directly via the internal helper by calling listen(0) or awaiting a tick
    // Cron timers start immediately when app.cron() is called.
    await new Promise((r) => setTimeout(r, 85));

    await Promise.all([app1.stop(), app2.stop()]);

    // Lock TTL is 200ms, window is 85ms: across BOTH instances combined, only 1 execution should occur.
    expect(runs).toBe(1);
  });

  it('createQueue({ store }) persists pending jobs and restores them across restarts', async () => {
    const store = memoryStore();

    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => { markFirstStarted = r; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    // Instance 1: concurrency 1, job-1 is in-flight (interrupted by the restart), job-2 and job-3 are pending
    const q1 = createQueue({ concurrency: 1, store, storeKey: 'test:queue:emails' });
    q1.process('email', async (payload: string) => {
      if (payload === 'job-1') {
        markFirstStarted();
        await firstGate;
      }
    });

    q1.enqueue('email', 'job-1');
    q1.enqueue('email', 'job-2');
    q1.enqueue('email', 'job-3');

    await firstStarted;
    await new Promise((r) => setTimeout(r, 15));

    // Simulate a restart: create a brand-new queue backed by the same store
    const processed: string[] = [];
    const q2 = createQueue({ concurrency: 2, store, storeKey: 'test:queue:emails' });
    q2.process('email', async (payload: string) => {
      processed.push(payload);
    });

    const restoredCount = await q2.restore();
    expect(restoredCount).toBe(3);
    await q2.drain();
    expect(processed.sort()).toEqual(['job-1', 'job-2', 'job-3']);

    // Once drained, persisted queue should be empty — another restore should return 0
    const q3 = createQueue({ store, storeKey: 'test:queue:emails' });
    expect(await q3.restore()).toBe(0);

    // Clean up q1
    releaseFirst();
    await q1.drain();
  });

  it('app.shutdownSignal aborts and onDrain runs before onStop during app.stop()', async () => {
    const app = new BareJS();
    const order: string[] = [];

    const signal = app.shutdownSignal;
    expect(signal.aborted).toBe(false);

    signal.addEventListener('abort', () => {
      order.push('shutdownSignal');
    });

    app.onDrain(() => {
      order.push('onDrain');
    });

    app.onStop(() => {
      order.push('onStop');
    });

    await app.stop();

    expect(signal.aborted).toBe(true);
    expect(order).toEqual(['shutdownSignal', 'onDrain', 'onStop']);
  });

  it('automatically falls back to interpreted mode under Node --disallow-code-generation-from-strings', async () => {
    const script = `
      import { BareJS } from './dist/node.js';
      const app = new BareJS();
      app.use((ctx, next) => {
        ctx.setHeader('x-csp-safe', '1');
        return next();
      });
      app.get('/users/:id', {
        response: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      }, (ctx) => ({ id: ctx.params.id, name: 'Alice', passwordHash: 'SECRET' }));
      app.get('/boom', () => { throw new Error('kaboom'); });
      app.onError((err, ctx) => ctx.status(500).json({ handled: err.message }));

      const r1 = await app.request('/users/42');
      const d1 = await r1.json();
      if (r1.status !== 200 || r1.headers.get('x-csp-safe') !== '1' || d1.id !== '42' || d1.passwordHash !== undefined) {
        throw new Error('Route/response-filter failed: ' + JSON.stringify({ status: r1.status, d1 }));
      }
      const r2 = await app.request('/missing');
      if (r2.status !== 404) throw new Error('404 failed: ' + r2.status);
      const r3 = await app.request('/boom');
      const d3 = await r3.json();
      if (r3.status !== 500 || d3.handled !== 'kaboom') throw new Error('Error handler failed: ' + JSON.stringify(d3));
      console.log('NO_JIT_OK');
    `;
    const proc = spawnSync('node', ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const stdout = (proc.stdout || '').trim();
    const stderr = (proc.stderr || '').trim();
    expect(stderr).toBe('');
    expect(proc.status).toBe(0);
    expect(stdout).toBe('NO_JIT_OK');
  });

  it('app.shutdownSignal is already aborted when lazily accessed inside onDrain or after stop()', async () => {
    const app = new BareJS();
    let abortedInDrain = false;

    // Intentionally NEVER access app.shutdownSignal before stop()
    app.onDrain(() => {
      abortedInDrain = app.shutdownSignal.aborted;
    });

    await app.stop();
    expect(abortedInDrain).toBe(true);
    expect(app.shutdownSignal.aborted).toBe(true);
  });

  it('createQueue({ store }) persists and restores delayed jobs ({ delayMs }) across restarts', async () => {
    const store = memoryStore();
    const q1 = createQueue({ store, storeKey: 'test:queue:delayed' });
    q1.enqueue('remind', 'delayed-1', { delayMs: 80 });
    await new Promise((r) => setTimeout(r, 15));

    // Simulate crash/restart before delayMs elapses (stop q1 without running delayed-1)
    const received: string[] = [];
    const q2 = createQueue({ store, storeKey: 'test:queue:delayed' });
    q2.process('remind', async (payload: string) => {
      received.push(payload);
    });

    const restored = await q2.restore();
    expect(restored).toBe(1);
    await q2.drain(2000);
    expect(received).toEqual(['delayed-1']);
    await q1.stop();
  });

  it('createToken({ expiresIn }) and bareAuth({ cookieName }) work end-to-end', async () => {
    const { createToken, bareAuth } = await import('../src/security/auth');
    const SECRET = 'super-secret-key-for-cookie-auth-test-32chars!';
    const token = await createToken({ sub: 'u_99', role: 'admin' }, SECRET, { expiresIn: '15m' });
    const expiredToken = await createToken({ sub: 'u_old' }, SECRET, { expiresIn: -10 });

    const app = new BareJS()
      .get('/me', bareAuth({ secret: SECRET, cookieName: 'session' }), (ctx) => ({
        user: ctx.get('user'),
      }));

    // Cookie auth works when Authorization header is absent
    const okRes = await app.request('/me', { headers: { cookie: `session=${token}` } });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as any;
    expect(body.user.sub).toBe('u_99');
    expect(typeof body.user.exp).toBe('number');

    // Expired token created via expiresIn is rejected
    const expRes = await app.request('/me', { headers: { cookie: `session=${expiredToken}` } });
    expect(expRes.status).toBe(401);
  });

  it('createSingleflight() supports both callable and .do()/.size() on core and edge', async () => {
    const { createSingleflight: coreSf } = await import('../src/security/idempotency');
    const { createSingleflight: edgeSf } = await import('../src/edge');

    for (const createSf of [coreSf, edgeSf]) {
      const sf = createSf();
      let calls = 0;
      const task = async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return 'ok-val';
      };
      const [a, b] = await Promise.all([sf('k1', task), sf.do('k1', task)]);
      expect(a.data).toBe('ok-val');
      expect(b).toBe('ok-val');
      expect(calls).toBe(1);
      expect(sf.size()).toBe(0);
    }
  });

  it('metrics() supports string shorthand and applies explicit prefix to custom counters/gauges', async () => {
    const { metrics } = await import('../src/utils/metrics');
    const m1 = metrics('/prom');
    const app1 = new BareJS().use(m1).get('/ping', () => 'pong');
    await app1.request('/ping');
    const r1 = await app1.request('/prom');
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain('barejs_http_requests_total');

    const m2 = metrics({ path: '/metrics', prefix: 'myapp_' });
    m2.incCounter('orders_total', 'Orders processed');
    m2.setGauge('active_jobs', 'Active jobs', 5);
    const app2 = new BareJS().use(m2);
    const r2 = await app2.request('/metrics');
    const txt2 = await r2.text();
    expect(txt2).toContain('myapp_orders_total 1');
    expect(txt2).toContain('myapp_active_jobs 5');
  });

  it('app.group() preserves Derived and Macros types cleanly without collapsing ctx to any', async () => {
    type IsAny<T> = 0 extends (1 & T) ? true : false;
    type AssertFalse<T extends false> = T;

    const app = new BareJS()
      .derive(() => ({ tenant: 'acme' }))
      .macro({
        requireRole: {
          beforeHandle(ctx, role: string) {
            if (ctx.req.headers.get('x-role') !== role) return ctx.status(403).json({ error: 'Forbidden' });
          },
        },
      })
      .group('/ops', (g) => {
        g.get('/status/:id', { requireRole: 'admin' }, (ctx) => {
          const _ctxNotAny: AssertFalse<IsAny<typeof ctx>> = false;
          const _tenantNotAny: AssertFalse<IsAny<typeof ctx.tenant>> = false;
          void _ctxNotAny;
          void _tenantNotAny;
          return {
            id: ctx.params.id,
            tenant: ctx.tenant,
            ok: true,
          };
        });
      });

    const denied = await app.request('/ops/status/7');
    expect(denied.status).toBe(403);
    const allowed = await app.request('/ops/status/7', { headers: { 'x-role': 'admin' } });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ id: '7', tenant: 'acme', ok: true });
  });

  it('TypeBox FormatRegistry pre-registers standard JSON Schema formats (email, uuid, uri, date-time)', async () => {
    const { Type } = await import('../src/index');
    const app = new BareJS().post('/signup', {
      body: Type.Object({
        email: Type.String({ format: 'email' }),
        id: Type.String({ format: 'uuid' }),
        website: Type.String({ format: 'uri' }),
        createdAt: Type.String({ format: 'date-time' }),
      }),
    }, (ctx) => ({ ok: true, email: ctx.body.email }));

    const okRes = await app.request('/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@cloudledger.io',
        id: '550e8400-e29b-41d4-a716-446655440000',
        website: 'https://cloudledger.io',
        createdAt: '2026-12-04T10:00:00Z',
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, email: 'alice@cloudledger.io' });

    const badRes = await app.request('/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'not-an-email',
        id: '550e8400-e29b-41d4-a716-446655440000',
        website: 'https://cloudledger.io',
        createdAt: '2026-12-04T10:00:00Z',
      }),
    });
    expect(badRes.status).toBe(400);
    const errBody = await badRes.text();
    expect(errBody).not.toContain('Unknown format');
  });

  it('BareEdge supports optional :param? and regex :id{[0-9]+} with fallthrough', async () => {
    const { BareEdge } = await import('../src/edge');
    const app = new BareEdge()
      .get('/quote/:pair?', (ctx) => ctx.json({ pair: ctx.params.pair ?? 'USD-EUR' }))
      .get('/users/:id{[0-9]+}', (ctx) => ctx.json({ kind: 'numeric', id: ctx.params.id }))
      .get('/users/:slug', (ctx) => ctx.json({ kind: 'slug', slug: ctx.params.slug }));

    expect(await (await app.request('/quote')).json()).toEqual({ pair: 'USD-EUR' });
    expect(await (await app.request('/quote/GBP-USD')).json()).toEqual({ pair: 'GBP-USD' });
    expect(await (await app.request('/users/42')).json()).toEqual({ kind: 'numeric', id: '42' });
    expect(await (await app.request('/users/alice')).json()).toEqual({ kind: 'slug', slug: 'alice' });
  });

  it('ctx.sse(AsyncIterable) serializes raw yielded objects and numbers as JSON', async () => {
    const app = new BareJS().get('/ticks', (ctx) =>
      ctx.sse((async function* () {
        yield { seq: 1, status: 'paid' };
        yield 42;
        yield { event: 'done', data: { ok: true } };
      })())
    );
    const res = await app.request('/ticks');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('data: {"seq":1,"status":"paid"}\n\n');
    expect(text).toContain('data: 42\n\n');
    expect(text).toContain('event: done\ndata: {"ok":true}\n\n');
  });

  it('Node --disallow-code-generation-from-strings enforces TypeBox format validation in interpreted fallback', async () => {
    const script = `
      import { BareJS, Type } from './dist/node.js';
      const app = new BareJS().post('/check', {
        body: Type.Object({ email: Type.String({ format: 'email' }) }),
      }, (ctx) => ({ ok: true, email: ctx.body.email }));
      const bad = await app.request('/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email' }),
      });
      if (bad.status !== 400) throw new Error('Expected 400, got ' + bad.status);
      const ok = await app.request('/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com' }),
      });
      if (ok.status !== 200) throw new Error('Expected 200, got ' + ok.status);
      console.log('CSP_FORMAT_OK');
    `;
    const proc = spawnSync('node', ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    expect((proc.stderr || '').trim()).toBe('');
    expect(proc.status).toBe(0);
    expect((proc.stdout || '').trim()).toBe('CSP_FORMAT_OK');
  });

  it('P0 regression: pooled Context clears _rFilter so schema-less ctx.json() is never stripped by a prior route schema', async () => {
    const { Type } = await import('../src/index');
    const app = new BareJS({ poolSize: 1 })
      .post('/quote', {
        response: Type.Object({ fee: Type.Number() }),
      }, () => ({ fee: 10, secret: 'x' }))
      .post('/charge', (ctx) => ctx.status(201).json({ ok: true, paymentId: 'pay_123' }));

    const qRes = await app.request('/quote', { method: 'POST' });
    expect(qRes.status).toBe(200);
    expect(await qRes.json()).toEqual({ fee: 10 });

    // Next request pops the EXACT same pooled Context (poolSize: 1)
    const cRes = await app.request('/charge', { method: 'POST' });
    expect(cRes.status).toBe(201);
    expect(await cRes.json()).toEqual({ ok: true, paymentId: 'pay_123' });
  });

  it('P1 regression: queue.stop() preserves pending immediate and delayed jobs in BareStore across restart', async () => {
    const store = memoryStore();
    let markActive!: () => void;
    const activeStarted = new Promise<void>((r) => { markActive = r; });

    const q1 = createQueue({ concurrency: 1, store, storeKey: 'test:queue:stop-preserve' });
    const inst1Done: string[] = [];
    q1.process('task', async (p: string) => {
      if (p === 'active-1') {
        markActive();
        await new Promise((r) => setTimeout(r, 35));
      }
      inst1Done.push(p);
    });

    q1.enqueue('task', 'active-1');
    q1.enqueue('task', 'pending-2');
    q1.enqueue('task', 'delayed-3', { delayMs: 80 });

    await activeStarted;
    await q1.stop();
    expect(inst1Done).toEqual(['active-1']);

    // Instance 2 restores BOTH pending-2 AND delayed-3!
    const inst2Done: string[] = [];
    const q2 = createQueue({ concurrency: 2, store, storeKey: 'test:queue:stop-preserve' });
    q2.process('task', async (p: string) => {
      inst2Done.push(p);
    });
    const restored = await q2.restore();
    expect(restored).toBe(2);
    await q2.drain(2000);
    expect(inst2Done.sort()).toEqual(['delayed-3', 'pending-2']);
  });

  it('P1 regression: ctx.detach() does not prevent idempotency() from committing cache and releasing lock', async () => {
    const { idempotency } = await import('../src/security/idempotency');
    const { toIdempotencyStore } = await import('../src/utils/store');
    const store = toIdempotencyStore(memoryStore());
    let charges = 0;

    const app = new BareJS().post('/pay', idempotency({ store }), (ctx) => {
      ctx.detach();
      charges++;
      return ctx.status(201).json({ ok: true, chargeNo: charges });
    });

    const r1 = await app.request('/pay', { method: 'POST', headers: { 'Idempotency-Key': 'k-detach-1' } });
    expect(r1.status).toBe(201);
    expect(await r1.json()).toEqual({ ok: true, chargeNo: 1 });

    // 2nd request with same key must get cached response (not 409 stuck lock, not chargeNo: 2)
    const r2 = await app.request('/pay', { method: 'POST', headers: { 'Idempotency-Key': 'k-detach-1' } });
    expect(r2.status).toBe(201);
    expect(await r2.json()).toEqual({ ok: true, chargeNo: 1 });
    expect(charges).toBe(1);
  });

  it('P1 regression: ctx.detach() preserves Context across live TCP Bun.serve({ routes }) native fast-path', async () => {
    const audits: Array<{ expected: string; actual: string | undefined }> = [];
    // No global middleware or schemas -> qualifies for buildBunNativeRoutes() fast-path on live TCP server
    const app = new BareJS({ poolSize: 4 }).get('/native-detach/:id', (ctx) => {
      const expected = ctx.params.id!;
      ctx.set('tag', expected);
      ctx.detach();
      setTimeout(() => {
        audits.push({ expected, actual: ctx.get('tag') });
      }, 15);
      return { ok: true, id: expected };
    });

    const server = app.listen(0, '127.0.0.1');
    try {
      if ((server as any).ready) await (server as any).ready;
      const port = (server as any).port;
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          fetch(`http://127.0.0.1:${port}/native-detach/item-${i}`).then((r) => r.json())
        )
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(audits.length).toBe(20);
      for (const a of audits) {
        expect(a.actual).toBe(a.expected);
      }
    } finally {
      await app.stop();
    }
  });

  it('percent-decodes Unicode/emoji path params safely in BareJS and BareEdge', async () => {
    const { BareEdge } = await import('../src/edge');
    const app = new BareJS().get('/items/:tag', (ctx) => ({ tag: ctx.params.tag }));
    const edge = new BareEdge().get('/items/:tag', (ctx) => ctx.json({ tag: ctx.params.tag }));

    expect(await (await app.request('/items/%F0%9F%9A%80')).json()).toEqual({ tag: '🚀' });
    expect(await (await app.request('/items/hello%20world')).json()).toEqual({ tag: 'hello world' });
    expect(await (await app.request('/items/%E0%A4%A')).json()).toEqual({ tag: '%E0%A4%A' }); // malformed % stays safe
    expect(await (await edge.request('/items/%F0%9F%9A%80')).json()).toEqual({ tag: '🚀' });
  });

  it('app.drain(false) awaits server.stop() so in-flight requests finish BEFORE onStop runs', async () => {
    const events: string[] = [];
    const app = new BareJS()
      .use((ctx, next) => next())
      .get('/slow', async () => {
        events.push('slow:start');
        await new Promise((r) => setTimeout(r, 80));
        events.push('slow:end');
        return { ok: true };
      })
      .onDrain(() => {
        events.push('onDrain');
      })
      .onStop(() => {
        events.push('onStop');
      });

    const server = app.listen(0, '127.0.0.1');
    if ((server as any).ready) await (server as any).ready;
    const port = (server as any).port;

    const reqPromise = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 20));
    await app.drain(false);
    const body = await reqPromise;

    expect(body).toEqual({ ok: true });
    expect(events.indexOf('slow:end')).toBeLessThan(events.indexOf('onStop'));
  });

  it('file(path, { request: ctx.req }) supports HTTP Byte-Range (206 Partial Content & 416)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { file } = await import('../src/utils/file');

    const dir = mkdtempSync(join(tmpdir(), 'bare-file-range-'));
    try {
      const binPath = join(dir, 'clip.bin');
      const payload = new Uint8Array(1024);
      for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
      writeFileSync(binPath, payload);

      const app = new BareJS().get('/clip', (ctx) => file(binPath, { request: ctx.req }));

      const r206 = await app.request('/clip', { headers: { range: 'bytes=10-19' } });
      expect(r206.status).toBe(206);
      expect(r206.headers.get('content-range')).toBe('bytes 10-19/1024');
      expect(r206.headers.get('accept-ranges')).toBe('bytes');
      const slice = new Uint8Array(await r206.arrayBuffer());
      expect(Array.from(slice)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);

      const r416 = await app.request('/clip', { headers: { range: 'bytes=5000-6000' } });
      expect(r416.status).toBe(416);
      expect(r416.headers.get('content-range')).toBe('bytes */1024');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('toSSG() rejects traversal before fetch even on 404 and staticFile() serves index.html & clean URLs', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { toSSG } = await import('../src/utils/ssg');
    const { staticFile } = await import('../src/utils/static');

    const dir = mkdtempSync(join(tmpdir(), 'bare-ssg-clean-'));
    try {
      const contentApp = new BareJS()
        .get('/', (ctx) => ctx.html('<h1>Home</h1>'))
        .get('/docs/intro', (ctx) => ctx.html('<h1>Intro</h1>'));

      // Traversal fails closed even though '/../escape' would 404
      const bad = await toSSG(contentApp, { dir, routes: ['/../escape'] });
      expect(bad.success).toBe(false);

      const ok = await toSSG(contentApp, { dir });
      expect(ok.success).toBe(true);

      const serveApp = new BareJS().use(staticFile(dir));
      const rootRes = await serveApp.request('/');
      expect(rootRes.status).toBe(200);
      expect(await rootRes.text()).toBe('<h1>Home</h1>');

      const cleanRes = await serveApp.request('/docs/intro');
      expect(cleanRes.status).toBe(200);
      expect(await cleanRes.text()).toBe('<h1>Intro</h1>');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Round 8 regressions: MCP native() + -32700, cache Vary isolation, otel thrown spans, JSX attr guard, webhook sha256-prefix, bareTreaty multi-method :id', async () => {
    const { native, bareTreaty } = await import('../src/index');
    const { mcp } = await import('../src/utils/mcp');
    const { cache } = await import('../src/utils/cache');
    const { memoryStore, toCacheStore } = await import('../src/utils/store');
    const { otel } = await import('../src/utils/otel');
    const { jsx, renderToString } = await import('../src/utils/jsx');
    const { verifyWebhook } = await import('../src/utils/webhooks');

    // 1. MCP + native() schema + malformed JSON -32700
    const mcpApp = new BareJS()
      .post('/run', { body: native({ properties: { prompt: { type: 'string' } }, required: ['prompt'] }) }, (ctx) => ({ ok: ctx.body.prompt }))
      .use(mcp({ path: '/mcp' }));
    const listRes = await mcpApp.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    expect(listRes.status).toBe(200);
    const listJson: any = await listRes.json();
    expect(listJson.result.tools.some((t: any) => t.name === 'post_run')).toBe(true);

    const badJsonRes = await mcpApp.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid json'
    });
    expect(badJsonRes.status).toBe(400);
    expect(((await badJsonRes.json()) as any).error.code).toBe(-32700);

    // 2. cache() Vary partitioning (no cross-variant poisoning)
    const cacheApp = new BareJS()
      .use(cache({ cache: toCacheStore(memoryStore()), cacheControl: 'public, max-age=60', vary: 'Accept-Language', wait: true }))
      .get('/loc', (ctx) => ({ lang: ctx.req.headers.get('accept-language') }));
    const en = (await (await cacheApp.request('/loc', { headers: { 'accept-language': 'en' } })).json()) as any;
    const fr = (await (await cacheApp.request('/loc', { headers: { 'accept-language': 'fr' } })).json()) as any;
    expect(en.lang).toBe('en');
    expect(fr.lang).toBe('fr');

    // 3. otel() emits error span on unhandled thrown exception
    const exportedBatches: any[] = [];
    const otelMw = otel({
      url: 'http://otlp.local/v1/traces',
      batchSize: 100,
      flushIntervalMs: 0,
      fetchImpl: (async (_u: any, init: any) => {
        exportedBatches.push(JSON.parse(String(init?.body || '{}')));
        return new Response('{}', { status: 200 });
      }) as typeof fetch
    });
    const otelApp = new BareJS()
      .use(otelMw)
      .get('/boom', () => { throw new Error('kaboom'); });
    const boomRes = await otelApp.request('/boom', {
      headers: { traceparent: '00-22222222222222222222222222222222-2222222222222222-01' }
    });
    expect(boomRes.status).toBe(500);
    await otelMw.flush();
    const spans = exportedBatches.flatMap((b) => b.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? []);
    expect(spans.length).toBe(1);
    expect(spans[0].traceId).toBe('22222222222222222222222222222222');
    expect(spans[0].status.code).toBe(2);

    // 4. JSX dynamic attribute name XSS guard
    const safeHtml = await renderToString(jsx('div', { ['foo" onmouseover="alert(1)']: 'bar', 'data-ok': 'yes', children: 'z' }));
    expect(safeHtml).toBe('<div data-ok="yes">z</div>');

    // 5. verifyWebhook sha256-prefix rejects raw hex without sha256= prefix
    const whApp = new BareJS()
      .post('/hook', verifyWebhook({ secret: 'topsecret', header: 'x-hub-signature-256', format: 'sha256-prefix' }), () => ({ ok: true }));
    const whRes = await whApp.request('/hook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': '0'.repeat(64) },
      body: '{"a":1}'
    });
    expect(whRes.status).toBe(401);

    // 6. bareTreaty multi-method parameterized route type inference + runtime
    const rpcApp = new BareJS()
      .get('/products/:id', (ctx) => ({ id: ctx.params.id, op: 'get' as const }))
      .put('/products/:id', (ctx) => ({ id: ctx.params.id, op: 'put' as const }))
      .delete('/products/:id', (ctx) => ({ id: ctx.params.id, op: 'del' as const }));
    const client = bareTreaty<typeof rpcApp>(rpcApp);
    const g = await client.products({ id: 7 }).get();
    const p = await client.products({ id: 7 }).put();
    const d = await client.products({ id: 7 }).delete();
    expect(g.ok && g.data.op).toBe('get');
    expect(p.ok && p.data.op).toBe('put');
    expect(d.ok && d.data.op).toBe('del');
  });

  it('Round 9 regressions: 204 null-body, HEAD->GET fallback, BareEdge user/mid-opt/group/route, OpenAPI regex path, basicAuth case-insensitive', async () => {
    const { basicAuth, generateOpenAPISpec, Type } = await import('../src/index');
    const { BareEdge } = await import('../src/edge');

    // 1. 204 null-body + HEAD fallback + basicAuth case-insensitive + OpenAPI regex path
    const app = new BareJS()
      .get('/no-content', (ctx) => ctx.status(204).text(''))
      .get('/hello/:id{[0-9]+}', { params: Type.Object({ id: Type.Integer() }) }, (ctx) => ctx.setHeader('x-id', String(ctx.params.id)).text('hi'))
      .get('/basic', basicAuth({ user: 'admin', pass: 'pa:ss' }), () => ({ ok: true }));

    const nc = await app.request('/no-content');
    expect(nc.status).toBe(204);
    expect(await nc.text()).toBe('');

    const hd = await app.request('/hello/42', { method: 'HEAD' });
    expect(hd.status).toBe(200);
    expect(hd.headers.get('x-id')).toBe('42');
    expect(await hd.text()).toBe('');

    const ba = await app.request('/basic', {
      headers: { Authorization: 'basic ' + btoa('admin:pa:ss') }
    });
    expect(ba.status).toBe(200);

    const spec = generateOpenAPISpec((app as any).routes);
    expect(Object.keys(spec.paths)).toContain('/hello/{id}');
    expect(Object.keys(spec.paths)).not.toContain('/hello/{id}{[0-9]+}');

    // 2. BareEdge mid-path optional param + group() + route() + store-backed user + HEAD fallback
    const sub = new BareEdge().get('/ping', () => ({ pong: true }));
    const edge = new BareEdge()
      .get('/:lang?/docs', (ctx) => ({ lang: ctx.params.lang ?? 'en' }))
      .group('/v1', (g) => {
        g.use(async (ctx, next) => {
          ctx.set('user', { sub: 'u1' });
          return next();
        });
        g.get('/me', (ctx) => ({ user: ctx.user }));
      })
      .route('/sub', sub);

    expect(((await (await edge.request('/docs')).json()) as any).lang).toBe('en');
    expect(((await (await edge.request('/fr/docs')).json()) as any).lang).toBe('fr');
    expect(((await (await edge.request('/v1/me')).json()) as any).user.sub).toBe('u1');
    expect(((await (await edge.request('/sub/ping')).json()) as any).pong).toBe(true);
    const edgeHead = await edge.request('/sub/ping', { method: 'HEAD' });
    expect(edgeHead.status).toBe(200);
    expect(await edgeHead.text()).toBe('');
  });

  it('Round 11 regressions: XFF leading comma + ::FFFF: CIDR, in-memory bareClient/bareTreaty AbortSignal, app.use(derivePlugin)', async () => {
    const { bareClient, bareTreaty } = await import('../src/index');

    // 1. XFF leading comma & uppercase ::FFFF: CIDR
    const ipApp = new BareJS()
      .trustProxy(['10.0.0.0/8'])
      .get('/ip', (ctx) => ({ ip: ctx.ip }));
    const r1 = (await (await ipApp.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': ', 198.51.100.2', 'x-real-ip': '5.6.7.8' } }),
      '::FFFF:10.1.2.3'
    )).json()) as any;
    expect(r1.ip).toBe('198.51.100.2');

    // 2. In-memory bareClient(app) / bareTreaty(app) AbortSignal
    const slowApp = new BareJS().get('/slow', async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { done: true };
    });
    const ac = new AbortController();
    ac.abort(new Error('pre-aborted'));
    await expect(bareClient(slowApp).get('/slow', { signal: ac.signal })).rejects.toThrow('pre-aborted');
    const t0 = performance.now();
    await expect(bareTreaty(slowApp).slow.get({ signal: AbortSignal.timeout(40) })).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(200);

    // 3. app.use(derivePlugin) propagates derive() to host routes
    const derivePlugin = new BareJS().derive(() => ({ fromPlugin: 'ok-derived' }));
    const hostApp = new BareJS()
      .use(derivePlugin)
      .get('/host', (ctx) => ({ fromPlugin: ctx.fromPlugin }));
    const hr = (await (await hostApp.request('/host')).json()) as any;
    expect(hr.fromPlugin).toBe('ok-derived');

    // 4. BareEdge setCookie emits each cookie once (no duplicate Set-Cookie) & toSSG blocks backslash traversal
    const { BareEdge } = await import('../src/edge');
    const { toSSG } = await import('../src/utils/ssg');
    const edgeCookieApp = new BareEdge().get('/c', (ctx) => {
      ctx.setCookie('a', '1', { path: '/' });
      ctx.setCookie('b', '2', { path: '/' });
      return ctx.json({ ok: true });
    });
    const cookieRes = await edgeCookieApp.request('/c');
    expect((cookieRes.headers as any).getSetCookie().length).toBe(2);

    const ssgBad = await toSSG(hostApp, { dir: '/tmp/bare-ssg-bs', routes: ['/..\\pwn'] });
    expect(ssgBad.success).toBe(false);
  });
});



