import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { BareJS } from '../src/core/bare';
import { TRUSTED_FRAMING } from '../src/core/context';
import { buildUwsRoutes } from '../src/core/native-routes';
import { serveUws } from '../src/runtime/uws';
import { idempotency } from '../src/security/idempotency';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import { redisStore } from '../src/security/store';
import { compress } from '../src/utils/compress';
import { generateOpenAPISpec } from '../src/utils/openapi';
import { createQueue } from '../src/utils/queue';
import { staticFile } from '../src/utils/static';
import { memoryStore, toIdempotencyStore } from '../src/utils/store';

const BIG = { a: 'x'.repeat(5000) };

function uwsHarness(app: any) {
  const routes: Record<string, Function> = {};
  const uwsApp: any = { any: () => uwsApp, ws: () => uwsApp, listen: (_h: any, _p: any, cb: Function) => cb({}) };
  for (const m of ['get', 'head', 'del', 'options', 'post', 'put', 'patch']) {
    uwsApp[m] = (p: string, fn: Function) => { routes[`${m} ${p}`] = fn; return uwsApp; };
  }
  const uwsRoutes = buildUwsRoutes(app);
  serveUws(
    { port: 0, hostname: 'x', reusePort: false, maxRequestBodySize: 1e6, uwsRoutes, fetch: (r: Request) => app.fetch(r) } as any,
    { App: () => uwsApp, us_socket_local_port: () => 1, us_listen_socket_close() {} }
  );
  const call = (route: string, headers: Record<string, string> = {}, body?: string) => {
    const out = { status: '200 OK', headers: {} as Record<string, string>, body: undefined as any };
    let onData: Function | undefined;
    const res: any = {
      writeStatus: (s: string) => { out.status = s; return res; },
      writeHeader: (k: string, v: string) => { out.headers[k] = v; return res; },
      end: (d: any) => { out.body = d; return res; },
      cork: (fn: Function) => fn(),
      onAborted() {},
      onData: (fn: Function) => { onData = fn; },
      getRemoteAddressAsText: () => Buffer.from('1.1.1.1')
    };
    const all: Record<string, string> = { host: 'h', ...headers };
    routes[route]!(res, {
      getMethod: () => route.split(' ')[0], getUrl: () => route.split(' ')[1], getQuery: () => '',
      getHeader: (k: string) => all[k] ?? '', getParameter: () => '',
      forEach: (fn: Function) => { for (const k in all) fn(k, all[k]); }
    });
    if (body !== undefined) onData!(new TextEncoder().encode(body).buffer, true);
    return out;
  };
  return { call, tier1: (uwsRoutes ?? []).map((r) => `${r.method} ${r.path}`) };
}

describe('uWebSockets.js Tier 1 parity', () => {
  it('only promotes handlers that stay within the UwsContext API', () => {
    const helper = (c: any) => c.json({ user: c.cookies.sid });
    const app: any = new BareJS();
    app.get('/helper', (ctx: any) => helper(ctx));
    app.get('/alias', (ctx: any) => { const c = ctx; return helper(c); });
    app.get('/object', (ctx: any) => helper({ ...ctx }));
    app.get('/unknown', (ctx: any) => ctx.json({ t: ctx.tenant }));
    app.get('/destructured', ({ json }: any) => json({}));
    app.get('/plain', (ctx: any) => ctx.status(201).json({ id: ctx.params.id, q: ctx.query.q }));
    app.post('/raw', (ctx: any) => ctx.text(ctx.rawText()));
    expect(uwsHarness(app).tier1).toEqual(['GET /plain', 'POST /raw']);
  });

  it('reads request headers with getHeader() on every engine', async () => {
    const helper = (_c: any) => 'done';
    const app: any = new BareJS();
    app.get('/plain', (ctx: any) => ctx.json([ctx.getHeader('X-T') ?? null, ctx.header('x-none') ?? null]));
    app.get('/helper', (ctx: any) => { helper(ctx); return ctx.json([ctx.getHeader('X-T') ?? null, ctx.header('x-none') ?? null]); });
    const { call, tier1 } = uwsHarness(app);
    expect(tier1).toEqual(['GET /plain']);
    expect(JSON.parse(String(call('get /plain', { 'x-t': 'v' }).body))).toEqual(['v', null]);
    for (const path of ['/plain', '/helper']) {
      const res = await app.fetch(new Request(`http://h${path}`, { headers: { 'x-t': 'v' } }));
      expect(await res.json()).toEqual(['v', null]);
    }
  });

  it('enforces the rawText()/rawBytes() limit', () => {
    const app: any = new BareJS();
    app.post('/t', (ctx: any) => ctx.text(ctx.rawText(10)));
    app.post('/b', (ctx: any) => ctx.json({ n: ctx.rawBytes(10).byteLength }));
    const { call } = uwsHarness(app);
    expect(call('post /t', {}, 'y'.repeat(11)).status).toBe('413 Payload Too Large');
    expect(call('post /b', {}, 'y'.repeat(11)).status).toBe('413 Payload Too Large');
    expect(call('post /t', {}, 'y'.repeat(10)).body).toBe('y'.repeat(10));
  });

  it('compress() follows no-transform and weakens strong ETags', () => {
    const app: any = new BareJS();
    const gz = compress({ encodings: ['gzip'] });
    app.get('/nt', gz, (ctx: any) => ctx.setHeader('cache-control', 'public, No-Transform').setHeader('etag', '"s"').json({ a: 'x'.repeat(5000) }));
    app.get('/ok', gz, (ctx: any) => ctx.setHeader('etag', '"s"').json({ a: 'x'.repeat(5000) }));
    const { call } = uwsHarness(app);
    const nt = call('get /nt', { 'accept-encoding': 'gzip' });
    expect(nt.headers['content-encoding']).toBeUndefined();
    expect(nt.headers['etag']).toBe('"s"');
    const ok = call('get /ok', { 'accept-encoding': 'gzip' });
    expect(ok.headers['content-encoding']).toBe('gzip');
    expect(ok.headers['etag']).toBe('W/"s"');
    expect(ok.headers['vary']).toBe('Accept-Encoding');
  });

  it('rejects inline PEM and byte TLS material', () => {
    const serve = (tls: any) => () => serveUws({ port: 0, hostname: 'x', reusePort: false, maxRequestBodySize: 1, tls, fetch: () => new Response('') } as any, {});
    expect(serve({ key: '-----BEGIN PRIVATE KEY-----', cert: '/c.pem' })).toThrow(/file path for tls\.key/);
    expect(serve({ key: '/k.pem', cert: new Uint8Array(3) })).toThrow(/file path for tls\.cert/);
  });
});

describe('compress() on JSON routes', () => {
  const gunzip = async (r: Response) => JSON.parse(await new Response(r.body!.pipeThrough(new DecompressionStream('gzip') as any)).text());

  it('keeps status, headers, cookies and skip rules without reading the Response back', async () => {
    const app: any = new BareJS();
    const gz = compress({ encodings: ['gzip'] });
    app.get('/ctx', gz, (ctx: any) => ctx.status(201).setHeader('vary', 'Origin').setHeader('etag', '"s"').setCookie('a', '1').json(BIG));
    app.get('/obj', gz, (ctx: any) => { ctx.setHeader('x-a', '1'); ctx.setCookie('b', '2'); return BIG; });
    app.get('/nt', gz, (ctx: any) => ctx.setHeader('cache-control', 'no-transform').json(BIG));
    app.get('/small', gz, (ctx: any) => ctx.json({ ok: 1 }));
    app.get('/changed', gz, async (ctx: any) => { ctx.json(BIG); return new Response(JSON.stringify({ b: 'y'.repeat(5000) }), { headers: { 'content-type': 'application/json' } }); });
    app.head('/ctx', gz, (ctx: any) => ctx.json(BIG));
    const get = (p: string, method = 'GET') => app.fetch(new Request(`http://l${p}`, { method, headers: { 'accept-encoding': 'gzip' } }));

    const a = await get('/ctx');
    expect([a.status, a.headers.get('content-encoding'), a.headers.get('etag'), a.headers.get('vary')]).toEqual([201, 'gzip', 'W/"s"', 'Origin, Accept-Encoding']);
    expect(a.headers.get('set-cookie')).toContain('a=1');
    expect(a.headers.get('content-type')).toContain('application/json');
    expect(await gunzip(a)).toEqual(BIG);

    const b = await get('/obj');
    expect([b.headers.get('content-encoding'), b.headers.get('x-a')]).toEqual(['gzip', '1']);
    expect(b.headers.get('set-cookie')).toContain('b=2');
    expect(await gunzip(b)).toEqual(BIG);

    const nt = await get('/nt');
    expect(nt.headers.get('content-encoding')).toBeNull();
    expect(await nt.json()).toEqual(BIG);
    expect(await (await get('/small')).json()).toEqual({ ok: 1 });
    expect(await gunzip(await get('/changed'))).toEqual({ b: 'y'.repeat(5000) });
    expect((await get('/ctx', 'HEAD')).headers.get('content-encoding')).toBeNull();
  });
});

describe('rawText() / rawBytes() on trusted framing', () => {
  it('reads directly, and still applies the limit', async () => {
    const app: any = new BareJS();
    app.post('/t', async (ctx: any) => ctx.text(await ctx.rawText(10)));
    app.post('/b', async (ctx: any) => ctx.json(Array.from(await ctx.rawBytes(10))));
    const post = (p: string, body: string, trusted: boolean, extra: Record<string, string> = {}) => {
      const req = new Request(`http://l${p}`, { method: 'POST', body, headers: { 'content-length': String(new TextEncoder().encode(body).length), ...extra } });
      if (trusted) (req as any)[TRUSTED_FRAMING] = true;
      return app.fetch(req);
    };
    for (const trusted of [true, false]) {
      expect(await (await post('/t', 'héllo', trusted)).text()).toBe('héllo');
      expect(await (await post('/b', 'ab', trusted)).json()).toEqual([97, 98]);
      expect(await (await post('/t', '', trusted)).text()).toBe('');
      expect((await post('/t', 'y'.repeat(11), trusted)).status).toBe(413);
      expect((await post('/b', 'y'.repeat(11), trusted)).status).toBe(413);
    }
    // An unusable length falls back to counting bytes
    expect((await post('/t', 'y'.repeat(11), true, { 'content-length': 'abc' })).status).toBe(413);
  });
});

describe('idempotency() never runs a repeated key twice', () => {
  const redis = () => {
    const m = new Map<string, string>();
    return redisStore({
      get: async (k: string) => m.get(k) ?? null,
      set: async (k: string, v: string, _px: any, _ttl: any, nx?: string) => (nx && m.has(k) ? null : (m.set(k, v), 'OK')),
      del: async (k: string) => m.delete(k)
    });
  };
  const variants: Array<[string, (o?: any) => any]> = [
    ['memory', (o) => idempotency(o)],
    ['BareStore', (o) => idempotency({ store: toIdempotencyStore(memoryStore()), ...o })],
    ['redisStore', (o) => idempotency({ store: redis(), ...o })],
    ['edge', (o) => edgeIdempotency(o)]
  ];

  for (const [name, make] of variants) {
    const setup = (opts?: any) => {
      let runs = 0;
      const mw = make(opts);
      const app: any = new BareJS();
      const handler = async (ctx: any) => ctx.json({ run: ++runs, amt: (await ctx.jsonBody())?.amt });
      if (name === 'edge') app.post('/pay', (ctx: any) => mw(ctx, () => handler(ctx)));
      else app.post('/pay', mw, handler);
      const pay = async (amt: number, headers: Record<string, string> = {}) => {
        const r: Response = await app.fetch(new Request('http://l/pay', {
          method: 'POST', body: JSON.stringify({ amt }),
          headers: { 'content-type': 'application/json', 'idempotency-key': 'k', ...headers }
        }));
        const body: any = await r.json();
        return [r.status, body.code ?? body];
      };
      return { pay, runs: () => runs };
    };

    it(`${name}: replays the same request and refuses a different body`, async () => {
      const { pay, runs } = setup();
      expect(await pay(1)).toEqual([200, { run: 1, amt: 1 }]);
      expect(await pay(1)).toEqual([200, { run: 1, amt: 1 }]);
      expect(await pay(2)).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
      expect(runs()).toBe(1);
    });

    it(`${name}: a changed cookie is refused by default and allowed with scopeCookies`, async () => {
      const strict = setup();
      await strict.pay(1, { cookie: 'sid=A; _ga=1' });
      expect(await strict.pay(1, { cookie: 'sid=A; _ga=2' })).toEqual([409, 'IDEMPOTENCY_SCOPE_MISMATCH']);
      expect(await strict.pay(1)).toEqual([409, 'IDEMPOTENCY_SCOPE_MISMATCH']);
      expect(strict.runs()).toBe(1);

      const scoped = setup({ scopeCookies: ['sid'] });
      await scoped.pay(1, { cookie: 'sid=A; _ga=1' });
      expect(await scoped.pay(1, { cookie: '_ga=2; sid=A' })).toEqual([200, { run: 1, amt: 1 }]);
      expect(await scoped.pay(1, { cookie: 'sid=B' })).toEqual([200, { run: 2, amt: 1 }]);
    });

    it(`${name}: concurrent duplicates run once`, async () => {
      const { pay, runs } = setup();
      const out = await Promise.all([pay(1), pay(1), pay(1)]);
      expect(runs()).toBe(1);
      expect(out.filter((r) => r[0] === 200).length).toBeGreaterThanOrEqual(1);
    });
  }
});

describe('queue crash recovery', () => {
  it('re-runs jobs that were running, and dead-letters one that is out of attempts', async () => {
    const store = memoryStore();
    const q1 = createQueue({ concurrency: 2, store });
    q1.process('j', () => new Promise(() => {}));
    q1.enqueue('j', 'a');
    q1.enqueue('j', 'last-try', { retries: 0 });
    q1.enqueue('j', 'b');
    await new Promise((r) => setTimeout(r, 20));

    const seen: string[] = [];
    const q2 = createQueue({ store });
    q2.process('j', (p: any) => { seen.push(p); });
    expect(await q2.restore()).toBe(3);
    await q2.drain();
    expect(seen.sort()).toEqual(['a', 'b']);
    expect(q2.deadLetter().map((d) => d.payload)).toEqual(['last-try']);
  });
});

describe('Zod 3 and Zod 4 schemas', () => {
  it('coerces wrapped query fields and describes them in OpenAPI', async () => {
    const app: any = new BareJS();
    const query = z.object({
      page: z.number().int().min(1).default(1),
      on: z.boolean().optional(),
      ids: z.array(z.number()).optional(),
      any: z.union([z.number(), z.string()]).optional(),
      pre: z.preprocess((v) => v, z.number()).optional(),
      twice: z.number().transform((n) => n * 2).optional()
    }).refine(() => true);
    app.get('/q', { query }, (ctx: any) => ctx.query);
    const r = await app.request('/q?page=2&on=true&ids=1&ids=2&any=x&pre=3&twice=4');
    expect(await r.json()).toEqual({ page: 2, on: true, ids: [1, 2], any: 'x', pre: 3, twice: 8 });
    expect((await app.request('/q?page=nope')).status).toBe(400);

    const dated = z.object({ at: z.date(), role: z.enum(['a', 'b']), n: z.number().int().min(1).max(5), s: z.string().min(2).email().nullable(), l: z.literal('x'), r: z.array(z.string()) });
    app.get('/d', { query: dated }, () => 'ok');
    const params = generateOpenAPISpec(app.routes).paths['/d'].get.parameters;
    const byName = Object.fromEntries(params.map((p: any) => [p.name, p.schema]));
    expect(byName).toEqual({
      at: { type: 'string', format: 'date-time' },
      role: { type: 'string', enum: ['a', 'b'] },
      n: { type: 'integer', minimum: 1, maximum: 5 },
      s: { anyOf: [{ type: 'string', minLength: 2, format: 'email' }, { type: 'null' }] },
      l: { const: 'x' },
      r: { type: 'array', items: { type: 'string' } }
    });
  });
});

describe('staticFile() ranges', () => {
  it('sends the full file for If-Range and multi-range requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-range-'));
    try {
      writeFileSync(join(dir, 'f.txt'), '0123456789');
      const app: any = new BareJS();
      app.get('/*', staticFile(dir));
      const get = async (headers: Record<string, string>) => {
        const r = await app.fetch(new Request('http://l/f.txt', { headers }));
        return [r.status, await r.text()];
      };
      expect(await get({ range: 'bytes=5-' })).toEqual([206, '56789']);
      expect(await get({ range: 'bytes=5-', 'if-range': '"old"' })).toEqual([200, '0123456789']);
      expect(await get({ range: 'bytes=0-1,4-5' })).toEqual([200, '0123456789']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
