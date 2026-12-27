import { describe, expect, it } from 'bun:test';
import net from 'node:net';
import { BareJS } from '../src/core/bare';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';
import { cors } from '../src/security/cors';
import { securityHeaders } from '../src/security/headers';
import { ON_NODE as ONLY_NODE } from '../src/core/lazy-request';
import { compress } from '../src/utils/compress';
import { serveUws, tryLoadUws } from '../src/runtime/uws';

function createMockUws() {
  const routes: Record<string, Record<string, Function>> = { get: {}, head: {}, del: {}, options: {}, post: {} };
  let anyHandler: Function | null = null;
  let wsConfig: any = null;
  let closedSocket: any = null;

  const mockModule = {
    us_socket_local_port: () => 43210,
    us_listen_socket_close: (tok: any) => { closedSocket = tok; },
    App() {
      const appObj: any = {
        get: (p: string, fn: Function) => { routes.get[p] = fn; return appObj; },
        head: (p: string, fn: Function) => { routes.head[p] = fn; return appObj; },
        del: (p: string, fn: Function) => { routes.del[p] = fn; return appObj; },
        options: (p: string, fn: Function) => { routes.options[p] = fn; return appObj; },
        post: (p: string, fn: Function) => { routes.post[p] = fn; return appObj; },
        any: (_p: string, fn: Function) => { anyHandler = fn; return appObj; },
        ws: (_p: string, cfg: any) => { wsConfig = cfg; return appObj; },
        listen: (_host: string, _port: number, cb: Function) => { cb({ id: 'sock-1' }); }
      };
      return appObj;
    }
  };

  function makeRes() {
    const headers: Record<string, string | string[]> = {};
    const chunks: Buffer[] = [];
    let status = '200 OK';
    let ended = false;
    let abortedCb: Function | null = null;
    let dataCb: Function | null = null;
    let upgradedData: any = null;

    const res: any = {
      writeStatus: (s: string) => { status = s; return res; },
      writeHeader: (k: string, v: string) => {
        const lk = k.toLowerCase();
        if (lk === 'set-cookie') {
          const prev = headers[lk];
          headers[lk] = Array.isArray(prev) ? [...prev, v] : prev ? [prev, v] : [v];
        } else {
          headers[lk] = v;
        }
        return res;
      },
      write: (d: any) => { chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))); return true; },
      end: (d?: any) => {
        if (d !== undefined) chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d)));
        ended = true;
        return res;
      },
      cork: (fn: Function) => fn(),
      close: () => { ended = true; },
      onAborted: (cb: Function) => { abortedCb = cb; return res; },
      onData: (cb: Function) => { dataCb = cb; return res; },
      getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
      upgrade: (ud: any) => { upgradedData = ud; },
      _triggerAbort: () => abortedCb?.(),
      _pushData: (buf: Buffer, isLast: boolean) => dataCb?.(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), isLast),
      _result: () => ({ status, headers, body: Buffer.concat(chunks).toString('utf8'), ended, upgradedData })
    };
    return res;
  }

  function makeReq(method: string, url: string, query = '', hdrs: Record<string, string> = {}, params: string[] = []) {
    return {
      getMethod: () => method.toLowerCase(),
      getUrl: () => url,
      getQuery: () => query,
      // As the real one: only the first value of a repeated header, here one per line
      getHeader: (k: string) => (hdrs[k.toLowerCase()] || '').split('\n')[0]!,
      getParameter: (i: number) => params[i] ?? '',
      forEach: (cb: (k: string, v: string) => void) => {
        for (const [k, v] of Object.entries(hdrs)) for (const line of v.split('\n')) cb(k.toLowerCase(), line);
      }
    };
  }

  return { mockModule, routes, getAny: () => anyHandler, getWs: () => wsConfig, getClosedSocket: () => closedSocket, makeRes, makeReq };
}

describe('uWebSockets.js driver (serveUws)', () => {
  it('handles Tier 1 static, zero-arg, UwsContext sync/async/abort, Tier 2 streaming/413/404, and WebSockets', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const { mockModule, routes, getAny, getWs, getClosedSocket, makeRes, makeReq } = createMockUws();

    const wsEvents: string[] = [];
    const wsRoutes = new Map<string, any>([
      ['/chat/:room', {
        open: (ws: any) => wsEvents.push(`open:${ws.data.params.room}`),
        message: (ws: any, msg: any) => { wsEvents.push(`msg:${msg}`); ws.send(`echo:${msg}`); },
        drain: () => wsEvents.push('drain'),
        close: (_ws: any, code: number, reason: string) => wsEvents.push(`close:${code}:${reason}`)
      }]
    ]);

    const handle: any = serveUws({
      port: 0,
      hostname: '127.0.0.1',
      reusePort: false,
      maxRequestBodySize: 16,
      uwsRoutes: [
        { method: 'GET', path: '/ping', paramNames: [], rawHandler: () => 'pong', isPureStaticString: true, isTrulyZeroArg: true },
        { method: 'GET', path: '/zero-json', paramNames: [], rawHandler: () => ({ z: 1 }), isPureStaticString: false, isTrulyZeroArg: true },
        {
          method: 'GET',
          path: '/user/:id',
          paramNames: ['id'],
          rawHandler: (ctx: any) => ctx.json({ id: ctx.params.id, q: ctx.query.q, h: ctx.getHeader('x-t') }),
          isPureStaticString: false,
          isTrulyZeroArg: false
        },
        {
          method: 'GET',
          path: '/async-ctx',
          paramNames: [],
          rawHandler: async (ctx: any) => {
            await new Promise((r) => setTimeout(r, 5));
            return ctx.text('async-done');
          },
          isPureStaticString: false,
          isTrulyZeroArg: false
        }
      ],
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === '/sse') {
          const stream = new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(new TextEncoder().encode('data: hello\n\n'));
              ctrl.close();
            }
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }
        if (req.method === 'POST' && u.pathname === '/echo') {
          const body = await req.text();
          return Response.json({ body }, { status: 201 });
        }
        return Response.json({ status: 404, message: 'Not Found' }, { status: 404 });
      },
      ws: {
        routes: wsRoutes,
        adapter: {
          open(ws: any) { ws.data?.open?.(ws); },
          message(ws: any, msg: any) { ws.data?.message?.(ws, msg); },
          close(ws: any, code: any, reason: any) { ws.data?.close?.(ws, code, reason); },
          drain(ws: any) { ws.data?.drain?.(ws); }
        }
      }
    }, mockModule);

    await handle.ready;
    expect(handle.port).toBe(43210);

    try {
      // 1. Tier 1 pure static Buffer
      const rPing = makeRes();
      routes.get['/ping']!(rPing, makeReq('GET', '/ping'));
      expect(rPing._result().body).toBe('pong');

      // 2. Tier 1 zero-arg JSON
      const rZero = makeRes();
      routes.get['/zero-json']!(rZero, makeReq('GET', '/zero-json'));
      expect(JSON.parse(rZero._result().body)).toEqual({ z: 1 });

      // 3. Tier 1 UwsContext params + query + header
      const rUser = makeRes();
      routes.get['/user/:id']!(rUser, makeReq('GET', '/user/42', 'q=lao', { 'x-t': 'ok' }, ['42']));
      expect(JSON.parse(rUser._result().body)).toEqual({ id: '42', q: 'lao', h: 'ok' });

      // 4. Tier 1 async UwsContext
      const rAsync = makeRes();
      routes.get['/async-ctx']!(rAsync, makeReq('GET', '/async-ctx'));
      await new Promise((r) => setTimeout(r, 20));
      expect(rAsync._result().body).toBe('async-done');

      // 5. Tier 1 async aborted before resolve (must not throw or write)
      const rAbort = makeRes();
      routes.get['/async-ctx']!(rAbort, makeReq('GET', '/async-ctx'));
      rAbort._triggerAbort();
      await new Promise((r) => setTimeout(r, 20));
      expect(rAbort._result().ended).toBe(false);

      // 6. Tier 2 streaming SSE
      const anyFn = getAny()!;
      const rSse = makeRes();
      anyFn(rSse, makeReq('GET', '/sse'));
      await new Promise((r) => setTimeout(r, 20));
      expect(rSse._result().headers['content-type']).toBe('text/event-stream');
      expect(rSse._result().body).toBe('data: hello\n\n');

      // 7. Tier 2 POST body & 413 guard
      const rPost = makeRes();
      anyFn(rPost, makeReq('POST', '/echo'));
      rPost._pushData(Buffer.from('hi'), true);
      await new Promise((r) => setTimeout(r, 20));
      expect(rPost._result().status).toBe('201 Created');
      expect(JSON.parse(rPost._result().body)).toEqual({ body: 'hi' });

      const r413 = makeRes();
      anyFn(r413, makeReq('POST', '/echo'));
      r413._pushData(Buffer.from('0123456789abcdef_overflow'), true);
      expect(r413._result().status).toBe('413 Payload Too Large');

      // 8. Native uWS WebSocket lifecycle
      const wsCfg = getWs()!;
      const wsUpgradeRes = makeRes();
      wsCfg.upgrade(wsUpgradeRes, makeReq('GET', '/chat/vip', '', { 'sec-websocket-key': 'k' }), {});
      const ud = wsUpgradeRes._result().upgradedData;
      expect(ud.handler.params).toEqual({ room: 'vip' });

      const sent: string[] = [];
      const mockWs: any = {
        getUserData: () => ud,
        send: (d: any) => sent.push(String(d)),
        end: () => {}
      };
      wsCfg.open(mockWs);
      wsCfg.message(mockWs, Buffer.from('sabai'), false);
      wsCfg.drain(mockWs);
      wsCfg.close(mockWs, 1000, Buffer.from('bye'));
      expect(wsEvents).toEqual(['open:vip', 'msg:sabai', 'drain', 'close:1000:bye']);
      expect(sent).toEqual(['echo:sabai']);
    } finally {
      handle.stop();
      expect(getClosedSocket()).toEqual({ id: 'sock-1' });
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('uses fast UwsContext.query parser safely and reads UwsContext.ip lazily (sync-only / pre-await cached)', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const { mockModule, routes } = createMockUws();
    let addrCalls = 0;
    let inCallback = false;
    let calledOutsideSync = false;

    const makeReq = (url: string, query: string = '') => ({
      getMethod: () => 'GET',
      getUrl: () => url,
      getQuery: () => query,
      getParameter: () => '',
      getHeader: () => '',
      forEach: () => {}
    });

    const makeRes = () => {
      let status = '200 OK';
      let body = '';
      const resObj: any = {
        writeStatus: (s: string) => { status = s; return resObj; },
        writeHeader: () => resObj,
        end: (b?: any) => { body = b ? Buffer.from(b).toString() : ''; },
        cork: (fn: () => void) => fn(),
        onAborted: () => {},
        getRemoteAddressAsText: () => {
          addrCalls++;
          if (!inCallback) calledOutsideSync = true;
          return Buffer.from('203.0.113.42');
        },
        _result: () => ({ status, body })
      };
      return resObj;
    };

    const handle = serveUws(
      {
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => new Response('nf', { status: 404 }),
        uwsRoutes: [
          {
            method: 'GET',
            path: '/q',
            paramNames: [],
            rawHandler: (ctx: any) => ({
              space: ctx.query.a,
              pct: ctx.query.b,
              bad: ctx.query.c,
              dup: ctx.query.d,
              seedAll: ctx.queryAll('seed'),
              hasProto: Object.prototype.hasOwnProperty.call(ctx.query, '__proto__'),
              hasCtor: Object.prototype.hasOwnProperty.call(ctx.query, 'constructor'),
              hasPrototype: Object.prototype.hasOwnProperty.call(ctx.query, 'prototype')
            }),
            isPureStaticString: false,
            isTrulyZeroArg: false
          },
          {
            method: 'GET',
            path: '/ip-sync',
            paramNames: [],
            rawHandler: (ctx: any) => ({ ip: ctx.ip }),
            isPureStaticString: false,
            isTrulyZeroArg: false
          },
          {
            method: 'GET',
            path: '/ip-async',
            paramNames: [],
            rawHandler: async (ctx: any) => {
              await Promise.resolve();
              return { ip: ctx.ip };
            },
            isPureStaticString: false,
            isTrulyZeroArg: false
          }
        ]
      },
      mockModule
    );
    try {
      await (handle as any).ready;

      // 1. Query parser edge cases + zero getRemoteAddressAsText calls when ctx.ip is unused
      const rQ = makeRes();
      inCallback = true;
      routes.get['/q']!(rQ, makeReq('/q', 'a=hello+world&b=foo%20bar&c=%ZZ&d=first&d=second&seed=abcdefgh&%73eed=zzzzzzzz&__proto__=x&constructor=y&prototype=z'));
      inCallback = false;
      expect(JSON.parse(rQ._result().body)).toEqual({
        space: 'hello world',
        pct: 'foo bar',
        bad: '%ZZ',
        dup: 'second',
        seedAll: ['abcdefgh', 'zzzzzzzz'],
        hasProto: false,
        hasCtor: false,
        hasPrototype: false
      });
      expect(addrCalls).toBe(0);

      // 2. Sync handler reading ctx.ip lazily reads once during sync tick
      const rSync = makeRes();
      inCallback = true;
      routes.get['/ip-sync']!(rSync, makeReq('/ip-sync'));
      inCallback = false;
      expect(JSON.parse(rSync._result().body)).toEqual({ ip: '203.0.113.42' });
      expect(addrCalls).toBe(1);
      expect(calledOutsideSync).toBe(false);

      // 3. Async handler caches ctx._peerIp BEFORE returning Promise, so post-await ctx.ip never calls uWS res
      const rAsync = makeRes();
      inCallback = true;
      routes.get['/ip-async']!(rAsync, makeReq('/ip-async'));
      inCallback = false;
      await new Promise((r) => setTimeout(r, 15));
      expect(JSON.parse(rAsync._result().body)).toEqual({ ip: '203.0.113.42' });
      expect(addrCalls).toBe(2);
      expect(calledOutsideSync).toBe(false);
    } finally {
      handle.stop();
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it('compresses with every Accept-Encoding line of a request, as the slow path does', async () => {
    const { mockModule, routes, getAny, makeRes, makeReq } = createMockUws();
    const app = new BareJS();
    const mw = compress({ minSize: 0, encodings: ['br', 'gzip'] });
    app.get('/text', mw, (ctx: any) => ctx.text(`${ctx.query.a}${'abc '.repeat(100)}`));
    app.get('/later', mw, async (ctx: any) => { await Promise.resolve(); return ctx.text(`${ctx.query.a}${'abc '.repeat(100)}`); });
    app.compile();
    const srv: any = serveUws({ port: 0, hostname: '127.0.0.1', reusePort: false, uwsRoutes: (app as any).buildUwsRoutes(), fetch: (req: Request, ip: any) => app.fetch(req, ip) } as any, mockModule);
    const encoding = async (handler: Function, path: string, accept: string) => {
      const res = makeRes();
      handler(res, makeReq('GET', path, 'a=1', { host: 'localhost', 'accept-encoding': accept }));
      for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
      return res._result().headers['content-encoding'];
    };
    for (const path of ['/text', '/later']) {
      for (const [accept, want] of [['gzip', 'gzip'], ['gzip\nbr, gzip;q=0.5', 'br'], ['identity\ngzip', 'gzip'], ['br\nbr;q=0, gzip', undefined]] as const) {
        const fast = await encoding(routes.get[path]!, path, accept);
        expect(fast).toBe(await encoding(getAny()!, path, accept));
        if (want) expect(fast).toBe(want);
      }
    }
    await srv.stop(true);
  });

  it('reads a JSON body that uWebSockets.js has in memory with the same limits and checks as a streamed one', async () => {
    const { mockModule, getAny, makeRes, makeReq } = createMockUws();
    const app = new BareJS();
    app.post('/users', { body: Type.Object({ name: Type.String() }), maxBodySize: 64 }, (ctx: any) => ctx.json(ctx.body));
    app.post('/any', async (ctx: any) => ctx.json(await ctx.jsonBody()));
    app.post('/text-after', async (ctx: any) => {
      await ctx.jsonBody();
      return ctx.json({ again: await ctx.req.text().then(() => 'read twice', () => 'refused') });
    });
    for (const read of ['rawText', 'rawBytes']) {
      app.post(`/${read}-after`, async (ctx: any) => {
        await ctx.jsonBody();
        return ctx.json({ again: await Promise.resolve().then(() => ctx[read]()).then(() => 'read twice', () => 'refused') });
      });
    }
    app.post('/locked', async (ctx: any) => {
      ctx.req.body.getReader();
      return ctx.json({ again: await ctx.jsonBody(1024, true).then(() => 'read twice', () => 'refused') });
    });
    app.post('/text-before', async (ctx: any) => {
      await ctx.req.text();
      return ctx.json({ again: await ctx.jsonBody(1024, true).then(() => 'read twice', () => 'refused') });
    });
    app.post('/form', async (ctx: any) => {
      const isOwnReader = Object.hasOwn(ctx.req, 'formData');
      return ctx.json([isOwnReader === ONLY_NODE, ...(await ctx.req.formData()).keys()]);
    });
    app.post('/other-request', async (ctx: any) => {
      ctx.req = new Request('http://localhost/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"from":"middleware"}' });
      return ctx.json(await ctx.jsonBody());
    });
    const srv: any = serveUws({ port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024, fetch: (req: Request, ip: any) => app.fetch(req, ip) } as any, mockModule);
    const post = async (path: string, chunks: string[], headers: Record<string, string> = {}) => {
      const res = makeRes();
      getAny()!(res, makeReq('POST', path, '', { host: 'localhost', 'content-type': 'application/json', ...headers }));
      chunks.forEach((c, i) => res._pushData(Buffer.from(c), i === chunks.length - 1));
      for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
      const { status, body } = res._result();
      return `${status.slice(0, 3)} ${body}`;
    };

    const good = '{"name":"Al"}';
    expect(await post('/users', [good])).toBe(`200 ${good}`);
    expect(await post('/users', [...good])).toBe(`200 ${good}`);
    expect(await post('/users', ['{"name":'])).toMatch(/^400/);
    expect(await post('/users', ['{"name":1}'])).toMatch(/^400/);
    // The route limit counts bytes that arrived, whatever the client declared and however it cut them
    const large = JSON.stringify({ name: 'x'.repeat(60) });
    expect(await post('/users', [large])).toMatch(/^413/);
    expect(await post('/users', [...large])).toMatch(/^413/);
    expect(await post('/users', [large], { 'content-length': '5' })).toMatch(/^413/);
    expect(await post('/users', [JSON.stringify({ name: 'ລ'.repeat(20) })])).toMatch(/^413/);
    expect(await post('/any', ['{"__proto__":{"admin":true},"a":{"\\u005f_proto__":{"admin":true},"b":1}}'])).toBe('200 {"a":{"b":1}}');
    expect(await post('/text-after', [good])).toBe('200 {"again":"refused"}');
    for (const path of ['/rawText-after', '/rawBytes-after', '/locked']) {
      expect(await post(path, [good])).toBe('200 {"again":"refused"}');
      expect(await post(path, [good], { 'content-length': '13' })).toBe('200 {"again":"refused"}');
    }
    expect(await post('/text-before', [good])).toBe('200 {"again":"refused"}');
    // Some versions of Node.js read this very slowly, see `formParams()`
    expect(await post('/form', ['a&', 'b'], { 'content-type': 'application/x-www-form-urlencoded' })).toBe('200 [true,"a","b"]');
    expect(await post('/other-request', [good])).toBe('200 {"from":"middleware"}');
    await srv.stop(true);
  });

  it('answers a route with a body schema on the fast path exactly as on the slow one', async () => {
    const { mockModule, routes, getAny, makeRes, makeReq } = createMockUws();
    const app = new BareJS();
    const user = Type.Object({ name: Type.String() });
    app.post('/users', { body: user, maxBodySize: 64 }, (ctx: any) => ctx.json({ body: ctx.body, host: ctx.getHeader('host'), a: ctx.query.a }));
    app.post('/fail', { body: user }, (ctx: any) => { throw Object.assign(new Error(ctx.body.name), { status: 409 }); });
    // These need more than the fast path has
    app.post('/raw', { body: user }, async (ctx: any) => ctx.json({ raw: await ctx.rawText() }));
    app.post('/filtered', { body: user, response: user }, (ctx: any) => ctx.json(ctx.body));
    app.post('/helper', { body: user }, (ctx: any) => JSON.stringify(ctx));
    app.compile();
    const srv: any = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      uwsRoutes: (app as any).buildUwsRoutes(), fetch: (req: Request, ip: any) => app.fetch(req, ip)
    } as any, mockModule);
    expect(Object.keys(routes.post!).sort()).toEqual(['/fail', '/filtered', '/users']);

    const send = async (handler: Function, path: string, chunks: string[], headers: [string, string][]) => {
      const res = makeRes();
      const req = { ...makeReq('POST', path, 'a=1'), forEach: (cb: Function) => headers.forEach(([k, v]) => cb(k, v)) };
      handler(res, req);
      chunks.forEach((c, i) => res._pushData(Buffer.from(c), i === chunks.length - 1));
      for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
      const { status, body } = res._result();
      return `${status.slice(0, 3)} ${body}`;
    };
    const json: [string, string] = ['content-type', 'application/json'];
    const host: [string, string] = ['host', 'localhost'];
    const good = '{"name":"Al"}';
    const large = JSON.stringify({ name: 'x'.repeat(60) });
    const cases: Array<[status: number, chunks: string[], headers?: [string, string][], path?: string]> = [
      [200, [good]],
      [200, [...good]],
      [200, ['{"name":"Al","\\u005f_proto__":{"admin":true}}'], [host, ['content-type', 'a/b+json; x']]],
      [409, [good], [host, json], '/fail'],
      [400, ['{"name":']],
      [400, ['{"name":1}']],
      [400, ['']],
      [400, ['null']],
      [400, [good], [host]],
      [400, [good], [host, ['content-type', 'text/plain']]],
      [400, [good], [host, json, ['content-type', 'text/plain']]],
      [413, [large]],
      [413, [...large]],
      [413, [large], [host, json, ['content-length', '5']]],
      [413, [JSON.stringify({ name: 'ລ'.repeat(20) })]],
      [413, ['x'.repeat(2000)]],
      [400, [good], [host, ['host', 'evil.example'], json]],
      [400, [good], [['host', '1.2.3.999'], json]],
      [400, [good], [['host', 'a/b'], json]],
      [400, [good], [host, json, ['x-a', '\u0100']]],
      [200, [good], [host, json, ['x-a', '1'], ['x-a', '2']]]
    ];
    for (const [status, chunks, headers = [host, json], path = '/users'] of cases) {
      const fast = await send(routes.post![path]!, path, chunks, headers);
      expect(fast).toMatch(new RegExp(`^${status}`));
      expect(fast).toBe(await send(getAny()!, path, chunks, headers));
      expect(fast).not.toContain('admin');
    }
    await srv.stop(true);
  });

  it('runs every kind of body schema, response schemas and securityHeaders() on the fast path as on the slow one', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    const { mockModule, routes, getAny, makeRes, makeReq } = createMockUws();
    const app = new BareJS();
    app.use(securityHeaders());
    const later = z.object({ name: z.string().refine(async (s) => { await new Promise((r) => setTimeout(r, 1)); return s !== 'taken'; }) });
    const user = Type.Object({ name: Type.String() });
    const bodies: Record<string, any> = {
      zod: z.object({ name: z.string() }), later, typebox: user, native: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
    };
    for (const [kind, body] of Object.entries(bodies)) {
      app.post(`/${kind}/echo`, { body, maxBodySize: 64 }, (ctx: any) => ctx.json(ctx.body));
      app.post(`/${kind}/strip`, { body, stripUnknown: true }, async (ctx: any) => ({ got: ctx.body, ip: ctx.ip }));
    }
    for (const [kind, response] of Object.entries({ checked: user, later })) {
      app.get(`/${kind}/json`, { response }, (ctx: any) => ctx.json({ name: ctx.query.name, secret: 'S3' }));
      app.get(`/${kind}/object`, { response }, (ctx: any) => ({ name: ctx.query.name, secret: 'S3' }));
      app.get(`/${kind}/async`, { response }, async (ctx: any) => ({ name: ctx.query.name, secret: 'S3' }));
      app.get(`/${kind}/wrong`, { response }, (ctx: any) => ctx.json({ name: 5, secret: 'S3' }));
      app.post(`/${kind}/body`, { body: user, response }, (ctx: any) => { ctx.setHeader('X-Frame-Options', 'SAMEORIGIN'); return { ...ctx.body, secret: 'S3' }; });
    }
    app.get('/late-header', (ctx: any) => { const res = ctx.json({}); ctx.setHeader('x-late', '1'); return res; });
    app.get('/changed-header', (ctx: any) => { ctx.setHeader('x-late', '0'); const res = ctx.json({}); ctx.setHeader('x-late', '1'); return res; });
    app.get('/late-type', (ctx: any) => { ctx.setHeader('vary', 'a'); const res = ctx.json({}); ctx.setHeader('vary', 'A, b'); ctx.setHeader('content-type', 'text/html'); return res; });
    app.get('/line-breaks', (ctx: any) => { ctx.setHeader('x-text', `a\r\nx-evil: ${ctx.query.name}\0`); return ctx.json({}); });
    // `fetch()` keeps the encoding of a body that it has decompressed already
    app.get('/fetched', (ctx: any) => Object.assign(new Response('plain', { status: ctx.query.name ? 201 : 200, headers: { 'content-encoding': 'gzip' } }), { [Symbol.for('barejs.fetched')]: true }));
    app.post('/fetched', { body: user }, (ctx: any) => Object.assign(new Response(ctx.body.name, { headers: { 'content-encoding': 'gzip' } }), { [Symbol.for('barejs.fetched')]: true }));
    app.get('/bad-name', (ctx: any) => { ctx.setHeader('a b', ctx.query.name); return ctx.json({}); });
    app.get('/bad-value', (ctx: any) => { ctx.setHeader('x-a', `\u0100${ctx.query.name}`); return ctx.json({}); });
    app.get('/crash', (ctx: any) => { throw new Error(`crash ${ctx.query.name}`); });
    app.get('/generator', (ctx: any) => (function* (a) { yield a; yield 'b'; })(ctx.query.name));
    app.get('/throws', (ctx: any) => { ctx.setHeader('retry-after', '3'); throw Object.assign(new Error('busy'), { status: 429 }); });
    app.compile();
    const uwsRoutes = (app as any).buildUwsRoutes();
    expect(uwsRoutes).toHaveLength(app.listRoutes().length);
    const srv: any = serveUws({ port: 0, hostname: '127.0.0.1', reusePort: false, uwsRoutes, fetch: (req: Request, ip: any) => app.fetch(req, ip) } as any, mockModule);

    const send = async (handler: Function, method: string, path: string, query: string, body: string) => {
      const res = makeRes();
      handler(res, makeReq(method, path, query, { host: 'localhost', 'content-type': 'application/json' }));
      if (method === 'POST') res._pushData(Buffer.from(body), true);
      for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
      const { status, headers, body: text } = res._result();
      if (path === '/crash') expect(JSON.parse(text).stack).toContain('Error: crash');
      // Bun and Node.js write the charset of a `Response` differently
      const type = String(headers['content-type']).split(';')[0];
      // The lines of a stack depend on who called the handler, and the text about a bad header on the runtime
      return { status: status.slice(0, 3), headers: { ...headers, 'content-type': type }, text: status.startsWith('500') && /crash|header/i.test(text) ? text.slice(0, 13) : text };
    };
    const seen = new Set<string>();
    for (const { method, path } of uwsRoutes) {
      const inputs = method === 'POST'
        ? ['{"name":"Al","more":{"a":1}}', '{"name":"taken"}', '{"name":1}', '{"name":', '', '{"name":"Al","__proto__":{"admin":true}}', JSON.stringify({ name: 'x'.repeat(60) })]
        : ['name=Al', 'name=taken', ''];
      for (const input of inputs) {
        const fast = await send(routes[method.toLowerCase()]![path]!, method, path, method === 'GET' ? input : '', input);
        const slow = await send(getAny()!, method, path, method === 'GET' ? input : '', input);
        // The slow path loses its other headers with a bad one
        if (path === '/bad-name') slow.headers = fast.headers;
        expect({ path, input, ...fast }).toEqual({ path, input, ...slow });
        expect(fast.text).not.toMatch(/S3|admin/);
        expect(fast.headers['x-content-type-options']).toBe('nosniff');
        expect(fast.headers['content-encoding']).toBeUndefined();
        seen.add(fast.status);
      }
    }
    expect([...seen].sort()).toEqual(['200', '201', '400', '413', '429', '500']);

    // Other middleware can use all of `ctx`, which only the slow path has
    const other = new BareJS();
    other.use((_ctx: any, next: any) => next());
    other.get('/', (ctx: any) => ctx.text('x'));
    expect((other as any).buildUwsRoutes()).toBeUndefined();
    const partly = new BareJS();
    partly.get('/own', (_ctx: any, next: any) => next(), (ctx: any) => ctx.text('x'));
    partly.post('/query', { body: user, query: user }, (ctx: any) => ctx.json(ctx.query));
    partly.get('/query', { response: user, query: user }, (ctx: any) => ctx.json(ctx.query));
    expect((partly as any).buildUwsRoutes()).toBeUndefined();
    await srv.stop(true);
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  });

  it('answers a handler that returns NaN', async () => {
    const { mockModule, routes, makeRes, makeReq } = createMockUws();
    const app = new BareJS();
    app.get('/sync', (ctx) => Number(ctx.query.n) * 2);
    app.get('/async', async (ctx) => { await null; return Number(ctx.query.n); });
    app.get('/zero', () => NaN);
    app.get('/zero-async', async () => NaN);
    app.compile();
    const srv: any = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, uwsRoutes: (app as any).buildUwsRoutes(), fetch: (req: Request, ip: any) => app.fetch(req, ip)
    } as any, mockModule);
    for (const path of ['/sync', '/async', '/zero', '/zero-async']) {
      const res = makeRes();
      routes.get![path]!(res, makeReq('GET', path, 'n=x', { host: 'localhost' }));
      for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
      expect([path, res._result().ended, String(res._result().body)]).toEqual([path, true, 'null']);
    }
    await srv.stop(true);
  });

  it('sends each name in `vary` once, like the slow path', async () => {
    const { mockModule, routes, getAny, makeRes, makeReq } = createMockUws();
    const app = new BareJS();
    const reply = Type.Object({});
    const set = (path: string, handler: (ctx: any) => any) => { app.get(path, handler); app.get(`/schema${path}`, { response: reply }, handler); };
    set('/same', (ctx: any) => { ctx.setHeader('vary', 'Origin, Accept-Encoding'); ctx.setHeader('Vary', 'Origin, Accept-Encoding'); return ctx.json({}); });
    set('/partly', (ctx: any) => { ctx.setHeader('vary', 'Origin'); ctx.setHeader('vary', 'ORIGIN , Cookie'); ctx.setHeader('vary', 'cookie'); return ctx.json({}); });
    set('/blank', (ctx: any) => { ctx.setHeader('vary', 'Origin'); ctx.setHeader('vary', ', ,'); ctx.setHeader('vary', ''); return ctx.json({}); });
    set('/similar', (ctx: any) => { ctx.setHeader('vary', 'X-Origin'); ctx.setHeader('vary', 'Origin'); return ctx.json({}); });
    app.compile();
    const srv: any = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, uwsRoutes: (app as any).buildUwsRoutes(), fetch: (req: Request, ip: any) => app.fetch(req, ip)
    } as any, mockModule);
    const vary = async (handler: Function, path: string) => {
      const res = makeRes();
      handler(res, makeReq('GET', path, '', { host: 'localhost' }));
      for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
      return res._result().headers.vary;
    };
    const expected = { '/same': 'Origin, Accept-Encoding', '/partly': 'Origin, Cookie', '/blank': 'Origin', '/similar': 'X-Origin, Origin' };
    for (const [path, value] of Object.entries(expected)) {
      for (const full of [path, `/schema${path}`]) {
        expect({ full, vary: await vary(routes.get![full]!, full) }).toEqual({ full, vary: value });
        expect({ full, vary: await vary(getAny()!, full) }).toEqual({ full, vary: value });
      }
    }
    await srv.stop(true);
  });
});

describe('Structured JSON useLog()', () => {
  it('emits structured JSON log entries via custom onLog sink with level, status, path, and durationMs', async () => {
    const entries: any[] = [];
    const app = new BareJS().useLog({ format: 'json', onLog: (e) => entries.push(e) });
    app.get('/ok', () => 'ok');
    app.get('/fail', (ctx) => ctx.status(400).json({ err: true }));

    const r1 = await app.fetch(new Request('http://localhost/ok'), '10.0.0.1');
    expect(r1.status).toBe(200);
    const r2 = await app.fetch(new Request('http://localhost/fail'), '10.0.0.2');
    expect(r2.status).toBe(400);

    expect(entries.length).toBe(2);
    expect(entries[0]).toMatchObject({ level: 'info', method: 'GET', path: '/ok', status: 200, ip: '10.0.0.1' });
    expect(typeof entries[0].durationMs).toBe('number');
    expect(entries[1]).toMatchObject({ level: 'warn', method: 'GET', path: '/fail', status: 400, ip: '10.0.0.2' });
  });
});

describe('Lifecycle hooks (onRequest / onResponse) & Static SPA fallback', () => {
  it('runs onRequest short-circuit and onResponse timing hook', async () => {
    const app = new BareJS();
    let seenDuration = -1;
    app.onRequest((req) => {
      if (new URL(req.url).pathname === '/blocked') {
        return new Response('blocked', { status: 403 });
      }
    });
    app.onResponse((_req, res, durationMs) => {
      seenDuration = durationMs;
      const headers = new Headers(res.headers);
      headers.set('x-hooked', '1');
      return new Response(res.body, { status: res.status, headers });
    });
    app.get('/hello', () => 'world');

    const r1 = await app.fetch(new Request('http://localhost/blocked'));
    expect(r1.status).toBe(403);
    expect(await r1.text()).toBe('blocked');

    const r2 = await app.fetch(new Request('http://localhost/hello'));
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-hooked')).toBe('1');
    expect(await r2.text()).toBe('world');
    expect(seenDuration).toBeGreaterThanOrEqual(0);
  });

  it('serves index.html for unmatched GET routes when staticFile({ spa: true }) is enabled while preserving API routes', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { staticFile } = await import('../src/utils/static');

    const dir = mkdtempSync(join(tmpdir(), 'bare-spa-'));
    try {
      writeFileSync(join(dir, 'index.html'), '<html>SPA</html>');
      writeFileSync(join(dir, 'app.js'), 'console.log(1)');

      const app = new BareJS();
      app.use(staticFile(dir, { spa: true }));
      app.get('/api/ping', () => ({ ok: true }));

      const rAsset = await app.fetch(new Request('http://localhost/app.js'));
      expect(rAsset.status).toBe(200);
      expect(await rAsset.text()).toBe('console.log(1)');

      const rApi = await app.fetch(new Request('http://localhost/api/ping'));
      expect(rApi.status).toBe(200);
      expect(await rApi.json()).toEqual({ ok: true });

      const rSpa = await app.fetch(new Request('http://localhost/dashboard/settings'));
      expect(rSpa.status).toBe(200);
      expect(await rSpa.text()).toBe('<html>SPA</html>');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Security, OpenAPI & Startup DX enhancements', () => {
  it('trustProxy CIDR/IP allowlist trusts x-forwarded-for only from matching proxy peers', async () => {
    const app = new BareJS().trustProxy(['10.0.0.0/8', '127.0.0.1']);
    app.get('/ip', (ctx) => ctx.text(ctx.ip));

    const rTrusted = await app.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '198.51.100.7' } }),
      '10.20.30.40'
    );
    expect(await rTrusted.text()).toBe('198.51.100.7');

    const rMapped = await app.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '198.51.100.8' } }),
      '::ffff:127.0.0.1'
    );
    expect(await rMapped.text()).toBe('198.51.100.8');

    const rUntrusted = await app.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '198.51.100.9' } }),
      '203.0.113.5'
    );
    expect(await rUntrusted.text()).toBe('203.0.113.5');
  });

  it('auto-detects bareAuth and basicAuth in OpenAPI 3.1 securitySchemes', async () => {
    const { bareAuth, basicAuth } = await import('../src/security/auth');
    const app = new BareJS();
    app.get('/me', bareAuth('secret'), () => ({ ok: true }));
    app.get('/admin', basicAuth({ user: 'a', pass: 'b' }), () => ({ ok: true }));
    app.docs({ title: 'Secured API', version: '0.2.2' });

    const res = await app.fetch(new Request('http://localhost/docs/json'));
    const spec: any = await res.json();
    expect(spec.components.securitySchemes.bearerAuth).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT'
    });
    expect(spec.components.securitySchemes.basicAuth).toEqual({
      type: 'http',
      scheme: 'basic'
    });
    expect(spec.paths['/me'].get.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.paths['/admin'].get.security).toEqual([{ basicAuth: [] }]);
  });

  it('throws a friendly EADDRINUSE error when port is already in use', async () => {
    const app1 = new BareJS();
    app1.get('/', () => '1');
    const s1: any = app1.listen(0, '127.0.0.1', false, { engine: 'http' });
    await s1.ready;

    const app2 = new BareJS();
    app2.get('/', () => '2');
    let caught: Error | null = null;
    try {
      const s2: any = app2.listen(s1.port, '127.0.0.1', false, { engine: 'http' });
      await s2.ready;
    } catch (e: any) {
      caught = e;
    } finally {
      await s1.stop(true);
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain('already in use');
  });
});

/** The setup file puts a stand-in for `Bun` here, and with it BareJS does not load uWebSockets.js. */
const ON_NODE = !(globalThis as any).process?.versions?.bun;
const asNode = <T>(run: () => T): T => {
  const bun = (globalThis as any).Bun;
  if (ON_NODE) delete (globalThis as any).Bun;
  try {
    return run();
  } finally {
    if (ON_NODE && bun) (globalThis as any).Bun = bun;
  }
};
const hasUws = ON_NODE && asNode(tryLoadUws) !== null;

describe('a request with Content-Length: 0', () => {
  it('is answered without onData(), which uWebSockets.js does not always call', async () => {
    const { mockModule, routes, getAny, makeRes, makeReq } = createMockUws();
    let runs = 0;
    serveUws({
      port: 0,
      hostname: '127.0.0.1',
      reusePort: false,
      uwsRoutes: [{ method: 'POST', path: '/fast', paramNames: [], rawHandler: () => { runs++; return { ok: true }; }, isPureStaticString: false, isTrulyZeroArg: false }],
      fetch: async (req: Request) => { runs++; return new Response(`[${await req.text()}]`); }
    } as any, mockModule);
    const send = async (handler: Function, path: string, headers: Record<string, string>) => {
      const res = makeRes();
      handler(res, makeReq('POST', path, '', { host: 'x', ...headers }));
      await new Promise((r) => setTimeout(r, 5));
      return res;
    };
    for (const [handler, path, body] of [[routes.post!['/fast']!, '/fast', '{"ok":true}'], [getAny()!, '/slow', '[]']] as const) {
      runs = 0;
      const res = await send(handler, path, { 'content-length': '0' });
      expect(res._result().body).toBe(body);
      res._pushData(Buffer.alloc(0), true);
      await new Promise((r) => setTimeout(r, 5));
      expect(runs).toBe(1);
      expect(res._result().body).toBe(body);
      // A body that is still to come is waited for
      for (const headers of [{ 'content-length': '2' }, { 'content-length': '0'.repeat(19) }, { 'transfer-encoding': 'chunked' }, { 'content-length': '0', 'transfer-encoding': 'chunked' }] as Array<Record<string, string>>) {
        expect((await send(handler, path, headers))._result().ended).toBe(false);
      }
    }
  });

  for (const engine of ['http', 'uws'] as const) {
    it.skipIf(!ON_NODE || (engine === 'uws' && !hasUws))(`is answered when its headers come in two packets: ${engine}`, async () => {
      const app = new BareJS();
      app.post('/fast', () => 'fast');
      app.post('/slow', (_ctx: any, next: any) => next(), async (ctx: any) => `[${await ctx.rawText()}]`);
      const server: any = await asNode(() => app.listen(0, '127.0.0.1', false, { engine }));
      try {
        for (const [path, body] of [['/fast', 'fast'], ['/slow', '[]']]) {
          const reply = await new Promise<string>((resolve, reject) => {
            const socket = net.connect(server.port, '127.0.0.1');
            socket.setNoDelay(true);
            const timer = setTimeout(() => { socket.destroy(); reject(new Error(`no answer from ${path}`)); }, 2000);
            socket.on('error', reject);
            socket.on('data', (data) => {
              if (!String(data).includes('\r\n\r\n')) return;
              clearTimeout(timer);
              socket.destroy();
              resolve(String(data));
            });
            socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nX-Long: aa`);
            setTimeout(() => socket.write('aa\r\nContent-Length: 0\r\n\r\n'), 30);
          });
          expect(reply).toContain('200 OK');
          expect(reply).toContain(body);
        }
      } finally {
        await app.stop();
      }
    });
  }

  it.skipIf(!hasUws)('does not run the handler of a request that uWebSockets.js refuses', async () => {
    const app = new BareJS();
    let runs = 0;
    app.post('/fast', () => { runs++; return 'fast'; });
    app.post('/slow', (_ctx: any, next: any) => next(), () => { runs++; return 'slow'; });
    const server: any = await asNode(() => app.listen(0, '127.0.0.1', false, { engine: 'uws' }));
    try {
      for (const path of ['/fast', '/slow']) {
        for (const lengths of [['0', ''], ['', '0'], ['0', '5'], ['5', '0'], ['0'.repeat(19)], ['0'.repeat(25)]]) {
          const reply = await new Promise<string>((resolve) => {
            const socket = net.connect(server.port, '127.0.0.1');
            let out = '';
            socket.on('error', () => {});
            socket.on('data', (data) => { out += data; });
            socket.on('close', () => resolve(out));
            socket.setTimeout(2000, () => socket.destroy());
            socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\n${lengths.map((v) => `Content-Length: ${v}\r\n`).join('')}\r\n`);
          });
          expect(reply).toContain('400 Bad Request');
        }
      }
      expect(runs).toBe(0);
    } finally {
      await app.stop();
    }
  });
});

it('refuses a host that makes no valid url on every path of uWebSockets.js', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const { mockModule, routes, getAny, makeRes, makeReq } = createMockUws();
  let runs = 0;
  (globalThis as any).__hostRuns = () => { runs++; };
  const app = new BareJS();
  app.get('/static', () => 'static');
  app.get('/zero', () => { (globalThis as any).__hostRuns(); return 1; });
  app.get('/ctx', (ctx: any) => { (globalThis as any).__hostRuns(); return ctx.json(1); });
  app.post('/post', (ctx: any) => { (globalThis as any).__hostRuns(); return ctx.json(1); });
  app.compile();
  const uwsRoutes = (app as any).buildUwsRoutes();
  expect(uwsRoutes).toHaveLength(4);
  const fetch = (req: Request, ip: any) => app.fetch(req, ip);
  // Node.js 22 finds this invalid and Node.js 24 does not
  const punycode = URL.canParse('http://xn--a/') ? '200' : '400';
  try {
    // The real module tells itself apart by these constants, and its hosts are read in another way
    for (const constants of [{}, { DISABLED: 0 }]) {
      const srv: any = serveUws({ port: 0, hostname: '127.0.0.1', reusePort: false, uwsRoutes, fetch } as any, { ...mockModule, ...constants });
      for (const { method, path } of uwsRoutes) {
        // `Request` of Bun takes such a host, and uWebSockets.js does not run on Bun
        for (const handler of [routes[method.toLowerCase()]![path]!, ...(ONLY_NODE ? [getAny()!] : [])]) {
          for (const [host, status] of [['1.2.3.999', '400'], ['a.b:80', '200'], ['0x100000000', '400'], ['xn--a', punycode], ['1.2.3', '200'], ['[::1]:3000', '200'], ['a/b', '400']] as const) {
            const res = makeRes();
            runs = 0;
            handler(res, makeReq(method, path, '', { host }));
            if (method === 'POST') res._pushData(Buffer.from('x'), true);
            for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 1));
            expect([path, host, res._result().status.slice(0, 3)]).toEqual([path, host, status]);
            if (status === '400') expect(runs).toBe(0);
          }
        }
      }
      await srv.stop(true);
    }
  } finally {
    delete (globalThis as any).__hostRuns;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

describe('handlers that hand ctx on', () => {
  const helper = (c: any): any => { c.setCookie?.('a', 'b'); return c.send('from helper'); };
  const db = new Map([['1', { id: 1 }]]);
  // As source, so that no compiler changes the line breaks and comments
  const make = (src: string): any => new Function('helper', 'db', `return (${src})`)(helper, db);
  const fast: Record<string, string> = {
    'a Map': `(ctx) => ctx.json(db.get('1'))`,
    'names of other members': `(ctx) => { const user = { store: 1, signal: 2 }; /* send */ return ctx.json({ user }); }`,
    'headers of the request': `(ctx) => ctx.json(ctx.req.headers.get('x-a'))`,
    'a status first': `(ctx) => { ctx.status(201); return ctx.json(1); }`,
    'a chain': `(ctx) => ctx.status(201).setHeader('x-a', \`\${[1, 2].map((n) => (n + ')'))}\`).json(1)`,
    'no semicolons': `(ctx) => {\n  // created\n  ctx.status(201)\n  // now\n  ctx.setHeader('x-a', ')')\n  return ctx.json(1)\n}`,
    'if and else': `(ctx) => { if (db.size) ctx.status(201); else ctx.status(404); return ctx.json(1); }`,
    'minified': `a=>(a.status(201),a.setHeader("x-b","1"),a.json(1))`,
    'minified return': `a=>{return a.setHeader("x-b","1"),a.status(201),a.json(1)}`,
    'an escape in a string': `(ctx) => { ctx.setHeader('x-a', '\\u00e9'); return ctx.json(1); }`
  };
  const slow: Record<string, string> = {
    'a chain': `(ctx) => ctx.status(201).send('ok')`,
    'a longer chain': `(ctx) => ctx.status(201).setHeader('x-a', '1')\n  .send('ok')`,
    'a chain after a comment': `(ctx) => ctx.status(201) // created\n  .send('ok')`,
    'a chain after a line with a comment': `(ctx) => { return ctx.status(201)\n  // created\n  .send('ok') }`,
    'an argument': `(ctx) => helper(ctx.status(201))`,
    'one of two arguments': `(ctx) => helper(ctx.status(201), 1)`,
    'a variable': `(ctx) => { const c = ctx.status(201); return helper(c); }`,
    'a variable on the next line': `(ctx) => { const c =\n ctx.status(201)\n return helper(c) }`,
    'a variable after a comment': `(ctx) => { const c = // text;\n ctx.status(201)\n return helper(c) }`,
    'a variable after a line with a comment': `(ctx) => { const c =\n // text;\n ctx.status(201)\n return helper(c) }`,
    'an arrow function': `(ctx) => { const f = () => ctx.status(201); return helper(f()); }`,
    'a sequence': `(ctx) => { const c = (1, ctx.status(201)); return helper(c); }`,
    'a condition': `(ctx) => helper(db.size ? ctx.status(201) : ctx.status(400))`,
    'an element': `(ctx) => { const [c] = [ctx.status(201)]; return helper(c); }`,
    'brackets': `(ctx) => { return ctx.status(201)['send']('ok'); }`,
    'an escaped name': `(ctx) => { return ct\\u0078.send('ok'); }`,
    'the method itself': `(ctx) => { const { status } = { status: ctx.status }; return helper(status.call(ctx, 201)); }`,
    'the signal of the request': `(ctx) => ctx.json(ctx.req.signal.aborted)`,
    'the request': `(ctx) => { const r = ctx.req; return ctx.json(r.signal.aborted); }`
  };
  const routesOf = (handler: any): any[] | undefined => {
    const app = new BareJS();
    app.get('/x', handler);
    return (app as any).buildUwsRoutes();
  };

  it('stay on the slow path when the fast one could lack what they use', () => {
    for (const [name, src] of Object.entries(slow)) expect([name, routesOf(make(src))]).toEqual([name, undefined]);
    for (const [name, src] of Object.entries(fast)) expect([name, routesOf(make(src))?.length]).toEqual([name, 1]);
  });

  it('get the same reply on both paths', async () => {
    const { mockModule, routes, getAny, makeRes, makeReq } = createMockUws();
    const app = new BareJS();
    const all = [...Object.values(fast), ...Object.values(slow)];
    all.forEach((src, i) => app.get(`/h${i}`, make(src)));
    app.compile();
    const srv: any = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, uwsRoutes: (app as any).buildUwsRoutes(), fetch: (req: Request, ip: any) => app.fetch(req, ip)
    } as any, mockModule);
    const send = async (handler: Function, path: string) => {
      const res = makeRes();
      handler(res, makeReq('GET', path, '', { host: 'localhost', 'x-a': 'v' }));
      for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
      const { status, body } = res._result();
      return { path, status, body };
    };
    for (let i = 0; i < all.length; i++) {
      const path = `/h${i}`;
      const reply = await send(routes.get![path] ?? getAny()!, path);
      expect(reply).toEqual(await send(getAny()!, path));
      expect([all[i], reply.status.slice(0, 1)]).toEqual([all[i], '2']);
    }
    await srv.stop(true);
  });
});

describe.skipIf(!ONLY_NODE)('the slow path of uWebSockets.js without a web Request', () => {
  const serve = (app: BareJS, isLight: boolean) => {
    const mock = createMockUws();
    app.compile();
    const srv: any = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 200,
      lazyFetch: () => (isLight ? (app as any).lazyFetch : null),
      fetch: (req: Request, ip: any) => app.fetch(req, ip)
    } as any, mock.mockModule);
    const start = (method: string, path: string, query: string, headers: Record<string, string>) => {
      const res = mock.makeRes();
      mock.getAny()!(res, mock.makeReq(method, path, query, headers));
      return res;
    };
    return { srv, start };
  };
  const settle = async (res: any) => {
    // Not only a timer: on Windows, one takes about 16 ms, and there are 2,800 requests
    for (let i = 0; i < 100 && !res._result().ended; i++) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 200 && !res._result().ended; i++) await new Promise((r) => setTimeout(r, 2));
    return res._result();
  };

  it('gives the same replies', async () => {
    const app = new BareJS();
    app.use(cors({ origin: 'https://e.com', credentials: true }));
    app.use(async (ctx: any, next: any) => { ctx.setHeader('x-mw', '1'); return next(); });
    app.onError((err: any, ctx: any) => ctx.status(err.status ?? 500).json({ failed: err.status ?? 500 }));
    const twice = (read: (ctx: any) => any, again: (ctx: any) => any) => async (ctx: any) => {
      const tried = async (f: (ctx: any) => any) => { try { return await f(ctx); } catch { return 'failed'; } };
      return ctx.json([await tried(read), ctx.req.bodyUsed, await tried(again)]);
    };
    const reads: Record<string, (ctx: any) => any> = {
      json: (ctx) => ctx.jsonBody(), text: (ctx) => ctx.rawText(), bytes: async (ctx) => [...await ctx.rawBytes()],
      reqText: (ctx) => ctx.req.text(), clone: (ctx) => ctx.req.clone().text(), small: (ctx) => ctx.jsonBody(5),
      form: async (ctx) => [...(await ctx.req.formData()).keys()]
    };
    for (const a in reads) for (const b in reads) app.post(`/${a}/${b}`, twice(reads[a]!, reads[b]!));
    app.post('/strict', (ctx: any) => ctx.jsonBody(100, true));
    app.get('/all/:id', (ctx: any) => ctx.json([ctx.params, ctx.query, ctx.ip, ctx.cookies, ctx.requestId, ctx.getHeader('x-a'), ctx.req.url, [...ctx.req.headers]]));
    app.get('/text', (ctx: any) => ctx.text('t\ud800'));
    app.get('/data', (ctx: any) => ctx.bytes(Buffer.from('data'), 'image/png', 201));
    app.get('/large', (ctx: any) => ctx.bytes(new Uint8Array(300_000).fill(65)));
    app.get('/problem', (ctx: any) => ctx.problem(404, 'none'));
    app.get('/cookie', (ctx: any) => ctx.setCookie('a', 'b').send('ok'));
    app.get('/empty', (ctx: any) => ctx.status(204).json({}));
    app.get('/stream', () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(3)); c.close(); } })));
    app.get('/throw', () => { throw Object.assign(new Error('busy'), { status: 429 }); });
    app.get('/return', () => ({ a: 1 }));
    const [light, full] = [serve(app, true), serve(app, false)];
    const host = { host: 'localhost:3000', 'x-request-id': 'r1' };
    const gets: Array<[string, string, Record<string, string>]> = [
      ['/data', '', host], ['/large', '', host],
      ['/all/7', 'a=1&a=2&b=%20+', { ...host, cookie: 'a=1\nb=2', 'x-a': ' 1 \n2', origin: 'https://e.com' }],
      ['/all/%zz', '', host], ['/all/a:b', '%', host], ['/all/../text', '', host], ['//text', '', host], ['/text/', '', host],
      ['/text', '', { host: 'a\nb' }], ['/text', '', {}], ['/text', '', { host: '1.2.3.999' }], ['/text', '', { host: 'a/b' }],
      ['/text', '', { host: 'a:443' }], ['/text', '', { ...host, 'x-a': '\u0100' }], ['/text', '', { ...host, 'x-a': 'é' }],
      ['/text', '', { ...host, 'x(a': '1' }], ['/all/1', '', { ...host, 'x-a': '' }],
      ...['/text', '/problem', '/cookie', '/empty', '/stream', '/throw', '/return', '/none'].map((p): any => [p, '', { ...host, origin: 'https://e.com' }])
    ];
    for (const [path, query, headers] of gets) {
      const [a, b] = [await settle(light.start('GET', path, query, headers)), await settle(full.start('GET', path, query, headers))];
      expect({ path, headers, a }).toEqual({ path, headers, a: b });
    }
    const types = ['application/json', 'application/problem+json; charset=utf-8', 'application/x-www-form-urlencoded', ''];
    const bodies = ['{"a":1}', '{"a":', '', '\ufeff{"a":2}', '{"__proto__":{"x":1},"a":3}', 'a=1&b', 'x'.repeat(201)];
    const paths = Object.keys(reads).flatMap((a) => Object.keys(reads).map((b) => `/${a}/${b}`));
    for (const path of ['/strict', ...paths]) for (const type of types) for (const text of bodies) {
      const post = (to: typeof light) => {
        const body = Buffer.from(text);
        const res = to.start('POST', path, '', { ...host, 'content-length': String(body.length), ...(type ? { 'content-type': type } : {}) });
        if (body.length > 0) { res._pushData(body.subarray(0, 3), false); res._pushData(body.subarray(3), true); }
        return settle(res);
      };
      const [a, b] = [await post(light), await post(full)];
      expect({ path, type, text, a }).toEqual({ path, type, text, a: b });
    }
    await light.srv.stop(true);
    await full.srv.stop(true);
  });

  it('makes a Request only for code that looks at ctx.req', async () => {
    const app = new BareJS();
    app.use(cors());
    app.onError((_e: any, ctx: any) => ctx.status(500).json({}));
    app.post('/light', async (ctx: any) => ctx.json({ got: await ctx.jsonBody(), id: ctx.getHeader('x-a'), q: ctx.query.q }));
    app.post('/real', async (ctx: any) => ctx.json(await ctx.req.json()));
    const { srv, start } = serve(app, true);
    let made = 0;
    const { Headers: RealHeaders } = globalThis;
    globalThis.Headers = class extends RealHeaders { constructor(...args: any[]) { super(...args); made++; } } as any;
    try {
      const post = async (path: string) => {
        const res = start('POST', path, 'q=1', { host: 'localhost', 'x-a': 'v', 'content-type': 'application/json', 'content-length': '7' });
        res._pushData(Buffer.from('{"a":1}'), true);
        return settle(res);
      };
      expect(JSON.parse((await post('/light')).body)).toEqual({ got: { a: 1 }, id: 'v', q: '1' });
      expect(made).toBe(0);
      expect(JSON.parse((await post('/real')).body)).toEqual({ a: 1 });
      expect(made).toBe(1);
    } finally {
      globalThis.Headers = RealHeaders;
      await srv.stop(true);
    }
  });

  it('tells the handler that the client has left, and writes nothing then', async () => {
    const app = new BareJS();
    const seen: string[] = [];
    const wait = (name: string, signalOf: (ctx: any) => AbortSignal) => app.get(`/${name}`, (ctx: any) => new Promise((resolve) => {
      signalOf(ctx).addEventListener('abort', () => { seen.push(name); resolve(ctx.json(1)); });
    }));
    wait('ctx', (ctx) => ctx.signal);
    wait('req', (ctx) => ctx.req.signal);
    const { srv, start } = serve(app, true);
    for (const name of ['ctx', 'req']) {
      const res = start('GET', `/${name}`, '', { host: 'localhost' });
      await new Promise((r) => setTimeout(r, 5));
      for (const write of ['cork', 'end', 'writeStatus', 'writeHeader', 'close']) res[write] = () => { throw new Error('used after the client left'); };
      res._triggerAbort();
      await new Promise((r) => setTimeout(r, 5));
      expect(res._result().ended).toBe(false);
    }
    expect(seen).toEqual(['ctx', 'req']);
    await srv.drain(1000);
  });
});
