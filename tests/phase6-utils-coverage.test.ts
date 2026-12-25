import { describe, it, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS } from '../src/core/bare';
import { Context } from '../src/core/context';
import { file } from '../src/utils/file';
import { cache } from '../src/utils/cache';
import { etag } from '../src/utils/etag';
import { createQueue } from '../src/utils/queue';
import { verifyWebhook, sendWebhook, signWebhookPayload } from '../src/utils/webhooks';
import { devtools } from '../src/utils/devtools';
import {
  memoryStore,
  upstashStore,
  kvStore,
  sqliteStore,
  toIdempotencyStore
} from '../src/utils/store';

describe('Phase 6: Utils, Stores, Queue, Cache, File & Webhooks Coverage', () => {
  describe('1. file.ts Root Containment, Percent-Encoding, Symlink Escape & Suffix Range', () => {
    it('blocks malformed percent encoding, null bytes, missing root, symlink escape, directory path, and handles suffix ranges & custom headers', async () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'barejs-file-root-'));
      const outsideDir = mkdtempSync(join(tmpdir(), 'barejs-file-out-'));
      try {
        const subDir = join(rootDir, 'sub');
        mkdirSync(subDir);
        writeFileSync(join(rootDir, 'hello.txt'), '0123456789');
        writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret');
        symlinkSync(join(outsideDir, 'secret.txt'), join(rootDir, 'escape-link.txt'));

        // The name is not decoded, so these are plain names that do not exist -> 404
        expect(file('%E0%A4%A', { root: rootDir }).status).toBe(404);
        expect(file('a%00b.txt', { root: rootDir }).status).toBe(404);

        // Non-existent root -> 404
        expect(file('hello.txt', { root: join(rootDir, 'does-not-exist') }).status).toBe(404);

        // Missing file inside root -> 404
        expect(file('missing.txt', { root: rootDir }).status).toBe(404);

        // Symlink escaping root -> 403
        expect(file('escape-link.txt', { root: rootDir }).status).toBe(403);

        // Directory instead of file -> 404
        expect(file('sub', { root: rootDir }).status).toBe(404);

        // Suffix byte range (-4) + cacheControl + custom headers + download
        const req = new Request('http://localhost/f', { headers: { range: 'bytes=-4' } });
        const r206 = file('hello.txt', {
          root: rootDir,
          request: req,
          cacheControl: 'public, max-age=60',
          download: 'custom.txt',
          headers: { 'X-File-Test': 'ok' }
        });
        expect(r206.status).toBe(206);
        expect(r206.headers.get('content-range')).toBe('bytes 6-9/10');
        expect(r206.headers.get('cache-control')).toBe('public, max-age=60');
        expect(r206.headers.get('x-file-test')).toBe('ok');
        expect(await r206.text()).toBe('6789');

        // Unsatisfiable suffix range (-0) -> 416
        const req416 = new Request('http://localhost/f', { headers: { range: 'bytes=-0' } });
        expect(file('hello.txt', { root: rootDir, request: req416 }).status).toBe(416);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. cache.ts Web Cache API Resolution, HEAD Hit & executionCtx.waitUntil', () => {
    it('resolves globalThis.caches.open / caches.default, serves HEAD cache hits, and calls executionCtx.waitUntil()', async () => {
      const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'caches');
      const setGlobalCaches = (val: any) => {
        Object.defineProperty(globalThis, 'caches', { value: val, configurable: true, writable: true });
      };
      const store = new Map<string, Response>();
      const fakeCache = {
        match: async (req: Request | string) => {
          const k = typeof req === 'string' ? req : req.url;
          const v = store.get(k);
          return v ? v.clone() : undefined;
        },
        put: async (req: Request | string, res: Response) => {
          const k = typeof req === 'string' ? req : req.url;
          store.set(k, res.clone());
        }
      };

      try {
        // 1. caches.open(cacheName)
        setGlobalCaches({ open: async () => fakeCache });
        const mwNamed = cache({ cacheName: 'my-cache', cacheControl: 'public, max-age=60', wait: false });
        let waitUntilCalled = false;
        const ctx1 = new Context();
        ctx1.reset(new Request('http://localhost/cached'));
        (ctx1 as any).executionCtx = {
          waitUntil: (p: Promise<any>) => {
            waitUntilCalled = true;
            return p;
          }
        };
        const r1 = await mwNamed(ctx1, () => new Response('cached-body'));
        expect(r1.status).toBe(200);
        expect(waitUntilCalled).toBe(true);
        await new Promise((r) => setTimeout(r, 10));

        // HEAD cache hit strips body
        const ctxHead = new Context();
        ctxHead.reset(new Request('http://localhost/cached', { method: 'HEAD' }));
        const rHead = await mwNamed(ctxHead, () => new Response('should-not-run'));
        expect(rHead.status).toBe(200);
        expect(await rHead.text()).toBe('');

        // 2. caches.default fallback (Cloudflare Workers style)
        setGlobalCaches({ default: fakeCache });
        const mwDefault = cache({ wait: true });
        const ctxDef = new Context();
        ctxDef.reset(new Request('http://localhost/cf-default'));
        const rDef = await mwDefault(ctxDef, () => new Response('cf'));
        expect(await rDef.text()).toBe('cf');

        // 3. caches.open('barejs-default') when no cacheName and no default
        setGlobalCaches({ open: async () => fakeCache });
        const mwOpenDefault = cache({ wait: true });
        const ctxOpen = new Context();
        ctxOpen.reset(new Request('http://localhost/open-default'));
        const rOpen = await mwOpenDefault(ctxOpen, () => new Response('od'));
        expect(await rOpen.text()).toBe('od');
      } finally {
        if (origDesc) Object.defineProperty(globalThis, 'caches', origDesc);
        else delete (globalThis as any).caches;
      }
    });
  });

  describe('3. etag.ts Direct Middleware Invocation (Strings, Objects, Generators, Async Next)', () => {
    it('handles direct onion middleware invocation for strings, plain objects, generators, existing ETag mismatch, and async next()', async () => {
      const mw = etag({ weak: true });

      // String return
      const ctxStr = new Context();
      ctxStr.reset(new Request('http://localhost/s'));
      const rStr = await mw(ctxStr, () => 'hello-etag');
      expect(rStr.status).toBe(200);
      expect(rStr.headers.get('etag')).toMatch(/^W\/"/);

      // Plain object return via async next()
      const ctxObj = new Context();
      ctxObj.reset(new Request('http://localhost/o'));
      const rObj = await mw(ctxObj, async () => ({ a: 1 }));
      expect(rObj.status).toBe(200);
      expect(rObj.headers.get('etag')).toMatch(/^W\/"/);

      // Generator passthrough (not buffered)
      const ctxGen = new Context();
      ctxGen.reset(new Request('http://localhost/g'));
      function* gen() { yield 'x'; }
      const gOut = await mw(ctxGen, () => gen());
      expect(typeof gOut.next).toBe('function');

      // Existing ETag with non-matching If-None-Match returns original 200
      const ctxMis = new Context();
      ctxMis.reset(new Request('http://localhost/m', { headers: { 'if-none-match': '"other-tag"' } }));
      const rMis = await mw(ctxMis, () => new Response('body', { headers: { etag: '"real-tag"' } }));
      expect(rMis.status).toBe(200);
      expect(await rMis.text()).toBe('body');
    });
  });

  describe('4. queue.ts Unhandled Job DLQ, Capacity Limit, Restore, RetryDLQ & Drain Timeout', () => {
    it('routes jobs without handlers to DLQ, enforces maxQueueSize, restores expired delayed & DLQ jobs, retries DLQ, and times out drain()', async () => {
      const store = memoryStore();
      const dlEvents: string[] = [];

      // 1. Unhandled job -> DLQ + maxQueueSize enforcement + retryDeadLetter
      const q1 = createQueue({
        concurrency: 1,
        maxQueueSize: 2,
        store,
        storeKey: 'q-test',
        onDeadLetter: (dl) => { dlEvents.push(dl.name); }
      });

      const dlId = q1.enqueue('unknown-job', { x: 1 });
      await new Promise((r) => setTimeout(r, 15));
      expect(dlEvents).toContain('unknown-job');
      expect(q1.deadLetter().length).toBe(1);

      // Now register handler and retry the dead-letter job
      let retriedPayload: any = null;
      q1.process('unknown-job', async (payload) => { retriedPayload = payload; });
      expect(q1.retryDeadLetter(dlId)).toBe(1);
      await q1.drain(1000);
      expect(retriedPayload).toEqual({ x: 1 });

      // Capacity exceeded throws
      q1.enqueue('slow', {}, { delayMs: 5000 });
      q1.enqueue('slow', {}, { delayMs: 5000 });
      expect(() => q1.enqueue('slow', {}, { delayMs: 5000 })).toThrow(/Queue capacity exceeded/);
      await q1.stop();

      // 2. Restore snapshot containing expired delayed job (remaining === 0) and deadLetters
      const restoreStore = memoryStore();
      await restoreStore.set('q-restore', {
        pending: [],
        delayed: [{ job: { id: 'd1', name: 'run', payload: { ok: 1 }, attempts: 0, maxRetries: 0, createdAt: 1 }, runAt: Date.now() - 1000 }],
        deadLetters: [{ id: 'dl1', name: 'old', payload: {}, attempts: 1, maxRetries: 0, createdAt: 1, error: 'boom', failedAt: 2 }]
      });
      let ranRestored = false;
      const q2 = createQueue({ store: restoreStore, storeKey: 'q-restore' });
      q2.process('run', async () => { ranRestored = true; });
      const count = await q2.restore();
      expect(count).toBe(2);
      await q2.drain(1000);
      expect(ranRestored).toBe(true);
      expect(q2.deadLetter().length).toBe(1);
      await q2.stop();

      // 3. drain() timeout returns false when a job takes longer than timeoutMs
      const q3 = createQueue({ concurrency: 1 });
      q3.process('hang', async () => { await new Promise((r) => setTimeout(r, 80)); });
      q3.enqueue('hang', {});
      const drainedInTime = await q3.drain(15);
      expect(drainedInTime).toBe(false);
      await q3.drain(500);
      await q3.stop();
    });
  });

  describe('5. webhooks.ts Error Guards, Raw/SHA256-Prefix Formats & sendWebhook Network Error Retry', () => {
    it('enforces missing header, 413 content-length & text limit, malformed timestamped/sha256-prefix, raw format, and sendWebhook network retry', async () => {
      const secret = 'whsec_test';
      const app = new BareJS();
      app.post('/wh-ts', verifyWebhook({ secret, maxBytes: 50 }), (ctx) => ctx.json({ ok: true, body: ctx.body }));
      app.post('/wh-gh', verifyWebhook({ secret, header: 'x-hub-signature-256' }), (ctx) => ctx.json({ ok: true }));
      app.post('/wh-raw', verifyWebhook({ secret, format: 'raw' }), (ctx) => ctx.json({ ok: true }));

      // Missing header -> 401
      expect((await app.fetch(new Request('http://localhost/wh-ts', { method: 'POST', body: '{}' }))).status).toBe(401);

      // Content-Length > maxBytes -> 413
      expect(
        (await app.fetch(
          new Request('http://localhost/wh-ts', {
            method: 'POST',
            headers: { 'x-bare-signature': 't=1,v1=abc', 'content-length': '9999' },
            body: '{}'
          })
        )).status
      ).toBe(413);

      // Malformed timestamped signature -> 401
      expect(
        (await app.fetch(
          new Request('http://localhost/wh-ts', {
            method: 'POST',
            headers: { 'x-bare-signature': 'garbage' },
            body: '{}'
          })
        )).status
      ).toBe(401);

      // sha256-prefix missing "sha256=" prefix -> 401
      expect(
        (await app.fetch(
          new Request('http://localhost/wh-gh', {
            method: 'POST',
            headers: { 'x-hub-signature-256': 'deadbeef' },
            body: '{}'
          })
        )).status
      ).toBe(401);

      // Valid sha256-prefix & valid raw signature
      const payload = JSON.stringify({ event: 'paid' });
      const signed = await signWebhookPayload(payload, secret);
      // Compute raw HMAC via signWebhookPayload helper's signature format? No, signWebhookPayload signs `${ts}.${rawBody}`;
      // Let's compute raw HMAC-SHA256 hex via Web Crypto for gh/raw tests
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const rawSigBuf = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
      const rawHex = Array.from(rawSigBuf).map((b) => b.toString(16).padStart(2, '0')).join('');

      expect(
        (await app.fetch(
          new Request('http://localhost/wh-gh', {
            method: 'POST',
            headers: { 'x-hub-signature-256': `sha256=${rawHex}` },
            body: payload
          })
        )).status
      ).toBe(200);

      expect(
        (await app.fetch(
          new Request('http://localhost/wh-raw', {
            method: 'POST',
            headers: { 'x-bare-signature': rawHex },
            body: payload
          })
        )).status
      ).toBe(200);

      // Malformed JSON body with valid timestamped signature -> 400
      const badJson = '{not-json';
      const signedBad = await signWebhookPayload(badJson, secret);
      expect(
        (await app.fetch(
          new Request('http://localhost/wh-ts', {
            method: 'POST',
            headers: { 'x-bare-signature': signedBad.header },
            body: badJson
          })
        )).status
      ).toBe(400);

      // sendWebhook retries on thrown network error and returns { ok: false, status: 0, attempts: 2 }
      expect(signed.header).toContain('t=');
      let tries = 0;
      const sendRes = await sendWebhook(
        'http://localhost/hook',
        { ping: true },
        {
          secret,
          retries: 1,
          backoffMs: 1,
          fetchImpl: (async () => {
            tries++;
            throw new Error('ECONNREFUSED');
          }) as any
        }
      );
      expect(sendRes).toEqual({ ok: false, status: 0, attempts: 2 });
      expect(tries).toBe(2);
    });
  });

  describe('6. devtools.ts Live SSE Stream Subscriber & Cancel Cleanup', () => {
    it('streams live request telemetry over /__devtools/stream and cleans up subscriber on cancel', async () => {
      const app = new BareJS();
      app.use(devtools({ path: '/__devtools' }));
      app.get('/ping', (ctx) => ctx.json({ pong: true }));

      const sseRes = await app.fetch(new Request('http://localhost/__devtools/stream'));
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

      const reader = sseRes.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain(': connected');

      // Trigger a request while subscribed -> SSE subscriber receives entry
      const pingRes = await app.fetch(new Request('http://localhost/ping'));
      expect(pingRes.status).toBe(200);

      const second = await reader.read();
      const text = new TextDecoder().decode(second.value);
      expect(text).toContain('/ping');

      await reader.cancel();
    });
  });

  describe('7. utils/store.ts Memory TTL, Upstash, KV, SQLite & toIdempotencyStore', () => {
    it('exercises TTL expiry in memoryStore, upstashStore del/incr/raw-fallback, kvStore incr/del, sqliteStore expiry, and toIdempotencyStore acquire/release', async () => {
      // 1. memoryStore TTL expiry on get() & keys()
      const mem = memoryStore({ maxEntries: 5 });
      await mem.set('exp1', 'v1', 10);
      await mem.set('keep', 'v2', 5000);
      await new Promise((r) => setTimeout(r, 20));
      expect(await mem.get('exp1')).toBeUndefined();
      expect(await mem.keys()).toEqual(['keep']);
      await mem.incr('cnt', 5000);
      const cnt2 = await mem.incr('cnt', 5000);
      expect(cnt2.count).toBe(2);

      // 2. upstashStore with mock fetchImpl (GET non-JSON string, SET without TTL, DEL, INCR+PTTL+PEXPIRE)
      const upKv = new Map<string, any>();
      const up = upstashStore({
        url: 'https://upstash.test/',
        token: 'tok',
        fetchImpl: (async (_u: any, init: any) => {
          const cmd = JSON.parse(init.body);
          const op = cmd[0];
          if (op === 'SET') { upKv.set(cmd[1], cmd[2]); return Response.json({ result: 'OK' }); }
          if (op === 'GET') return Response.json({ result: upKv.get(cmd[1]) ?? null });
          if (op === 'DEL') { upKv.delete(cmd[1]); return Response.json({ result: 1 }); }
          if (op === 'INCR') {
            const n = Number(upKv.get(cmd[1]) || 0) + 1;
            upKv.set(cmd[1], n);
            return Response.json({ result: n });
          }
          if (op === 'PTTL') return Response.json({ result: -1 });
          if (op === 'PEXPIRE') return Response.json({ result: 1 });
          return Response.json({ result: [] });
        }) as any
      });
      await up.set('a', { hello: 1 });
      expect(await up.get('a')).toEqual({ hello: 1 });
      upKv.set('bare:raw', 'not-json-plain');
      expect(await up.get('raw')).toBe('not-json-plain');
      const uIncr = await up.incr('rl', 5000);
      expect(uIncr.count).toBe(1);
      await up.del('a');
      expect(await up.get('a')).toBeUndefined();

      // 3. kvStore incr (first & second) + del
      const cfMap = new Map<string, string>();
      const kv = kvStore({
        get: async (k, type) => {
          const v = cfMap.get(k);
          if (v === undefined) return null;
          return type === 'json' ? JSON.parse(v) : v;
        },
        put: async (k, v) => { cfMap.set(k, v); },
        delete: async (k) => { cfMap.delete(k); }
      });
      expect((await kv.incr('k', 5000)).count).toBe(1);
      expect((await kv.incr('k', 5000)).count).toBe(2);
      await kv.del('k');
      expect(await kv.get('k')).toBeUndefined();

      // 4. sqliteStore expiry on get() & keys() using minimal in-memory SqliteDatabaseLike mock
      const rows = new Map<string, { v: string; expires_at: number }>();
      const mockDb = {
        exec: () => {},
        prepare: (sql: string) => ({
          get: (k: string) => rows.get(k),
          run: (...args: any[]) => {
            if (sql.startsWith('DELETE')) rows.delete(args[0]);
            else rows.set(args[0], { v: args[1], expires_at: args[2] });
          },
          all: () => Array.from(rows.entries()).map(([k, r]) => ({ k, expires_at: r.expires_at }))
        }),
        close: () => {}
      };
      const sq = sqliteStore(mockDb);
      await sq.set('s1', 'val', 10);
      await sq.set('s2', 'val2', 5000);
      await new Promise((r) => setTimeout(r, 20));
      expect(await sq.get('s1')).toBeUndefined();
      expect(await sq.keys()).toEqual(['s2']);
      await sq.del('s2');
      sq.close?.();

      // 5. toIdempotencyStore acquire/release (internal token queue)
      const idem = toIdempotencyStore(memoryStore());
      expect(await idem.acquire('job-1', 5000)).toBe(true);
      expect(await idem.acquire('job-1', 5000)).toBe(false);
      await idem.release('job-1');
      expect(await idem.acquire('job-1', 5000)).toBe(true);
      await idem.release('job-1');
    });
  });
});
