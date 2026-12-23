import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { serveUws } from '../src/runtime/uws';

function createMockUws() {
  const routes: Record<string, Record<string, Function>> = { get: {}, head: {}, del: {}, options: {} };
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
      getHeader: (k: string) => hdrs[k.toLowerCase()] || '',
      getParameter: (i: number) => params[i] ?? '',
      forEach: (cb: (k: string, v: string) => void) => {
        for (const [k, v] of Object.entries(hdrs)) cb(k.toLowerCase(), v);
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
