import { describe, it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BareJS, native, typebox, zod, validate, cors, Type, Z, bareClient, bareTreaty } from '../src/index';
import { BareEdge } from '../src/edge';
import { memoryStore, sqliteStore, upstashStore, toCacheStore, toIdempotencyStore } from '../src/utils/store';
import { idempotency } from '../src/security/idempotency';
import { staticFile } from '../src/utils/static';
import { etag } from '../src/utils/etag';
import { compress } from '../src/utils/compress';
import { cache } from '../src/utils/cache';
import { html } from '../src/utils/html';
import { devtools } from '../src/utils/devtools';
import { matchWsRoute } from '../src/core/ws-match';
import { awsLambda } from '../src/adapters/aws-lambda';
import { netlify } from '../src/adapters/netlify';
import { cloudflarePages } from '../src/adapters/cloudflare-pages';

const ROOT = resolve('.');

describe('Round 13 Permanent Regressions', () => {
  it('1. Built dist bundles retain runtime NODE_ENV checks (mask 500 in production, expose stack in development)', () => {
    const bunProdScript = `
      import { BareJS } from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist/index.js')).href)};
      const app = new BareJS()
        .get('/boom', () => { throw new Error('TOP_SECRET_DB_DSN'); })
        .get('/zero', () => { throw new Error('ZERO_ARG_SECRET'); });
      const r1 = await app.request('/boom');
      const r2 = await app.request('/zero');
      console.log(JSON.stringify({ r1: await r1.json(), r2: await r2.json() }));
    `;
    const bp = spawnSync('bun', ['-e', bunProdScript], {
      env: { ...process.env, NODE_ENV: 'production' },
      encoding: 'utf8'
    });
    expect(bp.status).toBe(0);
    const bunProd = JSON.parse(bp.stdout.trim());
    expect(bunProd.r1.message).toBe('Internal Server Error');
    expect(bunProd.r1.stack).toBeUndefined();
    expect(bunProd.r2.message).toBe('Internal Server Error');
    expect(bunProd.r2.stack).toBeUndefined();

    const bunDev = spawnSync('bun', ['-e', bunProdScript], {
      env: { ...process.env, NODE_ENV: 'development' },
      encoding: 'utf8'
    });
    expect(bunDev.status).toBe(0);
    const bunDevJson = JSON.parse(bunDev.stdout.trim());
    expect(bunDevJson.r1.message).toBe('TOP_SECRET_DB_DSN');
    expect(typeof bunDevJson.r1.stack).toBe('string');

    const nodeScript = `
      import { BareJS } from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist/node.js')).href)};
      const app = new BareJS().get('/boom', () => { throw new Error('NODE_SECRET_ERR'); });
      const res = await app.request('/boom');
      console.log(JSON.stringify(await res.json()));
    `;
    const np = spawnSync('node', ['--input-type=module', '-e', nodeScript], {
      env: { ...process.env, NODE_ENV: 'production' },
      encoding: 'utf8'
    });
    expect(np.status).toBe(0);
    const nodeProd = JSON.parse(np.stdout.trim());
    expect(nodeProd.message).toBe('Internal Server Error');
    expect(nodeProd.stack).toBeUndefined();
  });

  it('2. Null-body HTTP statuses (204/205/304) never crash on Node 22 or emit "null" body across BareJS & BareEdge', async () => {
    const app = new BareJS()
      .get('/d204', (ctx) => { ctx.status(204); })
      .get('/j204', (ctx) => ctx.status(204).json(null))
      .get('/j304', (ctx) => ctx.status(304).json({ ignored: true }));

    for (const path of ['/d204', '/j204', '/j304']) {
      const r = await app.request(path);
      expect(r.status === 204 || r.status === 304).toBe(true);
      expect(await r.text()).toBe('');
    }

    const edge = new BareEdge()
      .get('/e204', (ctx) => { ctx.status(204); })
      .get('/e304', (ctx) => { ctx.status(304); })
      .get('/ej204', (ctx) => ctx.status(204).json(null));

    const er1 = await edge.request('/e204');
    expect(er1.status).toBe(204);
    expect(await er1.text()).toBe('');

    const er2 = await edge.request('/e304');
    expect(er2.status).toBe(304);
    expect(await er2.text()).toBe('');

    const er3 = await edge.request('/ej204');
    expect(er3.status).toBe(204);
    expect(await er3.text()).toBe('');
  });

  it('3. idempotency() replays 204, direct string/Location responses, external store, and true LRU eviction', async () => {
    let n204 = 0;
    let nStr = 0;
    let nLoc = 0;
    const extStore = toIdempotencyStore(memoryStore());

    const app = new BareJS()
      .post('/void', idempotency(), (ctx) => {
        n204++;
        ctx.status(204);
      })
      .post('/ext-void', idempotency({ store: extStore }), (ctx) => {
        ctx.status(204);
      })
      .post('/str', idempotency(), () => {
        nStr++;
        return 'pong';
      })
      .post('/loc', idempotency(), (ctx) => {
        nLoc++;
        ctx.status(201).setHeader('Location', '/orders/42');
        return { id: 42 };
      })
      .post('/lru/:k', idempotency({ maxKeys: 2 }), (ctx) => ({ key: ctx.params.k }));

    const r1 = await app.request('/void', { method: 'POST', headers: { 'Idempotency-Key': 'k-204' } });
    const r2 = await app.request('/void', { method: 'POST', headers: { 'Idempotency-Key': 'k-204' } });
    expect(r1.status).toBe(204);
    expect(r2.status).toBe(204);
    expect(r2.headers.get('x-idempotent-replayed')).toBe('true');
    expect(await r2.text()).toBe('');
    expect(n204).toBe(1);

    const e1 = await app.request('/ext-void', { method: 'POST', headers: { 'Idempotency-Key': 'k-ext-204' } });
    const e2 = await app.request('/ext-void', { method: 'POST', headers: { 'Idempotency-Key': 'k-ext-204' } });
    expect(e1.status).toBe(204);
    expect(e2.status).toBe(204);
    expect(e2.headers.get('x-idempotent-replayed')).toBe('true');
    expect(await e2.text()).toBe('');

    const s1 = await app.request('/str', { method: 'POST', headers: { 'Idempotency-Key': 'k-str' } });
    const s2 = await app.request('/str', { method: 'POST', headers: { 'Idempotency-Key': 'k-str' } });
    expect(s1.status).toBe(200);
    expect(await s1.text()).toBe('pong');
    expect(s2.status).toBe(200);
    expect(s2.headers.get('content-type')).toContain('text/plain');
    expect(await s2.text()).toBe('pong');
    expect(nStr).toBe(1);

    const l1 = await app.request('/loc', { method: 'POST', headers: { 'Idempotency-Key': 'k-loc' } });
    const l2 = await app.request('/loc', { method: 'POST', headers: { 'Idempotency-Key': 'k-loc' } });
    expect(l1.status).toBe(201);
    expect(l1.headers.get('location')).toBe('/orders/42');
    expect(l2.status).toBe(201);
    expect(l2.headers.get('location')).toBe('/orders/42');
    expect(await l2.json()).toEqual({ id: 42 });
    expect(nLoc).toBe(1);

    // True LRU: insert A, insert B, touch A (making B LRU), insert C -> A stays cached, B evicted
    await app.request('/lru/item', { method: 'POST', headers: { 'Idempotency-Key': 'A' } });
    await app.request('/lru/item', { method: 'POST', headers: { 'Idempotency-Key': 'B' } });
    const hitA = await app.request('/lru/item', { method: 'POST', headers: { 'Idempotency-Key': 'A' } });
    expect(hitA.headers.get('x-idempotent-replayed')).toBe('true');
    await app.request('/lru/item', { method: 'POST', headers: { 'Idempotency-Key': 'C' } });
    const stillA = await app.request('/lru/item', { method: 'POST', headers: { 'Idempotency-Key': 'A' } });
    const evictedB = await app.request('/lru/item', { method: 'POST', headers: { 'Idempotency-Key': 'B' } });
    expect(stillA.headers.get('x-idempotent-replayed')).toBe('true');
    expect(evictedB.headers.get('x-idempotent-replayed')).toBeNull();
  });

  it('4. barejs/store: memoryStore LRU, sqliteStore LIKE escaping & close(), upstashStore.keys(), toCacheStore binary/204/max-age=0', async () => {
    // memoryStore true LRU
    const mem = memoryStore({ maxEntries: 2 });
    await mem.set('a', 1);
    await mem.set('b', 2);
    expect(await mem.get('a')).toBe(1); // touch 'a'
    await mem.set('c', 3); // evicts 'b', keeps 'a'
    expect(await mem.get('a')).toBe(1);
    expect(await mem.get('b')).toBeUndefined();
    await mem.incr('a', 1000);
    await mem.set('d', 4); // evicts 'c', keeps 'a'
    expect(await mem.get('a')).toBe(2);
    expect(await mem.get('c')).toBeUndefined();

    // sqliteStore LIKE wildcards & idempotent close()
    const db = new Database(':memory:');
    const sq = sqliteStore(db);
    await sq.set('100%_done', 'yes');
    await sq.set('100x_done', 'no');
    await sq.set('a_b', '1');
    await sq.set('axb', '2');
    expect(await sq.keys('100%')).toEqual(['100%_done']);
    expect(await sq.keys('a_')).toEqual(['a_b']);
    sq.close?.();
    sq.close?.();

    // upstashStore.keys()
    const kvBacking = new Map<string, string>();
    kvBacking.set('app:user:1', '"a"');
    kvBacking.set('app:user:2', '"b"');
    kvBacking.set('app:other:3', '"c"');
    const up = upstashStore({
      url: 'https://fake.upstash.io',
      token: 'tok',
      prefix: 'app:',
      fetchImpl: (async (_url: any, init: any) => {
        const cmd = JSON.parse(init.body);
        if (cmd[0] === 'KEYS') {
          const prefixArg = String(cmd[1]).replace(/\*$/, '').replace(/\\(.)/g, '$1');
          const matches = Array.from(kvBacking.keys()).filter((k) => k.startsWith(prefixArg));
          return Response.json({ result: matches });
        }
        return Response.json({ result: null });
      }) as any
    });
    expect(await up.keys?.('user:')).toEqual(['user:1', 'user:2']);

    // toCacheStore binary preservation, 204, and max-age=0
    const backing = memoryStore();
    const cs = toCacheStore(backing, 60_000);
    const binBytes = new Uint8Array([0x00, 0x80, 0xff, 0x10, 0xfe]);
    await cs.put('http://localhost/bin', new Response(binBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } }));
    const hitBin = await cs.match('http://localhost/bin');
    expect(hitBin).toBeDefined();
    expect(new Uint8Array(await hitBin!.arrayBuffer())).toEqual(binBytes);

    await cs.put('http://localhost/empty204', new Response(null, { status: 204 }));
    const hit204 = await cs.match('http://localhost/empty204');
    expect(hit204?.status).toBe(204);

    await cs.put('http://localhost/zero', new Response('stale', { status: 200 }));
    await cs.put('http://localhost/zero', new Response('fresh', { status: 200, headers: { 'cache-control': 'max-age=0' } }));
    expect(await cs.match('http://localhost/zero')).toBeUndefined();
  });

  it('5. Validation: RouteSchemas middleware unwrapping, WS body unwrap, response filter 500, mixed-case headers, union query coercion, empty optional POST', async () => {
    const app = new BareJS()
      .post('/nat', { body: native({ properties: { id: { type: 'number' } }, required: ['id'] }) }, (ctx) => ({ id: ctx.body.id }))
      .post('/tb', { body: typebox(Type.Object({ name: Type.String() })) }, (ctx) => ({ name: ctx.body.name }))
      .post('/zd', { body: zod(Z.object({ ok: Z.boolean() })) }, (ctx) => ({ ok: ctx.body.ok }))
      .get('/out', { response: Type.Object({ count: Type.Number() }) }, (ctx) => ctx.json({ count: 'wrong' as any }))
      .get('/hdr-tb', { headers: Type.Object({ Authorization: Type.String() }, { additionalProperties: false }) }, () => ({ ok: true }))
      .get('/hdr-zd', { headers: Z.object({ Authorization: Z.string() }).strict() }, () => ({ ok: true }))
      .get('/union-tb', { query: Type.Object({ v: Type.Union([Type.Number(), Type.String()]) }) }, (ctx) => ({ val: ctx.query.v, type: typeof ctx.query.v }))
      .get('/union-zd', { query: Z.object({ flag: Z.union([Z.boolean(), Z.string()]) }) }, (ctx) => ({ val: ctx.query.flag, type: typeof ctx.query.flag }))
      .post('/opt-zd', { body: Z.object({ note: Z.string() }).optional() }, (ctx) => ({ hasBody: ctx.body !== undefined }))
      .post('/opt-tb', { body: Type.Optional(Type.Object({ note: Type.String() })) }, (ctx) => ({ hasBody: ctx.body !== undefined }))
      .ws('/ws-nat', {
        body: native({ properties: { ping: { type: 'number' } }, required: ['ping'] }),
        message(ws, msg) {
          ws.send(JSON.stringify({ pong: msg.ping }));
        }
      });

    expect((await app.request('/nat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"bad"}' })).status).toBe(400);
    expect((await app.request('/nat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":7}' })).status).toBe(200);
    expect((await app.request('/tb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":1}' })).status).toBe(400);
    expect((await app.request('/zd', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ok":"no"}' })).status).toBe(400);

    const outRes = await app.request('/out');
    expect(outRes.status).toBe(500);
    expect((await outRes.json()).code).toBe('RESPONSE_VALIDATION_FAILED');

    expect((await app.request('/hdr-tb', { headers: { authorization: 'Bearer tok' } })).status).toBe(200);
    expect((await app.request('/hdr-zd', { headers: { Authorization: 'Bearer tok' } })).status).toBe(200);

    expect(await (await app.request('/union-tb?v=42')).json()).toEqual({ val: 42, type: 'number' });
    expect(await (await app.request('/union-tb?v=abc')).json()).toEqual({ val: 'abc', type: 'string' });
    expect(await (await app.request('/union-zd?flag=true')).json()).toEqual({ val: true, type: 'boolean' });
    expect(await (await app.request('/union-zd?flag=abc')).json()).toEqual({ val: 'abc', type: 'string' });

    expect(await (await app.request('/opt-zd', { method: 'POST' })).json()).toEqual({ hasBody: false });
    expect(await (await app.request('/opt-tb', { method: 'POST' })).json()).toEqual({ hasBody: false });

    // native() inside WS body validates and rejects invalid messages
    const wsClient = bareClient(app).ws('/ws-nat');
    const wsMsgs: any[] = [];
    wsClient.onMessage((d) => wsMsgs.push(d));
    await new Promise<void>((resolve) => {
      wsClient.onOpen(() => {
        wsClient.send(JSON.stringify({ ping: 'nope' }) as any);
        setTimeout(() => resolve(), 30);
      });
    });
    wsClient.close();
    expect(wsMsgs.some((m) => m?.code === 'WS_VALIDATION_FAILED')).toBe(true);

    // Invalid non-object schema passed to validate/compileSingleSchema fails closed without crashing at route registration
    const badApp = new BareJS().post('/bad-schema', { body: validate('invalid-schema' as any) }, () => 'ok');
    expect((await badApp.request('/bad-schema', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(400);
  });

  it('6. HEAD strips response bodies on explicit app.head(), app.all(), and BareEdge.head()', async () => {
    const app = new BareJS()
      .head('/explicit', () => 'should be stripped')
      .all('/all', () => ({ leaked: true }))
      .get('/get-only', () => 'hello world');

    for (const p of ['/explicit', '/all', '/get-only']) {
      const r = await app.request(p, { method: 'HEAD' });
      expect(r.status).toBe(200);
      expect(await r.text()).toBe('');
    }

    const edge = new BareEdge()
      .head('/eh', () => 'edge stripped')
      .get('/eg', () => 'edge get');
    const eh = await edge.request('/eh', { method: 'HEAD' });
    expect(eh.status).toBe(200);
    expect(await eh.text()).toBe('');
    const eg = await edge.request('/eg', { method: 'HEAD' });
    expect(eg.status).toBe(200);
    expect(await eg.text()).toBe('');
  });

  it('7. staticFile cacheMetadata refreshes modified files, returns 404 on deleted files, and serves 0-byte files as HTTP 200', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-r13-static-'));
    try {
      const f = join(dir, 'hello.txt');
      const emptyF = join(dir, 'empty.txt');
      writeFileSync(f, 'v1');
      writeFileSync(emptyF, '');

      const app = new BareJS().use(staticFile(dir, { cacheMetadata: { ttlMs: 60_000 } }));
      const r1 = await app.request('/hello.txt');
      expect(r1.status).toBe(200);
      expect(await r1.text()).toBe('v1');
      const etag1 = r1.headers.get('etag');

      writeFileSync(f, 'version-two');
      const r2 = await app.request('/hello.txt');
      expect(r2.status).toBe(200);
      expect(await r2.text()).toBe('version-two');
      expect(r2.headers.get('etag')).not.toBe(etag1);

      unlinkSync(f);
      const r3 = await app.request('/hello.txt');
      expect(r3.status).toBe(404);

      const srv: any = app.listen(0, '127.0.0.1', false);
      try {
        if (srv?.ready) await srv.ready;
        const port = srv.port;
        const emptyHttp = await fetch(`http://127.0.0.1:${port}/empty.txt`);
        expect(emptyHttp.status).toBe(200);
        expect(await emptyHttp.text()).toBe('');
      } finally {
        await app.stop(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('8. etag(), compress(), html, and cors()+cache() RFC interactions work cleanly without poisoning', async () => {
    // 8a: etag on empty 200, pre-existing ETag 304, async generator passthrough, compress weakens strong ETag, html single Content-Type
    const app = new BareJS()
      .get('/empty', etag(), () => '')
      .get('/cached-tag', etag(), () => new Response('body', { headers: { etag: 'W/"pre-1"', 'cache-control': 'public' } }))
      .get('/stream', etag(), async function* () {
        yield 'chunk1-';
        yield 'chunk2';
      })
      .get('/strong', compress({ minSize: 50 }), etag({ weak: false }), () => 'x'.repeat(256))
      .get('/html', () => html`<p>hi</p>`.toResponse(200, { 'Content-Type': 'text/html; charset=utf-8' }));

    const emp1 = await app.request('/empty');
    expect(emp1.status).toBe(200);
    const empTag = emp1.headers.get('etag');
    expect(empTag).toBeTruthy();
    const emp2 = await app.request('/empty', { headers: { 'if-none-match': empTag! } });
    expect(emp2.status).toBe(304);

    const pre304 = await app.request('/cached-tag', { headers: { 'if-none-match': 'W/"pre-1"' } });
    expect(pre304.status).toBe(304);
    expect(pre304.headers.get('etag')).toBe('W/"pre-1"');

    const streamRes = await app.request('/stream');
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toBe('chunk1-chunk2');

    const compRes = await app.request('/strong', { headers: { 'accept-encoding': 'gzip' } });
    expect(compRes.headers.get('content-encoding')).toBe('gzip');
    expect(compRes.headers.get('etag')?.startsWith('W/"')).toBe(true);

    const htmlRes = await app.request('/html');
    expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8');

    // 8b: cors() + cache() never leaks allowed Origin across origins
    const sharedCache = toCacheStore(memoryStore());
    const corsApp = new BareJS()
      .use(cors({ origin: ['https://a.test', 'https://b.test'], credentials: true }))
      .use(cache({ cache: sharedCache, cacheControl: 'public, max-age=60', wait: true }))
      .get('/items', () => ({ ok: true }));

    const ra = await corsApp.request('/items', { headers: { Origin: 'https://a.test' } });
    expect(ra.headers.get('access-control-allow-origin')).toBe('https://a.test');
    expect(ra.headers.get('access-control-allow-credentials')).toBe('true');

    const re = await corsApp.request('/items', { headers: { Origin: 'https://evil.test' } });
    expect(re.headers.get('access-control-allow-origin')).toBeNull();
    expect(re.headers.get('access-control-allow-credentials')).toBeNull();

    const rb = await corsApp.request('/items', { headers: { Origin: 'https://b.test' } });
    expect(rb.headers.get('access-control-allow-origin')).toBe('https://b.test');
  });

  it('9. devtools() blocks replay SSRF/CRLF/methods/self-replay and bounds latencies metrics map', async () => {
    const app = new BareJS()
      .use(devtools({ enabled: true, maxEntries: 10 }))
      .get('/p/:id', (ctx) => ({ id: ctx.params.id }));

    for (const payload of [
      { path: '//evil.com' },
      { path: '/p/1\r\nX-Injected: 1' },
      { path: '\\evil' },
      { path: '/__bare/api/state' },
      { path: '/p/1', method: 'TRACE' },
      { path: '' }
    ]) {
      const bad = await app.request('/__bare/api/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      expect(bad.status).toBe(400);
    }

    for (let i = 0; i < 30; i++) {
      await app.request(`/p/${i}`);
    }
    const state = await (await app.request('/__bare/api/state')).json();
    expect(state.metrics.length).toBeLessThanOrEqual(10);
  });

  it('10. WebSockets: matchWsRoute decoding, in-memory open order/wildcard/404/server close hook, and Node/live error close', async () => {
    const app = new BareJS()
      .ws('/files/*', {
        open(ws) {
          ws.send(JSON.stringify({ star: ws.data?.params?.['*'] }));
        }
      })
      .ws('/greet', {
        open(ws) {
          ws.send('hello-on-open');
        },
        close(_ws, code) {
          closedCodes.push(code);
        }
      });

    const closedCodes: number[] = [];
    expect(matchWsRoute((app as any).wsRoutes, '/files/dir/my%20doc.txt')?.params?.['*']).toBe('dir/my doc.txt');

    // Wildcard + open event before first server message
    const cStar = bareClient(app).ws('/files/a/b%20c');
    const events: any[] = [];
    await new Promise<void>((resolve) => {
      cStar.onOpen(() => events.push('open'));
      cStar.onMessage((d) => {
        events.push(d);
        resolve();
      });
    });
    expect(events[0]).toBe('open');
    expect(events[1]).toEqual({ star: 'a/b c' });
    cStar.close();

    // Unmatched WS route closes with 1002
    const cMissing = bareClient(app).ws('/no-such-ws');
    const missClose = await new Promise<{ code: number; reason: string }>((resolve) => {
      cMissing.onClose((code, reason) => resolve({ code, reason }));
    });
    expect(missClose.code).toBe(1002);

    // Server-side close invokes close handler
    const app2 = new BareJS().ws('/kick', {
      open(ws) {
        setTimeout(() => ws.close(1000, 'bye'), 5);
      },
      close(_ws, code) {
        closedCodes.push(code);
      }
    });
    const cKick = bareTreaty(app2).kick.subscribe();
    await new Promise<void>((resolve) => {
      cKick.onClose(() => resolve());
    });
    expect(closedCodes).toContain(1000);

    // Live network failed WS upgrade invokes onClose (even on Node 22 WebSocket onerror)
    const app3 = new BareJS().get('/http-only', () => 'ok');
    const srv: any = app3.listen(0, '127.0.0.1', false);
    try {
      if (srv?.ready) await srv.ready;
      const client = bareClient(`http://127.0.0.1:${srv.port}`).ws('/missing-ws');
      const netClose = await new Promise<{ code: number }>((resolve) => {
        client.onClose((code) => resolve({ code }));
      });
      expect(netClose.code).toBeGreaterThanOrEqual(1000);
    } finally {
      await app3.stop(true);
    }
  });

  it('11. Lifecycle: onStop fires once on drain+stop, onRequest error flows to onError, and useLog works under CSP No-JIT', async () => {
    let stopCount = 0;
    const app = new BareJS()
      .onStop(() => { stopCount++; })
      .onRequest(() => { throw Object.assign(new Error('denied'), { status: 403 }); })
      .onError((err) => ({ caught: err.message }))
      .get('/ok', () => 'ok');

    const res = await app.request('/ok');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ caught: 'denied' });

    await app.drain(true);
    await app.stop(true);
    expect(stopCount).toBe(1);

    const cspScript = `
      import { BareJS } from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist/node.js')).href)};
      const logs = [];
      const app = new BareJS()
        .useLog({ format: 'json', onLog: (e) => logs.push(e) })
        .get('/hi', () => 'hi');
      const r = await app.request('/hi');
      console.log(JSON.stringify({ status: r.status, logs }));
    `;
    const cspOut = spawnSync('node', ['--disallow-code-generation-from-strings', '--input-type=module', '-e', cspScript], {
      env: { ...process.env, NODE_ENV: 'production' },
      encoding: 'utf8'
    });
    expect(cspOut.status).toBe(0);
    const parsedCsp = JSON.parse(cspOut.stdout.trim());
    expect(parsedCsp.status).toBe(200);
    expect(parsedCsp.logs.length).toBe(1);
    expect(parsedCsp.logs[0].path).toBe('/hi');
  });

  it('12. Node HTTP/1.1 handles RFC 9112 absolute-form URIs, rejects duplicate Host headers with 400, and uploadStream rejects empty POST', async () => {
    const emptyUploadApp = new BareJS().post('/up', async (ctx) => {
      try {
        for await (const _p of ctx.uploadStream()) { /* */ }
        return { ok: true };
      } catch (e: any) {
        return ctx.status(e?.status || 400).json({ error: e?.message });
      }
    });
    const upRes = await emptyUploadApp.request('/up', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=----abc' }
    });
    expect(upRes.status).toBe(400);

    // Test real Node HTTP/1.1 adapter via subprocess so raw TCP absolute-form & duplicate Host run identically under bun test and vitest
    const rawTcpScript = `
      import net from 'node:net';
      import { BareJS } from ${JSON.stringify(pathToFileURL(join(ROOT, 'dist/node.js')).href)};
      const app = new BareJS().get('/ping', () => 'pong');
      const srv = app.listen(0, '127.0.0.1', false, { engine: 'http' });
      await srv.ready;
      const sendRaw = (rawReq) => new Promise((resolve, reject) => {
        const sock = net.connect(srv.port, '127.0.0.1', () => sock.write(rawReq));
        let data = '';
        sock.on('data', (c) => { data += c.toString('utf8'); sock.destroy(); resolve(data); });
        sock.on('error', reject);
      });
      const abs = await sendRaw('GET http://example.com/ping HTTP/1.1\\r\\nHost: example.com\\r\\nConnection: close\\r\\n\\r\\n');
      const dup = await sendRaw('GET /ping HTTP/1.1\\r\\nHost: a.com\\r\\nHost: b.com\\r\\nConnection: close\\r\\n\\r\\n');
      await app.stop(true);
      console.log(JSON.stringify({ absStatus: abs.split('\\r\\n')[0], dupStatus: dup.split('\\r\\n')[0] }));
    `;
    const r = spawnSync('node', ['--input-type=module', '-e', rawTcpScript], {
      env: { ...process.env, NODE_ENV: 'production' },
      encoding: 'utf8'
    });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim());
    expect(out.absStatus).toContain('200');
    expect(out.dupStatus).toContain('400');
  });

  it('13. Serverless adapters merge v1 query/headers, reject invalid base64, and propagate source IP across BareJS & BareEdge', async () => {
    const app = new BareJS().post('/ev', async (ctx) => ({
      ip: ctx.ip,
      a: ctx.queryAll('a'),
      single: ctx.query.single,
      xSingle: ctx.req.headers.get('x-single'),
      xMulti: ctx.req.headers.get('x-multi'),
      body: await ctx.jsonBody()
    }));
    const lambdaHandler = awsLambda(app);

    const badB64 = await lambdaHandler({
      httpMethod: 'POST',
      path: '/ev',
      isBase64Encoded: true,
      body: '%%%not-base64%%%'
    });
    expect(badB64.statusCode).toBe(400);

    const okV1 = await lambdaHandler({
      httpMethod: 'POST',
      path: '/ev',
      queryStringParameters: { single: 'one', a: 'fallback' },
      multiValueQueryStringParameters: { a: ['x', 'y'] },
      headers: { 'X-Single': 's1', 'content-type': 'application/json' },
      multiValueHeaders: { 'X-Multi': ['m1', 'm2'] },
      requestContext: { identity: { sourceIp: '203.0.113.5' } },
      body: JSON.stringify({ hi: 1 })
    });
    expect(okV1.statusCode).toBe(200);
    const parsedV1 = JSON.parse(okV1.body);
    expect(parsedV1.ip).toBe('203.0.113.5');
    expect(parsedV1.a).toEqual(['x', 'y']);
    expect(parsedV1.single).toBe('one');
    expect(parsedV1.xSingle).toBe('s1');
    expect(parsedV1.xMulti).toContain('m1');

    // Netlify context.ip propagation on BareJS & BareEdge
    const edgeIpApp = new BareEdge().get('/ip', (ctx) => ({ ip: ctx.ip }));
    const bareIpApp = new BareJS().get('/ip', (ctx) => ({ ip: ctx.ip }));
    const netEdge = netlify(edgeIpApp);
    const netBare = netlify(bareIpApp);
    expect(await (await netEdge(new Request('http://localhost/ip'), { ip: '198.51.100.7' })).json()).toEqual({ ip: '198.51.100.7' });
    expect(await (await netBare(new Request('http://localhost/ip'), { ip: '198.51.100.8' })).json()).toEqual({ ip: '198.51.100.8' });

    // Cloudflare Pages without optional waitUntil
    const cf = cloudflarePages(edgeIpApp);
    const cfRes = await cf({ request: new Request('http://localhost/ip'), env: {}, params: {}, next: async () => new Response(), data: {} } as any);
    expect(cfRes.status).toBe(200);
  });
});
