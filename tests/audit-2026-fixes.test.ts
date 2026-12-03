import { describe, expect, test } from 'bun:test';
import { BareJS, bareAuth, createToken, cors, csrf, compress, tracing, healthcheck } from '../src/index';
import { BareEdge } from '../src/edge';
import { cache, type CacheLike } from '../src/utils/cache';
import { etag } from '../src/utils/etag';
import { html, raw } from '../src/utils/html';
import { jsx, Suspense, renderToString, renderToReadableStream } from '../src/utils/jsx';
import { toSSG } from '../src/utils/ssg';
import { awsLambda } from '../src/adapters/aws-lambda';

describe('2026 Deep Audit Regression Suite (P0/P1/P2)', () => {
  test('P0 #1: cache() does not bypass preceding bareAuth and skips caching Set-Cookie / private responses', async () => {
    const store = new Map<string, Response>();
    const mockCache: CacheLike = {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        const hit = store.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        const key = typeof req === 'string' ? req : req.url;
        store.set(key, res.clone());
      }
    };

    const secret = 'audit-secret-key-at-least-32-chars!!';
    const token = await createToken({ sub: 'u1' }, secret);
    let hits = 0;

    const app = new BareJS()
      .get('/me', bareAuth(secret), cache({ cache: mockCache, wait: true, cacheControl: 'max-age=60' }), (ctx) => {
        hits++;
        return ctx.json({ sub: ctx.user.sub, hits });
      })
      .get('/private', cache({ cache: mockCache, wait: true }), (ctx) => {
        ctx.setHeader('cache-control', 'private, max-age=60');
        ctx.setCookie('sid', 'secret-session');
        return ctx.json({ secret: true });
      });

    // Authorized call succeeds
    const r1 = await app.request('/me', { headers: { Authorization: `Bearer ${token}` } });
    expect(r1.status).toBe(200);
    expect((await r1.json()).sub).toBe('u1');

    // Unauthenticated call MUST be rejected (401), never served from cache
    const r2 = await app.request('/me');
    expect(r2.status).toBe(401);

    // Response with Set-Cookie / private must NOT be stored in shared cache
    const r3 = await app.request('/private');
    expect(r3.status).toBe(200);
    expect(store.size).toBe(0);
  });

  test('P0 #2: parameterized route does not shadow auth-protected static route on Bun/uWS offload', async () => {
    const secret = 'audit-secret-key-at-least-32-chars!!';
    const app = new BareJS()
      .get('/users/admin', bareAuth(secret), () => ({ role: 'admin' }))
      .get('/users/:id', (ctx) => ({ id: ctx.params.id }));

    const bunRoutes = (app as any).buildBunRoutes(true);
    // Parameterized route must not be offloaded when GET has a skipped route (/users/admin)
    expect(bunRoutes?.['/users/:id']).toBeUndefined();

    const rAdmin = await app.request('/users/admin');
    expect(rAdmin.status).toBe(401);

    const rPublic = await app.request('/users/42');
    expect(rPublic.status).toBe(200);
    expect(await rPublic.json()).toEqual({ id: '42' });
  });

  test('P0 #4 & P2 #21: awsLambda handles malformed Host and multi-value proto without throwing, and avoids v1 header duplication', async () => {
    const app = new BareJS().get('/ping', (ctx) => {
      ctx.setHeader('x-custom', '1');
      return ctx.json({ ok: true });
    });
    const handler = awsLambda(app);

    const bad = await handler({
      httpMethod: 'GET',
      path: '/ping',
      headers: { host: 'bad:port:extra', 'x-forwarded-proto': 'http, https' }
    } as any);
    expect(bad.statusCode).toBe(400);

    const ok = await handler({
      httpMethod: 'GET',
      path: '/ping',
      headers: { host: 'api.example.com', 'x-forwarded-proto': 'https, http' }
    } as any);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers?.['x-custom']).toBe('1');
    expect((ok as any).multiValueHeaders).toBeUndefined();
  });

  test('P1 #5: CSRF blocks spoofed X-Forwarded-Host when trustProxy is a CIDR allowlist', async () => {
    const app = new BareJS()
      .trustProxy(['10.0.0.0/8'])
      .use(csrf())
      .post('/transfer', () => ({ ok: true }));

    // Untrusted peer IP spoofing X-Forwarded-Host + Origin must be blocked (403)
    const spoofed = await app.fetch(
      new Request('http://app.internal/transfer', {
        method: 'POST',
        headers: {
          host: 'app.internal',
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'https',
          origin: 'https://attacker.example'
        }
      }),
      '203.0.113.99'
    );
    expect(spoofed.status).toBe(403);
  });

  test('P1 #6: tracing() wraps handler and reports real duration and response status', async () => {
    const spans: any[] = [];
    const app = new BareJS()
      .use(tracing({ serverTiming: 'api', onSpan: (s) => spans.push(s) }))
      .post('/slow', async (ctx) => {
        await new Promise((r) => setTimeout(r, 15));
        return ctx.status(201).json({ created: true });
      });

    const res = await app.request('/slow', { method: 'POST' });
    expect(res.status).toBe(201);
    expect(res.headers.get('server-timing')).toContain('api;dur=');
    expect(spans.length).toBe(1);
    expect(spans[0].status).toBe(201);
    expect(spans[0].durationMs).toBeGreaterThanOrEqual(10);
  });

  test('P1 #7 & P2 #19: jsx respects Symbol RAW_BRAND, blocks JSON __bareHtml XSS, and assigns unique nested Suspense IDs', async () => {
    const spoofed = { __bareHtml: true, value: '<script>alert(1)</script>' } as any;
    const out = await renderToString(
      jsx('div', {
        children: [raw('<b>safe</b>'), html`<i>ok</i>`, spoofed]
      })
    );
    expect(out).toContain('<b>safe</b>');
    expect(out).toContain('<i>ok</i>');
    expect(out).not.toContain('<script>');

    const Inner = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return jsx('span', { children: 'inner' });
    };
    const Outer = async () => {
      return jsx(Suspense, { fallback: 'loading-inner', children: jsx(Inner, {}) });
    };
    const stream = renderToReadableStream(
      jsx(Suspense, { fallback: 'loading-outer', children: jsx(Outer, {}) })
    );
    const full = await new Response(stream).text();
    expect(full).toContain('id="B:0"');
    expect(full).toContain('id="B:1"');
    expect(full).toContain('inner');
  });

  test('P1 #8 & #9 & P2 #18: BareEdge supports healthcheck plugin, preserves headers/cookies, trailing slash, and strips __proto__', async () => {
    const app = new BareEdge()
      .use(healthcheck({ path: '/healthz' }))
      .use(async (ctx, next) => {
        ctx.setHeader('x-edge-mw', 'yes');
        return next();
      })
      .get('/hello', () => new Response('raw'))
      .get('/login', (ctx) => {
        ctx.setCookie('sid', 'abc');
        return ctx.redirect('/dashboard');
      })
      .post('/echo', async (ctx) => ctx.json(await ctx.jsonBody()));

    const h = await app.request('/healthz');
    expect(h.status).toBe(200);

    const r1 = await app.request('/hello/');
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-edge-mw')).toBe('yes');

    const r2 = await app.request('/login');
    expect(r2.status).toBe(302);
    expect(r2.headers.get('set-cookie')).toContain('sid=abc');

    const r3 = await app.request('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"ok":1,"__proto__":{"polluted":true}}'
    });
    const body = await r3.json();
    expect(body.ok).toBe(1);
    expect(({} as any).polluted).toBeUndefined();
  });

  test('P1 #12 & P2 #16: compress() skips binary MIME types and etag() retains CORS headers on 304', async () => {
    const app = new BareJS()
      .use(cors({ origin: 'https://app.example.com' }))
      .use(compress({ minSize: 10 }))
      .use(etag())
      .get('/img', () => new Response(new Uint8Array(2048), { headers: { 'content-type': 'image/png' } }))
      .get('/data', () => ({ message: 'hello world' }));

    const img = await app.request('/img', { headers: { 'accept-encoding': 'gzip' } });
    expect(img.headers.get('content-encoding')).toBeNull();

    const d1 = await app.request('/data', { headers: { origin: 'https://app.example.com' } });
    const tag = d1.headers.get('etag')!;
    expect(tag).toBeTruthy();

    const d2 = await app.request('/data', {
      headers: { origin: 'https://app.example.com', 'if-none-match': tag }
    });
    expect(d2.status).toBe(304);
    expect(d2.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  test('P2 #14, #17, #20, #22: SSE iterator return on cancel, docs() prefix, group WS merge, and toSSG traversal guard', async () => {
    // 1. SSE iterator.return() called on cancel (prevents subscription leaks)
    let cleanedUp = false;
    let resolveNext: ((v: IteratorResult<string>) => void) | null = null;
    let yielded = false;
    const sub: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (!yielded) {
              yielded = true;
              return Promise.resolve({ done: false, value: 'first' });
            }
            return new Promise<IteratorResult<string>>((r) => { resolveNext = r; });
          },
          return() {
            cleanedUp = true;
            resolveNext?.({ done: true, value: undefined });
            return Promise.resolve({ done: true, value: undefined });
          }
        };
      }
    };
    const sseApp = new BareJS().get('/events', (ctx) => ctx.sse(sub));
    const sseRes = await sseApp.request('/events');
    const reader = sseRes.body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(cleanedUp).toBe(true);

    // 2. app.docs() includes prefix in Scalar data-url
    const prefixed = new BareJS({ prefix: '/api' }).docs('/docs');
    const docsHtml = await (await prefixed.request('/api/docs')).text();
    expect(docsHtml).toContain('/api/docs/json');

    // 3. group() merges wsRoutes
    const wsApp = new BareJS();
    wsApp.group('/v1', (g: any) => {
      g.ws('/chat', { message() {} });
    });
    expect((wsApp as any).wsRoutes.has('/v1/chat')).toBe(true);

    // 4. toSSG rejects path traversal and normalizes trailing slashes
    const ssgApp = new BareJS().get('/about', (ctx) => ctx.html('<h1>About</h1>'));
    const written: string[] = [];
    const okRes = await toSSG(ssgApp, {
      dir: './out',
      routes: ['/about/'],
      fs: { mkdir: async () => {}, writeFile: async (p) => { written.push(p); } }
    });
    expect(okRes.success).toBe(true);
    expect(written).toContain('./out/about.html');
    expect(written.some((p) => p.includes('/.html'))).toBe(false);

    const badApp = new BareJS().get('/*', (ctx) => ctx.html('ok'));
    const badRes = await toSSG(badApp, {
      dir: './out',
      routes: ['/../../etc/passwd'],
      fs: { mkdir: async () => {}, writeFile: async () => {} }
    });
    expect(badRes.success).toBe(false);
  });
});
