import { describe, it, expect } from 'bun:test';
import { BareJS } from '../src/index';
import { html, raw } from '../src/utils/html';
import { etag } from '../src/utils/etag';
import { cache } from '../src/utils/cache';
import { awsLambda, handle } from '../src/adapters/aws-lambda';

describe('Optional Zero-Bloat Subpaths (html, etag, aws-lambda)', () => {
  it('1. html tagged template auto-escapes XSS, supports nested html/raw/arrays/falsy, and .toResponse()', async () => {
    const app = new BareJS().get('/profile', (ctx) => {
      const name = ctx.query.name || 'Guest';
      const items = ['<b>one</b>', 'two'];
      const badge = raw('<span class="ok">verified</span>');
      return html`<h1>Hello ${name}</h1>${badge}<ul>${items.map((x) => html`<li>${x}</li>`)}${false && html`<p>hidden</p>`}</ul>`.toResponse();
    });

    const res = await app.request('/profile?name=%3Cscript%3Ealert(1)%3C/script%3E');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const body = await res.text();
    expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(body).not.toContain('<script>');
    expect(body).toContain('<span class="ok">verified</span>');
    expect(body).toContain('<li>&lt;b&gt;one&lt;/b&gt;</li><li>two</li>');
    expect(body).not.toContain('hidden');
  });

  it('2. etag() emits weak/strong ETags, returns 304 on matching If-None-Match, and skips POST/SSE', async () => {
    const app = new BareJS()
      .use(etag())
      .get('/data', () => ({ ok: true, count: 42 }))
      .post('/data', () => ({ created: true }));

    const r1 = await app.request('/data');
    expect(r1.status).toBe(200);
    const tag = r1.headers.get('etag');
    expect(tag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]{16}"$/);
    expect(await r1.json()).toEqual({ ok: true, count: 42 });

    const r304 = await app.request('/data', { headers: { 'if-none-match': tag! } });
    expect(r304.status).toBe(304);
    expect(await r304.text()).toBe('');
    expect(r304.headers.get('etag')).toBe(tag);

    // POST must not receive ETag
    const rPost = await app.request('/data', { method: 'POST' });
    expect(rPost.status).toBe(200);
    expect(rPost.headers.get('etag')).toBeNull();

    // Strong SHA-256 ETag option
    const strongApp = new BareJS().use(etag({ weak: false })).get('/s', () => 'hello');
    const rs = await strongApp.request('/s');
    const strongTag = rs.headers.get('etag');
    expect(strongTag).toMatch(/^"[0-9a-f]{32}"$/);
    expect((await strongApp.request('/s', { headers: { 'if-none-match': strongTag! } })).status).toBe(304);
  });

  it('3. barejs/aws-lambda handles API Gateway v2, REST API v1, cookies, JSON body, and binary base64', async () => {
    const app = new BareJS()
      .get('/hello/:name', async (ctx) => {
        await ctx.setCookie('sid', 'xyz');
        return { hello: ctx.params.name, q: ctx.query.lang, cookie: ctx.cookies.theme };
      })
      .post('/echo', async (ctx) => ({ received: await ctx.jsonBody() }))
      .get('/bin', () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'application/octet-stream' } }));

    const handler = awsLambda(app);
    expect(handle).toBe(awsLambda);

    // API Gateway HTTP API v2
    const v2Res = await handler({
      version: '2.0',
      rawPath: '/hello/world',
      rawQueryString: 'lang=lo',
      cookies: ['theme=dark'],
      headers: { host: 'api.example.com' },
      requestContext: { http: { method: 'GET', path: '/hello/world', sourceIp: '1.2.3.4' } }
    });
    expect(v2Res.statusCode).toBe(200);
    expect(v2Res.isBase64Encoded).toBe(false);
    expect(JSON.parse(v2Res.body)).toEqual({ hello: 'world', q: 'lo', cookie: 'dark' });
    expect(v2Res.cookies?.[0]).toContain('sid=xyz');

    // API Gateway REST API v1 (POST with base64 body)
    const v1Res = await handler({
      httpMethod: 'POST',
      path: '/echo',
      headers: { host: 'api.example.com', 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ok: 123 })).toString('base64'),
      isBase64Encoded: true
    });
    expect(v1Res.statusCode).toBe(200);
    expect(JSON.parse(v1Res.body)).toEqual({ received: { ok: 123 } });

    // Binary response -> isBase64Encoded: true
    const binRes = await handler({
      version: '2.0',
      rawPath: '/bin',
      requestContext: { http: { method: 'GET', path: '/bin' } }
    });
    expect(binRes.statusCode).toBe(200);
    expect(binRes.isBase64Encoded).toBe(true);
    expect(Array.from(Buffer.from(binRes.body, 'base64'))).toEqual([1, 2, 3, 4]);
  });

  it('4. barejs/cache sets Cache-Control/Vary, skips POST, and short-circuits Web Cache API hits', async () => {
    let calls = 0;
    const store = new Map<string, Response>();
    const prevCaches = (globalThis as any).caches;
    (globalThis as any).caches = {
      default: {
        async match(req: Request | string) {
          const k = typeof req === 'string' ? req : req.url;
          const hit = store.get(k);
          return hit ? hit.clone() : undefined;
        },
        async put(req: Request | string, res: Response) {
          const k = typeof req === 'string' ? req : req.url;
          store.set(k, res.clone());
        }
      }
    };

    try {
      const app = new BareJS()
        .use(cache({ cacheControl: 'public, max-age=60', vary: ['Accept-Encoding', 'Accept'], wait: true }))
        .get('/feed', () => ({ count: ++calls }))
        .post('/feed', () => ({ posted: ++calls }));

      const r1 = await app.request('/feed');
      expect(r1.status).toBe(200);
      expect(r1.headers.get('cache-control')).toBe('public, max-age=60');
      expect(r1.headers.get('vary')).toContain('Accept-Encoding');
      expect(await r1.json()).toEqual({ count: 1 });

      // Second GET must short-circuit from Web Cache API without incrementing `calls`
      const r2 = await app.request('/feed');
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ count: 1 });
      expect(calls).toBe(1);

      // POST must bypass cache
      const rPost = await app.request('/feed', { method: 'POST' });
      expect(rPost.status).toBe(200);
      expect(rPost.headers.get('cache-control')).toBeNull();
      expect(await rPost.json()).toEqual({ posted: 2 });
    } finally {
      if (prevCaches === undefined) delete (globalThis as any).caches;
      else (globalThis as any).caches = prevCaches;
    }
  });
});
