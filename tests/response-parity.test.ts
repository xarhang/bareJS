import { describe, expect, it } from 'bun:test';
import { connect } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { BareJS } from '../src/core/bare';
import { buildUwsRoutes } from '../src/core/native-routes';
import { compress } from '../src/utils/compress';
import { etag } from '../src/utils/etag';
import { cache } from '../src/utils/cache';
import { handle } from '../src/adapters/aws-lambda';
import { bareTransformer } from '../src/client/transformer';
import { nodeDriver } from '../src/runtime/node';
import { serveUws } from '../src/runtime/uws';
import { readBodyStart } from '../src/runtime/body-start';

const enc = new TextEncoder();
const request = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);

describe('an explicit content-type wins in every response helper', () => {
  it('text() and html() keep it', async () => {
    const app = new BareJS();
    app.get('/csv', (ctx: any) => ctx.setHeader('Content-Type', 'text/csv').text('a,b'));
    app.get('/xhtml', (ctx: any) => ctx.setHeader('Content-Type', 'application/xhtml+xml').html('<p/>'));
    app.get('/text', (ctx: any) => ctx.setHeader('x-a', '1').text('a'));
    expect((await app.fetch(request('/csv'))).headers.get('content-type')).toBe('text/csv');
    expect((await app.fetch(request('/xhtml'))).headers.get('content-type')).toBe('application/xhtml+xml');
    expect((await app.fetch(request('/text'))).headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });
});

describe('rawText() / rawBytes() can be read again', () => {
  it('returns the same body, applies each limit, and never leaks into the next request', async () => {
    const app = new BareJS({ maxPoolSize: 1 } as any);
    app.post('/two', async (ctx: any) => {
      const text = await ctx.rawText();
      const bytes = await ctx.rawBytes();
      return ctx.json([text, bytes.length, await ctx.rawText()]);
    });
    app.post('/small', async (ctx: any) => { await ctx.rawBytes(); return ctx.text(await ctx.rawText(2)); });
    const post = (path: string, body: string) => app.fetch(request(path, { method: 'POST', body }));
    expect(await (await post('/two', 'héllo')).json()).toEqual(['héllo', 6, 'héllo']);
    expect(await (await post('/two', 'next')).json()).toEqual(['next', 4, 'next']);
    expect(await (await post('/two', '')).json()).toEqual(['', 0, '']);
    expect((await post('/small', 'hello')).status).toBe(413);
  });
});

describe('middleware that rebuilds a response keeps its type', () => {
  it('compress(), etag() and cache() serve a returned text Response as text', async () => {
    const stored = new Map<string, Response>();
    const store: any = { match: async (r: Request) => stored.get(r.url)?.clone(), put: async (r: Request, s: Response) => { stored.set(r.url, s); } };
    const app = new BareJS();
    app.get('/compress', compress(), () => new Response('y'.repeat(5000)));
    app.get('/etag', etag(), () => new Response('hi'));
    app.get('/bytes', etag(), () => new Response(new Uint8Array([0, 255, 128])));
    app.get('/cache', cache({ cache: store, cacheControl: 'max-age=9' }), () => new Response('hi'));
    const compressed = await app.fetch(request('/compress', { headers: { 'accept-encoding': 'gzip' } }));
    expect(compressed.headers.get('content-encoding')).toBe('gzip');
    expect(compressed.headers.get('content-type')).toMatch(/^text\/plain/);
    expect((await app.fetch(request('/etag'))).headers.get('content-type')).toMatch(/^text\/plain/);
    expect((await app.fetch(request('/bytes'))).headers.get('content-type')).toBeNull();
    const cached = await app.fetch(request('/cache'));
    expect(cached.headers.get('cache-control')).toBe('max-age=9');
    expect((await cached.blob()).type).toMatch(/^text\/plain/);
  });
});

describe('awsLambda sends untyped bytes as base64', () => {
  it('keeps every byte', async () => {
    const app = new BareJS();
    app.get('/bytes', () => new Response(new Uint8Array([0, 255, 128, 1])));
    app.get('/text', () => new Response('hé'));
    const run = handle(app);
    const call = (path: string): Promise<any> => run({ httpMethod: 'GET', path } as any) as any;
    expect(await call('/bytes')).toMatchObject({ isBase64Encoded: true, body: 'AP+AAQ==' });
    expect(await call('/text')).toMatchObject({ isBase64Encoded: false, body: 'hé' });
  });
});

describe('bareTransformer keeps large and shared data', () => {
  it('has no limit on the number of values', () => {
    const rows = Array.from({ length: 20_000 }, (_, id) => ({ id, at: new Date(id) }));
    const back = bareTransformer.deserialize(JSON.parse(JSON.stringify(bareTransformer.serialize(rows))));
    expect(back.length).toBe(rows.length);
    expect(back[19_999]).toEqual(rows[19_999]);
  });
});

describe('readBodyStart()', () => {
  const start = (body: BodyInit | null) => readBodyStart(new Response(body).body!.getReader());

  it('knows when a buffered body is complete', async () => {
    expect(await start('hello')).toEqual({ complete: true, chunk: enc.encode('hello') });
  });

  it('does not wait for a stream', async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    const idle = await start(stream);
    expect(idle).toMatchObject({ complete: false, chunk: undefined });
    ctrl.enqueue(enc.encode('a'));
    expect(await idle.next).toMatchObject({ done: false });
  });
});

describe('Node responses', () => {
  const raw = (port: number, path: string, method = 'GET') => new Promise<string>((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => sock.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
    let out = '';
    sock.on('data', (d) => { out += d; });
    sock.on('close', () => resolve(out));
    sock.on('error', reject);
  });

  it('sends a buffered body with Content-Length, a stream chunked, and cuts a failed stream', async () => {
    const app = new BareJS();
    app.get('/text', (ctx: any) => ctx.text('héllo'));
    app.get('/empty', () => new Response(null));
    app.get('/none', () => new Response(null, { status: 204 }));
    app.get('/stream', () => new Response(new ReadableStream({
      async start(c) { c.enqueue(enc.encode('one')); await new Promise((r) => setTimeout(r, 10)); c.enqueue(enc.encode('two')); c.close(); }
    })));
    app.get('/broken', () => new Response(new ReadableStream({
      async start(c) { c.enqueue(enc.encode('one')); await new Promise((r) => setTimeout(r, 10)); c.error(new Error('boom')); }
    })));
    const server = nodeDriver.serve({ port: 0, hostname: '127.0.0.1', engine: 'http', fetch: (req: Request) => app.fetch(req) } as any);
    try {
      if (!server.raw.listening) await new Promise((r) => server.raw.once('listening', r));
      const port = server.port;
      const text = await raw(port, '/text');
      expect(text).toMatch(/content-length: 6\r\n/i);
      expect(text).not.toMatch(/transfer-encoding/i);
      expect(text.endsWith('héllo')).toBe(true);
      expect(await raw(port, '/empty')).toMatch(/content-length: 0\r\n/i);
      expect(await raw(port, '/none')).not.toMatch(/content-length|transfer-encoding/i);
      const stream = await raw(port, '/stream');
      expect(stream).toMatch(/transfer-encoding: chunked/i);
      expect(stream).toContain('3\r\none\r\n3\r\ntwo\r\n0\r\n\r\n');
      const broken = await raw(port, '/broken').catch(() => '');
      expect(broken).not.toContain('0\r\n\r\n');
    } finally {
      await server.stop(true);
    }
  });
});

describe('uWebSockets.js fast path', () => {
  const serve = (app: any) => {
    const routes: Record<string, Function> = {};
    const uwsApp: any = { any: () => uwsApp, ws: () => uwsApp, listen: (_h: any, _p: any, _o: any, cb?: Function) => { (cb ?? _o)({}); return uwsApp; }, close() {} };
    for (const m of ['get', 'head', 'del', 'options', 'post', 'put', 'patch']) {
      uwsApp[m] = (path: string, fn: Function) => { routes[`${m} ${path}`] = fn; return uwsApp; };
    }
    serveUws(
      { port: 0, hostname: 'x', maxRequestBodySize: 1e6, uwsRoutes: buildUwsRoutes(app), fetch: (r: Request) => app.fetch(r) } as any,
      { App: () => uwsApp, us_socket_local_port: () => 1, us_listen_socket_close() {} }
    );
    return (route: string, headers: Record<string, string> = {}) => new Promise<any>((resolve) => {
      const chunks: Uint8Array[] = [];
      const out = { headers: {} as Record<string, string>, body: undefined as any };
      const res: any = {
        writeStatus: () => res,
        writeHeader: (k: string, v: string) => { out.headers[k.toLowerCase()] = v; return res; },
        write: (d: Uint8Array) => { chunks.push(d.slice()); return true; },
        end: (d: any) => { out.body = Buffer.concat([...chunks, Buffer.from(d ?? '')]); resolve(out); return res; },
        cork: (fn: Function) => fn(),
        onAborted: () => res,
        getRemoteAddressAsText: () => new Uint8Array()
      };
      const [method, target] = route.split(' ');
      const [, url, query = ''] = target!.match(/^([^?]*)\??(.*)$/)!;
      routes[`${method} ${url}`]!(res, {
        getMethod: () => method, getUrl: () => url, getQuery: () => query, getParameter: () => '',
        getHeader: (k: string) => headers[k] ?? '',
        forEach: (cb: Function) => Object.entries(headers).forEach(([k, v]) => cb(k, v))
      });
    });
  };

  it('compresses a returned Response and keeps an explicit type in html()', async () => {
    const app = new BareJS();
    app.get('/sync', compress(), () => new Response('y'.repeat(5000)));
    app.get('/async', compress(), async (ctx: any) => { ctx.setHeader('x-a', '1'); return new Response('z'.repeat(5000), { headers: { 'content-type': 'text/css' } }); });
    app.get('/xhtml', (ctx: any) => { ctx.setHeader('content-type', 'application/xhtml+xml'); return ctx.html('<p/>'); });
    const call = serve(app);
    const sync = await call('get /sync', { 'accept-encoding': 'gzip' });
    expect(sync.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(sync.body).toString()).toBe('y'.repeat(5000));
    const later = await call('get /async', { 'accept-encoding': 'gzip' });
    expect(later.headers).toMatchObject({ 'content-encoding': 'gzip', 'content-type': 'text/css', 'x-a': '1' });
    expect(gunzipSync(later.body).toString()).toBe('z'.repeat(5000));
    expect((await call('get /sync')).headers['content-encoding']).toBeUndefined();
    expect((await call('get /xhtml')).headers['content-type']).toBe('application/xhtml+xml');
  });

  it('gives the same queryAll() as the other paths', async () => {
    const app = new BareJS();
    app.get('/q', (ctx: any) => ctx.json(['a', '', 'a b', '?a', '__proto__', 'constructor'].map((key) => ctx.queryAll(key))));
    app.post('/q', (ctx: any) => ctx.json(ctx.queryAll('a')));
    expect(buildUwsRoutes(app as any)!.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /q', 'POST /q']);
    const call = serve(app);
    const cases: [string, unknown[]][] = [
      ['', [[], [], [], [], [], []]],
      ['?', [[], [], [], [], [], []]],
      ['?a=1&b=2&a=3', [['1', '3'], [], [], [], [], []]],
      ['?a&a=&&a=x=y&=z', [['', '', 'x=y'], ['z'], [], [], [], []]],
      ['?a+b=1+2&a%20b=%2B&%61=%C3%A9', [['é'], [], ['1 2', '+'], [], [], []]],
      ['?a=%ZZ&a=%&a=ok%20%ZZ&a=%ff', [['%ZZ', '%', 'ok %ZZ', '\ufffd'], [], [], [], [], []]],
      ['?__proto__=1&__proto__=2&constructor=3', [[], [], [], [], ['1', '2'], ['3']]],
      ['??a=1&a=2', [['2'], [], [], ['1'], [], []]],
      ['??a=%31&a=2', [['2'], [], [], ['1'], [], []]],
      ['?a=1#&a=2', [['1'], [], [], [], [], []]]
    ];
    for (const [query, expected] of cases) {
      expect([query, JSON.parse((await call(`get /q${query}`)).body)]).toEqual([query, expected]);
      expect([query, await (await app.fetch(request(`/q${query}`))).json()]).toEqual([query, expected]);
    }
  });

  it('drops a fragment from the query', async () => {
    const app = new BareJS();
    app.get('/q', (ctx: any) => ctx.json(ctx.query));
    expect(JSON.parse((await serve(app)('get /q?a=1#b')).body)).toEqual({ a: '1' });
  });
});

describe('JSON on a route with compress()', () => {
  const big = { items: Array.from({ length: 100 }, (_, id) => ({ id, name: 'Widget é' })) };
  const values: Array<[string, () => any]> = [
    ['an object', () => big], ['an array', () => [1, { a: null }]], ['null', () => null], ['undefined', () => undefined],
    ['a number', () => 5], ['a function', () => () => 1], ['a Date', () => new Date(0)],
    ['toJSON() without a result', () => ({ toJSON() {} })], ['a small object', () => ({ a: 1 })]
  ];

  it('is the same with and without Accept-Encoding', async () => {
    const app = new BareJS();
    app.use(compress({ encodings: ['gzip'] }));
    values.forEach(([, make], i) => {
      app.get(`/return/${i}`, () => make());
      app.get(`/json/${i}`, (ctx: any) => ctx.json(make()));
      app.get(`/headers/${i}`, (ctx: any) => { ctx.status(201).setHeader('x-a', 'b'); ctx.setCookie('c', 'd'); return ctx.json(make()); });
    });
    for (const [i, [name]] of values.entries()) {
      for (const kind of ['return', 'json', 'headers']) {
        const ask = async (headers: Record<string, string>) => {
          const res = await app.fetch(new Request(`http://x/${kind}/${i}`, { headers }));
          const bytes = new Uint8Array(await res.arrayBuffer());
          const text = new TextDecoder().decode(res.headers.get('content-encoding') ? gunzipSync(bytes) : bytes);
          return [name, kind, res.status, res.headers.get('content-type')?.split(';')[0], res.headers.get('x-a'), res.headers.get('set-cookie'), text];
        };
        expect(await ask({})).toEqual(await ask({ 'accept-encoding': 'gzip' }));
      }
    }
  });

  it('is made by Response.json() when the client accepts no encoding', async () => {
    const app = new BareJS();
    app.get('/return', compress(), () => big);
    app.get('/json', compress(), (ctx: any) => ctx.json(big));
    const original = Response.json;
    let calls = 0;
    (Response as any).json = (...args: any[]) => { calls++; return (original as any).apply(Response, args); };
    try {
      for (const path of ['/return', '/json']) {
        calls = 0;
        await app.fetch(new Request(`http://x${path}`));
        expect(calls).toBe(1);
        await app.fetch(new Request(`http://x${path}`, { headers: { 'accept-encoding': 'gzip' } }));
        expect(calls).toBe(1);
      }
    } finally {
      (Response as any).json = original;
    }
  });
});
