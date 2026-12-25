import { afterAll, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { BareJS, compress, idempotency, cors } from '../src/index';
import { BareEdge, idempotency as edgeIdempotency } from '../src/edge';
import { nodeDriver } from '../src/runtime/node';
import { startCluster } from '../src/core/cluster';
import { cache } from '../src/utils/cache';
import { etag } from '../src/utils/etag';
import { memoryStore, toCacheStore, toIdempotencyStore } from '../src/utils/store';

// `globalThis.Bun` also exists in vitest, as a stand-in
const ON_BUN = Boolean(process.versions.bun);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await wait(10);
  return ok();
};

/** A text stream that never ends, and whether something still reads it. */
const endless = (every = 5) => {
  const state = { cancelled: false };
  let timer: any;
  const response = () => new Response(new ReadableStream({
    start(controller) {
      timer = setInterval(() => controller.enqueue(new TextEncoder().encode('tick ')), every);
    },
    cancel() {
      state.cancelled = true;
      clearInterval(timer);
    }
  }), { headers: { 'content-type': 'text/plain' } });
  return { state, response, end: () => clearInterval(timer) };
};

describe('a body without an end stops when the client leaves', () => {
  const store = () => toCacheStore(memoryStore(), 60_000);
  const middlewares: Record<string, () => any> = {
    compress: () => compress(),
    etag: () => etag(),
    'cache with a store': () => cache({ cache: store(), cacheControl: 'public, max-age=60' })
  };
  for (const name in middlewares) {
    it(name, async () => {
      const source = endless();
      const app = new BareJS();
      app.get('/x', middlewares[name]!(), () => source.response());
      const ac = new AbortController();
      const pending = Promise.resolve(app.fetch(new Request('http://a/x', { headers: { 'accept-encoding': 'gzip' }, signal: ac.signal })));
      await wait(40);
      ac.abort();
      const res = await pending;
      await res.body?.cancel();
      // cache() goes on for a moment, because most bodies end soon and can be stored
      expect(await until(() => source.state.cancelled, 7000)).toBe(true);
      source.end();
    }, 10_000);
  }

  it.each([['compress()', compress], ['etag()', etag]] as const)('%s passes on a slow stream while it runs', async (_, mw) => {
    let end = false;
    const app = new BareJS();
    app.get('/x', (mw as any)(), () => new Response(new ReadableStream({
      async pull(controller) {
        await wait(400);
        if (end) controller.close();
        else controller.enqueue(new TextEncoder().encode('part '));
      }
    }), { headers: { 'content-type': 'text/plain' } }));
    const res = await app.fetch(new Request('http://a/x', { headers: { 'accept-encoding': 'gzip' } }));
    const reader = res.body!.getReader();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
      if (text.length >= 20) end = true;
    }
    expect(text).toMatch(/^(part ){4,5}$/);
  });

  it('toCacheStore() does not store a body over its limit', async () => {
    const kept = memoryStore();
    const target = toCacheStore(kept, 60_000, 1000);
    await target.put('http://a/big', new Response('x'.repeat(1001)));
    await target.put('http://a/ok', new Response('x'.repeat(1000)));
    expect(await target.match('http://a/big')).toBeUndefined();
    expect((await (await target.match('http://a/ok'))!.text()).length).toBe(1000);
  });
});

for (const [name, middleware] of [['idempotency()', idempotency], ['edge idempotency()', edgeIdempotency]] as const) {
  const create = (): any => (middleware === idempotency ? new BareJS() : new BareEdge());
  describe(`${name} has a memory limit in bytes`, () => {
    const setup = (options: any, reply: (ctx: any) => any) => {
      const app = create();
      const state = { runs: 0 };
      const mw: any = middleware(options);
      app.post('/pay', mw, (ctx: any) => {
        state.runs++;
        return reply(ctx);
      });
      const pay = (key: string, init: RequestInit = {}) =>
        Promise.resolve(app.fetch(new Request('http://a/pay', { method: 'POST', headers: { 'idempotency-key': key }, ...init })));
      return { state, pay };
    };

    it('drops the oldest response, but never runs its request again', async () => {
      const { state, pay } = setup({ maxBytes: 5000 }, () => new Response('x'.repeat(1000)));
      for (let i = 0; i < 20; i++) expect((await pay(`k${i}`)).status).toBe(200);
      const old = await pay('k0');
      expect(old.status).toBe(409);
      expect((await old.json() as any).code).toBe('IDEMPOTENT_RESULT_NOT_KEPT');
      const last = await pay('k19');
      expect(last.headers.get('x-idempotent-replayed')).toBe('true');
      expect((await last.text()).length).toBe(1000);
      expect(state.runs).toBe(20);
    });

    it('keeps what was used last', async () => {
      const { pay } = setup({ maxBytes: 5000 }, () => new Response('x'.repeat(1000)));
      await pay('used');
      for (let i = 0; i < 10; i++) {
        await pay(`k${i}`);
        expect((await pay('used')).status).toBe(200);
      }
    });

    it('a response over maxSize reaches the client, and a retry gets 409', async () => {
      const { state, pay } = setup({ maxSize: 1000 }, () => new Response('x'.repeat(1001)));
      expect((await (await pay('k')).text()).length).toBe(1001);
      expect((await pay('k')).status).toBe(409);
      expect(state.runs).toBe(1);
    });

    it('the same with a store', async () => {
      const { state, pay } = setup({ maxSize: 1000, store: toIdempotencyStore(memoryStore()) }, () => new Response('x'.repeat(1001)));
      expect((await (await pay('k')).text()).length).toBe(1001);
      expect((await pay('k')).status).toBe(409);
      expect(state.runs).toBe(1);
    });

    it('does not mix up two long keys', async () => {
      const { state, pay } = setup({}, () => new Response(String(state.runs)));
      const long = 'z'.repeat(5000);
      expect(await (await pay(`${long}1`)).text()).toBe('1');
      expect(await (await pay(`${long}2`)).text()).toBe('2');
      expect(await (await pay(`${long}1`)).text()).toBe('1');
    });

    it('keeps the result for the retry of a client that left', async () => {
      const { state, pay } = setup({}, () => {
        let n = 0;
        return new Response(new ReadableStream({
          async pull(controller) {
            await wait(20);
            if (n++ < 4) controller.enqueue(new TextEncoder().encode(`part${n}`));
            else controller.close();
          }
        }));
      });
      const ac = new AbortController();
      const first = pay('k', { signal: ac.signal });
      await wait(30);
      ac.abort();
      await first;
      const retry = await pay('k');
      expect(await retry.text()).toBe('part1part2part3part4');
      expect(retry.headers.get('x-idempotent-replayed')).toBe('true');
      expect(state.runs).toBe(1);
    });
  });
}

it('idempotency() replays the first JSON result, also when the app changes the object later', async () => {
  const shared = { n: 1 };
  const app = new BareJS();
  app.post('/pay', idempotency(), () => shared);
  const pay = async () => (await app.fetch(new Request('http://a/pay', { method: 'POST', headers: { 'idempotency-key': 'k' } }))).json();
  expect(await pay()).toEqual({ n: 1 });
  shared.n = 2;
  expect(await pay()).toEqual({ n: 1 });
});

describe('a returned fetch() response of a compressed upstream', () => {
  const text = 'hello '.repeat(20_000);
  const encoders: Record<string, (b: string) => Uint8Array> = {
    gzip: (b) => zlib.gzipSync(b),
    br: (b) => zlib.brotliCompressSync(b),
    deflate: (b) => zlib.deflateSync(b)
  };
  /** `fetch()` in Deno leaves `deflate` compressed, so the reply keeps its headers. */
  const isPassedOn = (encoding: string) => 'Deno' in globalThis && encoding === 'deflate';
  const upstream = http.createServer((req, res) => {
    const encoding = req.url!.slice(1);
    if (encoding === 'broken') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
      res.end('this is not gzip');
      return;
    }
    const body = encoders[encoding]!(text);
    res.writeHead(200, { 'content-encoding': encoding, 'content-length': body.length, 'content-type': 'text/plain', etag: '"a"' });
    res.end(body);
  });
  const origin = new Promise<string>((ok) => upstream.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(upstream.address() as any).port}`)));
  afterAll(() => { upstream.close(); });
  const get = (port: number, path: string, method = 'GET', headers = {}) => new Promise<{ headers: any; body: Buffer; complete: boolean }>((ok, fail) => {
    http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', () => {});
      res.on('close', () => ok({ headers: res.headers, body: Buffer.concat(chunks), complete: res.complete }));
    }).on('error', fail).end();
  });
  const build = async () => {
    const url = await origin;
    const app = new BareJS();
    const proxy = (ctx: any) => fetch(`${url}/${ctx.params.e}`);
    const kept = toCacheStore(memoryStore(), 60_000);
    app.get('/plain/:e', proxy);
    app.get('/header/:e', async (ctx: any) => { ctx.setHeader('x-a', '1'); return proxy(ctx); });
    app.get('/compress/:e', compress(), proxy);
    app.get('/etag/:e', etag(), proxy);
    app.get('/cors/:e', cors(), proxy);
    app.get('/cache/:e', cache({ cache: kept, cacheControl: 'public, max-age=60' }), proxy);
    app.post('/idem/:e', idempotency(), proxy);
    return app;
  };

  it('can be read whichever codings the upstream used', async () => {
    const { zstdCompressSync, zstdDecompressSync } = zlib as any;
    type Codec = [encode: (b: Uint8Array) => Uint8Array, decode: (b: Uint8Array) => Uint8Array];
    const gzip: Codec = [zlib.gzipSync, zlib.gunzipSync];
    const br: Codec = [zlib.brotliCompressSync, zlib.brotliDecompressSync];
    const codecs: Array<[name: string, ...Codec]> = [
      ['x-gzip', ...gzip],
      ['deflate', zlib.deflateRawSync, zlib.inflateRawSync],
      ['gzip, br', (b) => br[0](gzip[0](b)), (b) => gzip[1](br[1](b))],
      ['br, gzip', (b) => gzip[0](br[0](b)), (b) => br[1](gzip[1](b))]
    ];
    if (zstdCompressSync) codecs.push(['zstd', zstdCompressSync, zstdDecompressSync]);
    const server = http.createServer((req, res) => {
      const [name, encode] = codecs[Number(req.url!.slice(1))]!;
      const body = encode(Buffer.from(text));
      res.writeHead(200, { 'content-encoding': name, 'content-length': body.length });
      res.end(body);
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const app = new BareJS();
      app.get('/:i', (ctx: any) => fetch(`http://127.0.0.1:${(server.address() as any).port}/${ctx.params.i}`));
      for (const [i, [name, , decode]] of codecs.entries()) {
        const res = await app.fetch(new Request(`http://a/${i}`));
        const encoding = res.headers.get('content-encoding');
        const body = Buffer.from(await res.arrayBuffer());
        expect([name, Buffer.from(encoding ? decode(body) : body).toString() === text]).toEqual([name, true]);
      }
    } finally {
      server.close();
    }
  });

  it('can be read through app.fetch(), and its headers match', async () => {
    const app = await build();
    for (const route of ['plain', 'header', 'etag', 'cors', 'compress']) {
      for (const e in encoders) {
        const res = await app.fetch(new Request(`http://a/${route}/${e}`));
        const encoding = res.headers.get('content-encoding');
        const length = res.headers.get('content-length');
        const body = Buffer.from(await res.arrayBuffer());
        if (isPassedOn(e)) {
          expect([route, e, encoding, zlib.inflateSync(body).toString() === text]).toEqual([route, e, e, true]);
        } else {
          expect([route, e, encoding, length, body.toString() === text]).toEqual([route, e, null, null, true]);
        }
      }
    }
  });

  it('can be read by a client on a real server, also when it comes from a store', async () => {
    const app = await build();
    let port: number;
    let stop: () => unknown;
    if (ON_BUN) {
      await app.listen(0, '127.0.0.1', false);
      port = (app as any).server.port;
      stop = () => app.stop(true);
    } else {
      const handle: any = nodeDriver.serve({
        port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1e6, engine: 'http', fetch: (r: Request) => app.fetch(r) as any
      });
      await handle.raw.ready;
      port = handle.port;
      stop = () => handle.stop(true);
    }
    try {
      for (const route of ['plain', 'header', 'compress', 'cache', 'idem']) {
        for (const e in encoders) {
          for (let i = 0; i < 2; i++) {
            const res = await get(port, `/${route}/${e}`, route === 'idem' ? 'POST' : 'GET', { 'idempotency-key': e });
            const body = isPassedOn(e) ? zlib.inflateSync(res.body) : res.body;
            expect([route, e, i, res.headers['content-encoding'], res.complete, body.toString() === text]).toEqual([route, e, i, isPassedOn(e) ? e : undefined, true, true]);
          }
        }
      }
    } finally {
      await stop();
    }
  });

  it('has the same headers when cache() or idempotency() sends it again', async () => {
    const url = await origin;
    /** Keeps the headers as they are, like the Web Cache API. */
    const plainStore = () => {
      const kept = new Map<string, Response>();
      return {
        match: async (req: any) => kept.get(req.url)?.clone(),
        put: async (req: any, res: Response) => { kept.set(req.url, new Response(await res.arrayBuffer(), res)); }
      };
    };
    const proxy = (ctx: any) => fetch(`${url}/${ctx.params.e}`);
    for (const App of [BareJS, BareEdge] as any[]) {
      const app = new App();
      app.get('/cache/:e', cache({ cache: plainStore() } as any), proxy);
      app.get('/wait/:e', cache({ cache: plainStore(), wait: true, cacheControl: 'public, max-age=60' } as any), proxy);
      app.get('/kv/:e', cache({ cache: toCacheStore(memoryStore(), 60_000) }), proxy);
      app.get('/etag/:e', etag(), cache({ cache: plainStore() } as any), proxy);
      app.post('/idem/:e', (App === BareJS ? idempotency : edgeIdempotency)(), proxy);
      for (const route of ['cache', 'wait', 'kv', 'etag', 'idem']) {
        for (const e in encoders) {
          const get = async () => {
            const res = await app.fetch(new Request(`http://a/${route}/${e}`, { method: route === 'idem' ? 'POST' : 'GET', headers: route === 'idem' ? { 'idempotency-key': e } : {} }));
            const body = Buffer.from(await res.arrayBuffer());
            const encoding = res.headers.get('content-encoding');
            const decoded = isPassedOn(e) ? zlib.inflateSync(body) : body;
            return [route, e, encoding, res.headers.get('etag'), decoded.toString() === text];
          };
          const first = await get();
          expect(first).toEqual(isPassedOn(e) ? [route, e, e, '"a"', true] : [route, e, null, 'W/"a"', true]);
          await wait(10);
          expect(await get()).toEqual(first);
        }
      }
    }
  });

  it('is only given to a store once it is known to be safe, also to one that reads it later', async () => {
    const slow = () => {
      let sent = false;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (sent) return controller.close();
          await wait(5);
          sent = true;
          controller.enqueue(new TextEncoder().encode(text));
        }
      }), { headers: { 'content-type': 'text/plain' } });
    };
    for (const App of [BareJS, BareEdge] as any[]) {
      const kept = new Map<string, Response>();
      // Keeps the response itself, and reads it only for a hit
      const store = { match: async (req: any) => kept.get(req.url)?.clone(), put: async (req: any, res: Response) => { kept.set(req.url, res); } };
      const app = new App();
      app.get('/ok', compress({ minSize: 0 }), cache({ cache: store, wait: true, cacheControl: 'public, max-age=60' } as any), slow);
      // The body depends on the caller, and that shows only after the handler has returned
      app.get('/late', cache({ cache: store, wait: true, cacheControl: 'public, max-age=60' } as any), (ctx: any) => new Response(new ReadableStream({
        async start(controller) {
          await wait(5);
          controller.enqueue(new TextEncoder().encode(String(ctx.req.headers.get('x-user'))));
          controller.close();
        }
      })));
      const get = async (path: string, user?: string) => {
        const res = await app.fetch(new Request(`http://a${path}`, { headers: { 'accept-encoding': 'gzip', ...(user && { 'x-user': user }) } }));
        const body = Buffer.from(await res.arrayBuffer());
        return [res.status, (res.headers.get('content-encoding') === 'gzip' ? zlib.gunzipSync(body) : body).toString()];
      };
      for (let i = 0; i < 3; i++) {
        expect(await get('/ok')).toEqual([200, text]);
        expect(await get('/late', `u${i}`)).toEqual([200, `u${i}`]);
        await wait(20);
      }
      expect([...kept.keys()]).toEqual(['http://a/ok']);
    }
  });

  it('is repaired from every place of an app that can return it, also on BareEdge', async () => {
    const url = await origin;
    for (const App of [BareJS, BareEdge] as any[]) {
      const proxy = () => fetch(`${url}/gzip`);
      const fail = () => { throw new Error('x'); };
      const app = new App();
      app.get('/plain', proxy);
      app.get('/header', (ctx: any) => { ctx.setHeader('x-a', '1'); return proxy(); });
      app.get('/middleware', proxy, () => 'not reached');
      app.get('/error', fail);
      app.onError(proxy);
      app.setNotFound(proxy);
      app.onRequest((ctx: any) => (ctx.req.url.endsWith('/hook') ? proxy() : undefined));
      const sub = new App();
      sub.get('/error', fail);
      sub.onError(proxy);
      app.route('/sub', sub);
      for (const path of ['/plain', '/header', '/middleware', '/error', '/missing', '/hook', '/sub/error']) {
        const res = await app.fetch(new Request(`http://a${path}`));
        expect([App.name, path, res.headers.get('content-encoding'), res.headers.get('etag'), await res.text()]).toEqual([App.name, path, null, 'W/"a"', text]);
      }
    }
  });

  it('answers 502 when the upstream body is damaged', async () => {
    const app = await build();
    const res = await app.fetch(new Request('http://a/plain/broken'));
    // Bun can refuse the response before the handler gets it
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  it.skipIf(!ON_BUN)('keeps the headers with decompress: false', async () => {
    const url = await origin;
    const app = new BareJS();
    app.get('/raw/:e', (ctx: any) => fetch(`${url}/${ctx.params.e}`, { decompress: false } as any));
    for (const e in encoders) {
      const res = await app.fetch(new Request(`http://a/raw/${e}`));
      expect(res.headers.get('content-encoding')).toBe(e);
      expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(encoders[e]!(text)))).toBe(true);
    }
  });

  it.skipIf(!ON_BUN)('knows a body that is still compressed when it starts with tiny chunks', async () => {
    const codecs: Record<string, [encode: (b: string) => Uint8Array, decode: (b: Uint8Array) => Uint8Array]> = {
      gzip: [zlib.gzipSync, zlib.gunzipSync],
      deflate: [zlib.deflateSync, zlib.inflateSync],
      br: [zlib.brotliCompressSync, zlib.brotliDecompressSync],
      zstd: [(zlib as any).zstdCompressSync, (zlib as any).zstdDecompressSync]
    };
    // Bytes that do not repeat, so that brotli needs more than a few to give output
    const page = Array.from({ length: 300 }, (_, i) => `${i * 7919}`).join(' ');
    const server = http.createServer(async (req, res) => {
      const [, name, size] = req.url!.split('/');
      const body = codecs[name!]![0](page);
      res.writeHead(200, { 'content-encoding': name! });
      for (let at = 0; at < 8; at += Number(size)) {
        res.write(body.subarray(at, at + Number(size)));
        await wait(10);
      }
      res.end(body.subarray(Math.ceil(8 / Number(size)) * Number(size)));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const app = new BareJS();
      const base = `http://127.0.0.1:${(server.address() as any).port}`;
      app.get('/:mode/:e/:size', (ctx: any) =>
        fetch(`${base}/${ctx.params.e}/${ctx.params.size}`, { decompress: ctx.params.mode === 'decoded' } as any));
      await Promise.all(Object.entries(codecs).flatMap(([name, [, decode]]) => [1, 2, 3].flatMap((size) => ['raw', 'decoded'].map(async (mode) => {
        const res = await app.fetch(new Request(`http://a/${mode}/${name}/${size}`));
        const encoding = res.headers.get('content-encoding');
        const body = Buffer.from(await res.arrayBuffer());
        expect([mode, name, size, encoding]).toEqual([mode, name, size, mode === 'raw' ? name : null]);
        expect(Buffer.from(encoding ? decode(body) : body).toString()).toBe(page);
      }))));
    } finally {
      server.close();
    }
  });

  it('does not hold back a live stream to look for compressed bytes', async () => {
    let finish = () => {};
    const app = new BareJS();
    app.get('/', async () => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('d'));
          finish = () => c.close();
        }
      });
      // What `fetch()` gives for a compressed live stream
      return Object.defineProperty(new Response(body, { headers: { 'content-encoding': 'gzip' } }), 'url', { value: 'http://up/' });
    });
    const res = await Promise.race([app.fetch(new Request('http://a/')), wait(1000)]) as Response;
    expect(res.headers.get('content-encoding')).toBe(null);
    finish();
    expect(await res.text()).toBe('d');
  });

  it('leaves other responses with content-encoding alone', async () => {
    const app = new BareJS();
    const body = zlib.gzipSync(text);
    app.get('/own', async () => new Response(body, { headers: { 'content-encoding': 'gzip' } }));
    const res = await app.fetch(new Request('http://a/own'));
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(text);
  });
});

describe('listenCluster() replaces dead workers', () => {
  const app = { listen: () => {}, stop: async () => {} };
  const withFork = async (run: (workers: any[]) => Promise<void>, serve = true) => {
    const cluster: any = (await import('node:cluster')).default;
    const original = cluster.fork;
    const log = console.error;
    const workers: any[] = [];
    console.error = () => {};
    cluster.fork = () => {
      const w: any = new EventEmitter();
      if (serve) setImmediate(() => w.emit('message', { type: 'BARE_WORKER_READY' }));
      Object.assign(w, {
        dead: false,
        isDead: () => w.dead,
        isConnected: () => !w.dead,
        send: () => w.die(0),
        kill: () => w.die(0),
        die(code: number) { if (!w.dead) { w.dead = true; w.emit('exit', code, null); } }
      });
      workers.push(w);
      return w;
    };
    try {
      await run(workers);
    } finally {
      cluster.fork = original;
      console.error = log;
    }
  };

  it('starts a new worker, and none after stop()', async () => {
    await withFork(async (workers) => {
      const handle = await startCluster(app, 'node', 1, 2);
      workers[0].die(1);
      expect(await until(() => workers.length === 3)).toBe(true);
      workers[1].die(1);
      await handle.stop();
      await wait(500);
      expect(workers.length).toBe(3);
      expect(workers.every((w) => w.dead)).toBe(true);
    });
  });

  it('starts a failing worker more and more slowly', async () => {
    await withFork(async (workers) => {
      const handle = await startCluster(app, 'node', 1, 2);
      const timer = setInterval(() => workers.at(-1).die(1), 5);
      await wait(1700);
      clearInterval(timer);
      await handle.stop();
      expect(workers.length).toBeGreaterThan(3);
      expect(workers.length).toBeLessThan(8);
    });
  });

  it('does not retry an app that never started, and leaves workers alone that the app ended', async () => {
    await withFork(async (workers) => {
      const started = startCluster(app, 'node', 1, 2);
      await wait(20);
      workers[0].die(1);
      workers[1].die(1);
      await expect(started).rejects.toThrow('No cluster worker could start');
      await wait(400);
      expect(workers.length).toBe(2);
    }, false);
    await withFork(async (workers) => {
      const handle = await startCluster(app, 'node', 1, 2);
      workers[0].exitedAfterDisconnect = true;
      workers[0].die(0);
      await wait(400);
      expect(workers.length).toBe(2);
      await handle.stop();
    });
  });

  it.skipIf(!ON_BUN)('on Bun, workers come back after a crash and end with the main process', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'bare-cluster-')), 'app.ts');
    writeFileSync(file, `import { BareJS } from ${JSON.stringify(resolve(import.meta.dir, '../src/index.ts'))};
      const app = new BareJS();
      app.get('/', () => 'ok');
      console.log('pid=' + process.pid);
      await app.listenCluster(${20_000 + (process.pid % 20_000)}, 2, '127.0.0.1');`);
    const main = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, NODE_ENV: 'production' } });
    let out = '';
    main.stdout.on('data', (d) => { out += d; });
    const children = () => [...out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])).filter((pid) => pid !== main.pid);
    // A process that ended but was not collected yet does not count
    const { readFileSync } = await import('node:fs');
    const runs = (pid: number) => {
      try {
        if (process.platform !== 'linux') return process.kill(pid, 0);
        return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]![0] !== 'Z';
      } catch { return false; }
    };
    try {
      expect(await until(() => children().length === 2, 8000)).toBe(true);
      await wait(300);
      process.kill(children()[0]!, 'SIGKILL');
      expect(await until(() => children().length === 3, 8000)).toBe(true);
      await wait(300);
      const last = children()[2]!;
      expect(runs(last)).toBe(true);
      main.kill('SIGKILL');
      expect(await until(() => !runs(last), 8000)).toBe(true);
    } finally {
      main.kill('SIGKILL');
      for (const pid of children()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
  }, 30_000);
});
