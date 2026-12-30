/** Faults that the fuzz areas 26 to 31 found in options and small functions that had no rule before. */
import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { BareEdge, generateOpenAPISpec } from '../src/edge';
import { createGrpcClient, createGrpcServer, defineService, proto } from '../src/grpc';
import { otel } from '../src/utils/otel';
import { kvStore, upstashStore } from '../src/utils/store';
import { serverTiming, tracing } from '../src/utils/tracing';

const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const bunVersion: string | undefined = (globalThis as any).Bun?.version;
const oldBun = bunVersion !== undefined && Number(bunVersion.split('.')[0]) === 1 && Number(bunVersion.split('.')[1]) < 5;

const fakeKv = () => {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key: string) { const v = data.get(key); return v === undefined ? null : JSON.parse(String(v)); },
    async put(key: string, value: unknown) { data.set(key, value); },
    async delete(key: string) { data.delete(key); },
    async list() { return { keys: [...data.keys()].map((name) => ({ name })), list_complete: true }; }
  };
};

describe('stores', () => {
  it('kvStore().incr() goes on from a number that set() stored', async () => {
    const store = kvStore(fakeKv() as any);
    await store.set('hits', 5);
    expect((await store.incr('hits', 60_000)).count).toBe(6);
    expect((await store.incr('hits', 60_000)).count).toBe(7);
  });

  it('set() with undefined stores null in kvStore() and upstashStore()', async () => {
    const kv = fakeKv();
    await kvStore(kv as any).set('a', undefined);
    expect([...kv.data.values()]).toEqual(['null']);

    const sent: any[] = [];
    const upstash = upstashStore({
      url: 'https://redis.test', token: 't',
      fetchImpl: (async (_url: any, init: any) => { sent.push(JSON.parse(init.body)); return Response.json({ result: 'OK' }); }) as any
    });
    await upstash.set('a', undefined);
    expect(sent.flat(2).filter((x) => x === 'null')).toHaveLength(1);
  });
});

describe('Server-Timing', () => {
  for (const [side, App] of [['BareJS', BareJS], ['BareEdge', BareEdge]] as const) {
    for (const [name, mw] of [['tracing()', () => tracing({ exposeTraceparent: false })], ['serverTiming()', () => serverTiming('db')]] as const) {
      it(`${name} on ${side} adds one time to a response that the app returns for every request`, async () => {
        const shared = new Response(null, { status: 201 });
        const app: any = new (App as any)();
        app.use(mw());
        app.get('/', () => shared);
        for (let i = 0; i < 3; i++) {
          const res: Response = await app.fetch(new Request('http://x.test/'));
          expect(res.status).toBe(201);
          expect(res.headers.get('server-timing')!.split(',')).toHaveLength(1);
        }
      });
    }
  }
});

describe('schemas for headers', () => {
  const headers = {
    type: 'object',
    properties: { 'x-page': { type: 'integer', minimum: 1 }, 'x-dry-run': { type: 'boolean' } },
    required: ['x-page']
  } as const;
  for (const [side, App] of [['BareJS', BareJS], ['BareEdge', BareEdge]] as const) {
    it(`numbers and booleans fit on ${side}`, async () => {
      const app: any = new (App as any)();
      app.get('/', { headers }, (ctx: any) => ctx.json({ ok: true }));
      const ask = async (h: Record<string, string>) => (await app.fetch(new Request('http://x.test/', { headers: h }))).status;
      expect(await ask({ 'x-page': '3', 'x-dry-run': 'true' })).toBe(200);
      expect(await ask({ 'x-page': '0' })).toBe(400);
      expect(await ask({ 'x-page': 'three' })).toBe(400);
      expect(await ask({ 'x-page': '3', 'x-dry-run': 'maybe' })).toBe(400);
      expect(await ask({})).toBe(400);
    });
  }
});

describe('optional parameters on BareEdge', () => {
  it('are two paths for listRoutes(), findRouteIssues(), suggestRoute() and the docs, as on BareJS', async () => {
    const edge = new BareEdge();
    const main = new BareJS();
    for (const app of [edge, main] as any[]) {
      app.get('/users/:id?', (ctx: any) => ctx.json({ id: ctx.params.id ?? null }));
      app.get('/:lang?', (ctx: any) => ctx.json({ lang: ctx.params.lang ?? null }));
    }
    const paths = (app: any) => app.listRoutes().map((r: any) => r.path).sort();
    expect(paths(edge)).toEqual(['/', '/:lang', '/users', '/users/:id']);
    expect(paths(edge)).toEqual(paths(main));
    expect(Object.keys((generateOpenAPISpec(edge.routes as any) as any).paths).sort()).toEqual(['/', '/users', '/users/{id}', '/{lang}']);
    expect(edge.suggestRoute('GET', '/user')).toBe(main.suggestRoute('GET', '/user'));

    for (const [path, body] of [['/users', { id: null }], ['/users/7', { id: '7' }], ['/', { lang: null }]] as const) {
      expect(await (await edge.fetch(new Request(`http://x.test${path}`))).json()).toEqual(body as any);
    }

    edge.get('/users', () => 'again');
    expect(edge.findRouteIssues().join(' ')).toContain('/users');
  });
});

describe('otel()', () => {
  const start = (answer: () => Response) => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    let done = 0;
    const mw = otel({
      url: 'https://otlp.test/v1/traces', serviceName: 's', batchSize: 1, flushIntervalMs: 0,
      fetchImpl: (async () => { await gate; done++; return answer(); }) as any
    });
    return { mw, open, done: () => done, app: new BareJS().use(mw).get('/', () => 'ok') };
  };

  it('flush() waits for the exports that run already', async () => {
    const t = start(() => new Response('{}'));
    await t.app.request('/');
    let flushed = false;
    const flush = t.mw.flush().then((ok) => { flushed = true; return ok; });
    await new Promise((r) => setTimeout(r, 20));
    expect(flushed).toBe(false);
    t.open();
    expect(await flush).toBe(true);
    expect(t.done()).toBe(1);
  });

  it('flush() tells that one of them failed', async () => {
    const t = start(() => new Response('no', { status: 400 }));
    await t.app.request('/');
    const flush = t.mw.flush();
    t.open();
    expect(await flush).toBe(false);
  });
});

describe('wsMaxPayloadLength', () => {
  it('closes the connection for a longer message, on every server', async () => {
    const got: number[] = [];
    const app = new BareJS();
    app.ws('/ws', { message: (ws: any, m: any) => { got.push(m.length); ws.send(String(m.length)); } } as any);
    const server: any = await app.listen(0, '127.0.0.1', false, { engine: 'http', wsMaxPayloadLength: 1000 });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      const closed = new Promise<void>((r) => { ws.onclose = () => r(); });
      await new Promise<void>((ok, bad) => { ws.onopen = () => ok(); ws.onerror = () => bad(new Error('no connection')); });
      const answer = new Promise<string>((r) => { ws.onmessage = (e) => r(String(e.data)); });
      ws.send('x'.repeat(1000));
      expect(await answer).toBe('1000');
      ws.send('x'.repeat(1001));
      await closed;
      expect(got).toEqual([1000]);
    } finally {
      await server.stop(true);
    }
  });
});

describe('createGrpcClient()', () => {
  const Msg = proto.message({ n: proto.int32(1) }, 'Msg');
  const service = defineService('t.Many', {
    One: { request: Msg, response: Msg, handler: async (r: any) => { await new Promise((ok) => setTimeout(ok, 5)); return r; } },
    List: { kind: 'server-stream', request: Msg, response: Msg, handler: async function* (r: any) { yield r; yield r; } }
  } as any) as any;
  const start = async (maxConcurrentStreams: number) => {
    const server = createGrpcServer({ maxConcurrentStreams });
    server.service(service.name, service.methods);
    const handle = await server.listen(0, { host: '127.0.0.1' });
    return { handle, client: createGrpcClient(`http://127.0.0.1:${handle.port}`, service) as any };
  };
  const test = isDeno || oldBun ? it.skip : it;

  test('sends many calls at once on a new connection without a refusal by the server', async () => {
    const { handle, client } = await start(5);
    try {
      const calls = Array.from({ length: 60 }, (_, n) => client.One({ n: n + 1 }));
      const list = (async () => { const out: number[] = []; for await (const m of client.List({ n: 9 })) out.push(m.n); return out; })();
      expect((await Promise.all(calls)).map((r: any) => r.n)).toEqual(Array.from({ length: 60 }, (_, n) => n + 1));
      expect(await list).toEqual([9, 9]);
    } finally {
      await client.close(0);
      await handle.stop(0);
    }
  });

  test('a call that waits for the connection can be stopped, and close() lets the others end', async () => {
    const { handle, client } = await start(2);
    try {
      const stop = new AbortController();
      const first = client.One({ n: 1 });
      const stopped = client.One({ n: 2 }, { signal: stop.signal }).then(() => 'ok', (e: any) => e.status);
      const last = Promise.all([3, 4, 5, 6, 7].map((n) => client.One({ n })));
      stop.abort();
      const closing = client.close();
      expect(await stopped).toBe(1);
      expect([(await first).n, ...(await last).map((r: any) => r.n)]).toEqual([1, 3, 4, 5, 6, 7]);
      await closing;
    } finally {
      await handle.stop(0);
    }
  });

  test('all calls fail with UNAVAILABLE when there is no server', async () => {
    const { handle, client } = await start(2);
    await handle.stop(0);
    const codes = await Promise.all([1, 2, 3].map((n) => client.One({ n }, { timeoutMs: 5000 }).then(() => 0, (e: any) => e.status)));
    expect(codes).toEqual([14, 14, 14]);
    await client.close(0);
  });
});
