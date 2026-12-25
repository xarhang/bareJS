import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type } from '@sinclair/typebox';
import { BareJS } from '../src/core/bare';
import { cache } from '../src/utils/cache';
import { circuitBreaker } from '../src/security/resilience';
import { compress } from '../src/utils/compress';
import { etag } from '../src/utils/etag';
import { idempotency } from '../src/security/idempotency';
import { memoryStore, toIdempotencyStore } from '../src/utils/store';
import { timeout } from '../src/security/timeout';
import { tracing } from '../src/utils/tracing';
import { schemaValidator } from '../src/security/validators';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pass = (_ctx: any, next: any) => next();

/** The ways in which an app calls built-in middleware from its own. Each must do the same as `direct`. */
const WAYS: Record<string, (make: () => any) => any[]> = {
  direct: (make) => [make()],
  wrapped: (make) => { const mw = make(); return [(ctx: any, next: any) => mw(ctx, next)]; },
  async: (make) => { const mw = make(); return [async (ctx: any, next: any) => { await sleep(1); return await mw(ctx, next); }]; },
  'own next': (make) => { const mw = make(); return [(ctx: any, next: any) => mw(ctx, () => next())]; },
  'own async next': (make) => { const mw = make(); return [(ctx: any, next: any) => mw(ctx, async () => { await sleep(1); return next(); })]; },
  lazy: (make) => { let mw: any; return [(ctx: any, next: any) => (mw ??= make())(ctx, next)]; },
  'behind others': (make) => { const mw = make(); return [pass, (ctx: any, next: any) => mw(ctx, next), async (_ctx: any, next: any) => next(), pass]; },
  'two deep': (make) => { const mw = make(); const one = (ctx: any, next: any) => mw(ctx, next); return [(ctx: any, next: any) => one(ctx, next)]; }
};

const each = (name: string, run: (use: (make: () => any) => any[]) => Promise<void>) => {
  for (const [way, use] of Object.entries(WAYS)) it(`${name}: ${way}`, () => run(use));
};

const quiet = async (run: () => Promise<void>): Promise<string[]> => {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: any[]) => { lines.push(args.join(' ')); };
  try { await run(); } finally { console.warn = original; }
  return lines;
};

const pay = (app: BareJS, key = 'k1', path = '/pay') =>
  app.request(path, { method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' }, body: '{"a":1}' });

describe('built-in middleware that middleware of the app calls', () => {
  for (const [kind, options] of [['memory', () => ({})], ['store', () => ({ store: toIdempotencyStore(memoryStore()) })]] as const) {
    each(`idempotency() with ${kind} runs the handler once`, async (use) => {
      let runs = 0;
      const app = new BareJS();
      app.post('/pay', ...use(() => idempotency(options())), async () => { await sleep(5); return { run: ++runs }; });
      const both = await Promise.all([pay(app), pay(app)]);
      expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
      const again = await pay(app);
      expect(await again.json()).toEqual({ run: 1 });
      expect(again.headers.get('x-idempotent-replayed')).toBe('true');
      expect(runs).toBe(1);
    });

    each(`idempotency() with ${kind} frees the key after an error`, async (use) => {
      let runs = 0;
      const app = new BareJS();
      app.onError(() => new Response('failed', { status: 500 }));
      app.post('/pay', ...use(() => idempotency(options())), () => {
        if (++runs === 1) throw new Error('first');
        return { run: runs };
      });
      expect((await pay(app)).status).toBe(500);
      expect(await (await pay(app)).json()).toEqual({ run: 2 });
      expect(await (await pay(app)).json()).toEqual({ run: 2 });
    });
  }

  each('idempotency() keeps the key while the handler runs after timeout()', async (use) => {
    let runs = 0;
    const app = new BareJS();
    app.post('/pay', ...use(() => idempotency()), ...use(() => timeout(30)), async () => { runs++; await sleep(150); return { runs }; });
    expect((await pay(app)).status).toBe(408);
    expect((await pay(app)).status).toBe(409);
    await sleep(250);
    expect(await (await pay(app)).json()).toEqual({ runs: 1 });
    expect(runs).toBe(1);
  });

  each('timeout()', async (use) => {
    const app = new BareJS();
    let aborted = false;
    app.get('/slow', ...use(() => timeout(30)), async (ctx: any) => { ctx.signal.addEventListener('abort', () => { aborted = true; }); await sleep(300); return 'late'; });
    app.get('/fast', ...use(() => timeout(5000)), () => 'ok');
    expect((await app.request('/slow')).status).toBe(408);
    expect(aborted).toBe(true);
    expect(await (await app.request('/fast')).text()).toBe('ok');
  });

  each('timeout() also covers the middleware after it', async (use) => {
    const app = new BareJS();
    app.get('/', ...use(() => timeout(30)), async (_ctx: any, next: any) => { await sleep(300); return next(); }, () => 'late');
    expect((await app.request('/')).status).toBe(408);
  });

  each('circuitBreaker()', async (use) => {
    let isDown = true;
    let runs = 0;
    const app = new BareJS();
    app.get('/', ...use(() => circuitBreaker({ failureThreshold: 2, resetTimeoutMs: 60 })), () => {
      runs++;
      if (isDown) throw new Error('down');
      return 'up';
    });
    const status = async () => (await app.request('/')).status;
    expect([await status(), await status(), await status(), await status()]).toEqual([500, 500, 503, 503]);
    expect(runs).toBe(2);
    await sleep(90);
    expect(await status()).toBe(500);
    expect(await status()).toBe(503);
    await sleep(90);
    isDown = false;
    expect([await status(), await status()]).toEqual([200, 200]);
  });

  each('etag()', async (use) => {
    const app = new BareJS();
    app.get('/', ...use(() => etag()), (ctx: any) => { ctx.setHeader('x-own', '1'); return { a: 1 }; });
    const first = await app.request('/');
    const tag = first.headers.get('etag')!;
    expect(tag).toBeTruthy();
    expect(first.headers.get('x-own')).toBe('1');
    expect(await first.json()).toEqual({ a: 1 });
    expect((await app.request('/', { headers: { 'if-none-match': tag } })).status).toBe(304);
  });

  each('compress()', async (use) => {
    const app = new BareJS();
    app.get('/', ...use(() => compress()), () => ({ text: 'x'.repeat(5000) }));
    const res = await app.request('/', { headers: { 'accept-encoding': 'gzip' } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const text = await new Response(res.body!.pipeThrough(new DecompressionStream('gzip') as any)).json() as any;
    expect(text.text.length).toBe(5000);
  });

  each('tracing()', async (use) => {
    const spans: any[] = [];
    const app = new BareJS();
    app.get('/', ...use(() => tracing({ onSpan: (span: any) => { spans.push(span); } })), async (ctx: any) => { await sleep(20); ctx.status(201); return 'ok'; });
    app.get('/bad', ...use(() => tracing({ onSpan: (span: any) => { spans.push(span); } })), () => { throw new Error('bad'); });
    expect((await app.request('/')).status).toBe(201);
    expect((await app.request('/bad')).status).toBe(500);
    expect(spans.map((span) => span.status)).toEqual([201, 500]);
    expect(spans[0].durationMs).toBeGreaterThan(10);
  });

  each('a response schema', async (use) => {
    const schema = { response: Type.Object({ id: Type.Number() }) };
    const app = new BareJS();
    const user = { id: 1, password: 'secret' };
    app.get('/plain', ...use(() => schemaValidator(schema)), () => user);
    app.get('/later', ...use(() => schemaValidator(schema)), async () => { await sleep(1); return user; });
    app.get('/json', ...use(() => schemaValidator(schema)), (ctx: any) => ctx.json(user));
    app.get('/guarded', ...use(() => schemaValidator(schema)), circuitBreaker(), () => user);
    app.get('/guarded-async', ...use(() => schemaValidator(schema)), circuitBreaker(), async () => { await sleep(1); return user; });
    for (const path of ['/plain', '/later', '/json', '/guarded', '/guarded-async']) {
      expect(await (await app.request(path)).json()).toEqual({ id: 1 });
    }
  });

  it('without eval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-wrapped-'));
    try {
      let bundle = join(process.cwd(), 'dist/node.js');
      if (typeof (globalThis as any).Bun?.build === 'function') {
        const built = await Bun.build({ entrypoints: [join(process.cwd(), 'src/node.ts')], outdir: dir, target: 'node', format: 'esm', naming: 'bare.mjs', external: ['ws', 'bcryptjs', '@node-rs/argon2', 'uWebSockets.js'] });
        expect(built.success).toBe(true);
        bundle = join(dir, 'bare.mjs');
      }
      writeFileSync(join(dir, 'run.mjs'), `
        const { BareJS, idempotency, timeout, schemaValidator, circuitBreaker } = await import(${JSON.stringify(pathToFileURL(bundle).href)});
        const app = new BareJS();
        const wrap = (mw) => (ctx, next) => mw(ctx, next);
        const response = { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] };
        let runs = 0;
        app.post('/pay', wrap(idempotency()), () => ({ run: ++runs }));
        app.get('/slow', wrap(timeout(30)), async () => { await new Promise((r) => setTimeout(r, 200)); return 'late'; });
        app.get('/user', wrap(schemaValidator({ response })), () => ({ id: 1, password: 'secret' }));
        app.get('/guarded', wrap(schemaValidator({ response })), circuitBreaker(), (ctx) => ctx.json({ id: 1, password: 'secret' }));
        const pay = async () => (await app.request('/pay', { method: 'POST', headers: { 'idempotency-key': 'k' } })).text();
        await pay();
        console.log(JSON.stringify([await pay(), (await app.request('/slow')).status, await (await app.request('/user')).text(), await (await app.request('/guarded')).text()]));
        process.exit();
      `);
      const res = spawnSync('node', ['--disallow-code-generation-from-strings', join(dir, 'run.mjs')], { cwd: process.cwd(), encoding: 'utf8', timeout: 15000 });
      expect(res.stderr).toBe('');
      expect(JSON.parse(res.stdout.trim())).toEqual(['{"run":1}', 408, '{"id":1}', '{"id":1}']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  each('all of them for the whole app, with logging', async (use) => {
    let runs = 0;
    const app = new BareJS();
    app.useLog({ format: 'json', onLog: () => {} });
    for (const make of [() => compress(), () => etag(), () => tracing(), () => circuitBreaker(), () => timeout(1000), () => idempotency()]) {
      app.use(...use(make));
    }
    app.post('/pay', () => ({ run: ++runs, text: 'x'.repeat(3000) }));
    app.get('/', (ctx: any) => { ctx.setCookie('a', '1'); return { text: 'x'.repeat(3000) }; });
    const res = await app.request('/', { headers: { 'accept-encoding': 'gzip' } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('etag')).toBeTruthy();
    expect(res.headers.getSetCookie().length).toBe(1);
    await pay(app);
    expect((await (await pay(app)).json() as any).run).toBe(1);
  });

  each('compress() around timeout() keeps the body of the 408', async (use) => {
    for (const isFirst of [true, false]) {
      const both = [...use(() => timeout(20)), ...use(() => compress({ minSize: 1 } as any))];
      const app = new BareJS();
      app.get('/', ...(isFirst ? both : both.reverse()), async () => { await sleep(100); return 'late'; });
      const res = await app.request('/', { headers: { 'accept-encoding': 'gzip' } });
      expect(res.status).toBe(408);
      const body = res.headers.get('content-encoding') ? res.body!.pipeThrough(new DecompressionStream('gzip') as any) : res.body;
      expect(await new Response(body as any).json()).toEqual({ status: 'error', code: 'REQUEST_TIMEOUT', message: 'Request Timeout' });
    }
  });

  each('defer() runs once, after a handler that is too late', async (use) => {
    const log: string[] = [];
    const app = new BareJS();
    app.get('/', ...use(() => timeout(20)), async (ctx: any) => { ctx.defer(() => { log.push('defer'); }); await sleep(100); log.push('end'); return 'late'; });
    expect((await app.request('/')).status).toBe(408);
    expect(log).toEqual([]);
    await sleep(200);
    expect(log).toEqual(['end', 'defer']);
  });

  it('a limit that applies only under a condition does not reach other requests', async () => {
    const limit = timeout(30);
    const app = new BareJS();
    app.get('/', (ctx: any, next: any) => (ctx.req.headers.get('x-limit') ? limit(ctx, next) : next()), async () => { await sleep(80); return 'done'; });
    const [limited, free] = await Promise.all([app.request('/', { headers: { 'x-limit': '1' } }), app.request('/')]);
    expect(limited.status).toBe(408);
    expect(await free.text()).toBe('done');
  });

  it('does not store a reply of middleware that refused the request', async () => {
    const idem = idempotency();
    let isOpen = false;
    const app = new BareJS();
    app.post('/pay', (ctx: any, next: any) => idem(ctx, next), (_ctx: any, next: any) => (isOpen ? next() : new Response('no', { status: 401 })), () => 'paid');
    expect((await pay(app)).status).toBe(401);
    isOpen = true;
    expect(await (await pay(app)).text()).toBe('paid');
  });

  it('idempotency() runs the function that it gets as `next`', async () => {
    const idem = idempotency();
    let runs = 0;
    const app = new BareJS();
    app.post('/value', (ctx: any) => idem(ctx, async () => ({ run: ++runs }) as any));
    app.post('/bytes', (ctx: any) => idem(ctx, () => new TextEncoder().encode(`run ${++runs}`) as any));
    app.post('/middleware', (ctx: any) => idem(ctx, () => new Response(`run ${++runs}`)), () => 'not reached');
    for (const [path, body] of [['/value', '{"run":1}'], ['/bytes', 'run 2'], ['/middleware', 'run 3']] as const) {
      expect(await (await pay(app, 'k', path)).text()).toBe(body);
      expect(await (await pay(app, 'k', path)).text()).toBe(body);
    }
    // Without a key it only runs the function
    expect(await (await app.request('/value', { method: 'POST' })).json()).toEqual({ run: 4 });
  });

  it('idempotency() warns when it cannot see the reply', async () => {
    const idem = idempotency();
    const app = new BareJS();
    app.post('/pay', async (ctx: any) => (await idem(ctx, () => undefined as any)) ?? 'paid');
    const lines = await quiet(async () => { await pay(app); await pay(app, 'k2'); });
    expect(lines.filter((line) => line.includes('idempotency()')).length).toBe(1);
  });

  it('cache() does not mix up replies that depend on what earlier middleware read', async () => {
    const makeStore = () => {
      const map = new Map<string, Response>();
      return { map, match: async (req: Request) => map.get(req.url)?.clone(), put: async (req: Request, res: Response) => { map.set(req.url, res); } };
    };
    for (const own of [false, true]) {
      const store = makeStore();
      const cached = cache({ cache: store as any, wait: true });
      const wrapped = own ? (ctx: any, next: any) => cached(ctx, () => next()) : (ctx: any, next: any) => cached(ctx, next);
      let lang = '';
      let runs = 0;
      const app = new BareJS();
      app.get('/plain', wrapped, () => Response.json({ run: ++runs }));
      app.get('/lang', (ctx: any, next: any) => { lang = ctx.req.headers.get('accept-language') ?? ''; return next(); }, wrapped, () => Response.json({ lang }));
      await quiet(async () => {
        // The first one is not stored, because what ran before it was not watched
        for (let i = 0; i < 4; i++) await (await app.request('/plain')).text();
        expect(runs).toBe(2);
        for (const value of ['lo', 'en', 'lo', 'de']) {
          expect(await (await app.request('/lang', { headers: { 'accept-language': value } })).json()).toEqual({ lang: value });
        }
      });
    }
  });

  it('ws() refuses middleware, which it would skip', () => {
    const app = new BareJS() as any;
    expect(() => app.ws('/chat', pass, { message() {} })).toThrow('takes one object');
    expect(() => app.ws('/chat', pass)).toThrow('takes one object');
    expect(() => app.ws('/chat', { message() {} })).not.toThrow();
  });
});
