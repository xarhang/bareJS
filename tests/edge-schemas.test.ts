import { describe, expect, test } from 'bun:test';
import { Type } from '@sinclair/typebox';
import * as v from 'valibot';
import { z } from 'zod';
import { BareJS } from '../src/index';
import { BareEdge, generateOpenAPISpec } from '../src/edge';
import { cache } from '../src/utils/cache';
import { mcp } from '../src/utils/mcp';

const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...headers }
});
const read = async (res: Response | Promise<Response>) => {
  const r = await res;
  const text = await r.text();
  return [r.status, text === '' ? '' : JSON.parse(text)];
};

const Order = Type.Object({ item: Type.String({ minLength: 1 }), qty: Type.Integer({ minimum: 1 }), mail: Type.Optional(Type.String({ format: 'email' })) });

describe('schemas on the routes of BareEdge', () => {
  test('checks every part of the request and turns text into numbers', async () => {
    const app = new BareEdge();
    app.post('/orders/:id', {
      params: Type.Object({ id: Type.Integer() }),
      query: Type.Object({ notify: Type.Optional(Type.Boolean()), tag: Type.Optional(Type.Array(Type.Integer())) }),
      headers: Type.Object({ 'X-Version': Type.String() }),
      cookies: Type.Object({ n: Type.Integer() }),
      body: Order
    }, (ctx) => {
      // The types come from the schemas
      const id: number = ctx.params.id;
      const qty: number = ctx.body.qty;
      const notify: boolean | undefined = ctx.query.notify;
      return { id, qty, notify, tag: ctx.query.tag, n: ctx.cookies.n };
    });
    const ok = { 'x-version': '1', cookie: 'n=3' };
    const url = '/orders/42?notify=true&tag=1&tag=2';
    expect(await read(app.request(url, post({ item: 'a', qty: 2 }, ok)))).toEqual([200, { id: 42, qty: 2, notify: true, tag: [1, 2], n: 3 }]);
    for (const [path, body, headers, code] of [
      ['/orders/x', { item: 'a', qty: 2 }, ok, 'PARAMS_INVALID'],
      ['/orders/1?notify=maybe', { item: 'a', qty: 2 }, ok, 'QUERY_INVALID'],
      ['/orders/1?tag=x', { item: 'a', qty: 2 }, ok, 'QUERY_INVALID'],
      ['/orders/1', { item: 'a', qty: 2 }, { cookie: 'n=3' }, 'HEADERS_INVALID'],
      ['/orders/1', { item: 'a', qty: 2 }, { 'x-version': '1', cookie: 'n=x' }, 'COOKIES_INVALID'],
      ['/orders/1', { item: '', qty: 2 }, ok, 'VALIDATION_FAILED'],
      ['/orders/1', { item: 'a', qty: 1.5 }, ok, 'VALIDATION_FAILED'],
      ['/orders/1', { item: 'a', qty: 1, mail: 'a@b' }, ok, 'VALIDATION_FAILED']
    ] as const) {
      const [status, reply] = await read(app.request(path, post(body, headers as any)));
      expect([path, status, reply.code]).toEqual([path, 400, code]);
    }
  });

  test('bodies that cannot be read, that are too large or that are not JSON', async () => {
    const app = new BareEdge();
    app.post('/a', { body: Order, maxBodySize: 40 }, (ctx) => ctx.body);
    app.post('/opt', { body: Type.Optional(Order) }, (ctx) => ({ none: ctx.body === undefined }));
    for (const bad of ['{', '\ufeff']) expect(await read(app.request('/a', post(bad)))).toEqual([400, { status: 'error', message: 'Malformed JSON payload' }]);
    expect((await read(app.request('/a', post({ item: 'a'.repeat(50), qty: 1 }))))[0]).toBe(413);
    expect((await read(app.request('/a', post({ item: 'a', qty: 1 }, { 'content-type': 'text/plain' }))))[0]).toBe(400);
    expect(await read(app.request('/a', post({ item: 'a', qty: 1 }, { 'content-type': 'application/vnd.a+json' })))).toEqual([200, { item: 'a', qty: 1 }]);
    expect(await read(app.request('/opt', { method: 'POST' }))).toEqual([200, { none: true }]);
  });

  test('takes JSON Schema, Zod and Standard Schema, also with asynchronous checks', async () => {
    const app = new BareEdge();
    app.post('/json', { body: { type: 'object', properties: { a: { type: 'string', format: 'some-own-format' } }, required: ['a'] } }, (ctx) => ctx.body);
    app.post('/zod', { body: z.object({ a: z.string().transform((s) => s.length) }) }, (ctx) => ({ a: ctx.body.a }));
    app.post('/zod-async', { body: z.object({ a: z.string().refine(async (s) => s === 'ok') }) }, (ctx) => ctx.body);
    app.post('/valibot', { body: v.object({ a: v.pipe(v.string(), v.minLength(2)) }) }, (ctx) => ctx.body);
    expect(await read(app.request('/json', post({ a: 'x' })))).toEqual([200, { a: 'x' }]);
    expect(await read(app.request('/zod', post({ a: 'xyz' })))).toEqual([200, { a: 3 }]);
    expect(await read(app.request('/zod-async', post({ a: 'ok' })))).toEqual([200, { a: 'ok' }]);
    expect(await read(app.request('/valibot', post({ a: 'ab' })))).toEqual([200, { a: 'ab' }]);
    for (const path of ['/json', '/zod', '/zod-async', '/valibot']) {
      expect([path, (await app.request(path, post({ a: 1 }))).status]).toEqual([path, 400]);
    }
    expect((await app.request('/zod-async', post({ a: 'no' }))).status).toBe(400);
  });

  test('recursive schemas and `Type.Any()`', async () => {
    const app = new BareEdge();
    app.post('/tree', { body: Type.Recursive((Self) => Type.Object({ n: Type.Number(), kids: Type.Optional(Type.Array(Self)) })) }, () => 'ok');
    app.post('/any', { body: Type.Any() }, (ctx) => ({ got: ctx.body }));
    expect((await app.request('/tree', post({ n: 1, kids: [{ n: 2, kids: [{ n: 3 }] }] }))).status).toBe(200);
    expect((await app.request('/tree', post({ n: 1, kids: [{ n: 2, kids: [{ n: 'x' }] }] }))).status).toBe(400);
    expect(await read(app.request('/any', post('[1]')))).toEqual([200, { got: [1] }]);
  });

  test('`stripUnknown` also counts for ctx.jsonBody()', async () => {
    const app = new BareEdge();
    app.post('/', { body: Type.Object({ name: Type.String() }), stripUnknown: true }, async (ctx) => [ctx.body, await ctx.jsonBody()]);
    expect(await read(app.request('/', post({ name: 'a', role: 'admin' })))).toEqual([200, [{ name: 'a' }, { name: 'a' }]]);
  });
});

describe('`response` schemas on BareEdge', () => {
  const User = Type.Object({ id: Type.Number() });
  const row = { id: 1, password: 'secret' };

  test('removes fields from every kind of reply, with and without middleware', async () => {
    for (const middleware of [false, true]) {
      const app = new BareEdge();
      if (middleware) app.use((_ctx, next) => next());
      app.get('/return', { response: User }, () => row);
      app.get('/async', { response: User }, async (ctx) => { await 1; return ctx.json(row); });
      app.get('/json', { response: User }, (ctx) => ctx.json(row));
      app.get('/zod', { response: z.object({ id: z.number().refine(async () => true) }) }, (ctx) => ctx.setHeader('x-a', '1').json(row));
      app.get('/status', { response: { 200: Type.Any(), 404: User } }, (ctx) => ctx.status(404).json(row));
      app.get('/status-argument', { response: { 200: Type.Any(), 404: User } }, (ctx) => ctx.json(row, 404));
      app.get('/two', { response: Type.Object({ id: Type.Number(), password: Type.String() }) }, { response: User }, () => row);
      app.route('/mounted', new BareEdge().get('/x', { response: User }, () => row));
      for (const path of ['/return', '/async', '/json', '/zod', '/status', '/status-argument', '/mounted/x']) {
        const [status, body] = await read(app.request(path));
        expect([middleware, path, status, body]).toEqual([middleware, path, path.startsWith('/status') ? 404 : 200, { id: 1 }]);
      }
      // Both schemas count, the last one first
      expect((await read(app.request('/two')))[1].code).toBe('RESPONSE_VALIDATION_FAILED');
    }
  });

  test('refuses a reply that does not fit, and leaves other replies alone', async () => {
    const app = new BareEdge();
    app.get('/bad', { response: User }, () => ({ password: 'secret' }));
    app.get('/bytes', { response: User }, () => new Uint8Array([49]));
    app.get('/response', { response: User }, () => Response.json(row));
    app.get('/problem', { response: User }, (ctx) => ctx.problem(404, 'gone'));
    app.get('/none', { response: { 204: Type.Undefined() } }, (ctx) => { ctx.status(204); });
    const res = await app.request('/bad');
    const text = await res.text();
    expect([res.status, text.includes('RESPONSE_VALIDATION_FAILED'), text.includes('secret')]).toEqual([500, true, false]);
    expect(await read(app.request('/bytes'))).toEqual([200, 1]);
    expect(await read(app.request('/response'))).toEqual([200, row]);
    expect((await app.request('/problem')).status).toBe(404);
    expect((await app.request('/none')).status).toBe(204);
  });

  test('a schema that changes values runs once, also in an app that is mounted', async () => {
    const sub = new BareEdge().get('/x', { response: z.object({ name: z.string().transform((s) => s.length) }) }, () => ({ name: 'abc' }));
    const app = new BareEdge().route('/a', new BareEdge().route('/b', sub));
    expect(await read(app.request('/a/b/x'))).toEqual([200, { name: 3 }]);
  });

  test('does not touch the reply of middleware', async () => {
    const app = new BareEdge();
    app.use(async (ctx, next) => {
      const res = await next();
      return ctx.req.headers.has('x-wrap') ? ctx.json({ wrapped: await res.json() }) : res;
    });
    app.get('/', { response: User }, () => row);
    expect(await read(app.request('/', { headers: { 'x-wrap': '1' } }))).toEqual([200, { wrapped: { id: 1 } }]);
  });
});

describe('routes that cannot work are refused when they are added', () => {
  test('types that JSON does not have, unknown formats, options and handlers', () => {
    const app = new BareEdge();
    const add = (...args: any[]) => () => (app as any).post('/x', ...args);
    const ok = () => 'ok';
    expect(add({ body: Type.Object({ at: Type.Date() }) }, ok)).toThrow('POST /x: body: barejs/edge cannot check Type.Date()');
    expect(add({ response: { 200: Type.Array(Type.Uint8Array()) } }, ok)).toThrow('response.200');
    expect(add({ query: Type.Object({ a: Type.String({ format: 'no-such-format' }) }) }, ok)).toThrow("the format 'no-such-format'");
    expect(add({ schema: Type.Any() }, ok)).toThrow('unknown route option "schema"');
    expect(add([ok], ok)).toThrow('an array');
    expect(add(undefined)).toThrow('expected a middleware function');
    expect(add({ body: Type.Any() })).toThrow('needs a handler function');
    expect(add()).toThrow('needs a handler function');
    expect(app.listRoutes()).toEqual([]);
  });
});

describe('schemas of BareEdge in the rest of the framework', () => {
  test('OpenAPI and the tools of mcp()', async () => {
    const app = new BareEdge();
    app.use(mcp({ name: 't', version: '1', endpoint: '/mcp' }) as any);
    app.post('/orders/:id', { detail: { summary: 'Order' }, params: Type.Object({ id: Type.Integer() }), body: Order, response: Type.Object({ id: Type.Integer() }) }, (ctx) => ({ id: ctx.params.id, x: 1 }));
    const operation = generateOpenAPISpec(app.routes, { title: 't' }).paths['/orders/{id}'].post;
    expect(operation.summary).toBe('Order');
    expect(operation.requestBody.content['application/json'].schema.required).toEqual(['item', 'qty']);
    const rpc = async (method: string, params: any) => (await (await app.request('/mcp', post({ jsonrpc: '2.0', id: 1, method, params }, { accept: 'application/json, text/event-stream' }))).json()).result;
    const [tool] = (await rpc('tools/list', {})).tools;
    const good = await rpc('tools/call', { name: tool.name, arguments: { id: 5, body: { item: 'a', qty: 1 }, item: 'a', qty: 1 } });
    expect([good.isError ?? false, JSON.parse(good.content[0].text)]).toEqual([false, { id: 5 }]);
    expect((await rpc('tools/call', { name: tool.name, arguments: { id: 5, body: { item: 'a', qty: 0 }, item: 'a', qty: 0 } })).isError).toBe(true);
  });

  test('cache() keeps a separate reply for each query value, and runs the handler as often as on BareJS', async () => {
    const counts: number[][] = [];
    const Q = Type.Object({ n: Type.Integer() });
    // On Deno, cache() uses the cache of the process, so each app gets its own host
    for (const App of [BareJS, BareEdge] as any[]) {
      const app = new App();
      let runs = 0;
      const seen: number[] = [];
      app.get('/', cache({ ttlMs: 60_000 }), { query: Q, response: Q }, (ctx: any) => { runs++; return { n: ctx.query.n, password: 'x' }; });
      for (const n of [1, 1, 2, 2, 1]) {
        expect(await read(app.fetch(new Request(`http://${App.name}.test/?n=${n}`)))).toEqual([200, { n }]);
        seen.push(runs);
      }
      expect((await app.fetch(new Request(`http://${App.name}.test/?n=x`))).status).toBe(400);
      counts.push(seen);
    }
    expect(counts[1]).toEqual(counts[0]!);
  });

  test('ctx.queryAll()', async () => {
    const app = new BareEdge().get('/', (ctx) => [ctx.queryAll('a'), ctx.queryAll('b')]);
    expect(await read(app.request('/?a=1&a=%202&c=3'))).toEqual([200, [['1', ' 2'], []]]);
    // Only the first `?` starts the query
    expect(await read(new BareEdge().get('/', (ctx) => ctx.query).request('/??a=1&b=2'))).toEqual([200, { '?a': '1', b: '2' }]);
  });
});

describe('`response` schemas on BareJS', () => {
  const User = Type.Object({ id: Type.Number() });

  test('onError() answers in its own form (issue 139)', async () => {
    for (const App of [BareJS, BareEdge] as any[]) for (const middleware of [false, true]) for (const late of [false, true]) {
      const app = new App();
      if (middleware) app.use((_ctx: any, next: any) => next());
      app.onError((err: any, ctx: any) => ctx.status(err.status).json({ message: err.message }));
      app.get('/', { response: User }, () => {
        const err = Object.assign(new Error('teapot'), { status: 418 });
        if (late) return Promise.reject(err);
        throw err;
      });
      expect(await read(app.fetch(new Request('http://localhost/')))).toEqual([418, { message: 'teapot' }]);
    }
  });

  test('several schemas on one route all count (issue 140)', async () => {
    for (const App of [BareJS, BareEdge] as any[]) for (const middleware of [false, true]) {
      const app = new App();
      if (middleware) app.use((_ctx: any, next: any) => next());
      const row = () => ({ id: 1, password: 'p' });
      const Loose = Type.Object({ id: Type.Number(), password: Type.Optional(Type.String()) });
      app.get('/a', { response: Loose }, { response: User }, row);
      app.get('/b', { response: User }, { response: Loose }, (ctx: any) => ctx.json(row()));
      app.get('/c', { response: User }, { response: z.object({ id: z.number().refine(async () => true) }).passthrough() }, row);
      for (const path of ['/a', '/b', '/c']) expect([path, await read(app.fetch(new Request('http://localhost' + path)))]).toEqual([path, [200, { id: 1 }]]);
    }
  });

  test('a cookie is kept when an asynchronous schema refuses the reply', async () => {
    for (const App of [BareJS, BareEdge] as any[]) {
      const app = new App();
      app.get('/', { response: z.object({ id: z.number().refine(async () => true) }) }, (ctx: any) => { ctx.setCookie('a', '1'); return ctx.json({}); });
      const res: Response = await app.fetch(new Request('http://localhost/'));
      expect([res.status, res.headers.getSetCookie().length]).toEqual([500, 1]);
    }
  });
});
