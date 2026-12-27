/**
 * Attack classes from published advisories of other web frameworks, OWASP and CWE that had no test before.
 * The whole mapping is in scripts/bug-hunter/SECURITY-COVERAGE.md.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import { BareJS, csrf, idempotency, logger, securityHeaders } from '../src/index';
import { BareEdge, idempotency as edgeIdempotency } from '../src/edge';
import { jsx, renderToString } from '../src/utils/jsx';
import { serveUws } from '../src/runtime/uws';

/** Made for this test only: a self-signed certificate for localhost. */
const CERT = `-----BEGIN CERTIFICATE-----
MIIBgDCCASWgAwIBAgIUQlVHLQWl3Wugv3B7HXiEH41uLtQwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyNzAyMDExMloYDzIxMjYxMjAz
MDIwMTEyWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQMuNGDbKvWoHnY7Sg5k6xAVf7T5nuyPAR3ZqZdnkZ9ZplG8l+HFNem
lKhz/0fE0TVRTw0KSvRcOZVefDPEeZa/o1MwUTAdBgNVHQ4EFgQUnDCEMh3bIBqC
1ihmn6WpWMVEffEwHwYDVR0jBBgwFoAUnDCEMh3bIBqC1ihmn6WpWMVEffEwDwYD
VR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEAs+St9XnIw8tWIJ2mb3Ly
74093X+YDALBaxskaVXGFZECIQCvRsg1w3KQzrxOsLAweZNugmLxPLClOQ9kVCzS
oke6xQ==
-----END CERTIFICATE-----`;
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgMk6iqUjyasQhU6Xc
2y0+squMHFSXSRGKDXaoD3LdHbGhRANCAAQMuNGDbKvWoHnY7Sg5k6xAVf7T5nuy
PAR3ZqZdnkZ9ZplG8l+HFNemlKhz/0fE0TVRTw0KSvRcOZVefDPEeZa/
-----END PRIVATE KEY-----`;

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A request with header bytes that `Headers` accepts, such as a no-break space. */
const get = (app: any, headers: Record<string, string> = {}, path = '/'): Promise<Response> =>
  Promise.resolve(app.fetch(new Request(`http://app.test${path}`, { headers }), '10.0.0.1'));

/** What `console.log` got while `run` ran. */
const logged = async (run: () => Promise<unknown>): Promise<string> => {
  const lines: string[] = [];
  const before = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { await run(); } finally { console.log = before; }
  return lines.join('\n');
};

for (const [name, make, idem] of [['BareJS', () => new BareJS(), idempotency], ['BareEdge', () => new BareEdge(), edgeIdempotency]] as Array<[string, () => any, any]>) {
  describe(`${name}: cookies (CWE-20, CWE-113, CWE-436)`, () => {
    it('keeps a no-break space as part of a cookie name, as browsers do', async () => {
      const app = make().get('/', (ctx: any) => ctx.json({ ...ctx.cookies }));
      const read = async (cookie: string) => (await get(app, { cookie })).json();
      expect(await read('sid=good; \u00a0sid=evil')).toEqual({ sid: 'good', '\u00a0sid': 'evil' });
      expect((await read('\u00a0__Host-sid=evil'))['__Host-sid']).toBeUndefined();
      expect(await read('a=\u00a01\u00a0; \t b \t=\t2 ')).toEqual({ a: '\u00a01\u00a0', b: '2' });
    });

    it('refuses a name, path or domain that a browser or proxy would read as something else', async () => {
      const set = async (...args: any[]) => {
        let failed = '';
        const app = make().get('/', (ctx: any) => {
          try { ctx.setCookie(...args); } catch (err: any) { failed = err.message; }
          return ctx.text('ok');
        });
        const res = await get(app);
        expect(res.status).toBe(200);
        return failed || res.headers.get('set-cookie');
      };
      for (const bad of ['', 'a b', 'a\tb', 'a;b', 'a=b', 'a\r\nb', 'a\x00', 'a\x7f', '\u00a0__Host-sid', 'ຊື່']) {
        expect([bad, await set(bad, '1')]).toEqual([bad, 'Invalid cookie name']);
      }
      for (const path of ['/;x', '/\r\n', '/\x00', '/\x7f', '/ລາວ']) expect([path, await set('a', '1', { path })]).toEqual([path, 'Invalid cookie path']);
      for (const domain of ['a.test;x', 'a.test, b=2', 'a test', 'a\x00', 'ລາວ.test']) {
        expect([domain, await set('a', '1', { domain })]).toEqual([domain, 'Invalid cookie domain']);
      }
      expect(await set('__Host-a!#$', '1', { path: '/a b=c' })).toContain('__Host-a!#$=1; Path=/a b=c');
      expect(await set('a', '1', { domain: '.app.test' })).toContain('Domain=.app.test');
    });

    it('scopes an idempotency key by the cookie that the handler reads', async () => {
      const guard = idem({ scopeCookies: ['session'] });
      const app = make();
      const pay = (ctx: any) => ctx.json({ user: ctx.cookies.session });
      if (name === 'BareEdge') app.post('/pay', (ctx: any) => guard(ctx, () => pay(ctx)));
      else app.post('/pay', guard, pay);
      // `session=shared` was set for both users by another subdomain, with a longer path, so the browser sends it first
      const send = async (session: string) => (await app.fetch(new Request('http://app.test/pay', {
        method: 'POST', body: '{}',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'k', cookie: `session=shared; session=${session}` }
      }))).json();
      expect(await send('alice')).toEqual({ user: 'alice' });
      expect(await send('bob')).toEqual({ user: 'bob' });
    });

    it('takes only printable ASCII from X-Request-Id', async () => {
      const app = make().get('/', (ctx: any) => ctx.json({ id: ctx.requestId }));
      expect(await (await get(app, { 'x-request-id': 'a\u009b2J\u0085b' })).json()).toEqual({ id: 'a2Jb' });
    });
  });
}

describe('JSX style (CWE-74, CWE-116)', () => {
  const style = async (value: Record<string, any>) => /style="([^"]*)"/.exec(await renderToString(jsx('p', { style: value })))?.[1] ?? '';

  it('drops a value or name that would add another declaration', async () => {
    for (const bad of [
      'red;position:fixed', 'red; background: url(//evil.test)', 'red}', 'red{', '"a', "'a", 'url(x', 'a)', 'a]', '/*', 'red\\',
      'url(x"y);color:red;")', 'u\\72l(x"y);color:red;")', 'url((x);color:red;)', '"a\n;color:red;"', 'f(/*);color:red;*/)', '(/*)'
    ]) expect([bad, await style({ color: bad, top: 0 })]).toEqual([bad, 'top:0;']);
    for (const bad of ['color:red;top', 'a b', 'a;b', 'a/**/', '--a:1;b', '']) expect([bad, await style({ [bad]: '1' })]).toEqual([bad, '']);
  });

  it('keeps every normal value', async () => {
    for (const good of [
      'red', '1px solid rgb(0 0 0 / 50%)', 'calc((1px + 2px) * 3)', 'url(/a/b.png?x=1&y=2)', 'url(data:image/png;base64,AA==)', 'var(--a, #fff)', '[full-start] 1fr [full-end]', '1 / 3'
    ]) expect(await style({ background: good })).toBe(`background:${good.replaceAll('&', '&amp;')};`);
    expect(await style({ content: '"a;b"' })).toBe('content:&quot;a;b&quot;;');
    expect(await style({ '--main-color': 'red', backgroundColor: 'blue', WebkitMask: 'none' })).toBe('--main-color:red;background-color:blue;-webkit-mask:none;');
  });
});

describe('Logs (CWE-117, CWE-532)', () => {
  it('useLog() leaves the query out in both formats', async () => {
    for (const options of [true, { format: 'json' }] as any[]) {
      const app: any = new BareJS().useLog(options).get('/ws', () => 'x');
      const out = await logged(() => get(app, {}, '/ws?token=S3CRET'));
      expect(out).toContain('/ws');
      expect(out).not.toContain('S3CRET');
      expect(out).not.toContain('?');
    }
  });

  it('a JSON line has no control characters, also none above 0x7f', async () => {
    const ip = '1.1.1.1\u009b2J\u0085fake';
    const mw: any = new BareJS().trustProxy(true).use(logger({ format: 'json' })).get('/', () => 'x');
    const own: any = new BareJS().trustProxy(true).useLog({ format: 'json' }).get('/', (ctx: any) => ctx.ip);
    for (const app of [mw, own]) {
      const out = await logged(() => get(app, { 'x-forwarded-for': ip, 'x-request-id': '\u009b31mred' })).then((text) => text.split('\n').findLast((line) => line.startsWith('{')) ?? '');
      expect(out).not.toMatch(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/);
      expect(JSON.parse(out).path).toBe('/');
    }
  });
});

describe('Errors and security headers (CWE-209, CWE-755)', () => {
  it('uWebSockets.js answers an error whose status is a text as the other servers do', async () => {
    const app = new BareJS().get('/x', () => { throw Object.assign(new Error('gone'), { status: '404' }); });
    let handler: any;
    const uws: any = {
      any(_path: string, fn: any) { handler ??= fn; },
      listen: (_host: string, _port: number, cb: any) => cb({})
    };
    serveUws({ port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1000, fetch: () => { throw Object.assign(new Error('gone'), { status: '404' }); } } as any,
      { App: () => uws, us_socket_local_port: () => 1, us_listen_socket_close() {} } as any);
    const status = await new Promise<string>((resolve) => {
      const res: any = {
        cork: (fn: () => void) => fn(), writeStatus: (s: any) => { resolve(String(s)); return res; }, writeHeader: () => res, onAborted: () => res,
        end: () => res, onData() {}, getRemoteAddressAsText: () => Buffer.from('192.0.2.1')
      };
      handler(res, { getMethod: () => 'get', getUrl: () => '/x', getQuery: () => '', getHeader: () => '', getParameter: () => '', forEach: (cb: any) => cb('host', 'a.test') });
    });
    expect(status.slice(0, 3)).toBe('404');
    expect((await get(app, {}, '/x')).status).toBe(404);
  });

  it('a 5xx in production says nothing about the error, and errors have the security headers', async () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const app: any = new BareJS().use(securityHeaders());
      app.get('/throw', () => { throw new Error('SELECT secret'); });
      app.get('/text', () => { throw 'SELECT secret'; });
      app.get('/503', () => { throw Object.assign(new Error('SELECT secret'), { status: 503 }); });
      app.get('/cause', () => { throw new Error('x', { cause: new Error('SELECT secret') }); });
      for (const path of ['/throw', '/text', '/503', '/cause', '/missing']) {
        const res = await get(app, {}, path);
        const body = await res.text();
        expect(res.status).toBeGreaterThanOrEqual(404);
        expect(body).not.toMatch(/SELECT|\.ts|node_modules|at /);
        expect([path, res.headers.get('x-content-type-options')]).toEqual([path, 'nosniff']);
      }
    } finally {
      if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
    }
  });
});

describe('Request checks (CWE-20, CWE-352)', () => {
  it('a body with fields named as in a validation result stays the body', async () => {
    const schema: any = { '~standard': { version: 1, vendor: 'test', validate: async (v: any) => (typeof v?.a === 'string' ? { value: v } : { issues: [{ message: 'a is missing' }] }) } };
    const app: any = new BareJS().post('/', { body: schema }, (ctx: any) => ctx.body);
    const send = async (body: unknown) => {
      const res = await app.fetch(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      return [res.status, await res.json()];
    };
    expect(await send({ a: 'x', value: { a: 'other' }, issues: null })).toEqual([200, { a: 'x', value: { a: 'other' }, issues: null }]);
    expect((await send({ value: { a: 'x' } }))[0]).toBe(400);
  });

  it('csrf() refuses a request without a known origin, whatever its content type', async () => {
    const app: any = new BareJS().post('/', csrf(), () => 'done');
    for (const type of ['text/ping', 'text/plain', 'application/json', '']) {
      for (const origin of [{}, { origin: 'null' }, { origin: 'http://evil.test' }]) {
        const res = await app.fetch(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': type, ...origin } as any, body: 'x' }));
        expect([type, res.status]).toEqual([type, 403]);
      }
    }
  });
});

describe('TLS and HTTP/2 (CWE-326, CWE-327, CWE-444)', () => {
  const start = async (extra: any = {}) => {
    const app: any = new BareJS();
    app.use((ctx: any, next: any) => (new URL(ctx.req.url).pathname.startsWith('/admin') ? new Response('no', { status: 401 }) : next()));
    app.get('/admin/x', () => 'SECRET').get('/i', (ctx: any) => ctx.json({ url: ctx.req.url, cookies: { ...ctx.cookies } }));
    app.post('/size', async (ctx: any) => ctx.json({ size: (await ctx.req.arrayBuffer()).byteLength })).post('/csrf', csrf(), () => 'done');
        const server: any = await app.listen(0, '127.0.0.1', false, { engine: 'http', maxRequestBodySize: 1000, tls: { key: KEY, cert: CERT }, ...extra });
    cleanups.push(() => server.stop(true));
    return server.port as number;
  };
  const connect = (port: number, options: tls.ConnectionOptions) => new Promise<string>((resolve) => {
    let socket: tls.TLSSocket;
    try {
      socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false, ...options }, () => { resolve(socket.getProtocol() ?? ''); socket.destroy(); });
      socket.on('error', () => resolve('refused'));
    } catch { resolve('refused'); }
  });

  it('refuses old TLS versions and plain HTTP on the TLS port', async () => {
    const port = await start();
    expect(await connect(port, {})).toBe('TLSv1.3');
    for (const version of ['TLSv1', 'TLSv1.1'] as const) {
      expect([version, await connect(port, { minVersion: version, maxVersion: version })]).toEqual([version, 'refused']);
    }
    const plain = await new Promise<string>((resolve) => {
      let got = '';
      const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /i HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n\r\n'));
      socket.on('data', (d) => { got += d.toString('latin1'); }).on('error', () => {}).on('close', () => resolve(got));
      setTimeout(() => socket.destroy(), 1000).unref?.();
    });
    expect(plain).not.toContain('cookies');
  });

  // `http2` is an option of Bun 1.5 and later
  it.skipIf(!(parseFloat(process.versions.bun ?? '0') >= 1.5))('HTTP/2 keeps the rules of HTTP/1.1', async () => {
    const port = await start({ http2: true });
    const client = http2.connect(`https://localhost:${port}`, { ca: CERT, lookup: (_h: any, o: any, cb: any) => (o?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) } as any);
    client.on('error', () => {});
    cleanups.push(() => client.destroy());
    const send = (headers: Record<string, any>, body?: string) => new Promise<{ status: number; body: string }>((resolve) => {
      let status = 0;
      let text = '';
      const stream = client.request(headers, { endStream: body === undefined });
      stream.on('response', (h) => { status = Number(h[':status']); });
      stream.on('data', (d) => { text += d; });
      stream.on('error', () => {});
      stream.on('close', () => resolve({ status, body: text }));
      if (body !== undefined) stream.end(body);
    });
    expect(JSON.parse((await send({ ':path': '/i', cookie: ['a=1', 'b=2; c=3'] })).body).cookies).toEqual({ a: '1', b: '2', c: '3' });
    for (const path of ['/admin/x', '/x/../admin/x', '/admin\\x', '//admin/x', '/%61dmin/x', 'admin/x', 'http://evil.test/admin/x', '*']) {
      expect([path, (await send({ ':path': path })).body.includes('SECRET')]).toEqual([path, false]);
    }
    expect((await send({ ':path': '/size', ':method': 'POST' }, 'x'.repeat(500))).body).toBe('{"size":500}');
    expect((await send({ ':path': '/size', ':method': 'POST' }, 'x'.repeat(5000))).body).not.toContain('5000');
    expect((await send({ ':path': '/size', ':method': 'POST', 'content-length': '3' }, 'x'.repeat(500))).body).not.toContain('500');
    expect((await send({ ':path': '/csrf', ':method': 'POST', origin: 'https://evil.test' }, 'x')).status).toBe(403);
    expect((await send({ ':path': '/csrf', ':method': 'POST', origin: `https://localhost:${port}` }, 'x')).body).toBe('done');
  });
});

describe('WebSocket resets (CWE-248, CWE-400)', () => {
  it('a client that disappears during the upgrade or a flood does not stop the server', async () => {
    const app: any = new BareJS();
    let open = 0;
    app.ws('/ws', { open() { open++; }, message(ws: any, m: any) { ws.send(m); }, close() { open--; } });
    app.use(async (_ctx: any, next: any) => { await wait(5); return next(); });
    app.get('/ok', () => 'ok');
        const server: any = await app.listen(0, '127.0.0.1', false, { engine: 'http' });
    cleanups.push(() => server.stop(true));
    const port: number = server.port;
    const frame = Buffer.from([0x82, 0xfe, 0x04, 0x00, 0, 0, 0, 0, ...Array(1024).fill(65)]);
    const ping = Buffer.from([0x89, 0x80, 0, 0, 0, 0]);
    await Promise.all(Array.from({ length: 30 }, (_, i) => new Promise<void>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, i).toString('base64')}\r\n\r\n`);
        if (i % 3 === 0) setTimeout(() => socket.destroy(), i % 9);
      });
      socket.on('error', () => {}).on('close', () => resolve());
      // The rest sends a flood, reads nothing back and then disappears
      socket.once('data', () => {
        socket.pause();
        for (let n = 0; n < 200; n++) { socket.write(frame); socket.write(ping); }
        setTimeout(() => socket.destroy(), 50);
      });
    })));
    for (let i = 0; i < 100 && open > 0; i++) await wait(20);
    expect(open).toBe(0);
    expect(await (await fetch(`http://127.0.0.1:${port}/ok`)).text()).toBe('ok');
  });
});
