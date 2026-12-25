import { authorizeWsUpgrade } from '../src/core/ws-adapter';
import { describe, it, expect } from 'bun:test';
import { EventEmitter } from 'node:events';
import { startCluster } from '../src/core/cluster';
import { attachNodeWebSocket } from '../src/runtime/node-ws';
import { wrapWsHandlerWithValidation, wrapDenoWsFetch } from '../src/core/ws-adapter';
import { createInMemoryWsClient, createNetworkWsClient } from '../src/client/ws';
import { createOtlpExporter } from '../src/utils/otel';
import { handle as cfPagesHandle } from '../src/adapters/cloudflare-pages';
import { handle as netlifyHandle } from '../src/adapters/netlify';

function buildMaskedFrame(fin: boolean, opcode: number, payload: Uint8Array, mask = [0x11, 0x22, 0x33, 0x44]): Buffer {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = payload.byteLength;
  let header: number[];
  if (len < 126) {
    header = [b0, 0x80 | len, ...mask];
  } else {
    header = [b0, 0x80 | 126, (len >> 8) & 0xff, len & 0xff, ...mask];
  }
  const out = Buffer.alloc(header.length + len);
  Buffer.from(header).copy(out, 0);
  for (let i = 0; i < len; i++) out[header.length + i] = payload[i]! ^ mask[i % 4]!;
  return out;
}

describe('Phase 7: Core Runtime, Cluster, WS Client & Adapter Production Coverage', () => {
  describe('1. cluster.ts Multi-Worker Bun & Node IPC Drain (Mocked Spawn/Fork)', () => {
    it('spawns and gracefully drains Bun multi-worker cluster with SIGTERM & SIGKILL fallback', async () => {
      const bunGlobal = (globalThis as any).Bun;
      const runWithMock = async (setup: (spawnFn: any) => () => void) => {
        const kills: string[] = [];
        const exits: Array<ReturnType<typeof setTimeout>> = [];
        const restore = setup((_cmd: string[], opts: any) => {
          setImmediate(() => opts.ipc({ type: 'BARE_WORKER_READY' }));
          return {
            send: () => {},
            kill: (sig: string) => {
              kills.push(sig);
              if (sig === 'SIGTERM') exits.push(setTimeout(() => opts.onExit(null, 0, null), 140));
            }
          };
        });
        try {
          let stopped = false;
          const handle = await startCluster(
            { listen: () => {}, stop: async () => { stopped = true; } },
            'bun',
            3001,
            2,
            '127.0.0.1',
            { drainTimeoutMs: 100 }
          );
          expect(handle.workers).toBe(2);
          await handle.stop();
          expect(stopped).toBe(true);
          expect(kills).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL', 'SIGKILL']);
        } finally {
          for (const t of exits) clearTimeout(t);
          restore();
        }
      };

      if (!bunGlobal) {
        await runWithMock((spawnFn) => {
          (globalThis as any).Bun = { spawn: spawnFn };
          return () => { delete (globalThis as any).Bun; };
        });
      } else {
        const origSpawn = bunGlobal.spawn;
        await runWithMock((spawnFn) => {
          bunGlobal.spawn = spawnFn;
          return () => { bunGlobal.spawn = origSpawn; };
        });
      }
    });

    it('forks Node cluster workers and sends DRAIN_REQUEST IPC or SIGTERM/SIGKILL on stop()', async () => {
      const clusterMod: any = await import('node:cluster');
      const cluster = clusterMod.default ?? clusterMod;
      const origFork = cluster.fork;
      const sentMsgs: any[] = [];
      const killed: string[] = [];
      const timers: Array<ReturnType<typeof setTimeout>> = [];

      let forkIdx = 0;
      cluster.fork = () => {
        forkIdx++;
        const w: any = new EventEmitter();
        setImmediate(() => w.emit('message', { type: 'BARE_WORKER_READY' }));
        if (forkIdx === 1) {
          // Worker 1: connected, responds to DRAIN_REQUEST by exiting
          w.isDead = () => false;
          w.isConnected = () => true;
          w.send = (msg: any) => {
            sentMsgs.push(msg);
            timers.push(setTimeout(() => w.emit('exit'), 5));
          };
          w.kill = (sig: string) => { killed.push(sig); };
        } else {
          // Worker 2: disconnected -> gets SIGTERM, doesn't exit until after drainTimeoutMs -> gets SIGKILL
          w.isDead = () => false;
          w.isConnected = () => false;
          w.kill = (sig: string) => {
            killed.push(sig);
            if (sig === 'SIGTERM') timers.push(setTimeout(() => w.emit('exit'), 140));
          };
        }
        return w;
      };

      try {
        const handle = await startCluster(
          { listen: () => {}, stop: async () => {} },
          'node',
          4001,
          2,
          '127.0.0.1',
          { drainTimeoutMs: 100 }
        );
        expect(handle.workers).toBe(2);
        await handle.stop();
        expect(sentMsgs).toEqual([{ type: 'DRAIN_REQUEST' }]);
        expect(killed).toContain('SIGTERM');
        expect(killed).toContain('SIGKILL');
      } finally {
        for (const t of timers) clearTimeout(t);
        cluster.fork = origFork;
      }
    });
  });

  describe('2. node-ws.ts 16-bit Frames, Send Text/Binary, Close, Error & Upgrade Rejections', () => {
    it('handles 404/400 upgrade rejection, 16-bit frame payload, server send(str/bin), client close frame, and socket error', async () => {
      const server = new EventEmitter();
      const activeSockets = new Set<any>();
      const events: string[] = [];
      let capturedWs: any = null;

      const wsMap = new Map<string, any>([
        [
          '/room',
          {
            __validateUpgrade: async (url: string) =>
              url.includes('ok=1') ? { ok: true, query: { ok: '1' } } : { ok: false, code: 'BAD_Q' },
            open: (ws: any) => { capturedWs = ws; events.push('open'); },
            message: (_ws: any, msg: any) => { events.push(`msg:${typeof msg === 'string' ? msg.length : 'bin'}`); },
            close: (_ws: any, code: number) => { events.push(`close:${code}`); }
          }
        ]
      ]);

      attachNodeWebSocket(
        server,
        {
          routes: wsMap,
          adapter: {
            open: (ws: any) => ws.data?.open?.(ws),
            message: (ws: any, msg: any) => ws.data?.message?.(ws, msg),
            close: (ws: any, code: number, reason: string) => ws.data?.close?.(ws, code, reason)
          }
        },
        activeSockets,
        true
      );

      const makeSock = () => {
        const s: any = new EventEmitter();
        s.written = [] as Buffer[];
        s.destroyed = false;
        s.write = (b: any) => { s.written.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); return true; };
        s.end = (b?: any) => { if (b) s.written.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); };
        s.destroy = () => { s.destroyed = true; };
        return s;
      };

      // 1. 404 unmatched route
      const s404 = makeSock();
      server.emit('upgrade', { url: '/missing', headers: {} }, s404, Buffer.alloc(0));
      await new Promise((r) => setTimeout(r, 0));
      expect(s404.written[0].toString()).toContain('404 Not Found');

      // 2. 400 failed __validateUpgrade
      const s400 = makeSock();
      server.emit('upgrade', { url: '/room', headers: {} }, s400, Buffer.alloc(0));
      await new Promise((r) => setTimeout(r, 0));
      expect(s400.written[0].toString()).toContain('400 Bad Request');

      // 3. Valid upgrade + 16-bit (200B) text frame + server send(text & binary) + client close frame (0x8)
      const sOk = makeSock();
      server.emit(
        'upgrade',
        { url: '/room?ok=1', headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } },
        sOk,
        Buffer.alloc(0)
      );
      await new Promise((r) => setTimeout(r, 0));
      expect(capturedWs).not.toBeNull();

      // Server sends 200-byte text and 200-byte binary frame (exercises 16-bit buildWsFrame)
      capturedWs.send('a'.repeat(200));
      capturedWs.send(new Uint8Array(200));

      // Client sends 200-byte masked text frame (exercises payloadLen === 126 decode)
      sOk.emit('data', buildMaskedFrame(true, 0x1, Buffer.from('b'.repeat(200))));
      // Client sends Close frame (code 1001, "bye")
      const closePayload = Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('bye')]);
      sOk.emit('data', buildMaskedFrame(true, 0x8, closePayload));

      expect(events).toContain('open');
      expect(events).toContain('msg:200');
      expect(events).toContain('close:1001');

      // 4. Socket error event triggers close(1006)
      const sErr = makeSock();
      server.emit(
        'upgrade',
        { url: '/room?ok=1', headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } },
        sErr,
        Buffer.alloc(0)
      );
      await new Promise((r) => setTimeout(r, 0));
      sErr.emit('error', new Error('EPIPE'));
      expect(events).toContain('close:1006');
    });
  });

  describe('3. ws-adapter.ts Async Validation & Error Isolation', () => {
    it('handles async/throwing body, query, and headers validators + wrapDenoWsFetch async upgrade & HTTP fallback', async () => {
      const errs: string[] = [];
      const msgs: any[] = [];
      const asyncStd = (mode: 'ok' | 'fail' | 'throw' | 'reject') => ({
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (val: any) => {
            if (mode === 'throw') throw new Error('sync-boom');
            if (mode === 'reject') return Promise.reject(new Error('async-boom'));
            if (mode === 'fail') return Promise.resolve({ issues: [{ message: 'nope' }] });
            return Promise.resolve({ value: val });
          }
        }
      });

      const hAsyncFail = wrapWsHandlerWithValidation({
        body: asyncStd('fail') as any,
        query: asyncStd('fail') as any,
        headers: asyncStd('fail') as any,
        onValidationError: (_ws, e) => { errs.push(e.code); },
        message: (_ws, d) => { msgs.push(d); }
      });
      await hAsyncFail.message!({} as any, JSON.stringify({ a: 1 }));
      expect(errs).toContain('WS_VALIDATION_FAILED');
      expect(await hAsyncFail.__validateUpgrade!('http://localhost/ws?a=1')).toMatchObject({ ok: false, code: 'WS_QUERY_INVALID' });

      const hReject = wrapWsHandlerWithValidation({
        body: asyncStd('reject') as any,
        query: asyncStd('reject') as any,
        onValidationError: (_ws, e) => { errs.push(e.code); },
        message: () => {}
      });
      await hReject.message!({} as any, JSON.stringify({ a: 1 }));
      expect(await hReject.__validateUpgrade!('http://localhost/ws?a=1')).toMatchObject({ ok: false, code: 'WS_QUERY_INVALID' });

      const hAsyncHeaders = wrapWsHandlerWithValidation({
        query: asyncStd('ok') as any,
        headers: asyncStd('ok') as any,
        message: () => {}
      });
      const wsMap = new Map<string, any>([['/async-ws', hAsyncHeaders]]);
      const denoFetch = wrapDenoWsFetch(
        wsMap,
        () => ({ socket: { send: () => {} } as any, response: new Response(null, { status: 200 }) }),
        () => new Response('normal-http')
      );

      const upRes = await denoFetch(new Request('http://localhost/async-ws?x=1', { headers: { upgrade: 'websocket' } }));
      expect(upRes.status).toBe(200);

      // Non-upgrade request falls through to compiledFetch
      const httpRes = await denoFetch(new Request('http://localhost/normal'));
      expect(await httpRes.text()).toBe('normal-http');
    });
  });

  describe('4. client/ws.ts In-Memory & Network WebSocket Client', () => {
    it('covers createInMemoryWsClient throwing upgrade & raw JSON fallback and createNetworkWsClient lifecycle', async () => {
      // 1. In-memory client with throwing __validateUpgrade
      const fakeApp = {
        _authorizeWs: (m: any, req: Request) => authorizeWsUpgrade(m, req),
        wsRoutes: new Map<string, any>([
          [
            '/boom',
            {
              __validateUpgrade: async () => { throw new Error('upgrade crash'); },
              message: (ws: any, d: any) => ws.send(d)
            }
          ]
        ])
      };
      const c1 = createInMemoryWsClient(fakeApp, 'http://localhost/boom');
      const closeInfo = await new Promise<{ code: number; reason: string }>((resolve) => {
        c1.onClose((code, reason) => resolve({ code, reason }));
      });
      expect(closeInfo.code).toBe(1008);

      // 2. Network client with mocked global WebSocket
      const origWs = globalThis.WebSocket;
      let lastInstance: any = null;
      (globalThis as any).WebSocket = class MockWebSocket {
        url: string;
        readyState = 1;
        sent: any[] = [];
        onmessage: any;
        onopen: any;
        onclose: any;
        onerror: any;
        constructor(url: string) {
          this.url = url;
          lastInstance = this;
        }
        send(d: any) { this.sent.push(d); }
        close(code?: number, reason?: string) {
          this.readyState = 3;
          this.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
        }
      };

      try {
        const netClient = createNetworkWsClient('https://api.barejs.dev/ws');
        expect(lastInstance.url).toBe('wss://api.barejs.dev/ws');
        expect(netClient.readyState).toBe(1);

        let opened = false;
        const received: any[] = [];
        const closed: number[] = [];
        const offOpen = netClient.onOpen(() => { opened = true; });
        const offMsg = netClient.onMessage((m) => { received.push(m); });
        const offClose = netClient.onClose((code) => { closed.push(code); });

        lastInstance.onopen();
        lastInstance.onmessage({ data: '{"ok":true}' });
        lastInstance.onmessage({ data: '{invalid-json}' });
        netClient.send({ hi: 1 });
        expect(opened).toBe(true);
        expect(received).toEqual([{ ok: true }, '{invalid-json}']);
        expect(lastInstance.sent).toEqual(['{"hi":1}']);

        // Trigger onerror when not open -> emits 1006 close
        lastInstance.readyState = 3;
        lastInstance.onerror();
        await new Promise((r) => setTimeout(r, 5));
        expect(closed).toEqual([1006]);

        offOpen();
        offMsg();
        offClose();
        netClient.close(1000, 'done');
      } finally {
        (globalThis as any).WebSocket = origWs;
      }
    });
  });

  describe('5. utils/otel.ts & Cloudflare Pages / Netlify Adapters', () => {
    it('handles OTLP flushIntervalMs timer, batchSize auto-flush, HTTP/network errors, and stop()', async () => {
      const errors: any[] = [];
      let callCount = 0;
      const exp = createOtlpExporter({
        url: 'http://otel.test/v1/traces',
        batchSize: 2,
        flushIntervalMs: 25,
        onError: (e) => { errors.push(e); },
        fetchImpl: (async () => {
          callCount++;
          if (callCount === 1) return new Response('bad', { status: 503 });
          throw new Error('network down');
        }) as any
      });

      const mkSpan = (name: string) => ({
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: '0123456789abcdef',
        name,
        method: 'GET',
        path: '/',
        status: 200,
        startTimeMs: Date.now(),
        durationMs: 1
      });

      // 2 spans hit batchSize -> triggers HTTP 503 error
      exp.record(mkSpan('s1'));
      exp.record(mkSpan('s2'));
      await new Promise((r) => setTimeout(r, 15));

      // 1 span triggers periodic flushIntervalMs -> triggers network throw
      exp.record(mkSpan('s3'));
      await new Promise((r) => setTimeout(r, 45));
      await exp.stop();

      expect(errors.length).toBeGreaterThanOrEqual(2);
      expect(exp.buffered).toBe(0);
    });

    it('invokes waitUntil & passThroughOnException on cloudflare-pages and netlify adapters', async () => {
      let cfWaitCalled = false;
      const cfHandler = cfPagesHandle({
        fetch: (_req, _env, execCtx) => {
          execCtx.waitUntil(Promise.resolve());
          execCtx.passThroughOnException();
          return new Response('cf-ok');
        }
      });
      const rCf = await cfHandler({
        request: new Request('http://localhost/cf'),
        env: {},
        params: {},
        data: {},
        waitUntil: () => { cfWaitCalled = true; },
        next: async () => new Response()
      });
      expect(await rCf.text()).toBe('cf-ok');
      expect(cfWaitCalled).toBe(true);

      let netWaitCalled = false;
      const netHandler = netlifyHandle({
        fetch: (_req, _ctx, execCtx) => {
          execCtx?.waitUntil(Promise.resolve());
          return new Response('net-ok');
        }
      });
      const rNet = await netHandler(new Request('http://localhost/net'), {
        waitUntil: () => { netWaitCalled = true; }
      });
      expect(await rNet.text()).toBe('net-ok');
      expect(netWaitCalled).toBe(true);
    });
  });
});
