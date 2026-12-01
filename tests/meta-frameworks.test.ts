import { describe, it, expect } from 'bun:test';
import { BareJS, BareRouter, bareTreaty, Type } from '../src/index';
import { BareEdge } from '../src/edge';

describe('Meta Framework Integrations', () => {
  describe('BareJS prefix & basePath', () => {
    it('supports constructor { prefix } option for static, dynamic, root, group, and mounted routes', async () => {
      const sub = new BareRouter().get('/items/:id', (ctx) => ({ id: ctx.params.id }));
      const app = new BareJS({ prefix: '/api', poolSize: 64 })
        .get('/', () => ({ root: true }))
        .get('/health', () => ({ ok: true }))
        .get('/users/:id', (ctx) => ({ userId: ctx.params.id }))
        .group('/v1', (r) => {
          r.get('/ping', () => ({ pong: true }));
        })
        .use('/v2', sub);

      expect(await (await app.request('/api')).json()).toEqual({ root: true });
      expect(await (await app.request('/api/health')).json()).toEqual({ ok: true });
      expect(await (await app.request('/api/users/42')).json()).toEqual({ userId: '42' });
      expect(await (await app.request('/api/v1/ping')).json()).toEqual({ pong: true });
      expect(await (await app.request('/api/v2/items/99')).json()).toEqual({ id: '99' });
      expect((await app.request('/health')).status).toBe(404);
    });

    it('supports fluent basePath() chaining and normalizes slashes', async () => {
      const app = new BareJS()
        .basePath('api/')
        .basePath('/v1/')
        .get('/status', () => ({ version: 1 }));

      const res = await app.request('/api/v1/status');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ version: 1 });
    });

    it('remains backward-compatible with numeric poolSize constructor argument', async () => {
      const app = new BareJS(32).get('/ok', () => ({ ok: true }));
      const res = await app.request('/ok');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    });
  });

  describe('Direct app.fetch mounting in Next.js / Remix / Astro / SvelteKit', () => {
    it('safely ignores non-string 2nd argument (e.g. Next.js route context { params })', async () => {
      const logs: any[] = [];
      let hookPeerIp: any = 'unset';

      const app = new BareJS({ prefix: '/api' })
        .trustProxy(['10.0.0.1'])
        .useLog({ format: 'json', onLog: (entry) => logs.push(entry) })
        .onRequest((_req, peerIp) => {
          hookPeerIp = peerIp;
        })
        .get('/ip', (ctx) => ({ ip: ctx.ip }));

      // Simulate `export const GET = app.fetch` called by Next.js App Router
      const GET = app.fetch;
      const nextContext = { params: Promise.resolve({ slug: ['ip'] }) };

      const res = await GET(new Request('http://localhost:3000/api/ip'), nextContext);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ip: '127.0.0.1' });
      expect(hookPeerIp).toBeUndefined();
      expect(logs.length).toBe(1);
      expect(logs[0].ip).toBeUndefined();

      // Verify valid string peerIp still works normally (e.g. Deno.serve / Node / Bun)
      const resWithIp = await GET(
        new Request('http://localhost:3000/api/ip', {
          headers: { 'x-forwarded-for': '203.0.113.5' }
        }),
        '10.0.0.1'
      );
      expect(resWithIp.status).toBe(200);
      expect(await resWithIp.json()).toEqual({ ip: '203.0.113.5' });
      expect(hookPeerIp).toBe('10.0.0.1');
      expect(logs[1].ip).toBe('10.0.0.1');
    });

    it('works end-to-end with bareTreaty against a prefixed app', async () => {
      const app = new BareJS({ prefix: '/api' }).post(
        '/echo',
        { body: Type.Object({ message: Type.String() }) },
        (ctx) => ({ echoed: ctx.body.message })
      );

      const api = bareTreaty<typeof app>('http://localhost:3000/api', {
        fetch: (input: any, init?: RequestInit) => app.fetch(new Request(String(input), init))
      });

      const { data, error, status } = await api.echo.post({
        body: { message: 'hello meta' }
      });

      expect(error).toBeNull();
      expect(status).toBe(200);
      expect(data).toEqual({ echoed: 'hello meta' });
    });
  });

  describe('BareEdge prefix & basePath (Next.js Edge / Cloudflare / Astro Edge)', () => {
    it('supports { prefix } and basePath() for static, dynamic, and wildcard routes', async () => {
      const app = new BareEdge({ prefix: '/api' })
        .get('/', () => ({ edge: true }))
        .get('/users/:id', (ctx) => ({ id: ctx.params.id }))
        .basePath('/v2')
        .get('/files/*', (ctx) => ({ file: ctx.params['*'] }));

      expect(await (await app.request('/api')).json()).toEqual({ edge: true });
      expect(await (await app.request('/api/users/7')).json()).toEqual({ id: '7' });
      expect(await (await app.request('/api/v2/files/a/b.txt')).json()).toEqual({ file: 'a/b.txt' });
      expect((await app.request('/users/7')).status).toBe(404);
    });
  });
});
