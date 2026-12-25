import { afterEach, describe, expect, it } from 'bun:test';
import { connect } from 'node:net';
import { BareJS, rateLimit } from '../src/index';
import { BareEdge } from '../src/edge';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = (user?: string) => new Request('http://localhost/x', user ? { headers: { 'x-user': user } } : {});

describe('no state crosses requests', () => {
  for (const [name, App] of [['BareJS', BareJS], ['BareEdge', BareEdge]] as const) {
    for (const make of [() => new Response(), () => new Response(null, { status: 401 }), () => new Response(null, { status: 204 })]) {
      it(`${name}: a shared empty ${make().status} response does not keep a cookie`, async () => {
        const shared = make();
        const app: any = new App();
        app.get('/x', (ctx: any) => {
          const user = ctx.req.headers.get('x-user');
          if (user) ctx.setCookie('sid', user);
          else ctx.setHeader('x-a', '1');
          return shared;
        });
        expect((await app.fetch(get('alice'))).headers.get('set-cookie')).toContain('alice');
        const next = await app.fetch(get());
        expect(next.headers.get('set-cookie')).toBeNull();
        expect(next.headers.get('x-a')).toBe('1');
      });
    }
  }

  it('code that still uses ctx after the reply cannot change another reply', async () => {
    const app = new BareJS();
    app.get('/x', async (ctx: any) => {
      const user = ctx.req.headers.get('x-user');
      if (user) wait(5).then(() => { ctx.setCookie('sid', user); ctx.status(500); });
      else await wait(15);
      return ctx.json({ user });
    });
    await app.fetch(get('alice'));
    const res = await app.fetch(get());
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
  });
});

const listen = async (app: BareJS) => {
  const server = app.listen(0, '127.0.0.1');
  cleanups.push(() => app.stop());
  while (!server.port) await wait(5);
  return `http://127.0.0.1:${server.port}`;
};

it('the same with a synchronous handler on a native route, whatever poolSize says', async () => {
  const app = new BareJS(1);
  app.get('/login', (ctx: any) => {
    const user = ctx.query.u;
    wait(1).then(() => { ctx.setHeader('x-late', user); ctx.setCookie('sid', user); ctx.status(500); });
    return ctx.json({ user });
  });
  app.get('/slow', async (ctx: any) => { await wait(20); return ctx.json({ ok: 1 }); });
  const base = await listen(app);
  await fetch(`${base}/login?u=alice`);
  const res = await fetch(`${base}/slow`);
  expect([res.status, res.headers.get('set-cookie'), res.headers.get('x-late')]).toEqual([200, null, null]);
});

describe('repeated slashes', () => {
  const guard = (url: string) => (new URL(url).pathname.startsWith('/staff') ? new Response('login', { status: 401 }) : undefined);
  const add = (app: BareJS) => app.get('/staff', () => 'SECRET').get('/staff/:id', () => 'SECRET').get('/*', (ctx: any) => ctx.req.url);
  const apps: Array<[string, () => BareJS]> = [
    ['middleware', () => add(new BareJS().use((ctx: any, next: any) => guard(ctx.req.url) ?? next()))],
    ['onRequest', () => add(new BareJS().onRequest((req: any) => guard(req.url)) as BareJS)]
  ];
  for (const [name, make] of apps) {
    it(`do not get past a path check in ${name}`, async () => {
      const app = make();
      for (const path of ['/staff', '//staff', '///staff/5', '/staff//5', '//staff//']) {
        for (const method of ['GET', 'HEAD']) {
          expect([path, method, (await app.fetch(new Request(`http://localhost${path}`, { method }))).status]).toEqual([path, method, 401]);
        }
      }
      expect(await (await app.request('/x//y?next=//z')).text()).toBe('http://localhost/x/y?next=//z');
    });
  }

  it('do not get past a path check on a WebSocket route', async () => {
    const app = new BareJS().use((ctx: any, next: any) => guard(ctx.req.url) ?? next());
    app.ws('/staff', { message() {} });
    const base = await listen(app);
    for (const path of ['/staff', '//staff']) {
      const res = await new Promise<string>((resolve) => {
        const { host, hostname, port } = new URL(base);
        const socket = connect(Number(port), hostname, () => socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${'A'.repeat(22)}==\r\n\r\n`));
        socket.once('data', (d) => { socket.destroy(); resolve(d.toString().slice(9, 12)); });
      });
      expect([path, res]).toEqual([path, '401']);
    }
  });
});

it('routes with non-ASCII text match on every engine', async () => {
  const build = (App: any) => new App()
    .get('/ລາວ/:id', (ctx: any) => ctx.text(ctx.params.id))
    .get('/x/:ຊື່', (ctx: any) => ctx.text(ctx.params['ຊື່']))
    .route('/ພາກ', new App().get('/ສະ', (ctx: any) => ctx.text('sub')));
  const base = await listen(build(BareJS));
  const edge = build(BareEdge);
  for (const [path, text] of [['/ລາວ/5', '5'], ['/x/ກ', 'ກ'], ['/ພາກ/ສະ', 'sub']] as const) {
    expect(await (await fetch(base + path)).text()).toBe(text);
    expect(await (await edge.fetch(new Request('http://localhost' + path))).text()).toBe(text);
  }
});

it('a text response keeps its type when a header is added', async () => {
  const app = new BareJS();
  app.get('/x', (ctx: any) => { ctx.setHeader('x-a', '1'); return new Response('hello'); });
  const res = await fetch(`${await listen(app)}/x`);
  expect(res.headers.get('content-type')?.toLowerCase()).toBe('text/plain;charset=utf-8');
  expect(res.headers.get('x-a')).toBe('1');
  expect(await res.text()).toBe('hello');
});

it('rateLimit({ max: 1 }) with a full table still serves new clients', async () => {
  const app = new BareJS();
  app.trustProxy(true);
  app.use(rateLimit({ max: 1, windowMs: 60_000, maxEntries: 50 }));
  app.get('/x', () => 'ok');
  const hit = async (ip: string) =>
    (await app.fetch(new Request('http://localhost/x', { headers: { 'x-forwarded-for': ip } }))).status;
  await hit('6.6.6.6');
  expect(await hit('6.6.6.6')).toBe(429);
  for (let i = 0; i < 200; i++) expect(await hit(`7.7.7.${i}`)).toBe(200);
  expect(await hit('6.6.6.6')).toBe(429);
});
