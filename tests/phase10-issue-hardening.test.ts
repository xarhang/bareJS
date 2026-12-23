import { describe, it, expect } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { bareRpc } from '../src/client/index';
import { BareEdge } from '../src/edge';
import { rateLimit } from '../src/security/rateLimit';
import { jsx, renderToString } from '../src/utils/jsx';

describe('Phase 10: Real-World Competitor Issue Hardening (Elysia #2006, #2011; Hono #5716)', () => {
  describe('1. bareRpc HTTP-Method Path Segments (Elysia #2006)', () => {
    it('navigates /api/post/:id, /api/post/comments, /api/delete/logs while preserving POST /api', async () => {
      const app = new BareJS()
        .post('/api', async (ctx) => ({ created: await ctx.req.json() }))
        .get('/api/post/comments', () => ({ comments: ['a', 'b'] }))
        .get('/api/post/:id', (ctx) => ({ postId: ctx.params.id }))
        .get('/api/delete/logs', () => ({ logs: [1, 2] }));

      const rpc = bareRpc<typeof app>(app);

      // Backward-compatible POST /api
      const postRes = await rpc.api.post({ body: { title: 'Hello' } });
      expect(postRes.status).toBe(200);
      expect(postRes.data).toEqual({ created: { title: 'Hello' } });

      // Property chaining after HTTP method segment: GET /api/post/comments
      const commentsRes = await rpc.api.post.comments.get();
      expect(commentsRes.status).toBe(200);
      expect(commentsRes.data).toEqual({ comments: ['a', 'b'] });

      // Primitive param chaining after HTTP method segment: GET /api/post/42
      const byIdRes = await rpc.api.post('42').get();
      expect(byIdRes.status).toBe(200);
      expect(byIdRes.data).toEqual({ postId: '42' });

      // Explicit $() escape hatch with object param: GET /api/post/99
      const escapedRes = await rpc.api.$('post')({ id: 99 }).get();
      expect(escapedRes.status).toBe(200);
      expect(escapedRes.data).toEqual({ postId: '99' });

      // Another HTTP method segment: GET /api/delete/logs
      const logsRes = await rpc.api.delete.logs.get();
      expect(logsRes.status).toBe(200);
      expect(logsRes.data).toEqual({ logs: [1, 2] });

      // Untyped BareEdge fallback also type-checks HTTP-method segments cleanly
      const edgeApp = new BareEdge().basePath('/api').get('/post/comments', () => ({ comments: ['edge'] }));
      const edgeRpc = bareRpc<typeof edgeApp>(edgeApp);
      const edgeRes = await edgeRpc.api.post.comments.get();
      expect(edgeRes.status).toBe(200);
      expect(edgeRes.data).toEqual({ comments: ['edge'] });
    });
  });

  describe('2. Deno ServeHandlerInfo & Bun Server Peer IP Extraction (Elysia #2011)', () => {
    it('extracts client IP from Deno ServeHandlerInfo and Bun Server.requestIP in both JIT and non-JIT modes', async () => {
      for (const jit of [true, false]) {
        const app = new BareJS({ jit })
          .use(rateLimit({ max: 1, windowMs: 60_000 }))
          .get('/whoami', (ctx) => ({ ip: ctx.ip }));

        // Deno.serve(app.fetch) passes { remoteAddr: { transport: 'tcp', hostname, port } }
        const denoInfoA = { remoteAddr: { transport: 'tcp', hostname: '203.0.113.10', port: 54321 } };
        const denoInfoB = { remoteAddr: { transport: 'tcp', hostname: '203.0.113.20', port: 54322 } };

        const r1 = await app.fetch(new Request('http://localhost/whoami'), denoInfoA);
        expect(r1.status).toBe(200);
        expect(await r1.json()).toEqual({ ip: '203.0.113.10' });

        // Same Deno IP hits rate limit (429), different Deno IP passes (200)
        const r1Limited = await app.fetch(new Request('http://localhost/whoami'), denoInfoA);
        expect(r1Limited.status).toBe(429);

        const r2 = await app.fetch(new Request('http://localhost/whoami'), denoInfoB);
        expect(r2.status).toBe(200);
        expect(await r2.json()).toEqual({ ip: '203.0.113.20' });

        // Bun.serve({ fetch: app.fetch }) passes Server with requestIP(req)
        const bunServerMock = { requestIP: () => ({ address: '198.51.100.7', family: 'IPv4', port: 12345 }) };
        const r3 = await app.fetch(new Request('http://localhost/whoami'), bunServerMock);
        expect(r3.status).toBe(200);
        expect(await r3.json()).toEqual({ ip: '198.51.100.7' });
      }
    });
  });

  describe('3. barejs/jsx class + className Attribute Merging (Hono #5716)', () => {
    it('merges class and className into a single escaped class attribute without duplicates', async () => {
      const node = jsx('button', {
        class: 'btn primary',
        className: 'active "quoted"',
        id: 'submit-btn',
        children: 'Save'
      });
      const html = await renderToString(node);
      expect(html).toBe('<button class="btn primary active &quot;quoted&quot;" id="submit-btn">Save</button>');
      expect(html.match(/class="/g)?.length).toBe(1);
    });
  });
});
