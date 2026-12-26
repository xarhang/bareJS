import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS, staticFile } from '../src/index';
import { ON_NODE } from '../src/core/lazy-request';
import { tryLoadUws } from '../src/runtime/uws';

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

const ask = (port: number, path: string, headers = '', method = 'GET'): Promise<{ status: string; headers: string[]; body: Buffer }> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const parts: Buffer[] = [];
    socket.setTimeout(5000, () => socket.destroy(new Error(`no answer from ${path}`)));
    socket.on('error', reject);
    socket.on('data', (part) => parts.push(part as Buffer));
    socket.on('close', () => {
      const all = Buffer.concat(parts);
      const end = all.indexOf('\r\n\r\n');
      const [status, ...lines] = all.subarray(0, end).toString('latin1').split('\r\n');
      const kept = lines.map((line) => line.replace(/^[^:]+/, (name) => name.toLowerCase())).filter((line) => !/^(?:date|connection|keep-alive|uwebsockets):/.test(line));
      resolve({ status: status!, headers: kept.sort(), body: all.subarray(end + 4) });
    });
    socket.write(`${method} ${path} HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n${headers}\r\n`);
  });

for (const engine of ['http', 'uws'] as const) {
  describe.skipIf(!ON_NODE || (engine === 'uws' && !hasUws))(`bytes without a web Response, engine ${engine}`, () => {
    const root = ON_NODE ? mkdtempSync(join(tmpdir(), 'bare-light-')) : '';
    const outside = ON_NODE ? mkdtempSync(join(tmpdir(), 'bare-outside-')) : '';
    const bytes = Buffer.from('some bytes');
    // The slow path of uWebSockets.js, which a handler takes that hands `ctx` on
    const same = (ctx: any): any => ctx;
    const files: Record<string, number> = { 'none.txt': 0, 'one.txt': 1, 'small.txt': 5000, 'edge.txt': 65536, 'over.txt': 65537, 'large.txt': 300000 };
    let made = 0;
    const RealResponse = globalThis.Response;
    const servers: any[] = [];
    let light = 0;
    let real = 0;

    const start = async (touch: boolean): Promise<number> => {
      const app = new BareJS();
      // Code that reads the reply turns it into a web `Response`, which gives the reply to compare with
      const out = (reply: Response): Response => {
        if (touch) void reply.headers;
        return reply;
      };
      const files = staticFile(root);
      app.onError((_err: any, ctx: any) => ctx.status(500).json({}));
      app.get('/bytes', (ctx: any) => out(same(ctx).bytes(bytes)));
      app.get('/typed', (ctx: any) => out(same(ctx).bytes(bytes, 'image/png', 201)));
      app.get('/buffer', (ctx: any) => out(same(ctx).bytes(new Uint8Array([1, 2, 3]).buffer)));
      app.get('/none', (ctx: any) => out(same(ctx).status(204).bytes(bytes)));
      app.get('/empty', (ctx: any) => out(same(ctx).bytes(new Uint8Array(0))));
      app.get('/shared', (ctx: any) => out(same(ctx).bytes(new Uint8Array(new SharedArrayBuffer(4)))));
      app.get('/encoded', (ctx: any) => { ctx.setHeader('content-encoding', 'br'); ctx.setHeader('vary', 'Origin'); return out(same(ctx).bytes(bytes, 'text/css')); });
      app.get('/own-type', (ctx: any) => { ctx.setHeader('content-type', 'a/b'); return out(same(ctx).bytes(bytes, 'text/css')); });
      app.get('/length', (ctx: any) => { ctx.setHeader('content-length', '3'); return out(same(ctx).bytes(bytes)); });
      app.get('/cookie', (ctx: any) => { ctx.setCookie('a', 'b'); return out(same(ctx).bytes(bytes)); });
      app.get('/split', (ctx: any) => out(same(ctx).bytes(bytes, 'a\r\nx-b: c')));
      app.get('/big', (ctx: any) => out(same(ctx).bytes(new Uint8Array(700000).fill(65))));
      app.get('/reused', async (ctx: any) => {
        const scratch = Buffer.from('first');
        const reply = out(same(ctx).bytes(scratch));
        scratch.fill('x');
        await Promise.resolve();
        return reply;
      });
      app.get('/*', async (ctx: any) => out(await files(ctx, () => ctx.text('nothing', 404))));
      const server: any = await asNode(() => app.listen(0, '127.0.0.1', false, { engine }));
      servers.push(server);
      return server.port;
    };

    beforeAll(async () => {
      for (const name in files) writeFileSync(join(root, name), Buffer.alloc(files[name]!, 'abcdefg '));
      writeFileSync(join(outside, 'secret.txt'), 'secret');
      symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
      light = await start(false);
      real = await start(true);
    });
    afterAll(async () => {
      for (const server of servers) await server.stop(true);
      if (root) rmSync(root, { recursive: true });
      if (outside) rmSync(outside, { recursive: true });
    });

    it('gives the same replies as a web Response', async () => {
      const paths = ['/bytes', '/typed', '/buffer', '/none', '/empty', '/shared', '/encoded', '/own-type', '/length', '/cookie', '/split', '/big', '/reused', '/link.txt', '/missing.txt'];
      const cases: [string, string, string][] = paths.map((path) => [path, '', 'GET']);
      for (const name in files) {
        for (const headers of ['', 'Range: bytes=0-9\r\n', 'Range: bytes=-5\r\n', 'Range: bytes=99999999-\r\n', 'If-None-Match: *\r\n']) {
          cases.push([`/${name}`, headers, 'GET'], [`/${name}`, headers, 'HEAD']);
        }
      }
      for (const [path, headers, method] of cases) {
        const [a, b] = await Promise.all([ask(light, path, headers, method), ask(real, path, headers, method)]);
        expect({ path, headers, method, status: a.status, head: a.headers }).toEqual({ path, headers, method, status: b.status, head: b.headers });
        expect(a.body.equals(b.body)).toBe(true);
      }
    });

    it('sends whole files, and nothing through a link that leaves the folder', async () => {
      for (const name in files) {
        // Not `ask()`: a large file can come in chunks
        const reply = await fetch(`http://127.0.0.1:${light}/${name}`);
        expect(reply.status).toBe(200);
        expect(Buffer.from(await reply.arrayBuffer()).equals(Buffer.alloc(files[name]!, 'abcdefg '))).toBe(true);
      }
      const part = await ask(light, '/small.txt', 'Range: bytes=1-3\r\n');
      expect([part.status, part.body.toString()]).toEqual(['HTTP/1.1 206 Partial Content', 'bcd']);
      expect(part.headers).toContain('content-range: bytes 1-3/5000');
      const link = await ask(light, '/link.txt');
      expect(link.status).toBe('HTTP/1.1 403 Forbidden');
      expect(link.body.includes('secret')).toBe(false);
    });

    it('sends the bytes that were there when the reply was made', async () => {
      expect((await ask(light, '/reused')).body.toString()).toBe('first');
    });

    it('makes a web Response only for code that reads the reply', async () => {
      globalThis.Response = class extends RealResponse { constructor(...args: any[]) { super(...args); made++; } } as any;
      try {
        for (const path of ['/bytes', '/typed', '/encoded', '/small.txt', '/edge.txt']) await ask(light, path);
        expect(made).toBe(0);
        await ask(real, '/small.txt');
        expect(made).toBe(1);
      } finally {
        globalThis.Response = RealResponse;
      }
    });

    it.skipIf(engine !== 'uws')('waits in drain() for a slow client of a large reply', async () => {
      const app = new BareJS();
      app.onError(() => undefined as any);
      app.get('/bytes', (ctx: any) => same(ctx).bytes(new Uint8Array(20_000_000)));
      app.get('/text', (ctx: any) => same(ctx).text('x'.repeat(20_000_000)));
      for (const path of ['/bytes', '/text']) {
        const server: any = await asNode(() => app.listen(0, '127.0.0.1', false, { engine }));
        const socket = net.connect(server.port, '127.0.0.1');
        await new Promise((resolve) => { socket.once('readable', resolve); socket.write(`GET ${path} HTTP/1.1\r\nHost: a.test\r\n\r\n`); });
        let drained = false;
        const drain = server.drain(5000).then(() => { drained = true; });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect({ path, drained }).toEqual({ path, drained: false });
        socket.resume();
        await drain;
        socket.destroy();
        await server.stop(true);
      }
    });
  });
}
