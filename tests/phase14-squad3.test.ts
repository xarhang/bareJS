import { authorizeWsUpgrade } from '../src/core/ws-adapter';
import { describe, expect, test } from 'bun:test';
import { BareJS, bareClient, bareRpc, bareTransformer } from '../src/index';
import { BareEdge, EdgeContext } from '../src/edge';
import { EdgeRadixNode } from '../src/edge/radix';
import { awsLambda } from '../src/adapters/aws-lambda';
import { createInMemoryWsClient } from '../src/client/ws';

describe('Phase 14 Squad 3 Audit Fixes (F1–F23)', () => {
  test('F1: BareEdge normalizes consecutive slashes on ctx.req.url so path-based middlewares cannot be bypassed', async () => {
    const seenPaths: string[] = [];
    const app = new BareEdge()
      .use(async (ctx, next) => {
        const p = new URL(ctx.req.url).pathname;
        seenPaths.push(p);
        if (p.startsWith('/admin')) {
          return ctx.status(403).json({ blocked: true, path: p });
        }
        return next();
      })
      .get('/admin/secret', () => ({ secret: 'leaked' }))
      .post('/echo/test', async (ctx) => ({
        isReq: ctx.req instanceof Request,
        path: new URL(ctx.req.url).pathname,
        q: ctx.query.a,
        body: await ctx.jsonBody()
      }));

    const r1 = await app.fetch(new Request('http://localhost//admin///secret'));
    expect(r1.status).toBe(403);
    expect(await r1.json()).toEqual({ blocked: true, path: '/admin/secret' });

    const r2 = await app.fetch(new Request('http://localhost/admin//secret?x=1'));
    expect(r2.status).toBe(403);
    expect(seenPaths).toEqual(['/admin/secret', '/admin/secret']);

    const r3 = await app.fetch(
      new Request('http://localhost//echo//test?a=7', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'world' })
      })
    );
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({
      isReq: true,
      path: '/echo/test',
      q: '7',
      body: { hello: 'world' }
    });
  });

  test('F2: BareEdge middleware chains never emit duplicate Set-Cookie headers', async () => {
    const app = new BareEdge()
      .use(async (ctx, next) => {
        ctx.setCookie('pre', '1');
        const res = await next();
        ctx.setCookie('post', '2');
        return res;
      })
      .get('/raw', () => new Response('ok'))
      .get('/json', (ctx) => {
        ctx.setCookie('handler', '3');
        return ctx.json({ ok: true });
      });

    const rRaw = await app.request('/raw');
    const rawCookies = (rRaw.headers as any).getSetCookie() as string[];
    expect(rawCookies.filter((c) => c.startsWith('pre=1'))).toHaveLength(1);
    expect(rawCookies.filter((c) => c.startsWith('post=2'))).toHaveLength(1);
    expect(rawCookies).toHaveLength(2);

    const rJson = await app.request('/json');
    const jsonCookies = (rJson.headers as any).getSetCookie() as string[];
    expect(jsonCookies.filter((c) => c.startsWith('pre=1'))).toHaveLength(1);
    expect(jsonCookies.filter((c) => c.startsWith('handler=3'))).toHaveLength(1);
    expect(jsonCookies.filter((c) => c.startsWith('post=2'))).toHaveLength(1);
    expect(jsonCookies).toHaveLength(3);
  });

  test('F3: BareEdge.applyCtxHeaders guards invalid header/cookie values and immutable responses without throwing', async () => {
    const app = new BareEdge()
      .use(async (ctx, next) => {
        ctx.setHeader('bad header name', 'val');
        ctx.setHeader('x-valid', 'kept');
        ctx.appendHeader('Set-Cookie', 'a=1\r\nX-Injected: evil');
        ctx.appendHeader('Set-Cookie', 'b=2\x00bad');
        ctx.appendHeader('Set-Cookie', 'c=3');
        return next();
      })
      .get('/immutable', () => Response.redirect('https://example.com/next', 302))
      .get('/mutable', () => new Response('ok'));

    const r1 = await app.request('/immutable');
    expect(r1.status).toBe(302);
    expect(r1.headers.get('x-valid')).toBe('kept');
    const c1 = (r1.headers as any).getSetCookie() as string[];
    expect(c1.some((c) => c.startsWith('a=1'))).toBe(true);
    expect(c1.some((c) => c.includes('\r') || c.includes('\n'))).toBe(false);
    expect(c1.some((c) => c.startsWith('c=3'))).toBe(true);

    const r2 = await app.request('/mutable');
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-valid')).toBe('kept');
  });

  test('F4: BareEdge.fetch strips #fragment when extracting rawPathname', async () => {
    const app = new BareEdge()
      .get('/docs', () => ({ ok: 'docs' }))
      .get('/users/:id', (ctx) => ({ id: ctx.params.id }));

    const r1 = await app.fetch(new Request('http://localhost/docs#section-1'));
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: 'docs' });

    const r2 = await app.fetch(new Request('http://localhost/users/42#profile?ignored=1'));
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ id: '42' });
  });

  test('F5: BareEdge.fetch uppercases HTTP method (lowercase patch matches .patch())', async () => {
    const app = new BareEdge().patch('/item/:id', (ctx) => ({ patched: ctx.params.id }));
    const fakeReq = {
      url: 'http://localhost/item/9',
      method: 'patch',
      headers: new Headers()
    } as unknown as Request;
    const res = await app.fetch(fakeReq);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ patched: '9' });
  });

  test('F6: BareEdge.fetch strips response body for HEAD requests in catch error path', async () => {
    const appDefault = new BareEdge().get('/boom', () => {
      throw Object.assign(new Error('nope'), { status: 400 });
    });
    const rDefault = await appDefault.request('/boom', { method: 'HEAD' });
    expect(rDefault.status).toBe(400);
    expect(await rDefault.text()).toBe('');

    const appCustom = new BareEdge()
      .onError((err) => new Response(JSON.stringify({ custom: err.message }), { status: 503 }))
      .get('/boom', () => {
        throw new Error('down');
      });
    const rCustom = await appCustom.request('/boom', { method: 'HEAD' });
    expect(rCustom.status).toBe(503);
    expect(await rCustom.text()).toBe('');
  });

  test('F7: BareEdge.applyCtxHeaders merges Vary tokens case-insensitively without dropping post-next() additions', async () => {
    const app = new BareEdge()
      .use(async (ctx, next) => {
        const res = await next();
        ctx.setHeader('Vary', 'origin, Accept-Encoding');
        return res;
      })
      .get('/data', () => new Response('ok', { headers: { Vary: 'Origin, Accept-Language' } }));

    const res = await app.request('/data');
    expect(res.status).toBe(200);
    expect(res.headers.get('vary')).toBe('Origin, Accept-Language, Accept-Encoding');
  });

  test('F8: BareEdge trustProxy option & fluent .trustProxy() guard EdgeContext.ip properly', async () => {
    // Default trustProxy = false: ignores spoofed XFF/CF/X-Real-IP
    const appDefault = new BareEdge().get('/ip', (ctx) => ({ ip: ctx.ip }));
    const rDefault = await appDefault.fetch(
      new Request('http://localhost/ip', {
        headers: {
          'cf-connecting-ip': '1.1.1.1',
          'x-forwarded-for': '2.2.2.2',
          'x-real-ip': '3.3.3.3'
        }
      }),
      '198.51.100.42' as any
    );
    expect(await rDefault.json()).toEqual({ ip: '198.51.100.42' });

    const rNoPeer = await appDefault.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '8.8.8.8' } })
    );
    expect(await rNoPeer.json()).toEqual({ ip: '127.0.0.1' });

    // trustProxy: true via constructor -> leftmost XFF, fallback CF / X-Real-IP
    const appTrue = new BareEdge({ trustProxy: true }).get('/ip', (ctx) => ({ ip: ctx.ip }));
    const rLeft = await appTrue.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.2' } })
    );
    expect(await rLeft.json()).toEqual({ ip: '203.0.113.10' });

    const rCf = await appTrue.fetch(
      new Request('http://localhost/ip', { headers: { 'cf-connecting-ip': '192.0.2.55' } })
    );
    expect(await rCf.json()).toEqual({ ip: '192.0.2.55' });

    // trustProxy: string[] via fluent .trustProxy() -> right-to-left XFF walk + peer allowlist
    const appCidr = new BareEdge().trustProxy(['10.0.0.0/8']).get('/ip', (ctx) => ({ ip: ctx.ip }));
    // Untrusted peer -> ignores XFF
    const rUntrusted = await appCidr.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.5' } }),
      '203.0.113.99' as any
    );
    expect(await rUntrusted.json()).toEqual({ ip: '203.0.113.99' });

    // Trusted peer -> walks right-to-left skipping trusted 10.x proxy, stops at real client 203.0.113.5 (ignores spoofed 1.1.1.1)
    const rTrusted = await appCidr.fetch(
      new Request('http://localhost/ip', {
        headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.5, 10.0.0.2' }
      }),
      '10.0.0.1' as any
    );
    expect(await rTrusted.json()).toEqual({ ip: '203.0.113.5' });
  });

  test('F9: EdgeContext.jsonBody(maxBytes) always stream-reads with incremental cap even with spoofed small Content-Length', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulled++;
        if (pulled > 100) {
          ctrl.close();
          return;
        }
        ctrl.enqueue(new TextEncoder().encode('x'.repeat(512)));
      }
    });

    const ctx = new EdgeContext(
      new Request('http://localhost/upload', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '1' // spoofed tiny Content-Length!
        },
        body: stream,
        duplex: 'half'
      } as any)
    );

    await expect(ctx.jsonBody(1024)).rejects.toMatchObject({ status: 413 });
    expect(pulled).toBeLessThanOrEqual(5);
  });

  test('F10: EdgeContext.appendHeader sanitizes CRLF & comma-joins non-cookies; setCookie validates sameSite & finite maxAge', async () => {
    const app = new BareEdge().get('/hdrs', (ctx) => {
      ctx.appendHeader('Link', '</a.css>; rel=preload');
      ctx.appendHeader('Link', '</b.js>; rel=preload');
      ctx.appendHeader('Set-Cookie', 'raw=1\r\nEvil: injected');
      ctx.setCookie('s1', 'v1', { sameSite: 'Invalid\r\nX: 1' as any, maxAge: Number.NaN });
      ctx.setCookie('s2', 'v2', { sameSite: 'Strict', maxAge: Number.POSITIVE_INFINITY });
      ctx.setCookie('s3', 'v3', { sameSite: 'None', maxAge: 60.9 });
      return ctx.json({ ok: true });
    });

    const res = await app.request('/hdrs');
    expect(res.headers.get('link')).toBe('</a.css>; rel=preload, </b.js>; rel=preload');
    const cookies = (res.headers as any).getSetCookie() as string[];
    expect(cookies.find((c) => c.startsWith('raw='))).toBe('raw=1Evil: injected');
    const s1 = cookies.find((c) => c.startsWith('s1='))!;
    expect(s1).toContain('SameSite=Lax');
    expect(s1).not.toContain('Max-Age');
    const s2 = cookies.find((c) => c.startsWith('s2='))!;
    expect(s2).toContain('SameSite=Strict');
    expect(s2).not.toContain('Max-Age');
    const s3 = cookies.find((c) => c.startsWith('s3='))!;
    expect(s3).toContain('SameSite=None');
    expect(s3).toContain('Max-Age=60');
  });

  test('F11: EdgeContext.query and EdgeContext.problem().instance strip #fragment', async () => {
    const ctx1 = new EdgeContext(new Request('http://localhost/items/7?a=1&b=two#frag-tail'));
    expect(ctx1.query).toEqual({ a: '1', b: 'two' });
    const p1 = await ctx1.problem(404, 'Missing').json();
    expect(p1.instance).toBe('/items/7');

    const ctx2 = new EdgeContext(new Request('http://localhost/items/8#frag?fake=1'));
    expect(ctx2.query).toEqual({});
    const p2 = await ctx2.problem(400, 'Bad').json();
    expect(p2.instance).toBe('/items/8');
  });

  test('F12: EdgeRadixNode decodes wildcard segments individually despite malformed % in one segment', () => {
    const root = new EdgeRadixNode();
    root.insert('/files/*', { middlewares: [], handler: () => 'ok' });
    const matched = root.search('/files/my%20dir/%ZZ/other%20file.txt');
    expect(matched).not.toBeNull();
    expect(matched!.params['*']).toBe('my dir/%ZZ/other file.txt');
  });

  test('F13: awsLambda rejects multiple or comma-separated Host values with 400 Bad Request', async () => {
    const app = new BareJS().get('/ping', () => ({ ok: true }));
    const handler = awsLambda(app);

    const rMulti = await handler({
      httpMethod: 'GET',
      path: '/ping',
      multiValueHeaders: { host: ['a.example.com', 'b.example.com'] }
    });
    expect(rMulti.statusCode).toBe(400);

    const rCaseMulti = await handler({
      httpMethod: 'GET',
      path: '/ping',
      multiValueHeaders: { Host: ['a.example.com'], host: ['b.example.com'] }
    });
    expect(rCaseMulti.statusCode).toBe(400);

    const rComma = await handler({
      httpMethod: 'GET',
      path: '/ping',
      headers: { host: 'a.example.com, b.example.com' }
    });
    expect(rComma.statusCode).toBe(400);

    const rDupSingle = await handler({
      httpMethod: 'GET',
      path: '/ping',
      headers: { Host: 'a.example.com', host: 'b.example.com' }
    });
    expect(rDupSingle.statusCode).toBe(400);

    // Valid single Host mirrored in v1 headers + multiValueHeaders still succeeds
    const rOk = await handler({
      httpMethod: 'GET',
      path: '/ping',
      headers: { Host: 'a.example.com' },
      multiValueHeaders: { Host: ['a.example.com'] }
    });
    expect(rOk.statusCode).toBe(200);
  });

  test('F14: awsLambda emits ALL response headers in multiValueHeaders when event.multiValueHeaders is present (ALB mode)', async () => {
    const app = new BareJS().get('/alb', (ctx) => {
      ctx.setHeader('x-trace', 't-1');
      ctx.setCookie('s1', 'a');
      ctx.setCookie('s2', 'b');
      return ctx.json({ ok: true });
    });
    const handler = awsLambda(app);

    const res = await handler({
      httpMethod: 'GET',
      path: '/alb',
      multiValueHeaders: { host: ['alb.example.com'] }
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-trace']).toBe('t-1');
    expect(res.multiValueHeaders).toBeDefined();
    expect(res.multiValueHeaders!['content-type']).toEqual([res.headers['content-type']!]);
    expect(res.multiValueHeaders!['content-type']![0]).toContain('application/json');
    expect(res.multiValueHeaders!['x-trace']).toEqual(['t-1']);
    expect(res.multiValueHeaders!['set-cookie']).toHaveLength(2);
  });

  test('F15: awsLambda cleanly handles event.path containing ? and # without double ? or leaked fragment', async () => {
    const app = new BareJS().get('/search', (ctx) => ({
      a: ctx.query.a,
      b: ctx.query.b,
      url: ctx.req.url
    }));
    const handler = awsLambda(app);

    const res = await handler({
      httpMethod: 'GET',
      path: '/search?a=1#frag',
      queryStringParameters: { b: '2' },
      headers: { host: 'api.example.com' }
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.a).toBe('1');
    expect(body.b).toBe('2');
    expect(body.url).toBe('https://api.example.com/search?a=1&b=2');
    expect(body.url).not.toContain('#');
  });

  test('F16: bareClient & bareRpc block dot-segment traversal (./..) and protocol-relative //evil.com SSRF', async () => {
    const fetchedUrls: string[] = [];
    const mockFetch = (async (url: any) => {
      fetchedUrls.push(String(url));
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' }
      });
    }) as any;

    const clientEmpty = bareClient('', { fetch: mockFetch });
    await clientEmpty.get('//evil.com/steal');
    expect(fetchedUrls[0]).toBe('/evil.com/steal');

    const clientSlash = bareClient('/', { fetch: mockFetch });
    await clientSlash.get('///evil.com/steal');
    expect(fetchedUrls[1]).toBe('/evil.com/steal');

    const app = new BareJS()
      .get('/users/:id', (ctx) => ({ id: ctx.params.id }))
      .get('/admin', () => ({ admin: true }));
    const client = bareClient(app);
    await expect(client.get('/users/:id', { params: { id: '..' } })).rejects.toThrow(/Invalid path segment/);
    await expect(client.get('/users/:id', { params: { id: '.' } })).rejects.toThrow(/Invalid path segment/);

    const rpc = bareRpc(app);
    expect(() => (rpc as any).users('..')).toThrow(/Invalid path segment/);
    expect(() => (rpc as any).users({ id: '.' })).toThrow(/Invalid path segment/);
    expect(() => (rpc as any).users.$('..')).toThrow(/Invalid path segment/);
    expect(() => (rpc as any).post('..')).toThrow(/Invalid path segment/);
  });

  test('F17: bareClient strips __proto__, constructor, and prototype in JSON responses and SSE frames', async () => {
    const app = new BareJS()
      .get(
        '/poison-json',
        () =>
          new Response(
            '{"safe":1,"__proto__":{"p":1},"constructor":{"c":1},"prototype":{"pr":1}}',
            { headers: { 'content-type': 'application/json' } }
          )
      )
      .get(
        '/poison-sse',
        () =>
          new Response(
            'data: {"ok":2,"__proto__":{"p":1},"constructor":{"c":1},"prototype":{"pr":1}}\n\n',
            { headers: { 'content-type': 'text/event-stream' } }
          )
      );

    const client = bareClient(app);
    const jsonData = await client.get('/poison-json');
    expect(jsonData.safe).toBe(1);
    expect(Object.hasOwn(jsonData, '__proto__')).toBe(false);
    expect(Object.hasOwn(jsonData, 'constructor')).toBe(false);
    expect(Object.hasOwn(jsonData, 'prototype')).toBe(false);

    const sseStream = (await client.get('/poison-sse')) as AsyncIterable<any>;
    const frames: any[] = [];
    for await (const frame of sseStream) frames.push(frame);
    expect(frames).toHaveLength(1);
    expect(frames[0].ok).toBe(2);
    expect(Object.hasOwn(frames[0], '__proto__')).toBe(false);
    expect(Object.hasOwn(frames[0], 'constructor')).toBe(false);
    expect(Object.hasOwn(frames[0], 'prototype')).toBe(false);
  });

  test('F18: buildUrl supports regex-constrained params (:id{[0-9]+}) and optional params (/:lang?/docs)', async () => {
    const seen: string[] = [];
    const mockFetch = (async (url: any) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ url: String(url) }), {
        headers: { 'content-type': 'application/json' }
      });
    }) as any;

    const client = bareClient('https://api.example.com', { fetch: mockFetch });
    await client.get('/users/:id{[0-9]+}/posts/:slug{[a-z0-9-]+}', {
      params: { id: 42, slug: 'hello-world' }
    });
    await client.get('/codes/:code{\\d{1,5}}', { params: { code: 123 } });
    await client.get('/:lang?/docs', { params: { lang: 'en' } });
    await client.get('/:lang?/docs');
    await client.get('/docs/:section?');
    await client.get('/:lang?/docs?v=1');
    await client.get('/items/:id?v=2', { params: { id: 9 } });
    await client.get('/spell/:word{colou?r}', { params: { word: 'color' } });

    expect(seen).toEqual([
      'https://api.example.com/users/42/posts/hello-world',
      'https://api.example.com/codes/123',
      'https://api.example.com/en/docs',
      'https://api.example.com/docs',
      'https://api.example.com/docs',
      'https://api.example.com/docs?v=1',
      'https://api.example.com/items/9?v=2',
      'https://api.example.com/spell/color'
    ]);
  });

  test('F19: makeTreatyProxy distinguishes method-named object param segments from HTTP invocations', async () => {
    const app = new BareJS()
      .get('/post/:id', (ctx) => ({ fetchedPost: ctx.params.id }))
      .post('/post/:id', async (ctx) => ({ updatedPost: ctx.params.id, body: await ctx.jsonBody() }))
      .delete('/delete/:itemId', (ctx) => ({ deletedItem: ctx.params.itemId }))
      .post('/orders', async (ctx) => ({ order: await ctx.jsonBody() }));

    const rpc = bareRpc(app) as any;

    const r1 = await rpc.post({ id: 42 }).get();
    expect(r1.ok).toBe(true);
    expect(r1.data).toEqual({ fetchedPost: '42' });

    const r2 = await rpc.post({ id: 42 }).post({ body: { title: 'Updated' } });
    expect(r2.ok).toBe(true);
    expect(r2.data).toEqual({ updatedPost: '42', body: { title: 'Updated' } });

    const r3 = await rpc.delete({ itemId: 7 }).delete();
    expect(r3.ok).toBe(true);
    expect(r3.data).toEqual({ deletedItem: '7' });

    const r4 = await rpc.orders.post({ body: { sku: 'A1' } });
    expect(r4.ok).toBe(true);
    expect(r4.data).toEqual({ order: { sku: 'A1' } });
  });

  test('F20: bareTransformer never returns raw unsanitized objects past MAX_TRANSFORM_DEPTH', () => {
    let deep: any = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"leaf":1}');
    for (let i = 0; i < 80; i++) {
      deep = { next: deep };
    }
    const res = bareTransformer.deserialize(deep);
    // Walk down to where pruning occurred
    let cur = res;
    let steps = 0;
    while (cur && typeof cur === 'object' && 'next' in cur) {
      expect(Object.hasOwn(cur, '__proto__')).toBe(false);
      expect(Object.hasOwn(cur, 'constructor')).toBe(false);
      cur = cur.next;
      steps++;
    }
    expect(cur).toBeUndefined();
    expect(steps).toBeLessThanOrEqual(65);
  });

  test('F21: bareTransformer hardens $bare deserialization (bigint cap, ReDoS/len cap, URL scheme block, $bare escaping)', () => {
    // 1. BigInt length cap (> 1000 digits rejected as plain object)
    const hugeBig = bareTransformer.deserialize({ $bare: 'bigint', v: '9'.repeat(1001) });
    expect(typeof hugeBig).toBe('object');
    const okBig = bareTransformer.deserialize({ $bare: 'bigint', v: '9'.repeat(1000) });
    expect(typeof okBig).toBe('bigint');

    // 2. RegExp pattern length cap (> 256) and nested-quantifier ReDoS rejection
    const longRe = bareTransformer.deserialize({ $bare: 'regexp', v: ['a'.repeat(257), ''] });
    expect(longRe instanceof RegExp).toBe(false);
    const redos1 = bareTransformer.deserialize({ $bare: 'regexp', v: ['(a+)+', ''] });
    expect(redos1 instanceof RegExp).toBe(false);
    const redos2 = bareTransformer.deserialize({ $bare: 'regexp', v: ['([a-z]{1,})+', 'i'] });
    expect(redos2 instanceof RegExp).toBe(false);
    const safeRe = bareTransformer.deserialize({ $bare: 'regexp', v: ['^bare-\\d+$', 'i'] });
    expect(safeRe).toBeInstanceOf(RegExp);

    // 3. Dangerous URL schemes blocked
    for (const badUrl of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)'
    ]) {
      const u = bareTransformer.deserialize({ $bare: 'url', v: badUrl });
      expect(u instanceof URL).toBe(false);
    }
    const okUrl = bareTransformer.deserialize({ $bare: 'url', v: 'https://barejs.dev/ok' });
    expect(okUrl).toBeInstanceOf(URL);

    // 4. Plain user objects with { $bare } are escaped on serialize and restored as plain objects on deserialize
    const userPayload = {
      spoofDate: { $bare: 'date', v: '2026-01-01T00:00:00.000Z' },
      spoofUrl: { $bare: 'url', v: 'https://evil.example' },
      realDate: new Date('2026-01-01T00:00:00.000Z')
    };
    const wire = JSON.parse(JSON.stringify(bareTransformer.serialize(userPayload)));
    const restored = bareTransformer.deserialize(wire);
    expect(restored.spoofDate instanceof Date).toBe(false);
    expect(restored.spoofDate).toEqual({ $bare: 'date', v: '2026-01-01T00:00:00.000Z' });
    expect(restored.spoofUrl instanceof URL).toBe(false);
    expect(restored.spoofUrl).toEqual({ $bare: 'url', v: 'https://evil.example' });
    expect(restored.realDate).toBeInstanceOf(Date);
  });

  test('F22: bareTransformer.serialize handles invalid Date, circular refs, shared refs, and exponential DAG blowup', () => {
    // Invalid Date does not throw RangeError
    const invalidRes = bareTransformer.serialize({ d: new Date('not-a-date') });
    expect(invalidRes).toEqual({ d: { $bare: 'date', v: 'Invalid Date' } });

    // Circular reference does not stack overflow
    const circ: any = { name: 'root' };
    circ.self = circ;
    const circOut = bareTransformer.serialize(circ);
    expect(circOut.name).toBe('root');
    expect(circOut.self).toBeUndefined();

    // Non-cyclic shared reference still serializes both branches
    const shared = { x: 1 };
    expect(bareTransformer.serialize({ a: shared, b: shared })).toEqual({ a: { x: 1 }, b: { x: 1 } });

    // Exponential 2^30 diamond DAG terminates quickly under node budget
    let dag: any = { leaf: true };
    for (let i = 0; i < 30; i++) {
      dag = [dag, dag];
    }
    const t0 = performance.now();
    expect(() => bareTransformer.serialize(dag)).not.toThrow();
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test('F23: createInMemoryWsClient starts in CONNECTING, buffers pre-open sends, and blocks messages on failed upgrade', async () => {
    let rejectedMsgCalls = 0;
    let rejectedOpenCalls = 0;
    const rejectedApp = {
      _authorizeWs: (m: any, req: Request) => authorizeWsUpgrade(m, req),
      wsRoutes: new Map<string, any>([
        [
          '/secure',
          {
            __validateUpgrade: async () => {
              await new Promise((r) => setTimeout(r, 10));
              return { ok: false, code: 'UNAUTHORIZED' };
            },
            open() {
              rejectedOpenCalls++;
            },
            message() {
              rejectedMsgCalls++;
            }
          }
        ]
      ])
    };

    const badClient = createInMemoryWsClient(rejectedApp, 'http://localhost/secure');
    expect(badClient.readyState).toBe(0); // CONNECTING
    // Immediately send before upgrade finishes -> MUST be buffered and dropped when upgrade fails!
    badClient.send({ attack: 'bypass' });
    const closeEvt = await new Promise<{ code: number; reason: string }>((resolve) => {
      badClient.onClose((code, reason) => resolve({ code, reason }));
    });
    expect(closeEvt.code).toBe(1008);
    expect(badClient.readyState).toBe(3);
    expect(rejectedOpenCalls).toBe(0);
    expect(rejectedMsgCalls).toBe(0);

    // Valid upgrade flushes pre-open buffered messages AFTER open() completes
    const order: string[] = [];
    const okApp = {
      _authorizeWs: (m: any, req: Request) => authorizeWsUpgrade(m, req),
      wsRoutes: new Map<string, any>([
        [
          '/ok',
          {
            __validateUpgrade: async () => {
              await new Promise((r) => setTimeout(r, 10));
              return { ok: true, query: { room: 'alpha' } };
            },
            open(ws: any) {
              order.push(`open:${ws.data.query.room}`);
            },
            message(ws: any, msg: any) {
              order.push(`msg:${msg}`);
              ws.send(JSON.stringify({ echoed: msg }));
            }
          }
        ]
      ])
    };

    const okClient = createInMemoryWsClient(okApp, 'http://localhost/ok');
    expect(okClient.readyState).toBe(0);
    const received: any[] = [];
    okClient.onMessage((d) => received.push(d));
    okClient.send('queued-before-open');
    await new Promise((r) => setTimeout(r, 30));
    expect(okClient.readyState).toBe(1);
    expect(order).toEqual(['open:alpha', 'msg:queued-before-open']);
    expect(received).toEqual([{ echoed: 'queued-before-open' }]);
    okClient.close();
  });
});
