import { describe, it, expect } from 'bun:test';
import { createServer, get } from 'node:http';
import { gzipSync } from 'node:zlib';
import net from 'node:net';
import { BareJS } from '../src/index';
import { nodeDriver } from '../src/runtime/node';
import { attachNodeWebSocket, shouldUpgradeCallback } from '../src/runtime/node-ws';
import { wrapDenoWsFetch } from '../src/core/ws-adapter';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await wait(5);
};

const HANDSHAKE =
  'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
  `Sec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}\r\n\r\n`;

const frame = (opcode: number, payload: Buffer) => {
  const head = Buffer.alloc(14);
  head[0] = 0x80 | opcode;
  head[1] = 0xff;
  head.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([payload.length < 126 ? Buffer.from([0x80 | opcode, 0x80 | payload.length, 0, 0, 0, 0]) : head, payload]);
};

/** Drives the native frame engine through a fake socket, so buffering is exact. */
const nativeSocket = async (adapter: any) => {
  const listeners: Record<string, ((...a: any[]) => any)[]> = {};
  const server: any = { on: (_: string, fn: any) => { server.upgrade = fn; } };
  const active = new Set<any>();
  attachNodeWebSocket(server, {
    routes: new Map([['/ws', {}]]),
    authorize: () => ({ ok: true, data: {} }),
    adapter: { open() {}, message() {}, close() {}, drain() {}, ...adapter }
  }, active, true);
  const socket: any = {
    destroyed: false,
    writableLength: 0,
    writableNeedDrain: false,
    written: [] as Buffer[],
    on(ev: string, fn: any) { (listeners[ev] ??= []).push(fn); },
    off() {},
    write(b: any) { socket.written.push(Buffer.from(b)); return true; },
    end(b: any) { socket.write(b); },
    destroy() { if (!socket.destroyed) { socket.destroyed = true; socket.emit('close'); } },
    emit(ev: string, ...a: any[]) { for (const fn of listeners[ev] ?? []) fn(...a); }
  };
  await server.upgrade({
    method: 'GET',
    url: '/ws',
    headers: { host: 'x', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16).toString('base64') }
  }, socket, Buffer.alloc(0));
  socket.written.length = 0;
  return { socket, active };
};

const serveNode = async (fetch: (req: Request) => Response | Promise<Response>, max = 10 * 1024 * 1024) => {
  const handle: any = nodeDriver.serve({ port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: max, engine: 'http', fetch });
  await handle.raw.ready;
  return handle;
};

const rawHttp = (port: number, data: string, ms = 300) =>
  new Promise<string>((resolve) => {
    let out = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(data));
    s.on('data', (d) => { out += d.toString('latin1'); });
    s.on('error', () => {});
    setTimeout(() => { s.destroy(); resolve(out); }, ms);
  });

it('does not cut a proxied reply that fetch() decompressed', async () => {
  const text = Array.from({ length: 100_000 }, (_, i) => i * 7919).join();
  const packed = gzipSync(text);
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': packed.length });
    res.end(packed);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const handle = await serveNode(() => fetch(`http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/`));
  const bytes = await new Promise<number>((resolve, reject) => {
    get({ port: handle.port, host: '127.0.0.1' }, (res) => {
      let n = 0;
      res.on('data', (d) => { n += d.length; }).on('end', () => resolve(n)).on('error', reject);
    }).on('error', reject);
  });
  expect(bytes).toBe(text.length);
  upstream.close();
  await handle.stop(true);
});

it('stops the source of a response when the client left before the handler replied', async () => {
  let cancelled = false;
  const handle = await serveNode(async () => {
    await wait(80);
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  });
  await rawHttp(handle.port, 'GET / HTTP/1.1\r\nHost: x\r\n\r\n', 20);
  await until(() => cancelled);
  expect(cancelled).toBe(true);
  await handle.stop(true);
});

describe('WebSocket handler errors', () => {
  for (const kind of ['sync', 'async', 'open'] as const) {
    it(`${kind}: closes that socket with 1011 and keeps the process alive`, async () => {
      const app = new BareJS();
      app.ws('/ws', {
        open() { if (kind === 'open') throw new Error('boom'); },
        message: kind === 'async' ? async (_ws: any, m: any) => { JSON.parse(m); } : (_ws: any, m: any) => { JSON.parse(m); }
      });
      const server = app.listen(0, '127.0.0.1');
      await until(() => server.port > 0);
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      const code = await new Promise<number>((resolve) => {
        ws.onopen = () => ws.send('{bad');
        ws.onclose = (e) => resolve(e.code);
      });
      expect(code).toBe(1011);
      await app.stop(true);
    });
  }

  it('covers sockets upgraded by Deno, and ignores messages once closing', async () => {
    const calls: string[] = [];
    const socket: any = { readyState: 1, close(code: number) { calls.push(`close ${code}`); socket.readyState = 2; } };
    const routes = new Map<string, any>([['/ws', { message: async () => { calls.push('message'); throw new Error('boom'); } }]]);
    const handler = wrapDenoWsFetch(routes, () => ({ socket, response: new Response(null) }), () => new Response('x'));
    await handler(new Request('http://x/ws', { headers: { upgrade: 'websocket' } }));
    socket.onmessage({ data: 'a' });
    await wait(1);
    socket.onmessage({ data: 'b' });
    expect(calls).toEqual(['message', 'close 1011']);
  });
});

describe('Node.js native WebSocket engine limits', () => {
  it('receives a large message in small chunks in linear time', async () => {
    let got: Buffer | undefined;
    const { socket } = await nativeSocket({ message: (_: any, m: Buffer) => { got = m; } });
    const payload = Buffer.alloc(15 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 997) payload[i] = i & 255;
    const data = Buffer.concat([frame(2, payload), frame(1, Buffer.from('tail'))]);
    const slow = data.length - 2000;
    for (let i = 0; i < slow; i += 65536) socket.emit('data', data.subarray(i, Math.min(i + 65536, slow)));
    // Compared with copies on the same machine: a fixed limit in ms failed on a busy one
    const cpuMs = (since?: NodeJS.CpuUsage) => { const { user, system } = process.cpuUsage(since); return (user + system) / 1000; };
    let start = process.cpuUsage();
    for (let i = 0; i < 100; i++) Buffer.from(payload);
    const copies = cpuMs(start);
    start = process.cpuUsage();
    for (let i = slow; i < data.length; i++) {
      socket.emit('data', data.subarray(i, i + 1));
      if (got && got.length === payload.length) expect(got.equals(payload)).toBe(true);
    }
    expect(cpuMs(start)).toBeLessThan(Math.max(800, copies * 10)); // copying the 15 MB for each byte is 2,000 copies
    expect(got as any).toBe('tail');
  });

  it('answers only the newest ping while the client does not read', async () => {
    const { socket } = await nativeSocket({});
    socket.emit('data', frame(9, Buffer.from('a')));
    expect(socket.written.length).toBe(1);
    socket.writableNeedDrain = true;
    for (let i = 0; i < 1000; i++) socket.emit('data', frame(9, Buffer.from(String(i))));
    expect(socket.written.length).toBe(1);
    socket.writableNeedDrain = false;
    socket.emit('drain');
    expect(socket.written.length).toBe(2);
    expect(socket.written[1].subarray(2).toString()).toBe('999');
  });

  it('ends the connection of a client with over 16 MiB unsent', async () => {
    let ws: any;
    const { socket } = await nativeSocket({ open: (w: any) => { ws = w; } });
    socket.write = (b: any) => { socket.writableLength += b.length; socket.writableNeedDrain = true; return false; };
    for (let i = 0; i < 100; i++) ws.send(Buffer.alloc(1024 * 1024));
    expect(socket.writableLength / 1024 / 1024).toBeLessThan(20);
    expect(socket.destroyed).toBe(true);
  });

  it('drops a client that has too much unsent data, and reports backpressure and drain', async () => {
    let ws: any;
    let drained = 0;
    let closeCode = 0;
    const { socket, active } = await nativeSocket({
      open: (w: any) => { ws = w; },
      drain: () => { drained++; },
      close: (_: any, code: number) => { closeCode = code; }
    });
    expect(ws.send('hi')).toBeGreaterThan(0);
    socket.writableNeedDrain = true;
    expect(ws.send('hi')).toBe(-1);
    socket.emit('drain');
    expect(drained).toBe(1);
    socket.writableLength = 16 * 1024 * 1024 + 1;
    expect(ws.send('hi')).toBe(0);
    expect(socket.destroyed).toBe(true);
    expect(closeCode).toBe(1006);
    expect(active.size).toBe(0);
  });

  it('counts many tiny queued frames as well', async () => {
    let ws: any;
    const { socket } = await nativeSocket({ open: (w: any) => { ws = w; } });
    socket.writableNeedDrain = true;
    for (let i = 0; i < 70_000 && !socket.destroyed; i++) ws.send('');
    expect(socket.destroyed).toBe(true);
    expect(socket.written.length).toBeLessThan(66_000);
  });

  it('keeps a closing socket under control until the client ends the connection', async () => {
    const { socket, active } = await nativeSocket({});
    socket.emit('data', frame(8, Buffer.from([3, 232])));
    expect(active.has(socket)).toBe(true); // so that stop(true) can still destroy it
    socket.destroy();
    expect(active.size).toBe(0);
  });

  it('only WebSocket upgrades leave the HTTP path', () => {
    const req = (upgrade?: string) => ({ headers: { upgrade } }) as any;
    expect(shouldUpgradeCallback(req('h2c'))).toBe(false);
    expect(shouldUpgradeCallback(req())).toBe(false);
    expect(shouldUpgradeCallback(req('WebSocket'))).toBe(true);
  });
});

describe('Node.js optional `ws` engine limits', () => {
  it('drops a client that does not read, and refuses messages over 16 MiB', async () => {
    const sockets: any[] = [];
    const closed: number[] = [];
    const server = createServer();
    attachNodeWebSocket(server, {
      routes: new Map([['/ws', {}]]),
      authorize: () => ({ ok: true, data: {} }),
      adapter: { open: (w) => { sockets.push(w); }, message() {}, close: (_, code) => { closed.push(code); }, drain() {} }
    }, new Set());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    const client = net.connect(port, '127.0.0.1', () => client.write(HANDSHAKE));
    client.on('error', () => {});
    client.pause();
    await until(() => sockets.length === 1);
    Object.defineProperty(sockets[0], 'bufferedAmount', { value: 16 * 1024 * 1024 + 1 });
    const sent = sockets[0].send('x');
    await until(() => closed.length === 1);
    expect(closed).toEqual([1006]);
    expect(sent).toBe(0);
    client.destroy();

    const big = net.connect(port, '127.0.0.1', () => big.write(HANDSHAKE));
    big.on('error', () => {});
    await until(() => sockets.length === 2);
    big.write(frame(2, Buffer.alloc(16 * 1024 * 1024 + 1)).subarray(0, 14)); // only the header
    await until(() => closed.length === 2);
    expect(closed.length).toBe(2);
    big.destroy();
    server.close();
  });
});

describe('Node.js HTTP response length', () => {
  const next = 'GET /next HTTP/1.1\r\nHost: a\r\n\r\n';

  it('sends the real length of a body in memory, not a wrong declared one', async () => {
    const handle = await serveNode((req) => {
      if (req.url.endsWith('/next')) return new Response('next');
      return new Response('hello world', { headers: { 'content-length': req.url.endsWith('/less') ? '5' : '50' } });
    });
    for (const path of ['/less', '/more']) {
      const out = await rawHttp(handle.port, `GET ${path} HTTP/1.1\r\nHost: a\r\n\r\n${next}`);
      expect(out.toLowerCase()).toContain('content-length: 11\r\n');
      expect(out).toMatch(/hello worldHTTP\/1\.1 200/);
    }
    await handle.stop(true);
  });

  it('closes the connection when a stream does not match its declared length', async () => {
    const handle = await serveNode((req) => {
      if (req.url.endsWith('/next')) return new Response('next');
      const length = req.url.endsWith('/less') ? '6' : req.url.endsWith('/more') ? '50' : '12';
      return new Response(new ReadableStream({
        async start(c) {
          for (const part of ['aaaa', 'bbbb', 'cccc']) {
            c.enqueue(new TextEncoder().encode(part));
            await wait(5);
          }
          c.close();
        }
      }), { headers: { 'content-length': length } });
    });
    for (const path of ['/less', '/more']) {
      const out = await rawHttp(handle.port, `GET ${path} HTTP/1.1\r\nHost: a\r\n\r\n${next}`);
      expect(out).not.toContain('next');
      expect(out).not.toContain('cccc'.repeat(path === '/less' ? 1 : 2));
    }
    expect(await (await fetch(`http://127.0.0.1:${handle.port}/exact`)).text()).toBe('aaaabbbbcccc');
    await handle.stop(true);
  });
});

describe('Node.js request body backpressure', () => {
  it('slows the client down while the handler is not reading', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const handle = await serveNode(async (req) => {
      const reader = (req.body as any).getReader();
      await reader.read();
      await gate;
      await reader.cancel();
      return new Response('ok');
    }, 1e9);
    const size = 200e6;
    const chunk = Buffer.alloc(1e6);
    let accepted = 0;
    const s = net.connect(handle.port, '127.0.0.1', () => {
      s.write(`POST / HTTP/1.1\r\nHost: a\r\nContent-Length: ${size}\r\n\r\n`);
      const next = (): void => { if (accepted < size) s.write(chunk, (err) => { if (!err) { accepted += chunk.length; next(); } }); };
      next();
    });
    s.on('error', () => {});
    await until(() => accepted === size, 500);
    expect(accepted / 1e6).toBeLessThan(40);
    s.destroy();
    release();
    await handle.stop(true);
  });

  it('delivers bodies larger than the buffer, and frees the connection when they are not read', async () => {
    const handle = await serveNode(async (req) => {
      if (!req.url.endsWith('/read')) return new Response('ignored');
      let sum = 0;
      for await (const chunk of req.body as any) { for (const b of chunk) sum += b; await wait(1); }
      return new Response(String(sum));
    });
    const body = 'a'.repeat(2 * 1024 * 1024);
    const head = (p: string) => `POST ${p} HTTP/1.1\r\nHost: a\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const out = await rawHttp(handle.port, head('/read') + head('/skip') + head('/skip'), 1500);
    expect(out).toContain(String(97 * body.length));
    expect(out.split('ignored').length).toBe(3);
    await handle.stop(true);
  });
});

it('a graceful stop of the Node.js engine closes open WebSockets', async () => {
  const handle: any = nodeDriver.serve({
    port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1e6, engine: 'http', fetch: () => new Response('x'),
    ws: {
      routes: new Map([['/ws', {}]]),
      authorize: () => ({ ok: true, data: {} }),
      adapter: { open() {}, message() {}, close() {}, drain() {} }
    }
  } as any);
  await handle.raw.ready;
  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`);
  await new Promise((r) => { ws.onopen = r; });
  const code = new Promise<number>((r) => { ws.onclose = (e) => r(e.code); });
  const stopped = Promise.resolve(handle.stop(false)).then(() => 'stopped');
  const result = await Promise.race([stopped, wait(1500).then(() => 'still open')]);
  if (result !== 'stopped') await handle.stop(true);
  expect(result).toBe('stopped');
  expect(await code).toBe(1001);
});
