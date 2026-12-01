import { describe, it, expect } from 'bun:test';
import { BareJS } from '../src/index';
import { BareEdge } from '../src/edge';
import { jsx, jsxs, Fragment, Suspense, renderToString, streamResponse } from '../src/utils/jsx';
import { toSSG } from '../src/utils/ssg';
import { handle as handleCfPages } from '../src/adapters/cloudflare-pages';
import { handle as handleNetlify } from '../src/adapters/netlify';

describe('Advanced Routing, JSX SSR, SSG & Edge Adapters', () => {
  it('1. Optional route params (:type? and multi-optional :year?/:month?) expand cleanly at registration time', async () => {
    const app = new BareJS()
      .get('/api/animals/:type?', (ctx) => ({ type: ctx.params.type ?? 'all' }))
      .get('/posts/:year?/:month?', (ctx) => ({
        year: ctx.params.year ?? null,
        month: ctx.params.month ?? null
      }));

    expect(await (await app.request('/api/animals')).json()).toEqual({ type: 'all' });
    expect(await (await app.request('/api/animals/cats')).json()).toEqual({ type: 'cats' });

    expect(await (await app.request('/posts')).json()).toEqual({ year: null, month: null });
    expect(await (await app.request('/posts/2026')).json()).toEqual({ year: '2026', month: null });
    expect(await (await app.request('/posts/2026/11')).json()).toEqual({ year: '2026', month: '11' });
  });

  it('2. Regex-constrained route params (:id{[0-9]+}) match strictly and fall through to generic params', async () => {
    const app = new BareJS()
      .get('/users/me', () => ({ kind: 'static-me' }))
      .get('/users/:id{[0-9]+}', (ctx) => ({ kind: 'numeric', id: ctx.params.id }))
      .get('/users/:slug', (ctx) => ({ kind: 'slug', slug: ctx.params.slug }))
      .get('/dates/:date{[0-9]{4}-[0-9]{2}}?', (ctx) => ({ date: ctx.params.date ?? 'latest' }));

    expect(await (await app.request('/users/me')).json()).toEqual({ kind: 'static-me' });
    expect(await (await app.request('/users/42')).json()).toEqual({ kind: 'numeric', id: '42' });
    expect(await (await app.request('/users/alice')).json()).toEqual({ kind: 'slug', slug: 'alice' });

    expect(await (await app.request('/dates')).json()).toEqual({ date: 'latest' });
    expect(await (await app.request('/dates/2026-11')).json()).toEqual({ date: '2026-11' });
    expect((await app.request('/dates/not-a-date')).status).toBe(404);
  });

  it('3. barejs/jsx renders XSS-safe HTML, async components, and streaming <Suspense> chunks', async () => {
    const SlowData = async ({ name }: { name: string }) => {
      await new Promise((r) => setTimeout(r, 15));
      return jsx('span', { className: 'loaded', children: `Loaded: ${name}` });
    };

    const Page = ({ user }: { user: string }) =>
      jsxs('div', {
        className: 'box',
        style: { backgroundColor: '#111', fontSize: '14px' },
        children: [
          jsx('h1', { children: `Hi ${user}` }),
          jsx('input', { type: 'checkbox', checked: true, disabled: false }),
          jsx(Fragment, { children: [jsx('br', null)] }),
          jsx(Suspense, {
            fallback: jsx('p', { children: 'Loading...' }),
            children: jsx(SlowData, { name: '<script>xss</script>' })
          })
        ]
      });

    // Synchronous-style renderToString resolves async components cleanly
    const fullHtml = await renderToString(jsx(Page, { user: '<b>Bob</b>' }));
    expect(fullHtml).toContain('class="box"');
    expect(fullHtml).toContain('style="background-color:#111;font-size:14px;"');
    expect(fullHtml).toContain('<h1>Hi &lt;b&gt;Bob&lt;/b&gt;</h1>');
    expect(fullHtml).toContain('<input type="checkbox" checked>');
    expect(fullHtml).toContain('<span class="loaded">Loaded: &lt;script&gt;xss&lt;/script&gt;</span>');
    expect(fullHtml).not.toContain('<script>xss</script>');

    // Streaming SSR via <Suspense> flushes fallback first, then swap script + resolved template
    const app = new BareJS().get('/ssr', () => streamResponse(jsx(Page, { user: 'Stream' })));
    const res = await app.request('/ssr');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const streamed = await res.text();
    expect(streamed).toContain('<template id="B:0"></template><p>Loading...</p><!--/B:0-->');
    expect(streamed).toContain('<template id="S:0"><span class="loaded">Loaded: &lt;script&gt;xss&lt;/script&gt;</span></template>');
    expect(streamed).toContain('$B(0)');
  });

  it('4. barejs/ssg pre-renders static GET routes and explicit parameterized routes', async () => {
    const app = new BareJS()
      .get('/', (ctx) => ctx.html('<h1>Home</h1>'))
      .get('/about', (ctx) => ctx.html('<h1>About</h1>'))
      .get('/api/meta', () => ({ version: '1.0' }))
      .get('/posts/:slug', (ctx) => ctx.html(`<article>${ctx.params.slug}</article>`));

    const written = new Map<string, string>();
    const result = await toSSG(app, {
      dir: '/out',
      routes: ['/posts/hello-barejs'],
      fs: {
        async mkdir() {},
        async writeFile(path, data) {
          written.set(path, typeof data === 'string' ? data : new TextDecoder().decode(data));
        }
      }
    });

    expect(result.success).toBe(true);
    expect(written.get('/out/index.html')).toBe('<h1>Home</h1>');
    expect(written.get('/out/about.html')).toBe('<h1>About</h1>');
    expect(written.get('/out/api/meta.json')).toBe('{"version":"1.0"}');
    expect(written.get('/out/posts/hello-barejs.html')).toBe('<article>hello-barejs</article>');
  });

  it('5. barejs/cloudflare-pages and barejs/netlify adapters forward requests, env, and context', async () => {
    const edgeApp = new BareEdge<{ SECRET: string }>().get('/edge', (ctx) => ({
      hasSecret: ctx.env?.SECRET === 'ok'
    }));

    let waitCalled = false;
    const cfHandler = handleCfPages(edgeApp);
    const cfRes = await cfHandler({
      request: new Request('https://pages.example.com/edge'),
      env: { SECRET: 'ok' },
      params: {},
      data: {},
      waitUntil: () => { waitCalled = true; },
      next: async () => new Response('next')
    });
    expect(cfRes.status).toBe(200);
    expect(await cfRes.json()).toEqual({ hasSecret: true });
    expect(waitCalled).toBe(false);

    const netlifyApp = new BareEdge<{ geo?: { country?: { code?: string } } }>().get('/geo', (ctx) => ({
      country: ctx.env?.geo?.country?.code ?? 'unknown'
    }));
    const nfHandler = handleNetlify(netlifyApp);
    const nfRes = await nfHandler(new Request('https://site.netlify.app/geo'), {
      geo: { country: { code: 'LA' } }
    });
    expect(nfRes.status).toBe(200);
    expect(await nfRes.json()).toEqual({ country: 'LA' });
  });

  it('6. app.derive() works cleanly across 20+ routes without JIT _rel ReferenceError', async () => {
    let app: any = new BareJS().derive((ctx) => ({ tenant: ctx.req.headers.get('x-tenant') ?? 'acme' }));
    for (let i = 1; i <= 20; i++) {
      app = app.get(`/r${i}`, async (ctx: any) => ({ route: i, tenant: ctx.tenant }));
    }
    const r1 = await app.request('/r1', { headers: { 'x-tenant': 'vte' } });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ route: 1, tenant: 'vte' });

    const r20 = await app.request('/r20');
    expect(r20.status).toBe(200);
    expect(await r20.json()).toEqual({ route: 20, tenant: 'acme' });
  });

  it('7. app.macro() enforces beforeHandle inside app.group() and nested groups (no silent bypass)', async () => {
    const app = new BareJS()
      .macro({
        requireRole: {
          beforeHandle: (ctx, role: string) =>
            ctx.req.headers.get('x-role') === role ? undefined : ctx.status(403).json({ error: 'Forbidden' })
        }
      })
      .get('/direct', { requireRole: 'admin' } as any, () => ({ ok: 'direct' }))
      .group('/admin', (g) => {
        g.get('/panel', { requireRole: 'admin' } as any, () => ({ ok: 'panel' }));
      });

    expect((await app.request('/direct')).status).toBe(403);
    expect((await app.request('/direct', { headers: { 'x-role': 'admin' } })).status).toBe(200);

    expect((await app.request('/admin/panel')).status).toBe(403);
    const okRes = await app.request('/admin/panel', { headers: { 'x-role': 'admin' } });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: 'panel' });
  });

  it('8. app.setNotFound() returns this for fluent chaining', async () => {
    const app = new BareJS()
      .get('/ok', () => ({ ok: true }))
      .setNotFound(() => ({ status: 404, message: 'Custom 404' }));

    expect(app).toBeDefined();
    const res = await app.request('/missing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ status: 404, message: 'Custom 404' });
  });
});
