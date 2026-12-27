import { describe, expect, test } from 'bun:test';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { BareJS, BareRouter, timeout } from '../src/index';
import { BareEdge } from '../src/edge';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Native Bun routes and `Bun.spawn` exist only there. */
const bunTest = (process.versions as any).bun ? test : test.skip;
const lanIp = Object.values(networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address;

/** Runs `body` in its own process, because it sends signals or ends the process. */
const child = async (body: string) => {
  const proc = Bun.spawn([process.execPath, '-e', `const { BareJS } = await import(${JSON.stringify(import.meta.dir + '/../src/index.ts')});\n${body}`], {
    env: { ...process.env, NODE_ENV: 'production' }, stdout: 'pipe', stderr: 'pipe'
  });
  const out = await new Response(proc.stdout).text();
  return { code: await proc.exited, out };
};

describe('pooled context', () => {
  test('a property assigned on ctx is not visible to the next request', async () => {
    const app = new BareJS({ poolSize: 8 });
    const key = Symbol('k');
    app.use((ctx: any, next: any) => {
      const t = ctx.req.headers.get('x-tok');
      if (t) { ctx.account = t; ctx.store.account = t; ctx[key] = t; ctx.json = () => new Response(t); }
      return next();
    });
    app.get('/me', (ctx: any) => ctx.json({ a: ctx.account ?? null, s: ctx[key] ?? null, st: ctx.store.account ?? null }));
    await app.request('/me', { headers: { 'x-tok': 'alice' } });
    expect(await (await app.request('/me')).json()).toEqual({ a: null, s: null, st: null });
  });

  test('the same on a listening server', async () => {
    const app = new BareJS({ poolSize: 8 });
    app.get('/me', (ctx: any) => {
      const before = ctx.account ?? null;
      ctx.account = ctx.query.u;
      return ctx.json({ before });
    });
    const s = app.listen(0, '127.0.0.1');
    while (!s.port) await sleep(5);
    await fetch(`http://127.0.0.1:${s.port}/me?u=alice`);
    expect(await (await fetch(`http://127.0.0.1:${s.port}/me?u=bob`)).json()).toEqual({ before: null });
    await app.stop(true);
  });

  test('a derived property leaves nothing behind', async () => {
    let n = 0;
    const derived = new BareJS({ poolSize: 8 }).derive((): any => (n++ === 0 ? { tenant: 'alice' } : {}));
    derived.get('/', (ctx: any) => ctx.json(ctx.tenant ?? null));
    expect(await (await derived.request('/')).json()).toBe('alice');
    expect(await (await derived.request('/')).json()).toBe(null);
  });
});

describe('ctx.ip on Bun', () => {
  const ipApp = () => {
    const app = new BareJS();
    const seen: string[] = [];
    app.get('/admin', (ctx: any, next: any) => { seen.push(ctx.ip); return next(); }, () => 'x');
    app.post('/admin', async (ctx: any, next: any) => { await sleep(40); seen.push(ctx.ip); return next(); }, () => 'x');
    return { app, seen, server: app.listen(0, '0.0.0.0') };
  };

  (lanIp ? bunTest : test.skip)('HEAD of a GET route has the address of the client', async () => {
    const { app, seen, server } = ipApp();
    await fetch(`http://${lanIp}:${server.port}/admin`);
    await fetch(`http://${lanIp}:${server.port}/admin`, { method: 'HEAD' });
    expect(seen).toEqual([lanIp!, lanIp!]);
    await app.stop(true);
  });

  bunTest('a client that disconnected early is not loopback', async () => {
    const { app, seen, server } = ipApp();
    const c = connect(server.port, '127.0.0.1');
    c.on('error', () => {});
    c.write('POST /admin HTTP/1.1\r\nHost: h\r\nContent-Length: 0\r\n\r\n');
    await sleep(15);
    c.resetAndDestroy();
    await sleep(80);
    expect(seen).toEqual(['0.0.0.0']);
    await app.stop(true);
    expect(await (await new BareJS().get('/', (ctx: any) => ctx.ip).request('/')).text()).toBe('0.0.0.0');
  });
});

describe('middleware that cannot run is refused at startup', () => {
  const auth = () => new Response('no', { status: 401 });
  const h = () => 'secret';
  test('arrays, undefined and unknown options', () => {
    const bad: Array<(a: any) => void> = [
      (a) => a.get('/x', [auth], h),
      (a) => a.get('/x', undefined, h),
      (a) => a.get('/x', { auth: true }, h),
      (a) => a.get('/x', Promise.resolve(auth), Promise.resolve(h), [h]),
      (a) => a.use([auth]),
      (a) => a.use(undefined),
      (a) => a.use('/x', [auth], new BareRouter()),
      (a) => a.group('/x', undefined, () => {})
    ];
    for (const make of [() => new BareJS(), () => new BareRouter(), () => new BareJS().macro({ role: {} })]) {
      for (const fn of bad) expect(() => fn(make())).toThrow(TypeError);
    }
  });

  test('schemas, registered macros and `cond && mw` still work', async () => {
    const app = new BareJS().macro({ auth: { beforeHandle: auth } });
    app.use(false as any);
    app.get('/a', { auth: true, detail: { tags: ['x'] } } as any, h);
    app.get('/b', { auth: false, stripUnknown: true } as any, false, h);
    expect((await app.request('/a')).status).toBe(401);
    expect((await app.request('/b')).status).toBe(200);
  });
});

describe('sub-app onRequest hooks', () => {
  const make = () => {
    const sub = new BareJS();
    sub.onRequest((req) => (req.headers.get('x-key') === 'k' ? undefined : new Response('no', { status: 401 })));
    sub.get('/x', () => 'secret');
    return sub;
  };
  test('run for route(), use(), group() and nested mounts, and only for the routes of the sub-app', async () => {
    const mid = new BareRouter();
    mid.route('/deep', make());
    const app = new BareJS();
    app.get('/open', () => 'open');
    app.route('/a', make());
    app.use('/b', make());
    app.route('/c', mid);
    app.group('/d', (r: any) => {
      r.onRequest(() => new Response('no', { status: 401 }));
      r.get('/x', () => 'secret');
    });
    expect((await app.request('/open')).status).toBe(200);
    for (const p of ['/a/x', '/b/x', '/c/deep/x', '/d/x']) {
      expect((await app.request(p)).status).toBe(401);
      expect((await app.request(p, { method: 'HEAD' })).status).toBe(401);
    }
    expect((await app.request('/c/deep/x', { headers: { 'x-key': 'k' } })).status).toBe(200);
  });
});

bunTest('hooks, trustProxy and routes added after listen() apply to native routes', async () => {
  const app = new BareJS();
  app.get('/x', (ctx: any) => ctx.text(ctx.ip));
  app.ws('/ws', { message() {} });
  const s = app.listen(0, '127.0.0.1');
  const get = (init?: RequestInit) => fetch(`http://127.0.0.1:${s.port}/x`, init);
  expect(await (await get()).text()).toBe('127.0.0.1');
  app.trustProxy(true);
  expect(await (await get({ headers: { 'x-forwarded-for': '1.2.3.4' } })).text()).toBe('1.2.3.4');
  app.onRequest((req) => (req.url.endsWith('/x') ? new Response('no', { status: 401 }) : undefined));
  expect((await get()).status).toBe(401);
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`);
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('ws')); });
  ws.close();
  await app.stop(true);
});

test('timeout(): defer() runs once the handler has stopped, and ctx.signal is aborted', async () => {
  const app = new BareJS();
  const ev: string[] = [];
  app.get('/s', timeout(20), async (ctx: any) => {
    ctx.defer(() => { ev.push('release A'); });
    ctx.onAbort(() => { ev.push('abort'); });
    await sleep(60);
    ev.push('use A');
    ctx.defer(() => { ev.push('release B'); });
    throw new Error('late');
  });
  expect((await app.request('/s')).status).toBe(408);
  expect(ev).toEqual(['abort']);
  await sleep(80);
  expect(ev).toEqual(['abort', 'use A', 'release B', 'release A']);
});

test('cron() with an interval over 24.8 days does not run at once', async () => {
  const app = new BareJS();
  let n = 0;
  app.cron('monthly', 30 * 86_400_000, () => { n++; });
  await sleep(50);
  expect(n).toBe(0);
  await app.stop();
});

bunTest('cron() onError that rejects does not end the process', async () => {
  const r = await child(`
    process.on('unhandledRejection', () => process.exit(1));
    const app = new BareJS();
    app.cron('c', 10, () => { throw new Error('x'); }, { onError: async () => { throw new Error('alert failed'); } });
    await new Promise((r) => setTimeout(r, 80)); console.log('alive'); process.exit(0);`);
  expect(r).toMatchObject({ code: 0 });
  expect(r.out).toContain('alive');
});

test('cron() onError that rejects leaves no unhandled rejection', async () => {
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => { rejections.push(e); };
  process.on('unhandledRejection', onRejection);
  const app = new BareJS();
  let failed = 0;
  app.cron('c', 10, () => { throw new Error('x'); }, { onError: async () => { failed++; throw new Error('alert failed'); } });
  await sleep(60);
  await app.stop();
  process.off('unhandledRejection', onRejection);
  expect(failed).toBeGreaterThan(0);
  expect(rejections).toEqual([]);
});

test('a second stop() waits for the requests of the first one', async () => {
  const app = new BareJS();
  const ev: string[] = [];
  app.get('/slow', async () => { await sleep(200); ev.push('handled'); return 'done'; });
  app.onStop(() => { ev.push('stopped'); });
  const s = app.listen(0, '127.0.0.1');
  while (!s.port) await sleep(5);
  const reply = fetch(`http://127.0.0.1:${s.port}/slow`).then((r) => r.text());
  await sleep(60);
  void app.stop();
  await app.stop();
  expect(ev).toEqual(['handled', 'stopped']);
  expect(await reply).toBe('done');
});

// Windows has no signals
(process.platform === 'win32' ? test.skip : bunTest)('overlapping shutdowns wait for requests in flight before onStop and exit', async () => {
  const triggers = [
    `process.on('SIGTERM', () => { app.stop().then(() => process.exit(0)); }); process.kill(process.pid, 'SIGTERM');`,
    `process.emit('message', 'DRAIN_REQUEST'); process.emit('message', 'DRAIN_REQUEST');`,
    `void app.drain(); setTimeout(() => process.kill(process.pid, 'SIGTERM'), 30);`
  ];
  for (const trigger of triggers) {
    const { out } = await child(`
      const app = new BareJS();
      app.get('/slow', async () => { await new Promise((r) => setTimeout(r, 300)); console.log('handled'); return 'ok'; });
      app.onDrain(() => new Promise((r) => setTimeout(r, 100)));
      app.onStop(() => { console.log('stopped'); });
      const s = app.listen(0, '127.0.0.1');
      fetch('http://127.0.0.1:' + s.port + '/slow').catch(() => {});
      await new Promise((r) => setTimeout(r, 60));
      ${trigger}`);
    expect(out.replace(/\[.*\n/g, '')).toBe('handled\nstopped\n');
  }
});

test('stop(true) ends a graceful stop that is still waiting', async () => {
  const app = new BareJS();
  app.get('/hang', () => new Promise(() => {}));
  const s = app.listen(0, '127.0.0.1');
  fetch(`http://127.0.0.1:${s.port}/hang`).catch(() => {});
  await sleep(40);
  const t = performance.now();
  const graceful = app.stop();
  await sleep(20);
  await app.stop(true);
  await graceful;
  expect(performance.now() - t).toBeLessThan(2000);
});

test('regex params are checked on the decoded value, on every engine', async () => {
  for (const app of [new BareJS(), new BareEdge()] as any[]) {
    app.get('/f/:name{[^.]+}', (ctx: any) => ctx.text(ctx.params.name));
    const get = (p: string) => app.fetch(new Request(`http://h/f/${p}`));
    expect((await get('%2e%2e%2fetc')).status).toBe(404);
    expect((await get('a%2Eb')).status).toBe(404);
    expect(await (await get('caf%C3%A9')).text()).toBe('café');
    expect(await (await get('%ZZ')).text()).toBe('%ZZ');
  }
});

test('an async onError result that cannot be serialized still gives the default 500', async () => {
  const app = new BareJS();
  app.onError(async () => ({ n: 1n }));
  app.get('/x', () => { throw new Error('x'); });
  expect(await (await app.request('/x')).json()).toMatchObject({ status: 500 });
});

test('rpc() hides internal error messages unless NODE_ENV is development', async () => {
  const app = new BareJS();
  app.rpc('/r', { a() { throw new Error('db password'); }, b() { throw Object.assign(new Error('bad id'), { status: 400 }); } });
  const call = async (method: string) => {
    const r = await app.request('/r', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method, id: 1 }) });
    return ((await r.json()) as any).error.message;
  };
  const env = process.env.NODE_ENV;
  try {
    for (const value of [undefined, 'test', 'production']) {
      if (value === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = value;
      expect([value, await call('a')]).toEqual([value, 'Internal error']);
    }
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
  expect(await call('b')).toBe('bad id');
});

describe('Bun native routes match like the other engines', () => {
  for (const [name, route, path, params] of [
    ['a colon inside a segment', '/v1/things:archive/:id', '/v1/things:archive/7', { id: '7' }],
    ['repeated names', '/a/:id/b/:id', '/a/1/b/2', { id: '2' }]
  ] as const) {
    bunTest(name, async () => {
      const app = new BareJS();
      app.get(route, (ctx: any) => ctx.json(ctx.params));
      const s = app.listen(0, '127.0.0.1');
      expect(await (await fetch(`http://127.0.0.1:${s.port}${path}`)).json()).toEqual(params as any);
      await app.stop(true);
    });
  }
});
