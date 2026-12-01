import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveUws } from '../src/runtime/uws';
import { BareEdge, createSingleflight, cors, securityHeaders } from '../src/edge';

describe('Native TLS option in uWebSockets.js driver', () => {
  test('uses uWS.SSLApp with key_file_name & cert_file_name when opts.tls is provided', async () => {
    let sslOpts: any = null;
    let appCalled = false;
    let anyHandler: any = null;

    const mockApp = {
      get() { return mockApp; },
      head() { return mockApp; },
      del() { return mockApp; },
      options() { return mockApp; },
      any(_pattern: string, handler: any) { anyHandler = handler; return mockApp; },
      listen(_host: string, _port: number, cb: (token: any) => void) { cb({ mockToken: true }); }
    };

    const mockUws = {
      App() { appCalled = true; return mockApp; },
      SSLApp(cfg: any) { sslOpts = cfg; return mockApp; },
      us_socket_local_port() { return 8443; },
      us_listen_socket_close() {}
    };

    let receivedUrl = '';
    const handle = serveUws(
      {
        port: 8443,
        hostname: '0.0.0.0',
        reusePort: true,
        maxRequestBodySize: 1024 * 1024,
        tls: {
          keyFileName: '/certs/server.key',
          certFileName: '/certs/server.crt',
          passphrase: 'secret',
          ca: '/certs/ca.crt'
        },
        fetch(req) {
          receivedUrl = req.url;
          return new Response('secure-ok');
        }
      },
      mockUws
    );

    expect(appCalled).toBe(false);
    expect(sslOpts).toEqual({
      key_file_name: '/certs/server.key',
      cert_file_name: '/certs/server.crt',
      passphrase: 'secret',
      ca_file_name: '/certs/ca.crt'
    });
    expect(handle.port).toBe(8443);

    let bodyOut = '';
    const mockRes = {
      onAborted() {},
      getRemoteAddressAsText() { return Buffer.from('127.0.0.1'); },
      cork(fn: () => void) { fn(); },
      writeStatus() {},
      writeHeader() {},
      write(chunk: any) { bodyOut += Buffer.from(chunk).toString('utf8'); return true; },
      end(chunk?: any) { if (chunk) bodyOut += Buffer.from(chunk).toString('utf8'); }
    };
    const mockReq = {
      getMethod() { return 'get'; },
      getUrl() { return '/hello'; },
      getQuery() { return 'x=1'; },
      forEach(cb: (k: string, v: string) => void) { cb('host', 'example.com'); }
    };

    anyHandler(mockRes, mockReq);
    await new Promise((r) => setTimeout(r, 20));
    expect(receivedUrl).toBe('https://example.com/hello?x=1');
    expect(bodyOut).toBe('secure-ok');
    handle.stop();
  });

  test('supports key/cert aliases in opts.tls', () => {
    let sslOpts: any = null;
    const mockApp = {
      any() { return mockApp; },
      listen(_h: string, _p: number, cb: (t: any) => void) { cb({}); }
    };
    const mockUws = {
      App() { throw new Error('App should not be called'); },
      SSLApp(cfg: any) { sslOpts = cfg; return mockApp; },
      us_socket_local_port() { return 8443; },
      us_listen_socket_close() {}
    };

    const handle = serveUws(
      {
        port: 8443,
        hostname: '127.0.0.1',
        reusePort: true,
        maxRequestBodySize: 1024,
        tls: { key: '/tmp/k.pem', cert: '/tmp/c.pem' },
        fetch: () => new Response('ok')
      },
      mockUws
    );

    expect(sslOpts).toEqual({ key_file_name: '/tmp/k.pem', cert_file_name: '/tmp/c.pem' });
    handle.stop();
  });
});

describe('BareEdge (barejs/edge) zero-Node runtime', () => {
  test('routes static, parameterized, wildcard, query, cookies, env, and hooks', async () => {
    const events: string[] = [];
    const app = new BareEdge<{ API_KEY: string }>()
      .onRequest((ctx) => {
        events.push(`req:${ctx.req.method}`);
        ctx.set('trace', 'tr_123');
      })
      .onResponse((_ctx, res) => {
        events.push(`res:${res.status}`);
      })
      .use(securityHeaders() as any)
      .use(cors({ origin: '*' }) as any)
      .get('/ping', () => 'pong')
      .get('/users/:id', (ctx) => ({
        id: ctx.params.id,
        q: ctx.query.q,
        trace: ctx.get('trace'),
        apiKey: ctx.env.API_KEY,
        cookie: ctx.cookies.session
      }))
      .get('/files/*', (ctx) => ({ path: ctx.params['*'] }))
      .post('/echo', async (ctx) => {
        const body = await ctx.jsonBody(64);
        return ctx.status(201).setCookie('sid', 'abc').json({ body });
      })
      .get('/boom', () => {
        throw Object.assign(new Error('bad input'), { status: 400 });
      });

    const r1 = await app.request('/ping');
    expect(r1.status).toBe(200);
    expect(await r1.text()).toBe('pong');

    const r2 = await app.request(
      '/users/42?q=hello&__proto__=polluted',
      { headers: { cookie: 'session=xyz' } },
      { API_KEY: 'edge-secret' }
    );
    expect(r2.status).toBe(200);
    const j2 = await r2.json();
    expect(j2).toEqual({ id: '42', q: 'hello', trace: 'tr_123', apiKey: 'edge-secret', cookie: 'xyz' });
    expect(({} as any).polluted).toBeUndefined();

    const r3 = await app.request('/files/a/b/c.txt');
    expect(await r3.json()).toEqual({ path: 'a/b/c.txt' });

    const r4 = await app.request('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true })
    });
    expect(r4.status).toBe(201);
    expect(r4.headers.get('set-cookie')).toContain('sid=abc');
    expect(await r4.json()).toEqual({ body: { ok: true } });

    const rTooBig = await app.request('/echo', {
      method: 'POST',
      body: JSON.stringify({ data: 'x'.repeat(200) })
    });
    expect(rTooBig.status).toBe(413);

    const rBoom = await app.request('/boom');
    expect(rBoom.status).toBe(400);
    expect(await rBoom.json()).toEqual({ status: 400, message: 'bad input' });

    const r404 = await app.request('/nope');
    expect(r404.status).toBe(404);
    expect(events[0]).toBe('req:GET');
    expect(events[1]).toBe('res:200');
  });

  test('createSingleflight coalesces concurrent calls', async () => {
    const sf = createSingleflight();
    let calls = 0;
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        sf.do('k', async () => {
          calls++;
          await Bun.sleep(10);
          return 99;
        })
      )
    );
    expect(calls).toBe(1);
    expect(results.every((v) => v === 99)).toBe(true);
    expect(sf.size()).toBe(0);
  });

  test('dist/edge.js contains zero node:* and zero external zod/typebox imports', () => {
    const bundle = readFileSync(join(process.cwd(), 'dist/edge.js'), 'utf8');
    expect(bundle.includes('node:')).toBe(false);
    expect(bundle.includes('from"zod"') || bundle.includes('from "zod"')).toBe(false);
    expect(bundle.includes('@sinclair/typebox')).toBe(false);
  });
});
