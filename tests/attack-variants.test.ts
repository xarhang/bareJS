/**
 * Known ideas of attacks on web servers, each in many spellings, against a real server of each engine. What one
 * spelling must not do, no other may do either. scripts/bug-hunter/SECURITY-COVERAGE.md says where the other ideas are.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import net from 'node:net';
import { BareJS, Hash, bareAuth, cors, createToken, csrf, rateLimit } from '../src/index';
import { ON_NODE } from '../src/core/lazy-request';
import { tryLoadUws } from '../src/runtime/uws';
import { staticFile } from '../src/utils/static';

/** Runs without the stand-in for `Bun` that vitest sets, so that the server is the one of Node.js. */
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
const SECRET = 'attack-variants-secret-0123456789abcdef';

/** All that the server sends for these bytes, until it closes or is quiet. */
const send = (port: number, bytes: string, quiet = 250): Promise<string> =>
  new Promise((resolve) => {
    let out = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(bytes, 'latin1'));
    let timer: any;
    const wait = () => { clearTimeout(timer); timer = setTimeout(() => socket.destroy(), out ? quiet : 3000); };
    wait();
    socket.on('data', (part) => { out += part.toString('latin1'); wait(); });
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(timer); resolve(out); });
  });
const statusOf = (out: string): number => Number(/^HTTP\/1\.[01] (\d{3})/.exec(out)?.[1] ?? 0);

for (const engine of ON_NODE ? ['http', 'uws'] as const : [undefined]) {
  describe.skipIf(engine === 'uws' && !hasUws)(`attack variants, ${engine ?? 'default'} engine`, () => {
    let port = 0;
    let server: any;
    /** What ran, so that an odd answer cannot hide it. */
    const ran: string[] = [];
    beforeAll(async () => {
      const app = new BareJS();
      const guard = (ctx: any, next: any) => (ctx.req.headers.get('x-key') === 'k' ? next() : ctx.status(401).send('denied'));
      app.group('/admin', guard, (g: any) => {
        g.get('/', () => { ran.push('admin'); return 'ADMIN'; });
        g.get('/:id', () => { ran.push('admin'); return 'ADMIN'; });
        g.get('/files/*', () => { ran.push('admin'); return 'ADMIN'; });
        g.delete('/:id', () => { ran.push('admin'); return 'ADMIN'; });
      });
      app.get('/hidden', () => { ran.push('hidden'); return 'HIDDEN'; });
      app.get('/num/:id{[0-9]+}', (ctx: any) => { ran.push('num'); return ctx.text(ctx.params.id); });
      app.get('/echo', (ctx: any) => ctx.json({ url: ctx.req.url, ip: ctx.ip ?? null }));
      app.post('/item', (ctx: any) => { ran.push('post'); return ctx.text('post'); });
      app.post('/small', async (ctx: any) => { await ctx.req.text(); return ctx.text('small'); });
      app.post('/json', async (ctx: any) => ctx.json({ body: await ctx.jsonBody() }));
      app.get('/token', bareAuth(SECRET), () => { ran.push('token'); return 'TOKEN'; });
      app.get('/limited', rateLimit({ max: 1, windowMs: 60_000 }), () => 'in');
      app.post('/form', csrf(), () => { ran.push('form'); return 'form'; });
      app.get('/shared', cors({ origin: 'https://good.test', credentials: true }), () => 'shared');
      app.ws('/ws', { message() {} });
      server = asNode(() => app.listen(0, '127.0.0.1', false, { maxRequestBodySize: 1000, ...(engine ? { engine } : {}) } as any));
      await server.ready;
      port = server.port;
    });
    afterAll(() => server?.stop(true));
    const ask = (line: string, headers = 'Host: localhost\r\n', body = '') => { ran.length = 0; return send(port, `${line} HTTP/1.1\r\n${headers}Connection: close\r\n\r\n${body}`); };

    it('no spelling of a path runs a guarded route without the guard', async () => {
      const paths = [
        '/admin', '/admin/', '//admin', '///admin//', '/./admin', '/x/../admin', '/%2e/admin', '/x/%2e%2e/admin', '/%61dmin', '/%2561dmin', '/admin%2f', '/admin%252f1', '/admin%5c1', '/admin\\1', '\\admin',
        '/admin;v=1', '/admin/..;/admin', '/;/admin', '/admin%3b/1', '/admin%00', '/admin/%00', '/admin%20', '/admin%09', '/ADMIN', '/Admin/1', '/admin.', '/admin.json', '/admin..;/',
        '/admin/%0a', '/admin/a%0db', '/admin/%E2%80%A8', '/admin/%E2%80%A9x', '/admin/%C2%85', '/admin%0a/x', '/%0aadmin/x', '/admin/files/%0a/%E2%80%A9', '/admin/files/..%2f..%2fhidden',
        '/%EF%BC%8Fadmin', '/admin%EF%BC%8F1', '/%C0%AFadmin', '/admin%C0%AF1', '/admin/%FF', '/admin/%E0%80%AF', '/admin/%', '/admin/%zz', '/admin#', '/admin#/hidden', '/admin?/hidden', '/admin?x=/../../hidden',
        'http://localhost/admin', 'http://evil.test/admin', 'http://evil.test//admin', 'https://localhost/admin/1', 'http://localhost:1/admin', 'http://a@localhost/admin', 'HTTP://LOCALHOST/admin'
      ];
      for (const path of paths) {
        const out = await ask(`GET ${path}`);
        expect([path, ran.join(), out.includes('ADMIN')]).toEqual([path, '', false]);
      }
      expect(await ask('GET /admin/1', 'Host: localhost\r\nx-key: k\r\n')).toContain('ADMIN');
    }, 30_000);

    it('a line break does not get past the pattern of a parameter', async () => {
      for (const id of ['1%0A', '%0A1', '1%0D', '1%0D%0A', '1%E2%80%A8', '%E2%80%A91', '1%C2%85', '1%00', '1%20', '1%0Aabc', '%D9%A1', '1e3', '-1', '']) {
        await ask(`GET /num/${id}`);
        expect([id, ran.join()]).toEqual([id, '']);
      }
    }, 15_000);

    it('no header or body changes the method or the path', async () => {
      for (const name of ['X-HTTP-Method-Override', 'X-HTTP-Method', 'X-Method-Override', '_method']) {
        const out = await ask('POST /item', `Host: localhost\r\n${name}: DELETE\r\nContent-Length: 0\r\n`);
        expect([name, statusOf(out), ran.join()]).toEqual([name, 200, 'post']);
      }
      await ask('POST /item?_method=DELETE', 'Host: localhost\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 14\r\n', '_method=DELETE');
      expect(ran).toEqual(['post']);
      for (const name of ['X-Original-URL', 'X-Rewrite-URL', 'X-Forwarded-Path', 'X-Forwarded-Prefix', 'X-Forwarded-Uri', 'X-Middleware-Subrequest', 'X-Accel-Redirect', 'Destination']) {
        const out = await ask('GET /admin/1', `Host: localhost\r\n${name}: /hidden\r\n`);
        expect([name, statusOf(out), ran.join()]).toEqual([name, 401, '']);
      }
    }, 15_000);

    it('no client can name its own address or host', async () => {
      const plain = await send(port, 'GET /echo HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      const body = (out: string) => out.slice(out.indexOf('\r\n\r\n'));
      for (const header of [
        'Forwarded: for=9.9.9.9;host=evil.test;proto=https', 'X-Forwarded-For: 9.9.9.9', 'X-Real-IP: 9.9.9.9', 'X-Client-IP: 9.9.9.9', 'True-Client-IP: 9.9.9.9', 'CF-Connecting-IP: 9.9.9.9',
        'X-Forwarded-Host: evil.test', 'X-Host: evil.test', 'X-Forwarded-Server: evil.test', 'X-Forwarded-Proto: https', 'X-Forwarded-Port: 1', 'X-Forwarded-Scheme: https'
      ]) expect([header, body(await ask('GET /echo', `Host: localhost\r\n${header}\r\n`))]).toEqual([header, body(plain)]);
      await ask('GET /limited');
      for (const ip of ['9.9.9.9', '127.0.0.2', '::1', '0x7f.1', 'unknown']) {
        expect(statusOf(await ask('GET /limited', `Host: localhost\r\nX-Forwarded-For: ${ip}\r\nForwarded: for="${ip}"\r\nX-Real-IP: ${ip}\r\n`))).toBe(429);
      }
    }, 15_000);

    it('Connection cannot take away a header that a check needs', async () => {
      for (const name of ['x-key', 'authorization', 'host', 'cookie', 'origin']) {
        ran.length = 0;
        expect(await send(port, `GET /admin/1 HTTP/1.1\r\nHost: localhost\r\nx-key: k\r\nConnection: close, ${name}\r\n\r\n`)).toContain('ADMIN');
      }
      // The origin of a form is still seen when the client calls it a header of the connection
      ran.length = 0;
      await send(port, 'POST /form HTTP/1.1\r\nHost: localhost\r\nOrigin: http://evil.test\r\nContent-Type: text/plain\r\nConnection: close, origin\r\nContent-Length: 1\r\n\r\nx');
      expect(ran).toEqual([]);
    }, 15_000);

    it('a header name with a space, or a folded or cut line, is refused', async () => {
      for (const line of ['x-key : k', 'x-key\t: k', ' x-key: k', 'x-key: a\r\n k', 'x-key\0: k', 'x key: k', ': k', 'x-key: k\0', 'x-other: a\rx-key: k', 'x-other: a\nx-key: k\n']) {
        const out = await ask('GET /admin/1', `Host: localhost\r\n${line}\r\n`);
        // A line feed alone may end a line (RFC 9112, section 2.2), then the key is right
        if (line.includes('\nx-key')) continue;
        expect([line, ran.join(), out.includes('ADMIN')]).toEqual([line, '', false]);
      }
    }, 30_000);

    // The answers to several requests on one connection are the job of the engine
    it.skipIf(engine === 'uws')('a request inside a body does not run', async () => {
      const inner = 'GET /hidden HTTP/1.1\r\nHost: localhost\r\n\r\n';
      const big = inner + 'x'.repeat(5000);
      const cases: Record<string, string> = {
        upgrade: `POST /item HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`,
        h2c: `POST /item HTTP/1.1\r\nHost: localhost\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\nConnection: Upgrade, HTTP2-Settings\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`,
        unread: `POST /item HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`,
        missing: `POST /nothing HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`,
        tooBig: `POST /small HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${big.length}\r\n\r\n${big}`,
        tooBigChunked: `POST /small HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n${big.length.toString(16)}\r\n${big}\r\n0\r\n\r\n`,
        get: `GET /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`,
        twoLengths: `POST /item HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${inner.length}\r\nContent-Length: 0\r\n\r\n${inner}`,
        lengthAndChunked: `POST /item HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${inner.length + 5}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${inner}`,
        extension: `POST /item HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n${inner.length.toString(16)};a="\\"${'x'.repeat(500)}\r\n${inner}\r\n0\r\n\r\n`
      };
      for (const [name, bytes] of Object.entries(cases)) {
        ran.length = 0;
        const out = await send(port, bytes);
        expect([name, ran.includes('hidden'), out.includes('HIDDEN')]).toEqual([name, false, false]);
      }
    }, 30_000);

    it('the last of two equal keys counts, and a deep body stops nothing', async () => {
      const post = (body: string) => ask('POST /json', `Host: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n`, body);
      expect(await post('{"a":1,"a":2,"\\u0061":3}')).toContain('{"body":{"a":3}}');
      const deep = await post('['.repeat(499) + ']'.repeat(499));
      expect(statusOf(deep)).toBeGreaterThanOrEqual(200);
      expect(statusOf(await ask('GET /hidden'))).toBe(200);
    });

    it('no spelling of a token without a good signature is accepted', async () => {
      const good = await createToken({ sub: 'a' }, SECRET);
      const [head, body, sig] = good.split('.') as [string, string, string];
      const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const get = async (authorization: string) => { await ask('GET /token', `Host: localhost\r\nAuthorization: ${authorization}\r\n`); return ran.join(); };
      expect(await get(`Bearer ${good}`)).toBe('token');
      const bad = [
        ...['none', 'None', 'NONE', 'nOnE', '', null, 'HS512', ['HS256'], { toString: 'HS256' }].flatMap((alg) => [`${b64({ alg })}.${body}.`, `${b64({ alg })}.${body}.${sig}`, `${b64({ alg })}.${body}`]),
        `${head}.${b64({ sub: 'admin' })}.${sig}`, `${head}.${body}.`, `${head}.${body}.${sig}=`, `${head}.${body}.${sig}==`, `${head}.${body}.${sig}.`, `${head}.${body}.${sig}A`, `${head}.${body}.${sig.slice(0, -1)}`, `.${body}.${sig}`, `${head}..${sig}`,
        `${head}.${body}.${sig.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))}`, `${good},${good}`
      ];
      for (const token of bad) expect([token, await get(`Bearer ${token}`)]).toEqual([token, '']);
    }, 30_000);

    it('no spelling of another origin is trusted', async () => {
      const evil = ['null', 'http://evil.test', 'https://good.test.evil.test', 'https://evilgood.test', 'https://good.test@evil.test', 'https://good.test:444', 'http://good.test', 'https://sub.good.test', 'https://good.test.', 'https://good.test%00.evil.test', 'https://good.test, https://evil.test', 'file://', 'http://localhost.evil.test', 'http://localhost@evil.test'];
      for (const origin of evil) {
        const out = await ask('GET /shared', `Host: localhost\r\nOrigin: ${origin}\r\n`);
        expect([origin, new RegExp(`access-control-allow-origin: (?:\\*|${origin.replace(/[^\w ]/g, '\\$&')})\r`, 'i').test(out)]).toEqual([origin, false]);
        await ask('POST /form', `Host: localhost\r\nOrigin: ${origin}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 1\r\n`, 'x');
        expect([origin, ran.join()]).toEqual([origin, '']);
      }
      const upgrade = (path: string, origin: string) => send(port, `GET ${path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: ${origin}\r\n\r\n`);
      expect(statusOf(await upgrade('/ws', 'http://localhost'))).toBe(101);
      for (const path of ['/ws', '//evil.test/ws', 'http://evil.test/ws', '/\\evil.test/ws', '//ws']) {
        for (const origin of ['http://evil.test', 'null', 'http://localhost.evil.test']) expect([path, origin, statusOf(await upgrade(path, origin)) === 101]).toEqual([path, origin, false]);
      }
      expect(statusOf(await upgrade('//evil.test/ws', 'http://localhost'))).not.toBe(101);
    }, 60_000);
  });
}

it('no name of a file on another computer or drive leaves the folder', async () => {
  const app = new BareJS();
  app.use(staticFile('tests/fixtures'));
  const names = ['//host/share/a.txt', '/\\\\host\\share', '/%5C%5Chost%5Cshare', '/%2F%2Fhost%2Fshare', '/\\\\?\\UNC\\host\\share', '/%5C%5C.%5Cpipe%5Cx', '/C:/Windows/win.ini', '/C:%5CWindows%5Cwin.ini', '/C:win.ini', '/file:///etc/passwd', '/CON', '/NUL', '/a.txt::$DATA', '/etc/passwd%00.txt'];
  const from = performance.now();
  for (const name of names) {
    const req = new Request('http://localhost/');
    Object.defineProperty(req, 'url', { value: `http://localhost${name}`, configurable: true });
    const { status } = await app.fetch(req);
    expect([name, status >= 400 && status < 500]).toEqual([name, true]);
  }
  // Windows would look for `host` in the network, which takes seconds and sends the login of the user
  expect(performance.now() - from).toBeLessThan(3000);
});

it('a very long password costs no more than another', async () => {
  const hash = await Hash.make('right');
  const time = async (password: string) => { const from = performance.now(); expect(await Hash.verify(password, hash)).toBe(false); return performance.now() - from; };
  await time('warm');
  const short = Math.min(await time('wrong'), await time('wrong'));
  expect(Math.min(await time('x'.repeat(5_000_000)), await time('x'.repeat(5_000_000)))).toBeLessThan(short * 5 + 500);
}, 30_000);
