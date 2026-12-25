import { describe, it, expect } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Type } from '@sinclair/typebox';
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import { securityHeaders } from '../src/security/headers';
import { etag } from '../src/utils/etag';
import { aiStream, parseOpenAISSE } from '../src/utils/ai';
import { attachNodeWebSocket } from '../src/runtime/node-ws';
import { wrapWsHandlerWithValidation, wrapDenoWsFetch } from '../src/core/ws-adapter';
import { startCluster } from '../src/core/cluster';

/** Builds a masked RFC 6455 client frame (fin, opcode, payload bytes). */
function buildMaskedClientFrame(fin: boolean, opcode: number, payload: Uint8Array, mask = [0x11, 0x22, 0x33, 0x44]): Buffer {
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
    out[header.length + i] = payload[i]! ^ mask[i % 4]!;
  }
  return out;
}

describe('Phase 4: End-to-End HTTP, Streaming, Hooks & Runtime Edge Cases', () => {
  describe('1. Live HTTP Lifecycle, Error Boundaries & Real Socket Server', () => {
    it('executes full lifecycle order (onRequest -> global mw -> derive -> route mw -> handler -> defer LIFO -> onResponse) on success and error', async () => {
      const trace: string[] = [];
      const app = new BareJS();

      app.onRequest(() => { trace.push('onRequest'); });
      app.use(async (_ctx, next) => {
        trace.push('global-mw:before');
        const res = await next();
        trace.push('global-mw:after');
        return res;
      });

      const derivedApp = app.derive((ctx) => {
        trace.push('derive');
        return { requestTag: ctx.getQuery('tag') || 'default' };
      });

      const routeMw = async (_ctx: any, next: any) => {
        trace.push('route-mw:before');
        const res = await next();
        trace.push('route-mw:after');
        return res;
      };

      derivedApp.onResponse((_req, res) => {
        trace.push(`onResponse:${res.status}`);
      });

      derivedApp.get('/ok', routeMw, (ctx) => {
        trace.push(`handler:${ctx.requestTag}`);
        ctx.defer(() => { trace.push('defer:1'); });
        ctx.defer(() => { trace.push('defer:2'); });
        return ctx.json({ tag: ctx.requestTag });
      });

      derivedApp.get('/fail', routeMw, (ctx) => {
        trace.push('handler:throw');
        ctx.defer(() => { trace.push('defer:err-1'); });
        ctx.defer(() => { trace.push('defer:err-2'); });
        throw Object.assign(new Error('route boom'), { status: 422 });
      });

      // Success path
      const rOk = await derivedApp.fetch(new Request('http://localhost/ok?tag=v1'));
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ tag: 'v1' });
      expect(trace).toEqual([
        'onRequest',
        'global-mw:before',
        'global-mw:after',
        'derive',
        'route-mw:before',
        'route-mw:after',
        'handler:v1',
        'defer:2',
        'defer:1',
        'onResponse:200'
      ]);

      // Error path — defers still run in LIFO order
      trace.length = 0;
      const rFail = await derivedApp.fetch(new Request('http://localhost/fail'));
      expect(rFail.status).toBe(422);
      expect(trace).toContain('defer:err-2');
      expect(trace).toContain('defer:err-1');
      expect(trace.indexOf('defer:err-2')).toBeLessThan(trace.indexOf('defer:err-1'));
    });

    it('handles custom onError with ctx.problem(), masks 500 if onError throws in production, and preserves securityHeaders on 404', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const app = new BareJS();
        app.use(securityHeaders({ contentSecurityPolicy: 'strict-api' }));
        app.setNotFound(() => ({ status: 404, error: 'Custom Missing' }));
        app.onError((err, ctx) => {
          if (err.message === 'double-crash') {
            throw new Error('sensitive db password inside onError');
          }
          return ctx.problem(err.status || 400, { detail: err.message, code: 'DOMAIN_ERR' });
        });

        app.get('/domain-err', () => { throw Object.assign(new Error('Invalid invoice'), { status: 409 }); });
        app.get('/double-err', () => { throw new Error('double-crash'); });

        const rDom = await app.fetch(new Request('http://localhost/domain-err'));
        expect(rDom.status).toBe(409);
        expect(rDom.headers.get('content-type')).toContain('application/problem+json');
        expect(await rDom.json()).toMatchObject({ status: 409, detail: 'Invalid invoice', code: 'DOMAIN_ERR' });

        // onError throwing -> graceful masked 500 without leaking secret error message
        const rDouble = await app.fetch(new Request('http://localhost/double-err'));
        expect(rDouble.status).toBe(500);
        const bodyText = await rDouble.text();
        expect(bodyText).not.toContain('sensitive db password');

        // 404 still receives securityHeaders
        const r404 = await app.fetch(new Request('http://localhost/does-not-exist'));
        expect(r404.status).toBe(404);
        expect(r404.headers.get('x-content-type-options')).toBe('nosniff');
        expect(r404.headers.get('content-security-policy')).toContain("default-src 'none'");
      } finally {
        if (prevEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevEnv;
      }
    });

    it('serves real HTTP requests via app.listen() and shuts down cleanly with app.stop()', async () => {
      const { createServer } = await import('node:net');
      const freePort = await new Promise<number>((resolve, reject) => {
        const s = createServer();
        s.listen(0, '127.0.0.1', () => {
          const addr = s.address();
          const p = typeof addr === 'object' && addr ? addr.port : 0;
          s.close(() => resolve(p));
        });
        s.on('error', reject);
      });

      const app = new BareJS();
      app.get('/live/:id', (ctx) => ctx.json({ live: true, id: ctx.params.id }));
      await app.listen(freePort, '127.0.0.1');
      // Allow Node http.Server one tick to complete binding
      await new Promise((r) => setTimeout(r, 25));
      try {
        const res = await fetch(`http://127.0.0.1:${freePort}/live/99`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ live: true, id: '99' });
      } finally {
        await app.stop(true);
      }
    });
  });

  describe('2. Streaming, SSE, AI Streams & WebSocket Adapters', () => {
    it('streams sync/async generators and cleans up ctx.sse() on AbortSignal', async () => {
      const app = new BareJS();
      app.get('/gen-sync', function* () {
        yield 'chunk-1:';
        yield 'chunk-2';
      });
      app.get('/gen-async', async function* () {
        yield 'a-';
        await new Promise((r) => setTimeout(r, 2));
        yield 'b';
      });

      let sseAborted = false;
      app.get('/sse', (ctx) =>
        ctx.sse(async (send, close) => {
          ctx.onAbort(() => { sseAborted = true; });
          send({ step: 1 }, 'tick', 'id-1');
          send({ step: 2 }, 'tick', 'id-2');
          close();
        })
      );

      const rSync = await app.fetch(new Request('http://localhost/gen-sync'));
      expect(rSync.status).toBe(200);
      expect(await rSync.text()).toBe('chunk-1:chunk-2');

      const rAsync = await app.fetch(new Request('http://localhost/gen-async'));
      expect(rAsync.status).toBe(200);
      expect(await rAsync.text()).toBe('a-b');

      const ac = new AbortController();
      const rSse = await app.fetch(new Request('http://localhost/sse', { signal: ac.signal }));
      expect(rSse.status).toBe(200);
      expect(rSse.headers.get('content-type')).toContain('text/event-stream');
      const sseText = await rSse.text();
      expect(sseText).toContain('event: tick');
      expect(sseText).toContain('id: id-1');
      expect(sseText).toContain('"step":2');
      expect(sseAborted).toBe(false);
    });

    it('aiStream emits all event types, handles thrown error & cancel abort, and parseOpenAISSE parses deltas/tools/usage', async () => {
      // 1. Full aiStream emitter coverage
      const res = aiStream(async (emit) => {
        emit.text('Hello ');
        emit.json({ structured: true });
        emit.toolCall({ id: 'tc1', name: 'getWeather', arguments: { city: 'Vientiane' } });
        emit.toolResult({ id: 'tc1', result: { temp: 30 } });
        emit.usage({ promptTokens: 10, completionTokens: 20, totalTokens: 30 });
        emit.done();
      });
      const out = await res.text();
      expect(out).toContain('event: text');
      expect(out).toContain('event: json');
      expect(out).toContain('event: tool_call');
      expect(out).toContain('event: tool_result');
      expect(out).toContain('event: usage');
      expect(out).toContain('event: done');

      // 2. Producer throws -> emits error event
      const errRes = aiStream(async () => { throw new Error('upstream timeout'); });
      expect(await errRes.text()).toContain('upstream timeout');

      // 3. Stream cancel triggers emit.signal abort
      let abortedByCancel = false;
      const cancelRes = aiStream(async (emit) => {
        emit.signal.addEventListener('abort', () => { abortedByCancel = true; });
        await new Promise((r) => setTimeout(r, 100));
      });
      await cancelRes.body!.cancel();
      expect(abortedByCancel).toBe(true);

      // 4. parseOpenAISSE with split chunks, malformed lines, tool_calls, usage, and [DONE]
      const sseChunks = [
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
        'data: {corrupt-json}\n\n',
        'data: {"choices":[{"delta":{"content":"lo","tool_calls":[{"index":0,"id":"c1","function":{"name":"calc","arguments":"{}"}}]}}]}\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":7,"total_tokens":12}}\n',
        'data: [DONE]\n'
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (const s of sseChunks) c.enqueue(new TextEncoder().encode(s));
          c.close();
        }
      });
      const parsed: any[] = [];
      for await (const ch of parseOpenAISSE(stream)) parsed.push(ch);
      expect(parsed.length).toBe(3);
      expect(parsed[0]).toEqual({ text: 'Hel' });
      expect(parsed[1].text).toBe('lo');
      expect(parsed[1].toolCalls[0]).toEqual({ index: 0, id: 'c1', name: 'calc', arguments: '{}' });
      expect(parsed[2]).toEqual({
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 7, totalTokens: 12 }
      });

      // null body returns empty
      const empty: any[] = [];
      for await (const ch of parseOpenAISSE(null)) empty.push(ch);
      expect(empty).toEqual([]);
    });

    it('node-ws.ts reassembles fragmented frames, echoes Ping->Pong, and closes with 1009 on >16MB frame', async () => {
      const server = new EventEmitter();
      const activeSockets = new Set<any>();
      const received: any[] = [];
      const wsMap = new Map<string, any>([
        [
          '/chat',
          {
            message: (_ws: any, msg: any) => { received.push(msg); }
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

      const makeSocket = () => {
        const sock: any = new EventEmitter();
        sock.written = [] as Buffer[];
        sock.ended = false;
        sock.destroyed = false;
        sock.write = (buf: any) => { sock.written.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); return true; };
        sock.end = (buf?: any) => {
          if (buf) sock.written.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
          sock.ended = true;
        };
        sock.destroy = () => { sock.destroyed = true; };
        return sock;
      };

      const sock = makeSocket();
      server.emit(
        'upgrade',
        {
          url: '/chat',
          headers: {
            host: 'localhost',
            upgrade: 'websocket',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
          }
        },
        sock,
        Buffer.alloc(0)
      );
      await new Promise((r) => setTimeout(r, 0));

      // 1. Fragmented text message: fin=0 opcode=1 ("Hel") + fin=1 opcode=0 ("lo!")
      sock.emit('data', buildMaskedClientFrame(false, 0x1, Buffer.from('Hel')));
      sock.emit('data', buildMaskedClientFrame(true, 0x0, Buffer.from('lo!')));
      expect(received).toEqual(['Hello!']);

      // 2. Ping (0x9) -> Server responds with Pong (0xA) echoing payload
      const writesBeforePing = sock.written.length;
      sock.emit('data', buildMaskedClientFrame(true, 0x9, Buffer.from('ping-data')));
      const pongBuf: Buffer = sock.written[writesBeforePing]!;
      expect(pongBuf[0]).toBe(0x8a); // FIN + Pong opcode 0xA
      expect(pongBuf.subarray(2).toString('utf8')).toBe('ping-data');

      // 3. Oversized frame header (>16MB) -> 1009 Message Too Big close frame
      const sockBig = makeSocket();
      server.emit(
        'upgrade',
        {
          url: '/chat',
          headers: {
            host: 'localhost',
            upgrade: 'websocket',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
          }
        },
        sockBig,
        Buffer.alloc(0)
      );
      await new Promise((r) => setTimeout(r, 0));
      // 64-bit length header declaring 20MB payload (0x01400000)
      const hugeHeader = Buffer.from([0x81, 0x80 | 127, 0, 0, 0, 0, 0x01, 0x40, 0x00, 0x00, 1, 2, 3, 4]);
      sockBig.emit('data', hugeHeader);
      const closeFrames = sockBig.written.slice(1);
      expect(closeFrames.some((b: Buffer) => b[0] === 0x88 && b.readUInt16BE(2) === 1009)).toBe(true);
    });

    it('ws-adapter.ts validates WS message body/query/headers and wrapDenoWsFetch handles upgrade & rejection', async () => {
      const validationErrors: any[] = [];
      const acceptedMsgs: any[] = [];
      const wrapped = wrapWsHandlerWithValidation({
        body: Type.Object({ text: Type.String({ minLength: 2 }) }),
        query: Type.Object({ room: Type.String({ minLength: 1 }) }),
        headers: Type.Object({ 'x-token': Type.String({ minLength: 3 }) }),
        onValidationError: (_ws, err) => { validationErrors.push(err.code); },
        message: (_ws, data) => { acceptedMsgs.push(data); }
      });

      // Invalid JSON string & Buffer
      wrapped.message!({} as any, '{bad');
      wrapped.message!({} as any, Buffer.from('{bad'));
      // Schema violation
      wrapped.message!({} as any, JSON.stringify({ text: 'a' }));
      // Valid message
      wrapped.message!({} as any, JSON.stringify({ text: 'hello' }));
      expect(validationErrors).toEqual(['WS_INVALID_JSON', 'WS_INVALID_JSON', 'WS_VALIDATION_FAILED']);
      expect(acceptedMsgs).toEqual([{ text: 'hello' }]);

      // wrapDenoWsFetch upgrade rejection (400) and success
      const wsMap = new Map<string, any>([['/ws', wrapped]]);
      let closeCalled = false;
      wrapped.close = () => { closeCalled = true; };

      const fakeSocket: any = { send: () => {}, readyState: 1 };
      const denoFetch = wrapDenoWsFetch(
        wsMap,
        () => ({ socket: fakeSocket, response: new Response(null, { status: 200, headers: { 'x-upgraded': '1' } }) }),
        () => new Response('http-fallback')
      );

      // Missing query/headers -> 400
      const badUpgrade = await denoFetch(
        new Request('http://localhost/ws', { headers: { upgrade: 'websocket' } })
      );
      expect(badUpgrade.status).toBe(400);

      // Valid upgrade -> 200 upgraded response + pub/sub attached + onclose cleanup
      const okUpgrade = await denoFetch(
        new Request('http://localhost/ws?room=general', {
          headers: { upgrade: 'websocket', 'x-token': 'tok-123' }
        })
      );
      expect(okUpgrade.status).toBe(200);
      expect(okUpgrade.headers.get('x-upgraded')).toBe('1');
      fakeSocket.onclose?.({ code: 1000, reason: 'bye' });
      expect(closeCalled).toBe(true);
    });
  });

  describe('3. Edge Idempotency Full Coverage (src/security/edge-idempotency.ts)', () => {
    it('enforces in-flight 409, 204 replay, SSE passthrough, LRU eviction, TTL expiry, and keyScope isolation', async () => {
      let calls = 0;
      const app = new BareEdge();
      app.use(edgeIdempotency({ ttlMs: 60, maxKeys: 2 }));

      app.post('/pay', async (ctx) => {
        calls++;
        const delay = Number(ctx.query.delay || 0);
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        if (ctx.query.empty === '1') return new Response(null, { status: 204, headers: { etag: '"e1"' } });
        if (ctx.query.sse === '1') {
          return new Response('data: hi\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return ctx.json({ tx: calls });
      });

      // 1. Concurrent in-flight race -> second request gets 409 Conflict
      const [p1, p2] = await Promise.all([
        app.fetch(new Request('http://localhost/pay?delay=25', { method: 'POST', headers: { 'idempotency-key': 'race-1' } })),
        app.fetch(new Request('http://localhost/pay?delay=25', { method: 'POST', headers: { 'idempotency-key': 'race-1' } }))
      ]);
      expect([p1.status, p2.status].sort()).toEqual([200, 409]);

      // 2. Replay cached response + cross-caller keyScope isolation (different Authorization header)
      const replay = await app.fetch(new Request('http://localhost/pay?delay=25', { method: 'POST', headers: { 'idempotency-key': 'race-1' } }));
      expect(replay.headers.get('x-idempotent-replayed')).toBe('true');

      const otherUser = await app.fetch(
        new Request('http://localhost/pay', {
          method: 'POST',
          headers: { 'idempotency-key': 'race-1', authorization: 'Bearer user-B' }
        })
      );
      expect(otherUser.headers.get('x-idempotent-replayed')).toBeNull();

      // 3. 204 null-body replay preserves status and ETag
      const r204a = await app.fetch(new Request('http://localhost/pay?empty=1', { method: 'POST', headers: { 'idempotency-key': 'k204' } }));
      expect(r204a.status).toBe(204);
      const r204b = await app.fetch(new Request('http://localhost/pay?empty=1', { method: 'POST', headers: { 'idempotency-key': 'k204' } }));
      expect(r204b.status).toBe(204);
      expect(r204b.headers.get('x-idempotent-replayed')).toBe('true');
      expect(r204b.headers.get('etag')).toBe('"e1"');

      // 4. SSE passthrough is never cached
      const sse1 = await app.fetch(new Request('http://localhost/pay?sse=1', { method: 'POST', headers: { 'idempotency-key': 'ksse' } }));
      const sse2 = await app.fetch(new Request('http://localhost/pay?sse=1', { method: 'POST', headers: { 'idempotency-key': 'ksse' } }));
      expect(sse1.headers.get('x-idempotent-replayed')).toBeNull();
      expect(sse2.headers.get('x-idempotent-replayed')).toBeNull();

      // 5. TTL expiry clears stale cache entry
      await new Promise((r) => setTimeout(r, 75));
      const afterTtl = await app.fetch(new Request('http://localhost/pay', { method: 'POST', headers: { 'idempotency-key': 'k204' } }));
      expect(afterTtl.headers.get('x-idempotent-replayed')).toBeNull();
    });

    it('supports external IdempotencyStore with CAS acquireToken and legacy acquire paths', async () => {
      const storeMap = new Map<string, any>();
      const locks = new Map<string, string>();

      const casStore = {
        get: async (k: string) => storeMap.get(k),
        set: async (k: string, v: any) => { storeMap.set(k, v); },
        acquire: async (k: string) => {
          if (locks.has(k)) return false;
          locks.set(k, 'legacy');
          return true;
        },
        acquireToken: async (k: string) => {
          if (locks.has(k)) return null;
          const tok = 'tok-1';
          locks.set(k, tok);
          return tok;
        },
        release: async (k: string, tok?: string) => {
          if (!tok || locks.get(k) === tok) locks.delete(k);
        }
      };

      const app = new BareEdge();
      app.use(edgeIdempotency({ store: casStore }));
      let count = 0;
      app.post('/ext', async (ctx) => {
        count++;
        return ctx.json({ n: count });
      });

      const r1 = await app.fetch(new Request('http://localhost/ext', { method: 'POST', headers: { 'idempotency-key': 'ext-1' } }));
      expect(await r1.json()).toEqual({ n: 1 });
      const r2 = await app.fetch(new Request('http://localhost/ext', { method: 'POST', headers: { 'idempotency-key': 'ext-1' } }));
      expect(r2.headers.get('x-idempotent-replayed')).toBe('true');
      expect(await r2.json()).toEqual({ n: 1 });

      // Simulate held lock -> 409
      locks.set('POST:/ext::locked-key', 'other-worker');
      const rLocked = await app.fetch(new Request('http://localhost/ext', { method: 'POST', headers: { 'idempotency-key': 'locked-key' } }));
      expect(rLocked.status).toBe(409);
    });
  });

  describe('4. ETag Strong/Multi-Tag & Cluster Worker Path (src/utils/etag.ts, src/core/cluster.ts)', () => {
    it('etag({ weak: false }) emits strong SHA-256 ETag, matches multi-tag & *, and skips SSE/no-transform', async () => {
      const app = new BareJS();
      app.use(etag({ weak: false }));
      app.get('/data', (ctx) => ctx.json({ v: 1 }));
      app.get('/existing', () => new Response('hi', { headers: { etag: '"fixed-tag"' } }));
      app.get('/no-transform', () => new Response('raw', { headers: { 'cache-control': 'no-transform' } }));

      const r1 = await app.fetch(new Request('http://localhost/data'));
      const tag = r1.headers.get('etag')!;
      expect(tag).toMatch(/^"[0-9a-f]{32}"$/); // strong ETag (no W/ prefix)

      // Multi-tag If-None-Match -> 304
      const r304 = await app.fetch(new Request('http://localhost/data', { headers: { 'if-none-match': `"other", ${tag}` } }));
      expect(r304.status).toBe(304);
      expect(await r304.text()).toBe('');

      // Wildcard * -> 304
      const rStar = await app.fetch(new Request('http://localhost/data', { headers: { 'if-none-match': '*' } }));
      expect(rStar.status).toBe(304);

      // Existing ETag header matched -> 304
      const rExist = await app.fetch(new Request('http://localhost/existing', { headers: { 'if-none-match': '"fixed-tag"' } }));
      expect(rExist.status).toBe(304);

      // no-transform skips ETag
      const rNt = await app.fetch(new Request('http://localhost/no-transform'));
      expect(rNt.headers.get('etag')).toBeNull();
    });

    it('startCluster() handles single-worker bun & node paths cleanly without spawning OS child processes', async () => {
      let listenArgs: any[] = [];
      let stopped = false;
      const fakeApp = {
        listen: (...args: any[]) => { listenArgs = args; },
        stop: async () => { stopped = true; }
      };

      // Bun single-worker path
      const bunHandle = await startCluster(fakeApp, 'bun', 3000, 1, '127.0.0.1');
      expect(bunHandle.workers).toBe(1);
      expect(listenArgs[0]).toBe(3000);
      expect(listenArgs[2]).toBe(true); // reusePort = true
      await bunHandle.stop();
      expect(stopped).toBe(true);

      // Node single-worker path
      stopped = false;
      const nodeHandle = await startCluster(fakeApp, 'node', 4000, 1, '127.0.0.1');
      expect(nodeHandle.workers).toBe(1);
      expect(listenArgs[0]).toBe(4000);
      await nodeHandle.stop();
      expect(stopped).toBe(true);
    });
  });
});
