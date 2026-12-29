import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import { rateLimit } from '../src/security/rateLimit';
import { handle, vercel } from '../src/adapters/vercel';

describe('barejs/vercel adapter', () => {
  it('exports vercel as an alias of handle', () => {
    expect(vercel).toBe(handle);
  });

  it('forwards GET, POST JSON, ctx.problem, env, and waitUntil for BareEdge', async () => {
    const deferred: Promise<unknown>[] = [];
    let deferRan = false;

    const app = new BareEdge<{ REGION?: string }>()
      .get('/api/hello', (ctx) => {
        ctx.executionCtx?.waitUntil(
          Promise.resolve().then(() => {
            deferRan = true;
          })
        );
        return { hello: 'vercel', region: ctx.env?.REGION ?? 'unknown' };
      })
      .post('/api/echo', async (ctx) => ({ echoed: await ctx.jsonBody() }))
      .get('/api/missing', (ctx) => ctx.problem(404, 'Not found'));

    const handler = vercel(app);
    const context = {
      REGION: 'sin1',
      waitUntil(promise: Promise<unknown>) {
        deferred.push(promise);
      }
    };

    const getRes = await handler(new Request('https://example.vercel.app/api/hello'), context);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ hello: 'vercel', region: 'sin1' });
    expect(deferred.length).toBe(1);
    await Promise.all(deferred);
    expect(deferRan).toBe(true);

    const postRes = await handler(
      new Request('https://example.vercel.app/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true })
      }),
      context
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ echoed: { ok: true } });

    const missRes = await handler(new Request('https://example.vercel.app/api/missing'), context);
    expect(missRes.status).toBe(404);
    const missBody = await missRes.json();
    expect(missBody.status).toBe(404);
  });

  it('handles BareJS apps and omitted context cleanly', async () => {
    const app = new BareJS()
      .get('/api/ping', () => ({ pong: true }))
      .post('/api/echo', async (ctx) => ({ data: await ctx.jsonBody() }));

    const handler = handle(app);

    const ping = await handler(new Request('https://example.vercel.app/api/ping'));
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ pong: true });

    const echo = await handler(
      new Request('https://example.vercel.app/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ n: 42 })
      })
    );
    expect(echo.status).toBe(200);
    expect(await echo.json()).toEqual({ data: { n: 42 } });
  });

  it('gives each visitor their own address, and keeps process.env next to the Vercel context', async () => {
    for (const App of [BareEdge, BareJS]) {
      const app: any = new App();
      app.use(rateLimit({ windowMs: 60_000, max: 1 }));
      app.get('/', (ctx: any) => ctx.ip);
      const handler = handle(app);
      const visit = async (headers: Record<string, string>) => {
        const res = await handler(new Request('https://example.vercel.app/', { headers }), { waitUntil() {} });
        return res.status === 200 ? res.text() : res.status;
      };
      expect(await visit({ 'x-real-ip': '192.0.2.1', 'x-forwarded-for': '192.0.2.1' })).toBe('192.0.2.1');
      expect(await visit({ 'x-forwarded-for': '192.0.2.2' })).toBe('192.0.2.2');
      expect(await visit({ 'x-real-ip': '192.0.2.1' })).toBe(429);
    }
    // As it is spelled: on Windows, only process.env itself takes PATH for Path
    const name = Object.keys(process.env).find((key) => process.env[key])!;
    const edge = new BareEdge<Record<string, string>>().get('/', (ctx) => ({ value: ctx.env[name] }));
    const res = await handle(edge)(new Request('https://example.vercel.app/'), { waitUntil() {} });
    expect((await res.json()).value).toBe(process.env[name]);
  });
});
