import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { BareJS } from '../src/core/bare';
import { streamMultipartUpload } from '../src/core/multipart';
import { createSseResponse } from '../src/core/sse';
import { base64UrlDecode, base64UrlEncode } from '../src/core/web-crypto';
import { wrapWsHandlerWithValidation } from '../src/core/ws-adapter';
import { matchWsRoute, attachWsPubSub } from '../src/core/ws-match';
import { startCluster } from '../src/core/cluster';
import { bunDriver } from '../src/runtime/bun';
import { nodeDriver } from '../src/runtime/node';
import { attachNodeWebSocket } from '../src/runtime/node-ws';
import { serveUws } from '../src/runtime/uws';

function buildMaskedFrame(fin: boolean, opcode: number, payload: Uint8Array, mask = [0x11, 0x22, 0x33, 0x44]): Buffer {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = payload.byteLength;
  let header: number[];
  if (len < 126) {
    header = [b0, 0x80 | len, ...mask];
  } else if (len < 65536) {
    header = [b0, 0x80 | 126, (len >> 8) & 0xff, len & 0xff, ...mask];
  } else {
    header = [b0, 0x80 | 127, 0, 0, 0, 0, (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff, ...mask];
  }
  const out = Buffer.alloc(header.length + len);
  Buffer.from(header).copy(out, 0);
  for (let i = 0; i < len; i++) {
    out[header.length + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

function makeMockUws() {
  const routes: Record<string, Record<string, Function>> = { get: {}, head: {}, del: {}, options: {} };
  let anyHandler: Function | null = null;
  let wsConfig: any = null;
  const mockModule = {
    us_socket_local_port: () => 44444,
    us_listen_socket_close: () => {},
    App() {
      const appObj: any = {
        get: (p: string, fn: Function) => { routes.get[p] = fn; return appObj; },
        head: (p: string, fn: Function) => { routes.head[p] = fn; return appObj; },
        del: (p: string, fn: Function) => { routes.del[p] = fn; return appObj; },
        options: (p: string, fn: Function) => { routes.options[p] = fn; return appObj; },
        any: (_p: string, fn: Function) => { anyHandler = fn; return appObj; },
        ws: (_p: string, cfg: any) => { wsConfig = cfg; return appObj; },
        listen: (_h: string, _p: number, cb: Function) => { cb({ id: 'sock' }); }
      };
      return appObj;
    },
    SSLApp() {
      return this.App();
    }
  };
  const makeRes = () => {
    const headers: Record<string, string> = {};
    const chunks: Buffer[] = [];
    let status = '200 OK';
    let ended = false;
    let abortedCb: Function | null = null;
    let dataCb: Function | null = null;
    const res: any = {
      writeStatus: (s: string) => { status = s; return res; },
      writeHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; return res; },
      write: (d: any) => { chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))); return true; },
      end: (d?: any) => { if (d !== undefined) chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))); ended = true; return res; },
      cork: (fn: Function) => fn(),
      close: () => { ended = true; },
      onAborted: (cb: Function) => { abortedCb = cb; return res; },
      onData: (cb: Function) => { dataCb = cb; return res; },
      getRemoteAddressAsText: () => Buffer.from('198.51.100.9'),
      upgrade: () => {},
      _triggerAbort: () => abortedCb?.(),
      _pushData: (buf: Buffer, isLast: boolean) => dataCb?.(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), isLast),
      _result: () => ({ status, headers, body: Buffer.concat(chunks).toString('utf8'), ended })
    };
    return res;
  };
  const makeReq = (method: string, url: string, query = '', hdrPairs: Array<[string, string]> = [], params: string[] = []) => ({
    getMethod: () => method.toLowerCase(),
    getUrl: () => url,
    getQuery: () => query,
    getHeader: (k: string) => hdrPairs.find(([hk]) => hk.toLowerCase() === k.toLowerCase())?.[1] ?? '',
    getParameter: (i: number) => params[i] ?? '',
    forEach: (cb: (k: string, v: string) => void) => {
      for (const [k, v] of hdrPairs) cb(k.toLowerCase(), v);
    }
  });
  return { mockModule, routes, getAny: () => anyHandler, getWs: () => wsConfig, makeRes, makeReq };
}

describe('Phase 14 Squad 2: Exhaustive Audit Fixes (28 Findings)', () => {
  describe('1. src/core/multipart.ts (3 fixes)', () => {
    it('[HIGH] drains cancelled file tails up to partBoundary preventing smuggled fields & still enforcing maxFileSize', async () => {
      const smuggledBody =
        '--bnd\r\n' +
        'Content-Disposition: form-data; name="file"; filename="a.txt"\r\n' +
        'Content-Type: text/plain\r\n\r\n' +
        'FIRST_CHUNK_BYTES' +
        '\r\nContent-Disposition: form-data; name="admin"\r\n\r\ntrue' +
        '\r\n--bnd\r\n' +
        'Content-Disposition: form-data; name="real"\r\n\r\nlegit' +
        '\r\n--bnd--\r\n';

      // Feed in small chunks so cancelling after first chunk leaves smuggled tail in stream
      const bytes = new TextEncoder().encode(smuggledBody);
      let pos = 0;
      const chunkedStream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (pos >= bytes.length) { ctrl.close(); return; }
          ctrl.enqueue(bytes.subarray(pos, pos + 16));
          pos += 16;
        }
      });

      const req = new Request('http://localhost/upload', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=bnd' },
        body: chunkedStream,
        duplex: 'half'
      } as any);

      const parts: Array<{ type: string; fieldName: string; value?: string }> = [];
      for await (const part of streamMultipartUpload(req, { maxFileSize: 1024 })) {
        if (part.type === 'file') {
          const r = part.stream.getReader();
          await r.read(); // read first chunk only
          await r.cancel(); // cancel before boundary!
          parts.push({ type: 'file', fieldName: part.fieldName });
        } else {
          parts.push({ type: 'field', fieldName: part.fieldName, value: part.value });
        }
      }
      // Smuggled "admin=true" MUST NOT appear; next real field "real=legit" MUST parse cleanly
      expect(parts).toEqual([
        { type: 'file', fieldName: 'file' },
        { type: 'field', fieldName: 'real', value: 'legit' }
      ]);

      // Cancelling an oversized file still enforces maxFileSize (413)
      const hugeFile =
        '--bnd\r\n' +
        'Content-Disposition: form-data; name="big"; filename="big.bin"\r\n\r\n' +
        'A'.repeat(200) +
        '\r\n--bnd--\r\n';
      const reqBig = new Request('http://localhost/upload', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=bnd' },
        body: hugeFile
      });
      let errStatus: number | undefined;
      try {
        for await (const part of streamMultipartUpload(reqBig, { maxFileSize: 50 })) {
          if (part.type === 'file') {
            await part.stream.cancel();
          }
        }
      } catch (e: any) {
        errStatus = e?.status;
      }
      expect(errStatus).toBe(413);
    });

    it('[MEDIUM] anchors boundary= regex so x-boundary= does not spoof boundary', async () => {
      const body = '--real\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n--real--\r\n';
      const req = new Request('http://localhost/up', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; x-boundary=fake; boundary=real' },
        body
      });
      const out: any[] = [];
      for await (const p of streamMultipartUpload(req)) out.push(p);
      expect(out).toEqual([{ type: 'field', fieldName: 'k', value: 'v' }]);

      const badReq = new Request('http://localhost/up', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; x-boundary=fake' },
        body: '--fake\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n--fake--\r\n'
      });
      let badStatus: number | undefined;
      try {
        for await (const _p of streamMultipartUpload(badReq)) {}
      } catch (e: any) {
        badStatus = e?.status;
      }
      expect(badStatus).toBe(400);
    });

    it('[LOW] enforces 16KB part header cap even when entire header arrives in 1 chunk', async () => {
      const bigHeader = `Content-Disposition: form-data; name="x"\r\nX-Pad: ${'a'.repeat(17000)}`;
      const body = `--bnd\r\n${bigHeader}\r\n\r\nval\r\n--bnd--\r\n`;
      const req = new Request('http://localhost/up', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=bnd' },
        body
      });
      let status: number | undefined;
      try {
        for await (const _p of streamMultipartUpload(req)) {}
      } catch (e: any) {
        status = e?.status;
      }
      expect(status).toBe(400);
    });
  });

  describe('2. src/core/sse.ts (2 fixes)', () => {
    const makeHost = () => ({
      req: new Request('http://localhost/sse'),
      _status: 200,
      _trustProxy: false as const,
      detach() { return this; },
      _applyCookies(res: Response) { return res; }
    });

    it('[HIGH] errors/closes cleanly on BigInt and circular JSON instead of hanging forever', async () => {
      // Callback mode: BigInt
      const resBig = createSseResponse(makeHost(), (send) => {
        send(123n as any);
      });
      const outcomeBig = await Promise.race([
        resBig.text().then(() => 'RESOLVED', () => 'ERRORED'),
        new Promise<string>((r) => setTimeout(() => r('HUNG'), 250))
      ]);
      expect(outcomeBig).toBe('ERRORED');

      // Callback mode: circular JSON
      const circ: any = {};
      circ.self = circ;
      const resCirc = createSseResponse(makeHost(), (send) => {
        send(circ);
      });
      const outcomeCirc = await Promise.race([
        resCirc.text().then(() => 'RESOLVED', () => 'ERRORED'),
        new Promise<string>((r) => setTimeout(() => r('HUNG'), 250))
      ]);
      expect(outcomeCirc).toBe('ERRORED');

      // AsyncIterable mode: BigInt
      async function* badGen() {
        yield 42n as any;
      }
      const resIter = createSseResponse(makeHost(), badGen());
      const outcomeIter = await Promise.race([
        resIter.text().then(() => 'RESOLVED', () => 'ERRORED'),
        new Promise<string>((r) => setTimeout(() => r('HUNG'), 250))
      ]);
      expect(outcomeIter).toBe('ERRORED');
    });

    it('[MEDIUM] AsyncIterable mode uses pull-based backpressure instead of eagerly buffering all items', async () => {
      let produced = 0;
      let cleanedUp = false;
      async function* slowGen() {
        try {
          for (let i = 0; i < 100; i++) {
            produced++;
            yield { i };
          }
        } finally {
          cleanedUp = true;
        }
      }

      const res = createSseResponse(makeHost(), slowGen());
      await new Promise((r) => setTimeout(r, 20));
      // Before client reads, pull-based stream should have pulled at most 1 item (highWaterMark=1), NOT all 100!
      expect(produced).toBeLessThanOrEqual(2);

      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('"i":0');
      await new Promise((r) => setTimeout(r, 15));
      expect(produced).toBeLessThanOrEqual(3);

      await reader.cancel();
      await new Promise((r) => setTimeout(r, 10));
      expect(cleanedUp).toBe(true);
    });
  });

  describe('3. src/core/web-crypto.ts (1 fix)', () => {
    it('[LOW] rejects non-Base64URL characters and invalid length mod 4 === 1', () => {
      const valid = base64UrlEncode('hello-world');
      expect(new TextDecoder().decode(base64UrlDecode(valid))).toBe('hello-world');
      expect(base64UrlDecode('').length).toBe(0);

      for (const bad of ['abc+', 'abc/', 'abc=', 'abc!', 'ab c', 'a', 'abcde']) {
        expect(() => base64UrlDecode(bad)).toThrow(/Invalid Base64URL/);
      }
    });
  });

  describe('4. src/core/ws-adapter.ts (1 fix)', () => {
    it('[LOW] strips #fragment before constructing URLSearchParams in __validateUpgrade', () => {
      const wrapped = wrapWsHandlerWithValidation({
        query: Type.Object({ room: Type.String({ pattern: '^[a-z]+$' }) }),
        message() {}
      });
      const r1 = wrapped.__validateUpgrade!('/ws?room=lobby#section1') as any;
      expect(r1.ok).toBe(true);
      expect(r1.query).toEqual({ room: 'lobby' });

      const r2 = wrapped.__validateUpgrade!('/ws#frag?room=lobby') as any;
      expect(r2.ok).toBe(false);
    });
  });

  describe('5. src/core/ws-match.ts (3 fixes)', () => {
    it('[HIGH] extracts paths cleanly with uppercase schemes, short hosts, ? before /, and #fragments', () => {
      const routes = new Map<string, any>([
        ['/', { open() {} }],
        ['/b', { open() {} }],
        ['/chat', { open() {} }],
        ['/proxy', { open() {} }]
      ]);

      expect(matchWsRoute(routes, 'ws://a/b')?.handler).toBe(routes.get('/b'));
      expect(matchWsRoute(routes, 'WS://a/b?x=1#frag')?.handler).toBe(routes.get('/b'));
      expect(matchWsRoute(routes, 'HTTPS://example.com/chat?tok=1#top')?.handler).toBe(routes.get('/chat'));
      expect(matchWsRoute(routes, 'http://a?next=/chat')?.handler).toBe(routes.get('/'));
      expect(matchWsRoute(routes, 'http://a#frag/chat')?.handler).toBe(routes.get('/'));
      expect(matchWsRoute(routes, '/chat#frag')?.handler).toBe(routes.get('/chat'));
      expect(matchWsRoute(routes, '/proxy?target=https://evil.com/chat')?.handler).toBe(routes.get('/proxy'));
    });

    it('[MEDIUM] attachWsPubSub ignores subscribe() after cleanup() to prevent topic map leaks', () => {
      const topics = new Map<string, Set<any>>();
      const ws: any = { send() {} };
      const cleanup = attachWsPubSub(topics, ws);
      ws.subscribe('room-1');
      expect(topics.get('room-1')?.has(ws)).toBe(true);

      cleanup();
      expect(topics.size).toBe(0);

      // Post-close subscribe must be a no-op
      ws.subscribe('room-1');
      ws.subscribe('room-2');
      expect(topics.size).toBe(0);
    });

    it('[MEDIUM] matchWsRoute does NOT decode %2F into / for exact route lookup', () => {
      const routes = new Map<string, any>([
        ['/admin/secret', { open() {} }],
        ['/café/room', { open() {} }]
      ]);
      expect(matchWsRoute(routes, '/admin/secret')).toBeDefined();
      expect(matchWsRoute(routes, '/admin%2Fsecret')).toBeUndefined();
      expect(matchWsRoute(routes, '/admin%2fsecret')).toBeUndefined();
      expect(matchWsRoute(routes, '/caf%C3%A9/room')).toBeDefined();
    });
  });

  describe('6. src/core/cluster.ts (1 fix)', () => {
    it('[MEDIUM] kills spawned Bun workers if another one cannot be started, and clears drain timers on clean exit', async () => {
      const origSpawn = (Bun as any).spawn;
      const killed: string[] = [];
      const exits: Array<() => void> = [];
      const fakeSpawn = (_cmd: string[], opts: any) => {
        setImmediate(() => opts.ipc({ type: 'BARE_WORKER_READY' }));
        exits.push(() => opts.onExit(null, 0, null));
        return { send: () => {}, kill: (sig: string) => { killed.push(sig); } };
      };
      const app = { listen() {}, async stop() {} };
      try {
        // Case 1: the third worker cannot be started -> the others are ended
        (Bun as any).spawn = (cmd: string[], opts: any) => {
          if (exits.length === 2) throw new Error('EAGAIN');
          return fakeSpawn(cmd, opts);
        };
        await expect(startCluster(app, 'bun', 3000, 3, '127.0.0.1', { drainTimeoutMs: 100 })).rejects.toThrow('EAGAIN');
        expect(killed.filter((s) => s === 'SIGTERM').length).toBe(2);
        expect(killed.filter((s) => s === 'SIGKILL').length).toBe(2);

        // Case 2: clean worker exit clears drain timer so SIGKILL is never sent
        killed.length = 0;
        exits.length = 0;
        (Bun as any).spawn = fakeSpawn;
        const handle = await startCluster(app, 'bun', 3000, 2, '127.0.0.1', { drainTimeoutMs: 120 });
        const stopPromise = handle.stop();
        for (const exit of exits) exit();
        await stopPromise;
        // Wait past drainTimeoutMs to prove SIGKILL timer was cleared
        await new Promise((r) => setTimeout(r, 160));
        expect(killed).toEqual(['SIGTERM', 'SIGTERM']);
      } finally {
        (Bun as any).spawn = origSpawn;
      }
    });
  });

  describe('7. src/runtime/bun.ts (2 fixes)', () => {
    it('[LOW] catches UnsupportedAlgorithm/format errors in bunDriver.password.verify and returns false', async () => {
      expect(await bunDriver.password.verify('secret', 'not-a-valid-hash')).toBe(false);
      expect(await bunDriver.password.verify('secret', '$unknown$123$abc')).toBe(false);
      expect(await bunDriver.password.verify('secret', '')).toBe(false);
    });

    it('[LOW] failed WS upgrade without __validateUpgrade returns 400 consistently instead of falling through to HTTP fetch', async () => {
      if (!process.versions?.bun) return;
      let httpFetchCalled = false;
      const wsRoutes = new Map<string, any>([['/ws', { message() {} }]]);
      const handle = bunDriver.serve({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 1024 * 1024,
        fetch() {
          httpFetchCalled = true;
          return new Response('http-fallback', { status: 200 });
        },
        ws: {
          routes: wsRoutes,
          adapter: { open() {}, message() {}, close() {}, drain() {} }
        }
      });

      try {
        // Send Upgrade: websocket WITHOUT valid Sec-WebSocket-Key -> Bun srv.upgrade() returns false -> must return 400, NOT fall through!
        const res = await fetch(`http://127.0.0.1:${handle.port}/ws`, {
          headers: { upgrade: 'websocket' }
        });
        expect(res.status).toBe(400);
        expect(httpFetchCalled).toBe(false);
      } finally {
        handle.stop(true);
      }
    });
  });

  describe('8. src/runtime/node.ts (4 fixes)', () => {
    const rawHttp = (port: number, rawReq: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(rawReq);
        });
        let data = '';
        sock.on('data', (c) => (data += c.toString()));
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });

    it('[HIGH] rejects empty Host, mismatched absolute-URI protocol/host, and safely reconstructs valid absolute-URI', async () => {
      const app = new BareJS();
      app.get('/ok', (ctx) => ({ url: ctx.req.url }));

      const srv = nodeDriver.serve({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 1024 * 1024,
        engine: 'http',
        fetch: (req, peerIp) => app.fetch(req, peerIp)
      });
      await (srv.raw as any).ready;

      try {
        // 1. Empty Host header -> 400
        const rEmptyHost = await rawHttp(srv.port, 'GET /ok HTTP/1.1\r\nHost:   \r\nConnection: close\r\n\r\n');
        expect(rEmptyHost).toContain('400 Bad Request');

        // 2. Absolute-URI protocol mismatch (https:// over plain HTTP) -> 400
        const rBadProto = await rawHttp(
          srv.port,
          `GET https://127.0.0.1:${srv.port}/ok HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`
        );
        expect(rBadProto).toContain('400 Bad Request');

        // 3. Absolute-URI host disagrees with Host header -> 400
        const rHostMismatch = await rawHttp(
          srv.port,
          `GET http://evil.com/ok HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`
        );
        expect(rHostMismatch).toContain('400 Bad Request');

        // 4. Valid absolute-URI matching scheme & host -> 200 with reconstructed URL
        const rValidAbs = await rawHttp(
          srv.port,
          `GET http://127.0.0.1:${srv.port}/ok?x=1 HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`
        );
        expect(rValidAbs).toContain('200 OK');
        expect(rValidAbs).toContain(`http://127.0.0.1:${srv.port}/ok?x=1`);
      } finally {
        await srv.stop(true);
      }
    });

    it('[MEDIUM] cancels ReadableStream reader immediately when client disconnects mid-SSE in writeWebResponse', async () => {
      let readerCancelled = false;
      let firstChunkSent!: () => void;
      const firstSent = new Promise<void>((r) => { firstChunkSent = r; });

      const srv = nodeDriver.serve({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 1024 * 1024,
        engine: 'http',
        fetch() {
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(new TextEncoder().encode('data: first\n\n'));
              firstChunkSent();
            },
            cancel() {
              readerCancelled = true;
            }
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }
      });
      await (srv.raw as any).ready;

      try {
        const sock = net.connect(srv.port, '127.0.0.1', () => {
          sock.write(`GET /sse HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\n\r\n`);
        });
        await firstSent;
        await new Promise((r) => setTimeout(r, 20));
        // Abruptly disconnect client while stream is still waiting for a second chunk that never arrives
        sock.destroy();
        await new Promise((r) => setTimeout(r, 80));
        expect(readerCancelled).toBe(true);
      } finally {
        await srv.stop(true);
      }
    });

    it('[LOW] nodeDriver.openFile().slice(start, endExclusive) returns empty stream when endExclusive <= start', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bare-slice-'));
      const file = join(dir, 'sample.txt');
      writeFileSync(file, '0123456789');
      try {
        const fh = nodeDriver.openFile(file);
        const rEqual = await new Response(fh.slice(5, 5)).text();
        const rLess = await new Response(fh.slice(5, 2)).text();
        const rNormal = await new Response(fh.slice(2, 5)).text();
        expect(rEqual).toBe('');
        expect(rLess).toBe('');
        expect(rNormal).toBe('234');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('[LOW] nodeDriver.password.verify returns false for non-$argon2 hashes without throwing missing-peer error', async () => {
      expect(await nodeDriver.password.verify('pw', 'plain-garbage')).toBe(false);
      expect(await nodeDriver.password.verify('pw', '$unknown$abc$def')).toBe(false);
    });
  });

  describe('9. src/runtime/node-ws.ts (6 fixes)', () => {
    const VALID_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
    const makeSock = () => {
      const s: any = new EventEmitter();
      s.written = [] as Buffer[];
      s.destroyed = false;
      s.write = (b: any) => { s.written.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); return true; };
      s.end = (b?: any) => { if (b) s.written.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); s.destroyed = true; };
      s.destroy = () => { s.destroyed = true; };
      return s;
    };

    it('[HIGH] guards closed sockets from dispatching trailing frames in same chunk or subsequent data events', async () => {
      const server = new EventEmitter() as any;
      const received: any[] = [];
      const routes = new Map<string, any>([
        ['/ws', {
          message(ws: any, msg: any) {
            received.push(msg);
            ws.close(1000, 'done');
          }
        }]
      ]);
      attachNodeWebSocket(
        server,
        {
          routes,
          adapter: {
            open() {},
            message(ws, msg) { ws.data.message(ws, msg); },
            close() {}
          }
        },
        new Set(),
        true
      );

      const sock = makeSock();
      const twoFrames = Buffer.concat([
        buildMaskedFrame(true, 0x1, Buffer.from('first')),
        buildMaskedFrame(true, 0x1, Buffer.from('second-must-not-deliver'))
      ]);
      server.emit('upgrade', { method: 'GET', url: '/ws', headers: { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': VALID_KEY } }, sock, twoFrames);
      await new Promise((r) => setTimeout(r, 10));
      // Also emit trailing data event after close
      sock.emit('data', buildMaskedFrame(true, 0x1, Buffer.from('third-must-not-deliver')));
      expect(received).toEqual(['first']);
    });

    it('refuses a ping, pong or close with over 125 bytes, and a frame over the limit, before its payload is there', async () => {
      for (const [opcode, length, limit] of [[0x9, 126, undefined], [0xa, 60_000, undefined], [0x8, 126, undefined], [0x1, 1001, 1000], [0x0, 1001, 1000]] as Array<[number, number, number | undefined]>) {
        const server = new EventEmitter() as any;
        const routes = new Map<string, any>([['/ws', { message() {} }]]);
        attachNodeWebSocket(server, { routes, adapter: { open() {}, message() {}, close() {} } } as any, new Set(), true, undefined, limit);
        const sock = makeSock();
        server.emit('upgrade', { method: 'GET', url: '/ws', headers: { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': VALID_KEY } }, sock, Buffer.alloc(0));
        await new Promise((r) => setTimeout(r, 10));
        expect(sock.destroyed).toBe(false);
        // Only the header: 16 bits of length, and the mask
        sock.emit('data', Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 255, 1, 2, 3, 4]));
        const last: Buffer = sock.written.at(-1);
        expect([opcode, sock.destroyed, last.readUInt16BE(2)]).toEqual([opcode, true, opcode < 8 ? 1009 : 1002]);
      }
    });

    it('[HIGH] handles socket error during async __validateUpgrade without crashing and bails out when destroyed', async () => {
      const server = new EventEmitter() as any;
      let openCalled = false;
      let resolveValidate!: (v: any) => void;
      const routes = new Map<string, any>([
        ['/ws', {
          __validateUpgrade: () => new Promise((r) => { resolveValidate = r; }),
          open() { openCalled = true; }
        }]
      ]);
      attachNodeWebSocket(
        server,
        {
          routes,
          adapter: {
            open(ws) { ws.data.open?.(); },
            message() {},
            close() {}
          }
        },
        new Set(),
        true
      );

      const sock = makeSock();
      server.emit('upgrade', { url: '/ws', headers: { 'sec-websocket-key': VALID_KEY } }, sock, Buffer.alloc(0));
      // Emit error while __validateUpgrade is pending (would throw unhandled 'error' without temporary listener)
      expect(() => sock.emit('error', new Error('ECONNRESET'))).not.toThrow();
      expect(sock.destroyed).toBe(true);
      resolveValidate({ ok: true });
      await new Promise((r) => setTimeout(r, 15));
      expect(openCalled).toBe(false);
      expect(sock.written.length).toBe(0);
    });

    it('[MEDIUM] validates RFC 6455 close codes, UTF-8 text/close reasons, and caps fragment count at 1024', async () => {
      const runFrames = async (frames: Buffer[]) => {
        const server = new EventEmitter() as any;
        const closeCodes: number[] = [];
        const messages: any[] = [];
        attachNodeWebSocket(
          server,
          {
            routes: new Map([['/ws', {}]]),
            adapter: {
              open() {},
              message(_ws, m) { messages.push(m); },
              close(_ws, c) { closeCodes.push(c); }
            }
          },
          new Set(),
          true
        );
        const sock = makeSock();
        server.emit('upgrade', { url: '/ws', headers: { 'sec-websocket-key': VALID_KEY } }, sock, Buffer.alloc(0));
        await new Promise((r) => setTimeout(r, 5));
        for (const f of frames) sock.emit('data', f);
        return { closeCodes, messages, destroyed: sock.destroyed };
      };

      // Invalid close codes: 1005, 1006, 1015, 999, 5000 -> 1002
      for (const badCode of [1005, 1006, 1015, 999, 5000]) {
        const buf = Buffer.alloc(2);
        buf.writeUInt16BE(badCode, 0);
        const r = await runFrames([buildMaskedFrame(true, 0x8, buf)]);
        expect(r.closeCodes[0]).toBe(1002);
        expect(r.destroyed).toBe(true);
      }

      // Valid close code 3001
      const validCloseBuf = Buffer.concat([Buffer.from([0x0b, 0xb9]), Buffer.from('ok')]);
      expect((await runFrames([buildMaskedFrame(true, 0x8, validCloseBuf)])).closeCodes[0]).toBe(3001);

      // Invalid UTF-8 in text frame -> 1007
      const badUtf8 = Buffer.from([0xff, 0xfe]);
      const rBadText = await runFrames([buildMaskedFrame(true, 0x1, badUtf8)]);
      expect(rBadText.closeCodes[0]).toBe(1007);
      expect(rBadText.messages.length).toBe(0);

      // Invalid UTF-8 in fragmented text frame -> 1007
      const rBadFrag = await runFrames([
        buildMaskedFrame(false, 0x1, Buffer.from([0xc3])),
        buildMaskedFrame(true, 0x0, Buffer.from([0x28])) // invalid continuation byte
      ]);
      expect(rBadFrag.closeCodes[0]).toBe(1007);

      // Invalid UTF-8 in close reason -> 1007
      const badCloseReason = Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from([0xff, 0xfe])]);
      expect((await runFrames([buildMaskedFrame(true, 0x8, badCloseReason)])).closeCodes[0]).toBe(1007);

      // >1024 zero-byte continuation fragments DoS -> 1009
      const fragFrames: Buffer[] = [buildMaskedFrame(false, 0x1, Buffer.alloc(0))];
      for (let i = 0; i < 1025; i++) {
        fragFrames.push(buildMaskedFrame(false, 0x0, Buffer.alloc(0)));
      }
      const rDos = await runFrames(fragFrames);
      expect(rDos.closeCodes[0]).toBe(1009);
      expect(rDos.destroyed).toBe(true);
    });

    it('[LOW] validates RFC 6455 §4.2.1 opening handshake (method, upgrade token, version 13 -> 426, 16-byte key)', async () => {
      const server = new EventEmitter() as any;
      attachNodeWebSocket(
        server,
        {
          routes: new Map([['/ws', {}]]),
          adapter: { open() {}, message() {}, close() {} }
        },
        new Set(),
        true
      );

      const attempt = async (req: any) => {
        const sock = makeSock();
        server.emit('upgrade', req, sock, Buffer.alloc(0));
        await new Promise((r) => setTimeout(r, 5));
        return { firstWrite: sock.written[0]?.toString() ?? '', destroyed: sock.destroyed };
      };

      // Non-GET method -> 400
      const rMethod = await attempt({ method: 'POST', url: '/ws', headers: { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': VALID_KEY } });
      expect(rMethod.firstWrite).toContain('400 Bad Request');

      // Wrong upgrade header -> 400
      const rUp = await attempt({ method: 'GET', url: '/ws', headers: { upgrade: 'h2c', 'sec-websocket-version': '13', 'sec-websocket-key': VALID_KEY } });
      expect(rUp.firstWrite).toContain('400 Bad Request');

      // Wrong version -> 426 Upgrade Required + Sec-WebSocket-Version: 13
      const rVer = await attempt({ method: 'GET', url: '/ws', headers: { upgrade: 'websocket', 'sec-websocket-version': '8', 'sec-websocket-key': VALID_KEY } });
      expect(rVer.firstWrite).toContain('426 Upgrade Required');
      expect(rVer.firstWrite).toContain('Sec-WebSocket-Version: 13');

      // Non-16-byte key -> 400
      const rKey = await attempt({ method: 'GET', url: '/ws', headers: { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'c2hvcnQ=' } });
      expect(rKey.firstWrite).toContain('400 Bad Request');
    });
  });

  describe('10. src/runtime/uws.ts (5 fixes)', () => {
    it('[HIGH] copies WS binary ArrayBuffer synchronously to prevent UAF corruption in async handlers', async () => {
      const { mockModule, getWs } = makeMockUws();
      let seenAfterDelay: number[] = [];
      const wsRoutes = new Map<string, any>([
        ['/bin', {
          async message(_ws: any, msg: Uint8Array) {
            await new Promise((r) => setTimeout(r, 15));
            seenAfterDelay = Array.from(msg);
          }
        }]
      ]);
      const handle = serveUws({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 1024,
        fetch: () => new Response('ok'),
        ws: {
          routes: wsRoutes,
          adapter: {
            open() {},
            message(ws, msg) { ws.data.message(ws, msg); },
            close() {},
            drain() {}
          }
        }
      }, mockModule);

      try {
        const wsCfg = getWs()!;
        const ud = { handler: wsRoutes.get('/bin'), wrapped: null };
        const mockWs = { getUserData: () => ud };
        const sourceAb = new ArrayBuffer(4);
        const view = new Uint8Array(sourceAb);
        view.set([10, 20, 30, 40]);

        wsCfg.message(mockWs, sourceAb, true);
        // Simulate uWS immediately overwriting/freeing ArrayBuffer memory after callback returns
        view.set([0, 0, 0, 0]);

        await new Promise((r) => setTimeout(r, 30));
        expect(seenAfterDelay).toEqual([10, 20, 30, 40]);
      } finally {
        handle.stop(true);
      }
    });

    it('[HIGH] Tier 1 sets https:// under TLS, rejects invalid/duplicate Host with 400, and supports delegated (ctx) => helper(ctx) handlers', () => {
      const { mockModule, routes, makeRes, makeReq } = makeMockUws();
      const delegatedHelper = (c: any) => ({
        url: c.req.url,
        hdr: c.getHeader('x-auth'),
        q: c.query.tag,
        ip: c.ip
      });
      const handle = serveUws({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 1024,
        tls: { key: 'k', cert: 'c' },
        fetch: () => new Response('ok'),
        uwsRoutes: [
          {
            method: 'GET',
            path: '/delegated',
            paramNames: [],
            isPureStaticString: false,
            isTrulyZeroArg: false,
            rawHandler: (ctx: any) => delegatedHelper(ctx)
          }
        ]
      }, mockModule);

      try {
        // Delegated handler sees https:// URL, headers, query, and peer IP
        const resOk = makeRes();
        routes.get['/delegated']!(
          resOk,
          makeReq('GET', '/delegated', 'tag=v2', [['host', 'secure.example.com'], ['x-auth', 'tok-9']])
        );
        expect(JSON.parse(resOk._result().body)).toEqual({
          url: 'https://secure.example.com/delegated?tag=v2',
          hdr: 'tok-9',
          q: 'v2',
          ip: '198.51.100.9'
        });

        // Duplicate Host header in Tier 1 -> 400
        const resDup = makeRes();
        routes.get['/delegated']!(
          resDup,
          makeReq('GET', '/delegated', '', [['host', 'a.com'], ['host', 'b.com']])
        );
        expect(resDup._result().status).toContain('400');

        // Invalid Host header in Tier 1 -> 400
        const resBad = makeRes();
        routes.get['/delegated']!(
          resBad,
          makeReq('GET', '/delegated', '', [['host', 'evil.com/pwn?x=1#']])
        );
        expect(resBad._result().status).toContain('400');
      } finally {
        handle.stop(true);
      }
    });

    it('[MEDIUM] writeWebResponseToUws cancels active reader immediately when res.onAborted fires', async () => {
      const { mockModule, getAny, makeRes, makeReq } = makeMockUws();
      let streamCancelled = false;
      const handle = serveUws({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 1024,
        fetch() {
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(new TextEncoder().encode('data: 1\n\n'));
            },
            cancel() {
              streamCancelled = true;
            }
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }
      }, mockModule);

      try {
        const res = makeRes();
        getAny()!(res, makeReq('GET', '/sse', '', [['host', 'localhost']]));
        await new Promise((r) => setTimeout(r, 15));
        expect(streamCancelled).toBe(false);
        // Trigger client disconnect while reader.read() is still pending for chunk 2
        res._triggerAbort();
        await new Promise((r) => setTimeout(r, 15));
        expect(streamCancelled).toBe(true);
      } finally {
        handle.stop(true);
      }
    });

    it('[MEDIUM] & [LOW] Tier 2 maps OPTIONS * to /, rejects non-/ paths with 400, and respects maxRequestBodySize: 0', async () => {
      const { mockModule, getAny, makeRes, makeReq } = makeMockUws();
      const seenUrls: string[] = [];
      const handle = serveUws({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 0,
        fetch(req) {
          seenUrls.push(`${req.method} ${req.url}`);
          return new Response('ok');
        }
      }, mockModule);

      try {
        const anyFn = getAny()!;

        // OPTIONS * -> mapped to /
        const rOpt = makeRes();
        anyFn(rOpt, makeReq('OPTIONS', '*', '', [['host', 'example.com']]));
        rOpt._pushData(Buffer.alloc(0), true);
        await new Promise((r) => setTimeout(r, 15));
        expect(seenUrls).toContain('OPTIONS http://example.com/');

        // Non-/ path on GET -> 400
        const rBadPath = makeRes();
        anyFn(rBadPath, makeReq('GET', '*', '', [['host', 'example.com']]));
        expect(rBadPath._result().status).toContain('400');

        const rBadPath2 = makeRes();
        anyFn(rBadPath2, makeReq('GET', 'evil.com/admin', '', [['host', 'example.com']]));
        expect(rBadPath2._result().status).toContain('400');

        // maxRequestBodySize: 0 rejects even a 1-byte POST body with 413 (not defaulted to 10MB)
        const rZeroLimit = makeRes();
        anyFn(rZeroLimit, makeReq('POST', '/submit', '', [['host', 'example.com']]));
        rZeroLimit._pushData(Buffer.from('x'), true);
        expect(rZeroLimit._result().status).toBe('413 Payload Too Large');
      } finally {
        handle.stop(true);
      }
    });
  });
});
