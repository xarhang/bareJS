import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bareClient } from '../src/client/index';
import { BareJS } from '../src/core/bare';
import { isAllowedOrigin } from '../src/core/origin';
import { BareRouter } from '../src/core/router';
import { wrapDenoWsFetch } from '../src/core/ws-adapter';
import { attachNodeWebSocket } from '../src/runtime/node-ws';
import { serveUws } from '../src/runtime/uws';
import { rateLimit } from '../src/security/rateLimit';
import { mcp } from '../src/utils/mcp';
import { staticFile } from '../src/utils/static';
import { sendWebhook } from '../src/utils/webhooks';

type Outcome = { status: number; body: string; headers: Record<string, any> };
type Connect = (path: string, headers?: Record<string, string>) => Promise<Outcome>;

const cleanups: Array<() => any> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

const upgradeHeaders = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-version': '13',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
};

const overHttp = (port: number): Connect => (path, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { ...upgradeHeaders, ...headers } });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: 101, body: '', headers: res.headers });
    });
    req.on('response', (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });

const wsConfig = (app: any) => ({
  routes: app.wsRoutes,
  adapter: app.wsAdapter,
  authorize: (m: any, req: Request, ip: any) => app._authorizeWs(m, req, ip)
});

const servers: Record<string, (app: any) => Promise<Connect>> = {
  listen: async (app) => {
    const server = app.listen(0, '127.0.0.1');
    while (!server.port) await new Promise((r) => setTimeout(r, 5)); // Node assigns the port asynchronously
    cleanups.push(() => app.stop(true));
    return overHttp(server.port);
  },
  node: async (app) => {
    const server = createServer();
    const sockets = new Set<any>();
    attachNodeWebSocket(server, wsConfig(app), sockets, true);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }));
    return overHttp((server.address() as any).port);
  },
  deno: async (app) => {
    const socket: any = {};
    const wrapped = wrapDenoWsFetch(
      app.wsRoutes,
      () => ({ socket, response: { status: 101, headers: new Headers(), text: async () => '' } as any }),
      () => new Response('http', { status: 418 }),
      (m, req, ip) => app._authorizeWs(m, req, ip, false)
    );
    return async (path, headers = {}) => {
      const res: Response = await wrapped(new Request(`http://h.test${path}`, { headers: { ...upgradeHeaders, host: 'h.test', ...headers } }));
      if (res.status === 101) socket.onopen?.();
      return { status: res.status, body: await res.text(), headers: Object.fromEntries(res.headers) };
    };
  },
  uws: async (app) => {
    let ws: any;
    const uwsApp: any = { any: () => uwsApp, ws: (_p: string, b: any) => { ws = b; return uwsApp; }, listen: (_h: any, _p: any, cb: Function) => cb({}) };
    serveUws(
      { port: 0, hostname: 'x', reusePort: false, maxRequestBodySize: 1e6, fetch: () => new Response(''), ws: wsConfig(app) } as any,
      { App: () => uwsApp, us_socket_local_port: () => 1, us_listen_socket_close() {} }
    );
    return (path, headers = {}) =>
      new Promise((resolve) => {
        const all: Record<string, string> = { host: 'h.test', ...upgradeHeaders, ...headers };
        const out: Outcome = { status: 200, body: '', headers: {} };
        const res: any = {
          writeStatus: (s: string) => { out.status = parseInt(s, 10); return res; },
          writeHeader: (k: string, v: string) => { out.headers[k] = v; return res; },
          write: (d: any) => { out.body += typeof d === 'string' ? d : Buffer.from(d).toString(); return true; },
          end: (d: any) => { if (d) res.write(d); resolve(out); return res; },
          cork: (fn: Function) => fn(),
          onAborted() {},
          getRemoteAddressAsText: () => Buffer.from('1.1.1.1'),
          upgrade: (data: any) => {
            ws.open({ getUserData: () => data, send() {}, end() {} });
            resolve({ ...out, status: 101 });
          }
        };
        const [url, query = ''] = path.split('?');
        ws.upgrade(res, {
          getUrl: () => url, getQuery: () => query, getHeader: (k: string) => all[k] ?? '',
          forEach: (fn: Function) => { for (const k in all) fn(k, all[k]); }
        }, {});
      });
  }
};

const requireToken = (ctx: any, next: any) => {
  if (ctx.req.headers.get('authorization') !== 'Bearer ok') return ctx.status(401).json({ code: 'NO_TOKEN' });
  ctx.set('user', { id: 'u1' });
  ctx.set('room', ctx.params.room);
  return next();
};

for (const [name, serve] of Object.entries(servers)) {
  describe(`WebSocket upgrade (${name})`, () => {
    it('runs earlier middleware and exposes its result on ws.data', async () => {
      const opened: any[] = [];
      const app: any = new BareJS();
      app.ws('/public', { open: () => {} });
      app.use(requireToken);
      app.ws('/ws/:room', { open: (ws: any) => opened.push([ws.data.params.room, ws.data.user, ws.data.store.get('room')]) });
      const connect = await serve(app);

      expect((await connect('/public')).status).toBe(101);
      const denied = await connect('/ws/a');
      expect(denied.status).toBe(401);
      expect(JSON.parse(denied.body)).toEqual({ code: 'NO_TOKEN' });
      expect(opened).toEqual([]);
      expect((await connect('/ws/a', { authorization: 'Bearer ok' })).status).toBe(101);
      expect(opened).toEqual([['a', { id: 'u1' }, 'a']]);
    });

    it('rejects other origins unless they are listed', async () => {
      const app: any = new BareJS();
      app.ws('/a', { open() {} });
      app.ws('/b', { open() {}, allowedOrigins: ['https://app.test'] });
      const connect = await serve(app);
      const denied = await connect('/a', { origin: 'https://evil.test' });
      expect(denied.status).toBe(403);
      expect(JSON.parse(denied.body).code).toBe('WS_ORIGIN_FORBIDDEN');
      expect((await connect('/a', { origin: 'null' })).status).toBe(403);
      expect((await connect('/a', { host: 'h.test', origin: 'https://h.test' })).status).toBe(101);
      expect((await connect('/b', { origin: 'https://app.test' })).status).toBe(101);
      expect((await connect('/b', { origin: 'https://evil.test' })).status).toBe(403);
    });
  });
}

describe('WebSocket middleware wiring', () => {
  it('covers groups, mounted routers, onRequest hooks, errors and schemas', async () => {
    const log: string[] = [];
    const tag = (t: string) => (_: any, next: any) => { log.push(t); return next(); };
    const app: any = new BareJS();
    app.use(tag('app'));
    app.group('/g', tag('group'), (g: any) => { g.ws('/s', { open() {} }); });
    const child: any = new BareJS();
    child.use(tag('child'));
    child.ws('/s', { open() {} });
    app.use('/m', tag('mount'), child);
    app.use('/plain', new BareRouter());
    app.ws('/throws', { open() {} });
    app.ws('/schema', { query: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }, open() {} });
    app.onError((err: any) => Response.json({ handled: err.message }, { status: 503 }));
    app.onRequest((req: Request) => (req.headers.get('x-block') ? new Response('blocked', { status: 451 }) : undefined));
    const connect = await servers.node!(app);

    expect((await connect('/g/s')).status).toBe(101);
    expect(log.splice(0)).toEqual(['app', 'group']);
    expect((await connect('/m/s')).status).toBe(101);
    expect(log.splice(0)).toEqual(['app', 'mount', 'child']);
    expect(await connect('/g/s', { 'x-block': '1' })).toMatchObject({ status: 451, body: 'blocked' });
    expect(log.splice(0)).toEqual([]);
    expect((await connect('/schema?n=1')).status).toBe(101);
    expect(JSON.parse((await connect('/schema?n=x')).body).code).toBe('WS_QUERY_INVALID');

    app.use(() => { throw new Error('boom'); });
    app.ws('/throws', { open() {} });
    expect(await connect('/throws')).toMatchObject({ status: 503, body: '{"handled":"boom"}' });
  });

  it('a middleware that turns the response into an error after next() refuses the upgrade', async () => {
    const app: any = new BareJS();
    app.use(async (_: any, next: any) => { await next(); return new Response('late', { status: 403 }); });
    app.ws('/s', { open() {} });
    expect((await (await servers.node!(app))('/s')).status).toBe(403);
  });

  it('the in-memory client goes through the same checks', async () => {
    const app: any = new BareJS();
    app.use(requireToken);
    app.ws('/s', { open() {} });
    const closed = await new Promise((r) => bareClient(app).ws('/s').onClose((code: number, reason: string) => r([code, reason])));
    expect(closed).toEqual([1008, 'NO_TOKEN']);
  });
});

describe('isAllowedOrigin()', () => {
  const check = (origin: string | null, host: string, allowed?: string[], loopbackOnly?: boolean) =>
    isAllowedOrigin(new Request('http://x.test/', { headers: { host, ...(origin === null ? {} : { origin }) } }), allowed, loopbackOnly);

  it('compares hosts exactly', () => {
    expect(check(null, 'a.test')).toBe(true);
    expect(check('https://a.test', 'a.test')).toBe(true);
    expect(check('https://a.test', 'a.test:443')).toBe(true);
    expect(check('http://a.test:8080', 'a.test')).toBe(false);
    expect(check('https://a.test.evil.test', 'a.test')).toBe(false);
    expect(check('https://evil.test', 'a.test', ['*'])).toBe(true);
    expect(check('https://App.test', 'a.test', ['https://app.test/'])).toBe(true);
  });

  it('does not trust a non-loopback Host when loopbackOnly is set', () => {
    expect(check('http://rebound.test:3000', 'rebound.test:3000', [], true)).toBe(false);
    expect(check('http://127.0.0.1.evil.test', '127.0.0.1.evil.test', [], true)).toBe(false);
    expect(check('http://localhost:3000', 'localhost:3000', [], true)).toBe(true);
    expect(check('http://[::1]:3000', '[::1]:3000', [], true)).toBe(true);
  });
});

describe('mcp() request checks', () => {
  it('requires JSON and an allowed origin', async () => {
    const app: any = new BareJS();
    app.use(mcp({ allowedOrigins: ['https://app.test'] }));
    const post = async (headers: Record<string, string>) =>
      (await app.fetch(new Request('http://api.test/mcp', { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"ping"}', headers }))).status;
    const json = { 'content-type': 'application/json; charset=utf-8' };
    expect(await post(json)).toBe(200);
    expect(await post({ ...json, origin: 'https://app.test' })).toBe(200);
    expect(await post({ ...json, origin: 'https://evil.test' })).toBe(403);
    expect(await post({ ...json, host: 'api.test', origin: 'http://api.test' })).toBe(403);
    expect(await post({ 'content-type': 'text/plain' })).toBe(415);
  });
});

describe('staticFile() dotfiles', () => {
  it('are treated as missing, except /.well-known', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-dot-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const d of ['.git', '.well-known']) mkdirSync(join(dir, d));
    writeFileSync(join(dir, '.env'), 'S=1');
    writeFileSync(join(dir, '.git/config'), 'g');
    writeFileSync(join(dir, '.well-known/security.txt'), 'contact');
    writeFileSync(join(dir, 'a..b.txt'), 'ok');
    const app: any = new BareJS();
    app.get('/*', staticFile(dir), () => new Response('none', { status: 404 }));
    const status = async (p: string) => (await app.fetch(new Request(`http://l${p}`))).status;
    for (const p of ['/.env', '/%2eenv', '/.git/config', '/x%5c.env']) expect(await status(p)).toBe(404);
    expect(await status('/.well-known/security.txt')).toBe(200);
    expect(await status('/a..b.txt')).toBe(200);
  });
});

describe('rateLimit() with a full table', () => {
  const setup = (opts: any) => {
    const app: any = new BareJS({ trustProxy: true } as any);
    app.trustProxy?.(true);
    app.use(rateLimit(opts));
    app.get('/', () => 'ok');
    return async (ip: string) => (await app.fetch(new Request('http://l/', { headers: { 'x-forwarded-for': ip } }), '127.0.0.1')).status;
  };

  it('keeps serving new clients and keeps a limited client limited', async () => {
    const hit = setup({ max: 2, maxEntries: 3 });
    for (let i = 0; i < 3; i++) await hit('9.9.9.9');
    for (let i = 0; i < 40; i++) expect(await hit(`1.1.1.${i}`)).toBe(200);
    expect(await hit('9.9.9.9')).toBe(429);
  });

  it('counts an IPv6 /64 as one client', async () => {
    const hit = setup({ max: 2 });
    expect([await hit('2001:db8::1'), await hit('2001:db8::2'), await hit('2001:db8:0:0:ff::3')]).toEqual([200, 200, 429]);
    expect(await hit('2001:db8:0:1::1')).toBe(200);
  });
});

// Self-signed, for hooks.test only
const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgAq4+cJTsUYf0rUtF
ssvBWwjduUMTmUPsyCvy3zcJ9eqhRANCAAQZOBoQvoGEsQbNj8zF2X8bM81136Ql
p45DKZWPqMVfVYRvEEbV0qQzSpVob4f0gzgW58vXi8hsBR+mhu6hIeq2
-----END PRIVATE KEY-----
`;
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT6gAwIBAgIUJYXwjoM5hcxEQVFD4VdWm8NwrA8wCgYIKoZIzj0EAwIw
FTETMBEGA1UEAwwKaG9va3MudGVzdDAgFw0yNjEyMjQwOTQ1MTBaGA8yMTI2MTEz
MDA5NDUxMFowFTETMBEGA1UEAwwKaG9va3MudGVzdDBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABBk4GhC+gYSxBs2PzMXZfxszzXXfpCWnjkMplY+oxV9VhG8QRtXS
pDNKlWhvh/SDOBbny9eLyGwFH6aG7qEh6rajajBoMB0GA1UdDgQWBBRnMJEXJSkj
2W0uJ47nh8RxaBAWXzAfBgNVHSMEGDAWgBRnMJEXJSkj2W0uJ47nh8RxaBAWXzAP
BgNVHRMBAf8EBTADAQH/MBUGA1UdEQQOMAyCCmhvb2tzLnRlc3QwCgYIKoZIzj0E
AwIDSAAwRQIgSCjSfLzjte9UEQy+8uVzjWAqR++kecCSyxA0tZ5LnSUCIQCqQ56y
zpntEzlRyOvdr3PbARETed96a9U0n5RfOyod8Q==
-----END CERTIFICATE-----
`;

describe('sendWebhook() private hosts', () => {
  it('checks the addresses a hostname resolves to before every attempt', async () => {
    const dns: any = (process as any).getBuiltinModule('node:dns/promises');
    const original = dns.lookup;
    cleanups.push(() => { dns.lookup = original; });
    let calls = 0;
    const send = (answers: string[][]) => {
      let lookup = 0;
      calls = 0;
      dns.lookup = async () => answers[Math.min(lookup++, answers.length - 1)]!.map((address) => ({ address }));
      return sendWebhook('http://hooks.test/x', {}, {
        secret: 's', backoffMs: 1, retries: 2, allowPrivateIps: false,
        fetchImpl: (async () => { calls++; return new Response('', { status: 500 }); }) as any
      });
    };
    await expect(send([['93.184.216.34', '10.0.0.5']])).rejects.toThrow(/private/);
    expect(calls).toBe(0);
    await expect(send([['93.184.216.34'], ['169.254.169.254']])).rejects.toThrow(/private/);
    expect(calls).toBe(1);
    expect(await send([['93.184.216.34']])).toMatchObject({ ok: false, attempts: 3 });
  });

  const nodeModule = (name: string): any => (process as any).getBuiltinModule(`node:${name}`);

  /** Answers DNS lookups with `answers`, and sends connections to those addresses to a local TLS or plain server. */
  const network = async (
    protocol: 'http' | 'https',
    answers: (hostname: string) => string[],
    reply: (req: any) => { status: number; location?: string }
  ) => {
    const dns = nodeModule('dns/promises');
    const client = nodeModule(protocol);
    const originals = { lookup: dns.lookup, request: client.request };
    const seen: Array<{ address: string; host: string; method: string; url: string; body: string; headers: any }> = [];
    const connections: string[] = [];
    let address = '';
    const server = client.createServer(protocol === 'https' ? { key: TLS_KEY, cert: TLS_CERT } : {}, (req: any, res: any) => {
      let body = '';
      const from = address;
      req.on('data', (d: any) => { body += d; });
      req.on('end', () => {
        seen.push({ address: from, host: req.headers.host, method: req.method, url: req.url, body, headers: req.headers });
        const { status, location } = reply(req);
        res.writeHead(status, location ? { location } : {});
        res.end('x'.repeat(10));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address();
    dns.lookup = async (hostname: string) => answers(hostname).map((a) => ({ address: a }));
    client.request = (o: any, cb: any) => {
      connections.push(o.host);
      address = o.host;
      // Port 1 refuses, like an address that is down
      return originals.request({ ...o, host: '127.0.0.1', port: o.host === '203.0.114.9' ? 1 : port, ca: TLS_CERT }, cb);
    };
    cleanups.push(() => {
      dns.lookup = originals.lookup;
      client.request = originals.request;
      return new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); });
    });
    return { seen, connections };
  };

  it('connects to the address it checked, with the original name for TLS and Host', async () => {
    let lookups = 0;
    // Public for the check, private for anyone who asks again
    const { seen, connections } = await network('https', () => (lookups++ === 0 ? ['93.184.216.34'] : ['10.0.0.5']), () => ({ status: 204 }));
    const sent = await sendWebhook('https://hooks.test/in?a=1', { text: 'ສະບາຍດີ' }, { secret: 's', retries: 0 });
    expect(sent).toEqual({ ok: true, status: 204, attempts: 1 });
    expect(lookups).toBe(1);
    expect(connections).toEqual(['93.184.216.34']);
    expect(seen[0]).toMatchObject({ host: 'hooks.test', method: 'POST', url: '/in?a=1', body: '{"text":"ສະບາຍດີ"}' });
    expect(seen[0]!.headers['x-bare-signature']).toMatch(/^t=/);
  });

  it('still rejects a certificate for another name', async () => {
    const { seen } = await network('https', () => ['93.184.216.34'], () => ({ status: 200 }));
    expect(await sendWebhook('https://other.test/', {}, { secret: 's', retries: 0 })).toEqual({ ok: false, status: 0, attempts: 1 });
    expect(seen.length).toBe(0);
  });

  it('tries the next address only when the connection fails', async () => {
    const { connections } = await network('http', () => ['203.0.114.9', '93.184.216.34', '93.184.216.35'], () => ({ status: 200 }));
    expect((await sendWebhook('http://hooks.test/', {}, { secret: 's', retries: 0 })).ok).toBe(true);
    expect(connections).toEqual(['203.0.114.9', '93.184.216.34']);
  });

  it('checks every redirect, and drops credentials on another origin', async () => {
    const { seen, connections } = await network(
      'http',
      (hostname) => (hostname === 'inside.test' ? ['192.168.0.9'] : ['93.184.216.34']),
      (req) => {
        if (req.url === '/moved') return { status: 307, location: 'http://second.test/final' };
        if (req.url === '/get') return { status: 303, location: '/final' };
        if (req.url === '/inside') return { status: 307, location: 'http://inside.test/' };
        if (req.url === '/ftp') return { status: 307, location: 'ftp://second.test/' };
        if (req.url === '/literal') return { status: 302, location: 'http://169.254.169.254/' };
        return { status: 200 };
      }
    );
    const options = { secret: 's', retries: 2, backoffMs: 1, allowRedirects: true, headers: { Authorization: 'key' } };
    expect((await sendWebhook('http://hooks.test/moved', { a: 1 }, options)).ok).toBe(true);
    expect(seen[1]).toMatchObject({ host: 'second.test', method: 'POST', body: '{"a":1}' });
    expect(seen[1]!.headers.authorization).toBeUndefined();
    expect((await sendWebhook('http://hooks.test/get', { a: 1 }, options)).ok).toBe(true);
    expect(seen[3]).toMatchObject({ method: 'GET', url: '/final', body: '' });
    expect(seen[3]!.headers.authorization).toBe('key');
    const before = connections.length;
    await expect(sendWebhook('http://hooks.test/inside', {}, options)).rejects.toThrow(/private/);
    await expect(sendWebhook('http://hooks.test/literal', {}, options)).rejects.toThrow(/private/);
    await expect(sendWebhook('http://hooks.test/ftp', {}, options)).rejects.toThrow(/Blocked/);
    expect(connections.length).toBe(before + 3);
    expect(await sendWebhook('http://hooks.test/moved', {}, { secret: 's' })).toMatchObject({ ok: false, status: 307 });
  });

  it('gives up when DNS or the receiver does not answer in time', async () => {
    const dns = nodeModule('dns/promises');
    const original = dns.lookup;
    cleanups.push(() => { dns.lookup = original; });
    dns.lookup = () => new Promise(() => {});
    const startedAt = Date.now();
    expect(await sendWebhook('http://hooks.test/', {}, { secret: 's', retries: 0, timeoutMs: 100 })).toMatchObject({ ok: false, status: 0 });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});
