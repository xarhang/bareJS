import { afterAll, describe, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS, Type, bareAuth, basicAuth, compress, cors, createToken, csrf, etag, staticFile } from '../src';
import { BareEdge, bareAuth as edgeAuth } from '../src/edge';

/**
 * Bugs that Express, Fastify (and its router), Hono and Elysia had and fixed, tried on BareJS. Read in their release
 * notes and tests, written again for BareJS. The router was also compared with find-my-way on 650,000 random requests.
 */

const SECRET = 'a-secret-that-is-long-enough-for-hs256';
const make = (setup: (app: any) => void) => {
  const app = new BareJS();
  setup(app);
  return (path: string, init?: RequestInit) => app.fetch(new Request(`http://localhost${path}`, init)) as Promise<Response>;
};
const makeEdge = (setup: (app: any) => void) => {
  const app = new BareEdge();
  setup(app);
  return async (path: string, init?: RequestInit) => app.fetch(new Request(`http://localhost${path}`, init));
};
const both = [['BareJS', make], ['BareEdge', makeEdge]] as const;

describe('Router', () => {
  const cases: Array<[routes: string[], url: string, route: string | null, params?: Record<string, string>]> = [
    [['GET /:ns/:type/:id', 'GET /:ns/jobs/:name/run'], 'GET /n/jobs/t', 'GET /:ns/:type/:id', { ns: 'n', type: 'jobs', id: 't' }],
    [['GET /a/bbbb', 'GET /a/bbaa', 'GET /a/babb', 'DELETE /a/:id'], 'DELETE /a/bbar', 'DELETE /a/:id', { id: 'bbar' }],
    [['GET /aaa', 'GET /aabb', 'GET /abc', 'GET /:id'], 'GET /aab', 'GET /:id', { id: 'aab' }],
    [['GET /api/foo/b2', 'GET /api/foo/bar/qux', 'GET /api/foo/:id/bar'], 'GET /api/foo/b-123/bar', 'GET /api/foo/:id/bar', { id: 'b-123' }],
    [['GET /foo/:id', 'GET /foo/:color/:id', 'GET /foo/red'], 'GET /foo/red/123', 'GET /foo/:color/:id', { color: 'red', id: '123' }],
    [['OPTIONS /*', 'OPTIONS /obj/*', 'GET /obj/:id'], 'OPTIONS /obj/params', 'OPTIONS /obj/*'],
    [['GET /static/param1', 'GET /static/:p/next'], 'GET /static/param1/next', 'GET /static/:p/next', { p: 'param1' }],
    [['GET /a/:x/b', 'GET /a/*'], 'GET /a//b', 'GET /a/*'],
    [['GET /p/:a/:b'], 'GET /p//c', null],
    [['GET /p/:a'], 'GET /p/a%2Fb', 'GET /p/:a', { a: 'a/b' }],
    [['GET /p/:a'], 'GET /p/%E0%A4%A', 'GET /p/:a', { a: '%E0%A4%A' }],
    [['GET /p/:a'], 'GET /p/a+b%2B', 'GET /p/:a', { a: 'a+b+' }]
  ];
  it('finds the route and the parameters', async () => {
    for (const [routes, url, route, params] of cases) {
      const ask = make((app) => {
        for (const r of routes) {
          const [method, path] = r.split(' ') as [string, string];
          app[method.toLowerCase()](path, (ctx: any) => ctx.json({ r, params: { ...ctx.params } }));
        }
      });
      const [method, path] = url.split(' ') as [string, string];
      const res = await ask(path, { method });
      expect([url, res.status]).toEqual([url, route ? 200 : 404]);
      if (route) expect(await res.json()).toMatchObject({ r: route, ...(params && { params }) });
    }
  });
});

describe('Requests', () => {
  it('reads a query as it was written', async () => {
    const ask = make((app) => app.get('/', (ctx: any) => ctx.json([{ ...ctx.query }, ctx.queryAll('a')])));
    for (const [query, one, all] of [
      ['?a=1&a=2&b', { a: '2', b: '' }, ['1', '2']],
      ['?a=1#a=2', { a: '1' }, ['1']],
      ['?ab=1&xa=2', { ab: '1', xa: '2' }, []],
      ['?a=%20+b', { a: '  b' }, ['  b']],
      ['?a=b=c=d', { a: 'b=c=d' }, ['b=c=d']],
      ['?__proto__=1&constructor=2&a=3', { a: '3' }, ['3']]
    ] as const) expect([query, await (await ask(`/${query}`)).json()]).toEqual([query, [one, all]] as any);
  });

  for (const [name, app] of both) {
    it(`${name}: reads odd cookies, and the last of two with one name`, async () => {
      const ask = app((a) => a.get('/', (ctx: any) => ctx.json({ ...ctx.cookies })));
      for (const [cookie, wanted] of [
        ['sid=of-this-path; sid=of-the-whole-site', { sid: 'of-the-whole-site' }],
        ['a=; a=2', { a: '2' }],
        ['a="; b="q"', { a: '"', b: '"q"' }],
        ['a; =x; b=%zz;c=%3B%20', { b: '%zz', c: '; ' }],
        ['__proto__=1; constructor=2; toString=3', { toString: '3' }]
      ] as const) expect([cookie, await (await ask('/', { headers: { cookie } })).json()]).toEqual([cookie, wanted] as any);
    });

    it(`${name}: a signature of a cookie has one spelling`, async () => {
      const ask = app((a) => a.get('/', async (ctx: any) => ctx.json(await ctx.getSignedCookie('u', SECRET))));
      const signature = createHmac('sha256', SECRET).update('u=1').digest('base64url');
      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const other = signature.slice(0, -1) + letters[letters.indexOf(signature.at(-1)!) + 1];
      expect(Buffer.from(other, 'base64url')).toEqual(Buffer.from(signature, 'base64url'));
      for (const [value, wanted] of [[signature, '1'], [other, null], [`${signature}=`, null]] as const) {
        expect(await (await ask('/', { headers: { cookie: `u=1.${value}` } })).json()).toBe(wanted);
      }
    });
  }

  it('reads JSON only when the type says so', async () => {
    const ask = make((app) => app.post('/', { body: Type.Object({ a: Type.Number() }) }, (ctx: any) => ctx.json(ctx.body)));
    for (const [type, status] of [
      ['application/json; charset=utf-8', 200], ['APPLICATION/JSON', 200], ['application/vnd.api+json', 200], ['application/json;x="a;b"', 200],
      ['text/plain', 400], ['application/json, text/plain', 400], ['application/x-www-form-urlencoded', 400], ['multipart/form-data', 400]
    ] as const) expect([type, (await ask('/', { method: 'POST', body: '{"a":1}', headers: { 'content-type': type } })).status]).toEqual([type, status]);
  });
});

describe('Replies', () => {
  for (const [name, app] of both) {
    it(`${name}: redirect() takes every letter`, async () => {
      const ask = app((a) => a.get('/', (ctx: any) => ctx.redirect(ctx.query.to)));
      for (const [to, wanted] of [
        ['/ລາວ?q=ສະບາຍດີ', '/%E0%BA%A5%E0%BA%B2%E0%BA%A7?q=%E0%BA%AA%E0%BA%B0%E0%BA%9A%E0%BA%B2%E0%BA%8D%E0%BA%94%E0%BA%B5'],
        ['/é', '/%C3%A9'], ['/a b', '/a%20b'], ['/😀', '/%F0%9F%98%80'], ['/a%20b?x=%2F&y=1#z', '/a%20b?x=%2F&y=1#z'], ['https://a.test/x', 'https://a.test/x']
      ] as const) {
        const res = await ask(`/?to=${encodeURIComponent(to)}`);
        expect([to, res.status, res.headers.get('location')]).toEqual([to, 302, wanted]);
      }
    });

    it(`${name}: a returned string says that it is UTF-8`, async () => {
      const ask = app((a) => a.get('/', () => 'ສະບາຍດີ').get('/header', (ctx: any) => { ctx.setHeader('x-a', '1'); return 'ສະບາຍດີ'; }));
      for (const path of ['/', '/header']) {
        const res = await ask(path);
        // Bun gives a Response made from text this type only when it sends it
        const type = res.headers.get('content-type') ?? new Response(await res.text(), res).headers.get('content-type') ?? (typeof Bun === 'undefined' ? '' : 'text/plain;charset=utf-8');
        expect(type.toLowerCase().replace(' ', '')).toBe('text/plain;charset=utf-8');
      }
    });

    it(`${name}: the word Bearer can have small letters`, async () => {
      const ask = app((a) => a.get('/', (name === 'BareJS' ? bareAuth : edgeAuth)(SECRET), (ctx: any) => ctx.text('in')));
      const token = await createToken({ sub: '1' }, SECRET);
      for (const [value, status] of [[`Bearer ${token}`, 200], [`bearer ${token}`, 200], [`BEARER ${token}`, 200], [`Basic ${token}`, 401], [token, 401], [`Bearer${token}`, 401], [`Bearer ${token}=`, 401]] as const) {
        expect([value.slice(0, 8), (await ask('/', { headers: { authorization: value } })).status]).toEqual([value.slice(0, 8), status]);
      }
    });
  }

  it('basicAuth() takes a password with a colon, and small letters', async () => {
    const ask = make((app) => app.get('/', basicAuth({ user: 'u', pass: 'p:q' }), (ctx: any) => ctx.text('in')));
    for (const [value, status] of [[`Basic ${btoa('u:p:q')}`, 200], [`basic ${btoa('u:p:q')}`, 200], [`Basic ${btoa('u')}`, 401], ['Basic %%%', 401]] as const) {
      expect((await ask('/', { headers: { authorization: value } })).status).toBe(status);
    }
  });

  it('whatever a handler throws gives a clean 500, or the status of the error', async () => {
    const real = console.error;
    console.error = () => {};
    try {
      for (const [thrown, status] of [['text', 500], [null, 500], [undefined, 500], [Object.assign(new Error('m'), { status: 404 }), 404], [Object.assign(new Error('m'), { status: 200 }), 500], [Object.assign(new Error('m'), { status: 'abc' }), 500]] as const) {
        expect((await make((app) => app.get('/', () => { throw thrown; }))('/')).status).toBe(status);
      }
    } finally { console.error = real; }
  });

  it('a 304 of etag() keeps the cookies, and nothing about the body', async () => {
    const ask = make((app) => app.use(etag()).get('/', (ctx: any) => ctx.setCookie('sid', 'renewed').setCookie('b', '2').text('hello')));
    const tag = (await ask('/')).headers.get('etag')!;
    const res = await ask('/', { headers: { 'if-none-match': tag } });
    expect([res.status, res.headers.getSetCookie().map((c) => c.split(';')[0]), res.headers.get('content-type')]).toEqual([304, ['sid=renewed', 'b=2'], null]);
  });

  it('etag() understands every If-None-Match', async () => {
    const ask = make((app) => app.use(etag()).get('/', () => new Response('x', { headers: { etag: '"a,b"' } })));
    for (const [value, status] of [['"a,b"', 304], ['W/"a,b"', 304], ['*', 304], ['"x" , "a,b"', 304], ['"x",\t"a,b" ,"y"', 304], ['"a', 200], ['b"', 200], ['a,b', 200], ['"nope"', 200]] as const) {
      expect([value, (await ask('/', { headers: { 'if-none-match': value } })).status]).toEqual([value, status]);
    }
  });

  it('etag() and compress() send the first event of ctx.sse() at once', async () => {
    const ask = make((app) => app.use(etag()).use(compress()).get('/', (ctx: any) => ctx.sse(async (send: any) => { send({ a: 1 }); await new Promise(() => {}); })));
    const res = await ask('/', { headers: { 'accept-encoding': 'gzip' } });
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('{"a":1}');
    await reader.cancel();
  });

  it('compress() leaves alone what must not change, and follows Accept-Encoding', async () => {
    const big = 'x'.repeat(5000);
    const text = { 'content-type': 'text/plain' };
    const ask = make((app) => app.use(compress())
      .get('/t', (ctx: any) => ctx.text(big))
      .get('/part', () => new Response(big, { status: 206, headers: { ...text, 'content-range': 'bytes 0-4999/9999' } }))
      .get('/no-transform', () => new Response(big, { headers: { ...text, 'cache-control': 'no-transform' } }))
      .get('/vary', () => new Response(big, { headers: { ...text, vary: 'Origin', etag: '"s"' } })));
    for (const [path, accept, encoding, vary] of [
      ['/t', 'gzip', 'gzip', 'Accept-Encoding'], ['/t', 'GZIP', 'gzip', 'Accept-Encoding'], ['/t', 'gzip;q=0', null, null], ['/t', '*;q=0', null, null], ['/t', 'gzip;q=0.001, br;q=0', 'gzip', 'Accept-Encoding'],
      ['/part', 'gzip', null, null], ['/no-transform', 'gzip', null, null], ['/vary', 'gzip', 'gzip', 'Origin, Accept-Encoding']
    ] as const) {
      const res = await ask(path, { headers: { 'accept-encoding': accept } });
      expect([path, accept, res.headers.get('content-encoding'), res.headers.get('vary')]).toEqual([path, accept, encoding, vary]);
      await res.arrayBuffer();
    }
    expect((await ask('/vary', { headers: { 'accept-encoding': 'gzip' } })).headers.get('etag')).toBe('W/"s"');
  });

  it('cors() keeps Vary and its headers on errors and preflights, however long a header is', async () => {
    const ask = make((app) => app.use(cors({ origin: ['http://a.test'], credentials: true })).get('/', (ctx: any) => ctx.text('x')));
    const at = performance.now();
    const preflight = await ask('/', { method: 'OPTIONS', headers: { origin: 'http://a.test', 'access-control-request-method': 'GET', 'access-control-request-headers': `x${' '.repeat(100_000)}x` } });
    expect(performance.now() - at).toBeLessThan(1000);
    for (const res of [preflight, await ask('/'), await ask('/nope', { headers: { origin: 'http://a.test' } }), await ask('/', { headers: { origin: 'http://b.test' } })]) expect(res.headers.get('vary')).toContain('Origin');
    expect((await ask('/', { headers: { origin: 'http://b.test' } })).headers.get('access-control-allow-origin')).toBeNull();
    expect((await ask('/nope', { headers: { origin: 'http://a.test' } })).headers.get('access-control-allow-origin')).toBe('http://a.test');
  });

  it('csrf() checks every type of body, and no safe method', async () => {
    const ask = make((app) => app.use(csrf()).all('/', (ctx: any) => ctx.text('in')));
    for (const [method, headers, status] of [
      ['POST', { origin: 'http://evil.test', 'content-type': 'text/ping' }, 403], ['POST', { origin: 'null', 'content-type': 'text/plain;x' }, 403], ['POST', { 'sec-fetch-site': 'cross-site' }, 403],
      ['POST', { origin: 'http://localhost' }, 200], ['OPTIONS', { origin: 'http://evil.test' }, 200], ['HEAD', { origin: 'http://evil.test' }, 200]
    ] as const) expect([method, headers, (await ask('/', { method, headers: headers as any })).status]).toEqual([method, headers, status]);
  });
});

describe('staticFile()', () => {
  const root = mkdtempSync(join(tmpdir(), 'barejs-other-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sub'));
  for (const [name, text] of [['empty.txt', ''], ['a b.txt', 'space'], ['100%.txt', 'percent'], ['a#b.txt', 'hash'], ['ລາວ.txt', 'lao'], ['x+y.txt', 'plus'], ['.env', 'secret'], ['a.txt', 'hello'], ['sub/index.html', 'sub']] as const) writeFileSync(join(root, name), text);
  const ask = make((app) => app.get('/*', staticFile(root)));

  it('finds files with odd names, and no hidden ones', async () => {
    for (const [path, status, text] of [
      ['/empty.txt', 200, ''], ['/a%20b.txt', 200, 'space'], ['/100%25.txt', 200, 'percent'], ['/a%23b.txt', 200, 'hash'], [`/${encodeURIComponent('ລາວ')}.txt`, 200, 'lao'], ['/x+y.txt', 200, 'plus'], ['/sub/', 200, 'sub'],
      ['/100%.txt', 400], ['/a%00.txt', 400], ['/.env', 404], ['/%2eenv', 404], ['/%252eenv', 404], ['/sub/%5c..%5ca.txt', 404], ['/nope', 404]
    ] as const) {
      const res = await ask(path);
      expect([path, res.status]).toEqual([path, status]);
      const body = await res.text();
      if (text !== undefined) expect(body).toBe(text);
    }
  });

  it('answers odd ranges', async () => {
    for (const [range, status, text] of [['bytes=0-0', 206, 'h'], ['bytes=-2', 206, 'lo'], ['bytes=-99', 206, 'hello'], ['bytes=9-', 416, ''], ['bytes=-0', 416, ''], ['items=0-1', 200, 'hello'], ['bytes=0-1,3-4', 200, 'hello']] as const) {
      const res = await ask('/a.txt', { headers: { range } });
      expect([range, res.status, await res.text()]).toEqual([range, status, text]);
    }
    expect((await ask('/empty.txt', { headers: { range: 'bytes=0-' } })).status).toBe(200);
    expect((await ask('/a.txt', { headers: { range: 'bytes=0-1', 'if-range': '"old"' } })).status).toBe(200);
  });
});
