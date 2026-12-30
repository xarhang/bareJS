import { afterEach, describe, expect, it } from 'bun:test';
import http2 from 'node:http2';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS } from '../src/core/bare';
import { rateLimit } from '../src/security/rateLimit';
import { defineService, frameGrpcMessage, grpc, proto } from '../src/grpc';
import { kindOfTls } from '../src/grpc/share';

/** `grpc({ samePort: true })`: the app must not notice that gRPC is on its port, and the other way round. */

const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const describeGrpc = isDeno ? describe.skip : describe;
const isBun = typeof process.versions.bun === 'string';

// Test-only self-signed localhost EC P-256 certificate (CN=localhost, SAN=DNS:localhost,IP:127.0.0.1, valid until 2036).
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQggupBn/d5Fbswqcmo
shLP8KVMRa+iooELNKlq//d2wSChRANCAATbZV6fgGwKDXI0oxNy9NhIyIQoP8eN
IiUFIMSlY7hvwgJzh7hbyr0rm4SOhEzFoBezfdV2GFNCcW1UmyRywsCJ
-----END PRIVATE KEY-----`;

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUVEH0iRBjMLuCv2sUAKHckveExVEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyNzA1MjYzNFoXDTM2MTIyNDA1
MjYzNFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE22Ven4BsCg1yNKMTcvTYSMiEKD/HjSIlBSDEpWO4b8ICc4e4W8q9K5uE
joRMxaAXs33VdhhTQnFtVJskcsLAiaNvMG0wHQYDVR0OBBYEFJO2/74XaAgq6bl2
1pf9vIXfOeldMB8GA1UdIwQYMBaAFJO2/74XaAgq6bl21pf9vIXfOeldMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIGE61vgfQZ+MzIrl6g+1JuQUucJf2fpyGcC+Opn6Imh7AiBXh+vk
E2JjRpu7aWiBqHefEnd9s356h65F2Rim7/5gOw==
-----END CERTIFICATE-----`;

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (check: () => unknown, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; await later(5)) if (check()) return true;
  return false;
};

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const Msg = proto.message({ n: proto.int32(1), s: proto.string(2) }, 'Msg');
type M = { n: number; s: string };
const services = [defineService('S', {
  Go: { request: Msg, response: Msg, handler: (m: M, ctx: any) => ({ n: m.n + 1, s: ctx.peerIp }) },
  Slow: { request: Msg, response: Msg, handler: async (m: M) => { await later(m.n); return { n: 1, s: 'done' }; } },
  Echo: { kind: 'bidi-stream' as const, request: Msg, response: Msg, async *handler(all: AsyncIterable<M>) { for await (const m of all) yield m; } }
})];

const start = async (set: (app: BareJS) => void = () => {}, options: object = {}) => {
  const app = new BareJS();
  set(app);
  app.get('/ip', (ctx: any) => ({ ip: ctx.ip }));
  app.use(grpc({ samePort: true, services }));
  const server = await app.listen(0, '127.0.0.1', false, options);
  cleanup.push(() => app.stop(true));
  return { app, port: server.port as number, server };
};

/** One gRPC call on its own connection. */
const call = (port: number, method: string, m: Partial<M>, secure = false) =>
  new Promise<{ status: string; m: M | undefined }>((resolve, reject) => {
    const session = http2.connect(`${secure ? 'https' : 'http'}://127.0.0.1:${port}`, secure ? { ca: TEST_CERT, servername: 'localhost' } : {});
    session.on('error', reject);
    const stream = session.request({ ':method': 'POST', ':path': `/S/${method}`, 'content-type': 'application/grpc', te: 'trailers' });
    const chunks: Buffer[] = [];
    let status = '';
    stream.on('response', (h) => { status = String(h['grpc-status'] ?? status); });
    stream.on('trailers', (h) => { status = String(h['grpc-status']); });
    stream.on('data', (c) => chunks.push(c));
    stream.on('error', reject);
    stream.on('close', () => {
      session.close();
      const body = Buffer.concat(chunks);
      resolve({ status, m: body.length > 5 ? Msg.decode(body.subarray(5)) as M : undefined });
    });
    stream.end(Buffer.from(frameGrpcMessage(Msg.encode({ n: 0, s: '', ...m }))));
  });

/** Sends bytes as they are and collects what comes back. */
const raw = async (port: number) => {
  const socket = net.connect(port, '127.0.0.1');
  cleanup.push(() => socket.destroy());
  let text = '';
  let closed = false;
  socket.on('error', () => {});
  socket.on('data', (d) => { text += d.toString('latin1'); });
  socket.on('close', () => { closed = true; });
  await new Promise((r) => socket.once('connect', r));
  socket.setNoDelay(true);
  return { socket, text: () => text, isClosed: () => closed };
};

const request = (port: number, path: string, secure: boolean, options: http.RequestOptions = {}, body?: Buffer) =>
  new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    const req = (secure ? https : http).request(
      { host: '127.0.0.1', port, path, ...(secure ? { ca: TEST_CERT, servername: 'localhost' } : {}), agent: false, ...options },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(body);
  });

describeGrpc('grpc({ samePort: true })', () => {
  for (const secure of [false, true]) {
    const name = secure ? 'TLS' : 'plain TCP';
    const options = secure ? { tls: { key: TEST_KEY, cert: TEST_CERT } } : {};

    it(`answers HTTP and gRPC on one port over ${name}`, async () => {
      const { port, app } = await start(undefined, options);
      expect(port).toBeGreaterThan(0);
      expect(app.server?.port).toBe(port);
      for (let i = 0; i < 3; i++) {
        const [web, rpc] = await Promise.all([request(port, '/ip', secure), call(port, 'Go', { n: i }, secure)]);
        expect(JSON.parse(web.body.toString())).toEqual({ ip: '127.0.0.1' });
        expect(rpc).toEqual({ status: '0', m: { n: i + 1, s: '127.0.0.1' } });
      }
    });

    it(`passes large bodies whole in both directions over ${name}`, async () => {
      const { port } = await start((app) => {
        app.post('/back', async (ctx: any) => new Response(await ctx.req.arrayBuffer()));
        app.get('/stream', () => {
          let left = 200;
          return new Response(new ReadableStream({
            async pull(c) {
              if (left-- === 0) c.close();
              else c.enqueue(new Uint8Array(50_000).fill(left));
            }
          }));
        });
      }, { ...options, maxRequestBodySize: 30_000_000 });
      const body = Buffer.alloc(9_000_000);
      for (let i = 0; i < body.length; i += 4) body.writeUInt32LE(i, i);
      const back = await request(port, '/back', secure, { method: 'POST', headers: { 'content-length': body.length } }, body);
      expect(back.status).toBe(200);
      expect(back.body.equals(body)).toBe(true);
      const chunked = await request(port, '/back', secure, { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, body);
      expect(chunked.body.equals(body)).toBe(true);
      const streamed = await request(port, '/stream', secure);
      expect(streamed.body.length).toBe(10_000_000);
      expect([streamed.body[0], streamed.body[9_999_999]]).toEqual([199, 0]);
    });

    it(`waits for running requests and calls in stop() over ${name}`, async () => {
      const { app, port } = await start((app) => app.get('/slow', async () => { await later(300); return 'done'; }), options);
      const web = request(port, '/slow', secure);
      const rpc = call(port, 'Slow', { n: 300 }, secure);
      const idle = await raw(port);
      await later(100);
      const began = Date.now();
      await app.stop();
      expect(Date.now() - began).toBeLessThan(3000);
      expect((await web).body.toString()).toBe('done');
      expect(await rpc).toEqual({ status: '0', m: { n: 1, s: 'done' } });
      expect(await until(idle.isClosed)).toBe(true);
      const again = net.connect(port, '127.0.0.1');
      expect(await new Promise((r) => { again.on('connect', () => r('open')); again.on('error', () => r('refused')); })).toBe('refused');
    });

    it(`cuts everything in stop(true) over ${name}`, async () => {
      const { app, port } = await start((app) => app.get('/never', () => new Promise(() => {})), options);
      const web = request(port, '/never', secure).then(() => 'answered', () => 'cut');
      const rpc = call(port, 'Slow', { n: 60_000 }, secure).then((r) => r.status, () => 'cut');
      await later(150);
      const began = Date.now();
      await app.stop(true);
      expect(Date.now() - began).toBeLessThan(2000);
      expect(await web).toBe('cut');
      expect(await rpc).not.toBe('0');
    });
  }

  it('decides as soon as the bytes allow it, in pieces of any size', async () => {
    const { port } = await start((app) => app.post('/p', async (ctx: any) => ({ got: await ctx.req.text() })));
    const c = await raw(port);
    // "P" and "PR" could still become the first line of HTTP/2
    for (const part of ['P', 'O', 'ST /p HTTP/1.1\r\nhost: a\r\ncontent-length: 3\r\n', '\r\na', 'b', 'c']) {
      c.socket.write(part);
      await later(15);
    }
    expect(await until(() => c.text().includes('{"got":"abc"}'))).toBe(true);
    const h2 = await raw(port);
    for (const part of ['P', 'RI', ' * HTTP/2.0\r\n\r\nSM\r\n', '\r\n\0\0\0\x04\0\0\0\0\0']) {
      h2.socket.write(part);
      await later(15);
    }
    expect(await until(() => h2.text().charCodeAt(3) === 4)).toBe(true);
    const other = await raw(port);
    other.socket.write('PRX / HTTP/1.1\r\nhost: a\r\n\r\n');
    expect(await until(() => other.text().startsWith('HTTP/1.1 '))).toBe(true);
  });

  it('keeps the order of pipelined requests, and the connection', async () => {
    const { port } = await start((app) => app.get('/n/:id', async (ctx: any) => { await later(20 - 5 * Number(ctx.params.id)); return `<${ctx.params.id}>`; }));
    const c = await raw(port);
    c.socket.write([1, 2, 3].map((i) => `GET /n/${i} HTTP/1.1\r\nhost: a\r\n\r\n`).join(''));
    expect(await until(() => c.text().includes('<3>'))).toBe(true);
    expect(c.text().match(/<\d>/g)).toEqual(['<1>', '<2>', '<3>']);
    c.socket.write('GET /n/4 HTTP/1.1\r\nhost: a\r\nconnection: close\r\n\r\n');
    expect(await until(c.isClosed)).toBe(true);
    expect(c.text()).toContain('<4>');
  });

  it('gives middleware the address of the client', async () => {
    const { port } = await start((app) => {
      app.trustProxy(['127.0.0.1']);
      app.use(rateLimit({ max: 2, windowMs: 60_000 }));
    });
    const ask = async (from: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/ip`, { headers: { 'x-forwarded-for': from } });
      return res.status === 200 ? ((await res.json()) as any).ip : res.status;
    };
    expect(await ask('10.1.1.1')).toBe('10.1.1.1');
    expect(await ask('10.1.1.1')).toBe('10.1.1.1');
    expect(await ask('10.1.1.1')).toBe(429);
    expect(await ask('10.1.1.2')).toBe('10.1.1.2');
  });

  it('does not take a forwarded address from a client that is not trusted', async () => {
    const { port } = await start((app) => app.trustProxy(['10.0.0.0/8']));
    const res = await fetch(`http://127.0.0.1:${port}/ip`, { headers: { 'x-forwarded-for': '1.2.3.4' } });
    expect(await res.json()).toEqual({ ip: '127.0.0.1' });
  });

  it('carries WebSockets', async () => {
    const seen: string[] = [];
    const { port, app } = await start((app) => app.ws('/ws', {
      open: (ws: any) => { seen.push(`open ${ws.remoteAddress ?? ws.raw?.remoteAddress ?? '-'}`); ws.send('hi'); },
      message: (ws: any, m: any) => { ws.send(m); },
      close: () => { seen.push('close'); }
    } as any));
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const got: string[] = [];
    let code = 0;
    ws.onmessage = (e) => got.push(String(e.data));
    ws.onclose = (e) => { code = e.code; };
    expect(await until(() => got.length === 1)).toBe(true);
    const big = 'x'.repeat(1_000_000);
    ws.send(big);
    ws.send('last');
    expect(await until(() => got.length === 3)).toBe(true);
    expect([got[0], got[1] === big, got[2]]).toEqual(['hi', true, 'last']);
    if (isBun) expect(seen[0]).toBe('open 127.0.0.1');
    await app.stop();
    expect(await until(() => code !== 0)).toBe(true);
    expect(code).toBe(1001);
    expect(await until(() => seen.at(-1) === 'close')).toBe(true);
  });

  it('tells the app when a client leaves', async () => {
    let aborted = 0;
    const { port } = await start((app) => {
      app.get('/wait', (ctx: any) => new Promise<Response>((resolve) => {
        ctx.req.signal.addEventListener('abort', () => { aborted++; resolve(new Response('late')); });
      }));
      app.get('/endless', () => new Response(new ReadableStream({
        pull(c) { c.enqueue(new Uint8Array(65_536)); },
        cancel() { aborted++; }
      })));
    });
    const waiting = await raw(port);
    waiting.socket.write('GET /wait HTTP/1.1\r\nhost: a\r\n\r\n');
    await later(100);
    waiting.socket.destroy();
    expect(await until(() => aborted === 1)).toBe(true);

    // This one does not read, so the reply piles up before it leaves
    const slow = await raw(port);
    slow.socket.pause();
    slow.socket.write('GET /endless HTTP/1.1\r\nhost: a\r\n\r\n');
    await later(300);
    slow.socket.destroy();
    expect(await until(() => aborted === 2)).toBe(true);
  });

  it('closes the connection of a client that has closed its side', async () => {
    const { port, app } = await start();
    const connections = () => new Promise<number>((resolve) => app.server!.raw.getConnections((_: unknown, n: number) => resolve(n)));
    for (const first of ['', 'PR', 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n\0\0\0\x04\0\0\0\0\0']) {
      const c = await raw(port);
      c.socket.write(first);
      await later(50);
      // Without closing the other direction, which would hide a server that does not
      (c.socket as any).allowHalfOpen = true;
      c.socket.end();
      expect(await until(c.isClosed)).toBe(true);
    }
    if (!isBun) expect(await connections()).toBe(0);
  });

  it('makes a fast reply wait for a slow client', async () => {
    let made = 0;
    const { port } = await start((app) => app.get('/endless', () => new Response(new ReadableStream({
      pull(c) { made += 65_536; c.enqueue(new Uint8Array(65_536)); }
    }))));
    const slow = await raw(port);
    slow.socket.pause();
    slow.socket.write('GET /endless HTTP/1.1\r\nhost: a\r\n\r\n');
    // The buffers of the system grow for a while
    let before = -1;
    for (let i = 0; i < 30 && made !== before; i++) {
      before = made;
      await later(250);
    }
    expect(made).toBe(before);
    expect(made).toBeGreaterThan(0);
    expect(made).toBeLessThan(40_000_000);
  });

  it('answers a client that has already closed its sending side, as without the option', async () => {
    const ask = async (port: number) => {
      const c = await raw(port);
      c.socket.end('GET /ip HTTP/1.1\r\nhost: a\r\n\r\n');
      await until(c.isClosed);
      return c.text().includes('"127.0.0.1"');
    };
    const { port } = await start();
    const without = new BareJS();
    without.get('/ip', (ctx: any) => ({ ip: ctx.ip }));
    const server = await without.listen(0, '127.0.0.1', false);
    cleanup.push(() => without.stop(true));
    expect(await ask(port)).toBe(await ask(server.port));
  });

  it('streams in both directions', async () => {
    const { port } = await start();
    const session = http2.connect(`http://127.0.0.1:${port}`);
    cleanup.push(() => session.destroy());
    const stream = session.request({ ':method': 'POST', ':path': '/S/Echo', 'content-type': 'application/grpc', te: 'trailers' });
    let bytes = 0;
    stream.on('data', (c) => { bytes += c.length; });
    for (let i = 1; i <= 3; i++) {
      const sent = Buffer.from(frameGrpcMessage(Msg.encode({ n: i, s: 'x'.repeat(100_000) })));
      const before = bytes;
      stream.write(sent);
      expect(await until(() => bytes === before + sent.length)).toBe(true);
    }
    stream.end();
  });

  it('refuses options that belong to app.listen(), and servers that cannot share', async () => {
    expect(() => grpc({ samePort: true, port: 1, services })).toThrow('`port` cannot be set together with `samePort`');
    expect(() => grpc({ samePort: true, tls: { key: '', cert: '' }, services })).toThrow('`tls`');
    expect(() => grpc({ services } as any)).toThrow('port must be an integer');
    const app = new BareJS();
    app.use(grpc({ samePort: true, services }));
    expect(() => app.listen(0, '127.0.0.1', false, { engine: 'uws' })).toThrow('cannot share its port');
    expect(() => app.listen(0, '127.0.0.1', false, { http3: true })).toThrow('http3');
    expect(() => app.use(grpc({ samePort: true, services: { T: services[0]!.methods } }))).toThrow('Only one grpc()');
  });

  it('says that Deno cannot share a port', () => {
    (globalThis as any).Deno = {};
    try { expect(() => grpc({ samePort: true, services })).toThrow('`samePort` needs Node.js or Bun'); } finally { delete (globalThis as any).Deno; }
  });

  it('takes a certificate as text, as bytes, and as the path of a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-same-port-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const [key, cert] = [join(dir, 'a.key'), join(dir, 'a.crt')];
    writeFileSync(key, TEST_KEY);
    writeFileSync(cert, TEST_CERT);
    for (const files of [{ key, cert }, { keyFileName: key, certFileName: cert }, { key: Buffer.from(TEST_KEY), cert: Buffer.from(TEST_CERT) }]) {
      const { port } = await start(undefined, { tls: files });
      expect((await request(port, '/ip', true)).status).toBe(200);
      expect((await call(port, 'Go', { n: 1 }, true)).m).toEqual({ n: 2, s: '127.0.0.1' });
    }
  });

  it('says that the port is in use', async () => {
    const { port } = await start();
    const app = new BareJS();
    app.use(grpc({ samePort: true, services }));
    let message = '';
    try { await app.listen(port, '127.0.0.1', false); } catch (e: any) { message = e.message; }
    expect(message).toContain(`Port ${port} is already in use`);
    await app.stop(true);
  });

  it('reads the ALPN names of a ClientHello', async () => {
    const hello = (ALPNProtocols: string[] | undefined) => new Promise<Buffer>((resolve) => {
      const server = net.createServer((s) => {
        s.on('error', () => {});
        let all = Buffer.alloc(0);
        s.on('data', (d) => {
          all = Buffer.concat([all, d as Buffer]);
          if (all.length >= 5 + all.readUInt16BE(3)) { resolve(all); s.destroy(); server.close(); }
        });
      }).listen(0, '127.0.0.1', () => {
        tls.connect({ port: (server.address() as any).port, host: '127.0.0.1', servername: 'localhost', ...(ALPNProtocols ? { ALPNProtocols } : {}) }).on('error', () => {});
      });
    });
    const grpcHello = await hello(['grpc-exp', 'h2']);
    expect(kindOfTls(grpcHello)).toBe('grpc');
    expect(kindOfTls(await hello(['h2']))).toBe('grpc');
    expect(kindOfTls(await hello(['h2', 'http/1.1']))).toBe('app');
    expect(kindOfTls(await hello(['http/1.1']))).toBe('app');
    expect(kindOfTls(await hello(undefined))).toBe('app');
    // Whatever is missing, it says that it needs more, and always gets further
    for (let n = 0; n < grpcHello.length; n++) expect(kindOfTls(grpcHello.subarray(0, n))).toBeGreaterThan(n);
    // The same in many records
    const parts: Buffer[] = [];
    for (let i = 5; i < grpcHello.length; i += 100) {
      const part = grpcHello.subarray(i, i + 100);
      parts.push(Buffer.from([22, 3, 1, part.length >> 8, part.length & 255]), part);
    }
    expect(kindOfTls(Buffer.concat(parts))).toBe('grpc');
    // Broken input never hangs or throws
    for (let i = 0; i < 3000; i++) {
      const bad = Buffer.from(grpcHello);
      for (let k = 0; k < 4; k++) bad[Math.floor(Math.random() * bad.length)] = Math.floor(Math.random() * 256);
      kindOfTls(bad);
    }
    expect(kindOfTls(Buffer.from('GET / HTTP/1.1'))).toBe('app');
    expect(kindOfTls(Buffer.from([22, 3, 1, 0, 0]))).toBe('app');
    expect(kindOfTls(Buffer.from([22, 3, 1, 0, 4, 1, 255, 255, 255]))).toBe('app');
  });
});
