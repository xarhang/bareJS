import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { BareJS } from '../src/core/bare';
import { buildUwsRoutes } from '../src/core/native-routes';
import { serveUws } from '../src/runtime/uws';
import { compress } from '../src/utils/compress';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A uWebSockets.js stand-in that is as strict as the real one about types and about use after the end. */
function strictUws() {
  const handlers: Record<string, Function> = {};
  let ws: any;
  const app: any = {
    ws: (_p: string, cfg: any) => { ws = cfg; },
    listen: (_h: string, _p: number, cb: (t: any) => void) => cb({})
  };
  for (const m of ['get', 'head', 'del', 'options', 'post', 'put', 'patch', 'any']) {
    app[m] = (p: string, h: Function) => { handlers[`${m} ${p}`] = h; };
  }
  const mod = { DISABLED: 0, App: () => app, us_socket_local_port: () => 1, us_listen_socket_close() {} };

  const call = (key: string, init: { method?: string; url?: string; query?: string; headers?: [string, string][]; params?: string[] } = {}) => {
    const out = { status: '200 OK', headers: [] as [string, string][], body: Buffer.alloc(0), done: false, noLength: false };
    let gone = false;
    let onAborted: (() => void) | undefined;
    let onData: ((ab: ArrayBuffer, last: boolean) => void) | undefined;
    const use = () => { if (gone || out.done) throw new Error('uWS.HttpResponse must not be accessed'); };
    const add = (d: any) => {
      if (d === undefined) return;
      if (typeof d !== 'string' && !(d instanceof Uint8Array) && !(d instanceof ArrayBuffer)) throw new Error('Text and data can only be passed by String, ArrayBuffer or TypedArray.');
      out.body = Buffer.concat([out.body, Buffer.from(d as any)]);
    };
    const res: any = {
      cork: (fn: () => void) => { use(); fn(); },
      writeStatus: (s: string) => { use(); out.status = s; },
      writeHeader: (k: string, v: string) => { use(); out.headers.push([k, v]); },
      write: (d: any) => { use(); add(d); return true; },
      end: (d?: any) => { use(); add(d); out.done = true; },
      endWithoutBody: (n?: number) => { use(); out.noLength = n === undefined; out.done = true; },
      close: () => { use(); gone = true; onAborted?.(); },
      onAborted: (cb: () => void) => { use(); onAborted = cb; },
      onData: (cb: any) => { use(); onData = cb; },
      onWritable() {},
      getRemoteAddressAsText: () => { use(); return Buffer.from('192.0.2.1'); }
    };
    const headers = init.headers ?? [];
    const req = {
      getMethod: () => init.method ?? 'get',
      getUrl: () => init.url ?? '/x',
      getQuery: () => init.query ?? '',
      getHeader: (k: string) => headers.find(([n]) => n === k)?.[1] ?? '',
      getParameter: (i: number) => init.params?.[i] ?? '',
      forEach: (cb: (k: string, v: string) => void) => headers.forEach(([k, v]) => cb(k, v))
    };
    handlers[key]!(res, req);
    // The real library ends the process here
    if (!out.done && !onAborted) throw new Error('terminate: no response and no abort handler');
    return { out, abort: () => { gone = true; onAborted?.(); }, data: (b: Uint8Array, last: boolean) => onData!(b.slice().buffer as ArrayBuffer, last) };
  };
  const serve = (bare: BareJS, extra: any = {}) => {
    const uwsRoutes = buildUwsRoutes(bare as any) as any;
    (bare as any).server = serveUws({ port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1 << 20, fetch: (r: Request, ip: any) => bare.fetch(r, ip), uwsRoutes, ...extra } as any, mod);
    return (uwsRoutes ?? []).map((r: any) => `${r.method} ${r.path}`);
  };
  return { call, serve, handlers, ws: () => ws };
}

describe('audit a03: uWebSockets.js driver', () => {
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => { rejections.push(e); };
  beforeEach(() => { rejections.length = 0; process.on('unhandledRejection', onRejection); });
  afterEach(() => { process.off('unhandledRejection', onRejection); });

  it('runs a hook that was added after listen() on every route kind', async () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/zero', () => 'zero');
    app.get('/ctx', (ctx) => ctx.text('ctx'));
    app.post('/body', (ctx) => ctx.text('body'));
    const routes = u.serve(app);
    expect(routes.length).toBeGreaterThan(1);
    app.onRequest(() => new Response('no', { status: 401 }));
    for (const r of routes) {
      const [method, path] = r.split(' ');
      const c = u.call(`${method.toLowerCase()} ${path}`, { method: method.toLowerCase(), url: path, headers: [['host', 'x']] });
      if (method === 'POST') c.data(new Uint8Array(3), true);
      await tick();
      expect([r, c.out.status, c.out.body.toString()]).toEqual([r, '401 Unauthorized', method === 'HEAD' ? '' : 'no']);
    }
  });

  it('answers when a handler gives a helper something that is not a string or bytes', () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/missing', compress(), (ctx) => ctx.text(ctx.query.a as any));
    app.get('/number', (ctx) => ctx.text(5 as any));
    app.get('/null', (ctx) => ctx.bytes(null as any));
    u.serve(app);
    expect(u.call('get /missing', { headers: [['accept-encoding', 'gzip']] }).out).toMatchObject({ status: '200 OK', done: true });
    expect(u.call('get /number').out.body.toString()).toBe('5');
    expect(u.call('get /null').out.done).toBe(true);
  });

  const shared = new Response('x');
  const unusual: Array<[string, (ctx: any) => unknown, any?]> = [
    ['compress() and text(undefined)', (ctx) => ctx.text(ctx.query.a), compress()],
    ['text(null)', (ctx) => ctx.text(null)],
    ['text(number)', (ctx) => ctx.text(5)],
    ['an async bigint', async () => ({ n: 1n })],
    ['an async Response that is used twice', async () => shared]
  ];
  for (const [name, handler, mw] of unusual) {
    it(`always ends the request: ${name}`, async () => {
      const u = strictUws();
      const app = new BareJS();
      if (mw) app.get('/x', mw, handler as any);
      else app.get('/x', handler as any);
      expect(u.serve(app)).toEqual(['GET /x']);
      const calls = [1, 2].map(() => u.call('get /x', { headers: [['accept-encoding', 'gzip']] }));
      await tick(20);
      expect(calls.map((c) => c.out.done)).toEqual([true, true]);
      expect(rejections).toEqual([]);
    });
  }

  it('answers 500 instead of an unhandled rejection when an async result cannot be sent', async () => {
    const u = strictUws();
    const app = new BareJS();
    const used = new Response('once');
    used.body!.getReader();
    app.get('/bigint', async () => ({ a: 10n }));
    app.get('/ctx', async (ctx) => { await tick(1); return { a: 10n, q: ctx.query }; });
    app.post('/post', async (ctx) => { await tick(1); return { a: 10n, q: ctx.query }; });
    app.get('/used', async () => used);
    u.serve(app, { fetch: () => used });
    const post = u.call('post /post');
    post.data(new Uint8Array(1), true);
    const all = [u.call('get /bigint'), u.call('get /ctx'), u.call('get /used'), u.call('any /*'), post];
    await tick(20);
    for (const c of all) expect(c.out).toMatchObject({ status: '500 Internal Server Error', done: true });
    expect(rejections).toEqual([]);
  });

  it('keeps ctx with its request until an async handler has ended', async () => {
    const u = strictUws();
    const app = new BareJS();
    const seen: any[] = [];
    app.get('/a/:id', async (ctx) => {
      const res = ctx.json({ ok: true });
      await tick(20);
      seen.push([ctx.params.id, ctx.getHeader('x-token')]);
      if (ctx.query.fail) throw new Error('late');
      return res;
    });
    app.get('/b/:id', async (ctx) => { await tick(40); return ctx.getHeader('x-token'); });
    expect(u.serve(app)).toEqual(['GET /a/:id', 'GET /b/:id']);
    const a = u.call('get /a/:id', { params: ['alice'], headers: [['x-token', 'A']] });
    u.call('get /b/:id', { params: ['bob'], headers: [['x-token', 'B']] });
    const late = u.call('get /a/:id', { params: ['carol'], query: 'fail=1', headers: [['x-token', 'C']] });
    await tick(60);
    expect(seen).toEqual([['alice', 'A'], ['carol', 'C']]);
    expect(a.out.body.toString()).toBe('{"ok":true}');
    expect(late.out.status).toBe('500 Internal Server Error');
    expect(rejections).toEqual([]);
  });

  it('does not show a property set on ctx to the next request', async () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/x', async (ctx: any) => {
      const before = ctx.account ?? null;
      ctx.account = ctx.query.name;
      await tick(1);
      return ctx.json({ before });
    });
    u.serve(app);
    const replies = [];
    for (const name of ['alice', 'bob']) {
      const { out } = u.call('any /*', { query: `name=${name}` });
      await tick(20);
      replies.push(out.body.toString());
    }
    expect(replies).toEqual(['{"before":null}', '{"before":null}']);
  });

  it('code that still uses ctx after the reply cannot change another reply', async () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/login', (ctx) => {
      const name = ctx.query.name!;
      tick(5).then(() => { ctx.setHeader('x-late', name); ctx.status(500); });
      return ctx.json({ name });
    });
    app.get('/me', async (ctx) => { await tick(20); return ctx.json({ ok: true }); });
    expect(u.serve(app)).toEqual(['GET /login', 'GET /me']);
    u.call('get /login', { query: 'name=alice' });
    const { out } = u.call('get /me');
    await tick(40);
    expect([out.status, out.body.toString()]).toEqual(['200 OK', '{"ok":true}']);
    expect(out.headers.map(([k]) => k)).toEqual(['content-type']);
  });

  it('a second stop() waits for the requests of the first one', async () => {
    const u = strictUws();
    const app = new BareJS();
    const ev: string[] = [];
    app.get('/slow', async () => { await tick(60); ev.push('handled'); return 'done'; });
    app.onStop(() => { ev.push('stopped'); });
    u.serve(app);
    const { out } = u.call('get /slow');
    void app.stop();
    await app.stop();
    expect(ev).toEqual(['handled', 'stopped']);
    expect(out.body.toString()).toBe('done');
  });

  it('sends only the reply that the handler returns', () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/x', (ctx) => {
      const full = ctx.json({ secret: 1 });
      ctx.redirect('/elsewhere');
      return ctx.query.ok ? full : ctx.status(403).text('denied');
    });
    u.serve(app);
    const { out } = u.call('get /x');
    expect([out.status, out.body.toString()]).toEqual(['403 Forbidden', 'denied']);
    expect(out.headers.map(([k]) => k)).toEqual(['content-type']);
    expect(u.call('get /x', { query: 'ok=1' }).out.body.toString()).toBe('{"secret":1}');
  });

  it('joins repeated request headers, before and after an await', async () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/s', (ctx) => ctx.json([ctx.getHeader('x-role'), ctx.getHeader('cookie')]));
    app.get('/a', async (ctx) => { await tick(1); return ctx.getHeader('x-role'); });
    u.serve(app);
    const headers: [string, string][] = [['x-role', 'a'], ['cookie', 'a=1'], ['x-role', 'b'], ['cookie', 'b=2']];
    expect(u.call('get /s', { headers }).out.body.toString()).toBe('["a, b","a=1; b=2"]');
    const a = u.call('get /a', { headers });
    for (let i = 0; i < 200 && !a.out.done; i++) await tick(5);
    expect(a.out.body.toString()).toBe('a, b');
  });

  it('refuses a status or header name that would change the response head', () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/status', (ctx) => ctx.status(ctx.query.s as any).text('x'));
    app.get('/name', (ctx) => ctx.setHeader(ctx.query.n!, 'v').text('x'));
    u.serve(app);
    for (const s of ['201%0d%0aX-Evil:1', '99', '700', 'abc']) {
      expect(u.call('get /status', { query: `s=${s}` }).out.status).toBe('500 Internal Server Error');
    }
    expect(u.call('get /status', { query: 's=418' }).out.status).toBe('418');
    expect(u.call('get /name', { query: 'n=a:%20b' }).out.status).toBe('500 Internal Server Error');
  });

  it('keeps Vary on a compressed reply that already names Accept-Encoding', () => {
    const u = strictUws();
    const app = new BareJS();
    app.get('/v', compress(), (ctx) => ctx.setHeader('vary', 'Origin, Accept-Encoding').text('a'.repeat(5000)));
    u.serve(app);
    const { out } = u.call('get /v', { headers: [['accept-encoding', 'gzip']] });
    expect(Object.fromEntries(out.headers)).toMatchObject({ 'content-encoding': 'gzip', vary: 'Origin, Accept-Encoding' });
  });

  it('runs DELETE handlers that read a body, and bound handlers, on the full Context', () => {
    const u = strictUws();
    const app = new BareJS();
    app.delete('/raw', async (ctx) => ctx.rawText());
    app.delete('/req', async (ctx) => ctx.req.text());
    app.delete('/plain', (ctx) => ctx.text('ok'));
    app.get('/bound', (function (...args: any[]) { return args[0].text('ok'); }).bind(null));
    expect(u.serve(app)).toEqual(['DELETE /plain']);
  });

  it('gives a DELETE handler the body', async () => {
    const u = strictUws();
    const app = new BareJS();
    app.delete('/x', async (ctx) => ctx.text(`b=${await ctx.rawText()}`));
    const native = u.serve(app).length > 0;
    const c = u.call(native ? 'del /x' : 'any /*', { method: 'delete', headers: [['content-length', '5']] });
    if (!native) c.data(new TextEncoder().encode('hello'), true);
    await tick(20);
    expect(c.out.body.toString()).toBe('b=hello');
  });

  it('cancels the stream of a handler that replies after the client left', async () => {
    const u = strictUws();
    const app = new BareJS();
    let live = 0;
    app.get('/x', async () => {
      await tick(10);
      return new Response(new ReadableStream({ start() { live++; }, cancel() { live--; } }));
    });
    u.serve(app);
    for (const key of ['get /x', 'any /*']) u.call(key).abort();
    await tick(5);
    expect(live).toBe(0);
    await tick(30);
    expect(live).toBe(0);
  });

  it('cancels a stream that nobody will read, and fires the disconnect signal', async () => {
    const u = strictUws();
    const app = new BareJS();
    let cancelled = 0;
    let aborted = 0;
    const endless = () => new Response(new ReadableStream({
      async pull(c) { await tick(1); c.enqueue(new Uint8Array(600)); },
      cancel() { cancelled++; }
    }), { headers: { 'content-type': 'text/plain' } });
    app.get('/late', async () => { await tick(10); return endless(); });
    app.get('/big', compress({ maxSize: 1000 }), () => endless());
    app.head('/head', () => endless());
    u.serve(app, {
      fetch: async (req: Request) => {
        req.signal.addEventListener('abort', () => aborted++);
        await tick(10);
        return endless();
      }
    });
    u.call('get /late').abort();
    u.call('any /*').abort();
    const big = u.call('get /big', { headers: [['accept-encoding', 'gzip']] });
    const head = u.call('head /head');
    for (let i = 0; i < 200 && !(big.out.body.byteLength > 1000 && head.out.done && cancelled >= 3); i++) await tick(5);
    expect(big.out.body.byteLength).toBeGreaterThan(1000);
    big.abort();
    for (let i = 0; i < 200 && cancelled < 4; i++) await tick(5);
    expect(head.out).toMatchObject({ done: true, noLength: true });
    expect([cancelled, aborted]).toEqual([4, 1]);
  });

  it('joins a body that arrives in many small chunks', async () => {
    const u = strictUws();
    const app = new BareJS();
    app.post('/p', async (ctx) => ctx.bytes(await ctx.rawBytes()));
    u.serve(app);
    const body = Uint8Array.from({ length: 5000 }, (_, i) => i % 251);
    for (const key of ['post /p', 'any /*']) {
      const c = u.call(key, { method: 'post', url: '/p' });
      for (const b of body) c.data(Uint8Array.of(b), false);
      c.data(new Uint8Array(0), true);
      await tick(10);
      expect(c.out.body.equals(Buffer.from(body))).toBe(true);
    }
  });

  it('holds a body of 1-byte chunks in memory near its own size', async () => {
    const u = strictUws();
    const app = new BareJS();
    app.post('/p', async (ctx) => String((await ctx.rawBytes()).byteLength));
    u.serve(app);
    const { Bun, gc: exposed } = globalThis as any;
    if (!Bun?.version && !exposed) setFlagsFromString('--expose-gc');
    const gc = Bun?.version ? () => Bun.gc(true) : exposed ?? runInNewContext('gc');
    const used = () => { gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; };
    const byte = Uint8Array.of(1);
    for (const key of ['post /p', 'any /*']) {
      const c = u.call(key, { method: 'post', url: '/p' });
      const before = used();
      for (let i = 0; i < 300_000; i++) c.data(byte, false);
      expect((used() - before) / 1e6).toBeLessThan(5);
      c.data(new Uint8Array(0), true);
      await tick(10);
      expect(c.out.body.toString()).toBe('300000');
    }
  });

  for (const kind of ['sync', 'async', 'open']) {
    it(`closes only the socket whose WebSocket handler fails: ${kind}`, async () => {
      const u = strictUws();
      const app: any = new BareJS();
      const handler = {
        open() { if (kind === 'open') throw new Error('boom'); },
        message: kind === 'async' ? async (_: any, m: string) => { JSON.parse(m); } : (_: any, m: string) => { JSON.parse(m); }
      };
      u.serve(app, { ws: { routes: new Map([['/ws', handler]]), adapter: app.wsAdapter } });
      const connect = () => {
        const ud = { handler, wrapped: null };
        const raw = { closed: [] as number[], getUserData: () => ud, end: (code: number) => { raw.closed.push(code); }, send: () => 1 };
        return raw;
      };
      const [bad, good] = [connect(), connect()];
      let thrown: unknown;
      try {
        u.ws().open(bad);
        if (kind !== 'open') u.ws().message(bad, new TextEncoder().encode('{bad').buffer, false);
      } catch (e) { thrown = e; } // the real library ends the process here
      if (kind !== 'open') u.ws().message(good, new TextEncoder().encode('{}').buffer, false);
      await tick(20);
      expect(thrown).toBeUndefined();
      expect(rejections).toEqual([]);
      expect([bad.closed, good.closed]).toEqual([[1011], []]);
    });
  }

  it('ignores WebSocket calls after the client has closed', async () => {
    const u = strictUws();
    const app = new BareJS();
    const socket = {
      send(ws: any) { return [ws.send('x'), ws.subscribe('t'), ws.unsubscribe('t'), ws.publish('t', 'x'), ws.close()]; }
    };
    let result: any;
    const adapter = { open() {}, close() {}, drain() {}, async message(ws: any) { await tick(5); result = socket.send(ws); } };
    u.serve(app, { ws: { routes: new Map(), adapter } });
    let closed = false;
    const guard = () => { if (closed) throw new Error('Invalid access of closed uWS.WebSocket/SSLWebSocket.'); return 1; };
    const ud = { handler: {}, wrapped: null };
    const raw = { getUserData: () => ud, send: guard, subscribe: guard, unsubscribe: guard, publish: guard, end: guard };
    u.ws().message(raw, new ArrayBuffer(1), false);
    u.ws().close(raw, 1000, new ArrayBuffer(0));
    closed = true;
    await tick(20);
    expect(result).toEqual([0, false, false, false, undefined]);
    expect(rejections).toEqual([]);
  });
});
