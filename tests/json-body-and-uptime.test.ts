import { afterEach, describe, expect, test } from 'bun:test';
import { BareJS, healthcheck } from '../src/index';
import { BareJS as BareEdge } from '../src/edge';

const post = (body: BodyInit, type: string | null = 'application/json'): Request =>
  new Request('http://localhost/', { method: 'POST', body, duplex: 'half', headers: type ? { 'content-type': type } : {} } as RequestInit);

const chunks = (text: string): ReadableStream => new Blob([text]).stream();

describe('ctx.jsonBody() with malformed JSON', () => {
  const app = () => new BareJS()
    .post('/', async (ctx) => ({ name: (await ctx.jsonBody()).name }))
    .post('/null', async (ctx) => ({ body: await ctx.jsonBody(undefined, false) }))
    .post('/value', async (ctx) => ({ body: await ctx.jsonBody() }));

  test('answers 400, as barejs/edge does', async () => {
    const edge = new BareEdge().post('/', async (ctx) => ({ name: (await ctx.jsonBody()).name }));
    for (const server of [app(), edge]) {
      for (const body of ['{bad', chunks('{bad')]) {
        const res = await server.fetch(post(body));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ message: 'Malformed JSON payload' });
      }
    }
  });

  test('over a socket: 400, and the connection serves the next request', async () => {
    const a = app();
    const server: any = await a.listen(0, '127.0.0.1');
    try {
      const send = (path: string, body: string) =>
        fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
      expect((await send('/', '{bad')).status).toBe(400);
      expect(await (await send('/', '{"name":"Ann"}')).json()).toEqual({ name: 'Ann' });
      expect(await (await send('/null', '{bad')).json()).toEqual({ body: null });
    } finally {
      await a.stop();
    }
  });

  test('a second call fails too, and onError() sees the status', async () => {
    const seen: number[] = [];
    const a = new BareJS()
      .onError((err, ctx) => { seen.push(err.status); return ctx.status(err.status).json({ own: true }); })
      .post('/', async (ctx) => {
        await ctx.jsonBody().catch(() => {});
        return ctx.jsonBody();
      });
    const res = await a.fetch(post('{bad'));
    expect([res.status, await res.json(), seen]).toEqual([400, { own: true }, [400]]);
  });

  test('false gives null, and so do an empty body and another Content-Type', async () => {
    const at = (path: string, req: Request) => new Request(`http://localhost${path}`, req);
    expect(await (await app().fetch(at('/null', post('{bad')))).json()).toEqual({ body: null });
    expect(await (await app().fetch(at('/value', post('')))).json()).toEqual({ body: null });
    expect(await (await app().fetch(at('/value', post('{"a":1}', 'text/plain')))).json()).toEqual({ body: null });
  });

  test('JSON-RPC keeps its own reply', async () => {
    const res = await new BareJS().rpc('/', { ping: () => 1 }).fetch(post('{bad'));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error.code).toBe(-32700);
  });
});

describe('healthcheck() uptimeMs', () => {
  const now = Date.now;
  afterEach(() => { Date.now = now; });

  const uptime = async (app: { fetch: (req: Request) => any }): Promise<number> =>
    (await (await app.fetch(new Request('http://localhost/health'))).json()).uptimeMs;

  test('is not the time since 1970 where the clock is 0 while the module loads', async () => {
    Date.now = () => 0; // Cloudflare Workers
    const app = new BareEdge().use(healthcheck());
    Date.now = () => 1_800_000_000_000;
    expect(await uptime(app)).toBe(0);
    Date.now = () => 1_800_000_005_000;
    expect(await uptime(app)).toBe(5000);
  });

  test('counts from the start of the app elsewhere', async () => {
    Date.now = () => 1_800_000_000_000;
    const app = new BareJS().use(healthcheck());
    Date.now = () => 1_800_000_003_000;
    expect(await uptime(app)).toBe(3000);
  });
});
