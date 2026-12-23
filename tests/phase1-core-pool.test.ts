import { describe, it, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS } from '../src/core/bare';
import { Context, TRUSTED_FRAMING } from '../src/core/context';
import * as publicExports from '../src/index';
import { EdgeContext } from '../src/edge/context';
import { BareEdge } from '../src/edge';
import {
  base64UrlEncode,
  base64UrlDecode,
  base64UrlDecodeText,
  timingSafeEqualBytes,
  timingSafeEqualStr,
  sha256Hex,
  importHmacKey,
  hmacSha256Base64Url,
  hmacSha256VerifyBase64Url
} from '../src/core/web-crypto';
import { bootstrapConfig } from '../src/core/loader';

describe('Phase 1: Core Primitives & Context Pool', () => {
  describe('1. Object Pooling, State Reset & Detach Integrity', () => {
    it('reuses Context instances from LIFO pool (poolSize: 1) with zero cross-request state bleed', async () => {
      const app = new BareJS({ poolSize: 1 });
      const seenCtxRefs: Context[] = [];
      let deferCount = 0;

      app.post('/mutate/:id', async (ctx) => {
        seenCtxRefs.push(ctx);
        const id = ctx.params.id;
        // First request mutates every mutable field on Context
        if (id === '1') {
          ctx.status(201);
          ctx.setHeader('X-Custom-Leak', 'req1-secret');
          ctx.setCookie('session', 'req1-cookie', { httpOnly: true });
          ctx.set('tenant', 'acme-1');
          ctx.user = { id: 'u1', role: 'admin' };
          ctx.defer(() => { deferCount++; });
          const body = await ctx.jsonBody();
          return ctx.json({
            id,
            q: ctx.getQuery('tag'),
            cookie: ctx.cookies.auth,
            reqId: ctx.requestId,
            body,
            user: ctx.user,
            tenant: ctx.get('tenant')
          });
        }

        // Second request must see completely clean state (status 200, no leaked headers/cookies/store/body/defers)
        return ctx.json({
          id,
          statusBefore: ctx._status,
          hasCustomHeader: ctx._headers?.['x-custom-leak'] ?? null,
          tenant: ctx.get('tenant') ?? null,
          user: ctx.user ?? null,
          q: ctx.getQuery('tag') ?? null,
          cookie: ctx.cookies.auth ?? null,
          reqId: ctx.requestId,
          bodyField: ctx.body ?? null
        });
      });

      const r1 = await app.fetch(
        new Request('http://localhost/mutate/1?tag=alpha', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'cookie': 'auth=token-1',
            'x-request-id': 'req-id-001'
          },
          body: JSON.stringify({ secret: 'from-req-1' })
        })
      );
      expect(r1.status).toBe(201);
      expect(r1.headers.get('x-custom-leak')).toBe('req1-secret');
      expect(r1.headers.get('set-cookie')).toContain('session=req1-cookie');
      expect(deferCount).toBe(1);

      const r2 = await app.fetch(
        new Request('http://localhost/mutate/2', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clean: true })
        })
      );
      expect(r2.status).toBe(200);
      expect(r2.headers.get('x-custom-leak')).toBeNull();
      expect(r2.headers.get('set-cookie')).toBeNull();

      const d2 = await r2.json();
      expect(d2.id).toBe('2');
      expect(d2.statusBefore).toBe(200);
      expect(d2.hasCustomHeader).toBeNull();
      expect(d2.tenant).toBeNull();
      expect(d2.user).toBeNull();
      expect(d2.q).toBeNull();
      expect(d2.cookie).toBeNull();
      expect(d2.reqId).not.toBe('req-id-001');
      expect(d2.bodyField).toBeNull();
      // Confirm LIFO pool reused the exact same Context instance
      expect(seenCtxRefs.length).toBe(2);
      expect(seenCtxRefs[0]).toBe(seenCtxRefs[1]);
      // First request's defer must NOT have re-run on second request
      expect(deferCount).toBe(1);
    });

    it('isolates state across concurrent interleaved async requests with poolSize: 2 and poolSize: 0', async () => {
      for (const poolSize of [2, 0]) {
        const app = new BareJS({ poolSize });
        app.get('/slow/:id', async (ctx) => {
          const id = ctx.params.id;
          ctx.set('owner', id);
          ctx.user = { sub: id };
          ctx.setHeader('X-Owner', id);
          // Stagger delays so requests interleave
          await new Promise((r) => setTimeout(r, id === 'A' ? 25 : 5));
          return ctx.json({
            paramId: ctx.params.id,
            storeOwner: ctx.get('owner'),
            userSub: ctx.user?.sub,
            q: ctx.getQuery('n')
          });
        });

        const [resA, resB, resC] = await Promise.all([
          app.fetch(new Request('http://localhost/slow/A?n=1')),
          app.fetch(new Request('http://localhost/slow/B?n=2')),
          app.fetch(new Request('http://localhost/slow/C?n=3'))
        ]);

        const [a, b, c] = await Promise.all([resA.json(), resB.json(), resC.json()]);
        expect(a).toEqual({ paramId: 'A', storeOwner: 'A', userSub: 'A', q: '1' });
        expect(b).toEqual({ paramId: 'B', storeOwner: 'B', userSub: 'B', q: '2' });
        expect(c).toEqual({ paramId: 'C', storeOwner: 'C', userSub: 'C', q: '3' });
        expect(resA.headers.get('x-owner')).toBe('A');
        expect(resB.headers.get('x-owner')).toBe('B');
        expect(resC.headers.get('x-owner')).toBe('C');
      }
    });

    it('isolates state across 1,000 concurrent interleaved async requests with poolSize: 16', async () => {
      const app = new BareJS({ poolSize: 16 });
      app.get('/stress/:id', async (ctx) => {
        const id = ctx.params.id;
        ctx.set('owner', id);
        ctx.user = { sub: id };
        ctx.setHeader('X-Echo-Id', id);
        const token = ctx.req.headers.get('x-req-token');
        if (Number(id) % 10 === 0) {
          await new Promise((r) => setTimeout(r, 1));
        } else {
          await Promise.resolve();
        }
        return ctx.json({
          id: ctx.params.id,
          seq: ctx.getQuery('seq'),
          owner: ctx.get('owner'),
          sub: ctx.user?.sub,
          token
        });
      });

      const total = 1000;
      const responses = await Promise.all(
        Array.from({ length: total }, (_, i) =>
          app.fetch(
            new Request(`http://localhost/stress/${i}?seq=${i}`, {
              headers: { 'x-req-token': `tok-${i}` }
            })
          )
        )
      );

      const payloads = await Promise.all(responses.map((r) => r.json()));
      for (let i = 0; i < total; i++) {
        const expected = String(i);
        expect(responses[i]!.status).toBe(200);
        expect(responses[i]!.headers.get('x-echo-id')).toBe(expected);
        expect(payloads[i]).toEqual({
          id: expected,
          seq: expected,
          owner: expected,
          sub: expected,
          token: `tok-${i}`
        });
      }
    });

    it('ctx.detach() prevents recycling Context back to the pool so background tasks stay safe', async () => {
      const app = new BareJS({ poolSize: 1 });
      const captured: Context[] = [];

      app.get('/detach/:id', (ctx) => {
        ctx.detach();
        ctx.set('tag', `detached-${ctx.params.id}`);
        captured.push(ctx);
        return ctx.json({ ok: true, id: ctx.params.id });
      });

      const r1 = await app.fetch(new Request('http://localhost/detach/first'));
      const r2 = await app.fetch(new Request('http://localhost/detach/second'));
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(captured.length).toBe(2);
      // Because ctx1 was detached, ctx2 must be a distinct instance
      expect(captured[0]).not.toBe(captured[1]);
      // And ctx1's params and store remain intact after r2 ran
      expect(captured[0]!.params.id).toBe('first');
      expect(captured[0]!.get('tag')).toBe('detached-first');
      expect(captured[1]!.params.id).toBe('second');
    });

    it('BARE_DEBUG_UAF=1 warns on Use-After-Free when accessing released Context', async () => {
      const prev = process.env.BARE_DEBUG_UAF;
      const origWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: any[]) => { warnings.push(args.join(' ')); };
      process.env.BARE_DEBUG_UAF = '1';
      try {
        const app = new BareJS({ poolSize: 2 });
        let leakedCtx: any = null;
        app.get('/uaf', (ctx) => {
          leakedCtx = ctx;
          return ctx.json({ ok: true });
        });
        const res = await app.fetch(new Request('http://localhost/uaf'));
        expect(res.status).toBe(200);
        expect(leakedCtx).not.toBeNull();
        // Accessing a property on the released Context proxy in debug mode emits a UAF warning
        void leakedCtx.params;
        expect(warnings.some((m) => /Use-after-free detected/i.test(m))).toBe(true);
      } finally {
        console.warn = origWarn;
        if (prev === undefined) delete process.env.BARE_DEBUG_UAF;
        else process.env.BARE_DEBUG_UAF = prev;
      }
    });
  });

  describe('2. Core Context Primitives (Query, Abort, Chunked JSON, Async _rFilter)', () => {
    it('handles repeated query keys, malformed percent-encoding, plus-spaces, and __proto__ guards', () => {
      const ctx = new Context();
      ctx.reset(
        new Request(
          'http://localhost/items?a=1+2&a=3&bad=%E0%A4%A&__proto__=polluted&constructor=evil&prototype=bad&flag'
        )
      );

      expect(ctx.getQuery('a')).toBe('3');
      expect(ctx.queryAll('a')).toEqual(['1 2', '3']);
      expect(ctx.getQuery('bad')).toBe('%E0%A4%A');
      expect(ctx.getQuery('flag')).toBe('');
      expect(ctx.getQuery('__proto__')).toBeUndefined();
      expect(ctx.getQuery('constructor')).toBeUndefined();
      expect(ctx.getQuery('prototype')).toBeUndefined();
      expect(({} as any).polluted).toBeUndefined();
      expect(ctx.queryAll('missing')).toEqual([]);
    });

    it('triggers onAbort via _triggerAbort() even when req has no native signal', () => {
      const ctx = new Context();
      ctx.reset({ url: 'http://localhost/abort', headers: new Headers() } as unknown as Request);
      let abortedCount = 0;
      const unsub = ctx.onAbort(() => { abortedCount++; });
      expect(ctx.signal.aborted).toBe(false);
      ctx._triggerAbort();
      expect(ctx.signal.aborted).toBe(true);
      expect(abortedCount).toBe(1);

      // Registering after already aborted fires immediately
      let lateFired = false;
      ctx.onAbort(() => { lateFired = true; });
      expect(lateFired).toBe(true);
      unsub();
    });

    it('reads chunked JSON body (transfer-encoding without content-length) and enforces 413 limit', async () => {
      const ctx = new Context();
      const bodyStr = JSON.stringify({ ok: true, msg: 'chunked' });
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(bodyStr));
          c.close();
        }
      });
      const fakeReq = {
        url: 'http://localhost/chunked',
        headers: new Headers({
          'content-type': 'application/json',
          'transfer-encoding': 'chunked'
        }),
        body: stream
      } as unknown as Request;

      ctx.reset(fakeReq);
      const parsed = await ctx.jsonBody(1024);
      expect(parsed).toEqual({ ok: true, msg: 'chunked' });

      // Now test exceeding maxBytes on chunked stream -> 413
      const bigStream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(JSON.stringify({ big: 'x'.repeat(200) })));
          c.close();
        }
      });
      const bigReq = {
        url: 'http://localhost/chunked-big',
        headers: new Headers({
          'content-type': 'application/json',
          'transfer-encoding': 'chunked'
        }),
        body: bigStream
      } as unknown as Request;
      ctx.reset(bigReq);
      await expect(ctx.jsonBody(50)).rejects.toMatchObject({ status: 413 });
    });

    it('handles async _rFilter in ctx.json() with custom headers, cookies, and 204 null body', async () => {
      const ctx = new Context();
      ctx.reset(new Request('http://localhost/rfilter'));
      ctx.status(201);
      ctx.setHeader('X-Trace', 'abc');
      ctx.setCookie('sid', '123');
      ctx._rFilter = async (data) => ({ filtered: true, id: data.id });

      const res = await (ctx.json({ id: 42, secret: 'drop' }) as unknown as Promise<Response>);
      expect(res.status).toBe(201);
      expect(res.headers.get('x-trace')).toBe('abc');
      expect(res.headers.get('set-cookie')).toContain('sid=123');
      expect(await res.json()).toEqual({ filtered: true, id: 42 });

      // Async _rFilter with 204 null body
      ctx.reset(new Request('http://localhost/rfilter-204'));
      ctx.status(204);
      ctx._rFilter = async (data) => data;
      const res204 = await (ctx.json({ ignored: true }) as unknown as Promise<Response>);
      expect(res204.status).toBe(204);
      expect(await res204.text()).toBe('');
    });
  });

  describe('3. EdgeContext Parity & Edge Cases', () => {
    it('supports user getter/setter/clear, requestId sanitization, and 128-char cap', () => {
      const req = {
        url: 'http://localhost/edge',
        headers: {
          get: (k: string) =>
            k.toLowerCase() === 'x-request-id' ? `bad\r\nid\x00-${'a'.repeat(200)}` : null
        }
      } as unknown as Request;
      const ctx = new EdgeContext(req, { id: '1' }, { API_KEY: 'k' });
      expect(ctx.user).toBeUndefined();
      ctx.user = { id: 'edge-user' };
      expect(ctx.user).toEqual({ id: 'edge-user' });
      ctx.user = undefined;
      expect(ctx.user).toBeUndefined();

      const rid = ctx.requestId;
      expect(rid.length).toBe(128);
      expect(rid.startsWith('badid-')).toBe(true);
      expect(/[\r\n\x00-\x1f\x7f]/.test(rid)).toBe(false);
    });

    it('enforces multi-byte UTF-8 jsonBody(maxBytes) 413 and rejects malformed JSON with 400', async () => {
      // 10 Lao characters = 30 UTF-8 bytes (each 3 bytes), wrapped in JSON = 34 bytes
      const laoPayload = JSON.stringify('ສະບາຍດີທຸກຄົນ');
      const ctx = new EdgeContext(
        new Request('http://localhost/utf8', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: laoPayload
        })
      );
      await expect(ctx.jsonBody(20)).rejects.toMatchObject({ status: 413 });

      const badCtx = new EdgeContext(
        new Request('http://localhost/bad', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{invalid-json'
        })
      );
      await expect(badCtx.jsonBody()).rejects.toMatchObject({ status: 400 });
    });

    it('produces null bodies for 204/205/304 across json(), text(), and html()', async () => {
      for (const code of [204, 205, 304]) {
        const ctx1 = new EdgeContext(new Request('http://localhost/n'));
        ctx1.setHeader('X-Code', String(code));
        ctx1.setCookie('c', '1');
        const rJson = ctx1.json({ a: 1 }, code);
        expect(rJson.status).toBe(code);
        expect(await rJson.text()).toBe('');

        const ctx2 = new EdgeContext(new Request('http://localhost/n'));
        const rText = ctx2.text('ignored', code);
        expect(rText.status).toBe(code);
        expect(await rText.text()).toBe('');

        const ctx3 = new EdgeContext(new Request('http://localhost/n'));
        const rHtml = ctx3.html('<p>ignored</p>', code);
        expect(rHtml.status).toBe(code);
        expect(await rHtml.text()).toBe('');
      }
    });

    it('handles onAbort on already-aborted signal and isolates async _runDefers errors in LIFO order', async () => {
      const ac = new AbortController();
      ac.abort();
      const ctx = new EdgeContext(new Request('http://localhost/abort', { signal: ac.signal }));
      let fired = false;
      ctx.onAbort(() => { fired = true; });
      expect(fired).toBe(true);

      const order: string[] = [];
      ctx.defer(() => { order.push('first'); });
      ctx.defer(async () => {
        order.push('second-throws');
        throw new Error('cleanup boom');
      });
      ctx.defer(() => { order.push('third'); });

      await ctx._runDefers();
      expect(order).toEqual(['third', 'second-throws', 'first']);
    });

    it('EdgeContext signed cookies round-trip via BareEdge fetch', async () => {
      const app = new BareEdge();
      app.get('/set', async (ctx) => {
        await ctx.setCookie('tok', 'user-42', { secret: 'edge-secret-key', secure: true });
        return ctx.json({ set: true });
      });
      app.get('/get', async (ctx) => {
        const val = await ctx.getSignedCookie('tok', 'edge-secret-key');
        return ctx.json({ val });
      });

      const r1 = await app.fetch(new Request('http://localhost/set'));
      const setCookie = r1.headers.get('set-cookie')!;
      const cookiePair = setCookie.split(';')[0]!;
      const r2 = await app.fetch(new Request('http://localhost/get', { headers: { cookie: cookiePair } }));
      expect(await r2.json()).toEqual({ val: 'user-42' });
    });
  });

  describe('4. Multipart Upload & Streaming Boundary Edge Cases', () => {
    it('enforces maxFiles and allowedTypes on buffered ctx.upload()', async () => {
      const app = new BareJS();
      app.post('/up', async (ctx) => {
        const res = await ctx.upload({ maxFiles: 1, maxFileSize: 1024, allowedTypes: ['image/png'] });
        return ctx.json({ count: res.files.length, name: res.files[0]?.safeName });
      });

      // 2 files -> 413 Too many files
      const fdTooMany = new FormData();
      fdTooMany.append('f1', new File(['a'], 'a.png', { type: 'image/png' }));
      fdTooMany.append('f2', new File(['b'], 'b.png', { type: 'image/png' }));
      const rMany = await app.fetch(new Request('http://localhost/up', { method: 'POST', body: fdTooMany }));
      expect(rMany.status).toBe(413);

      // Disallowed MIME type -> 415
      const fdBadType = new FormData();
      fdBadType.append('f1', new File(['hello'], 'evil.exe', { type: 'application/x-msdownload' }));
      const rType = await app.fetch(new Request('http://localhost/up', { method: 'POST', body: fdBadType }));
      expect(rType.status).toBe(415);

      // Path traversal filename sanitized
      const fdGood = new FormData();
      fdGood.append('f1', new File(['pngbytes'], '../../etc/..secret.png', { type: 'image/png' }));
      const rGood = await app.fetch(new Request('http://localhost/up', { method: 'POST', body: fdGood }));
      expect(rGood.status).toBe(200);
      const data = await rGood.json();
      expect(data.name).toBe('secret.png');
    });

    it('uploadStream() parses boundary split across 3-byte chunks and rejects missing boundary / oversized part', async () => {
      const boundary = 'BareSplitBoundary99';
      const rawBody =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="title"\r\n\r\n` +
        `hello-world\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="doc"; filename="test.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\n` +
        `chunked-file-content\r\n` +
        `--${boundary}--\r\n`;

      const bytes = new TextEncoder().encode(rawBody);
      // Emit 3 bytes at a time so every boundary and CRLF is split across chunks
      const tinyStream = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < bytes.length; i += 3) {
            c.enqueue(bytes.subarray(i, i + 3));
          }
          c.close();
        }
      });

      const ctx = new Context();
      ctx.reset(
        new Request('http://localhost/stream-up', {
          method: 'POST',
          headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
          body: tinyStream,
          // @ts-ignore Node fetch duplex requirement
          duplex: 'half'
        })
      );

      const parts: Array<{ type: string; fieldName: string; value?: string; content?: string }> = [];
      for await (const part of ctx.uploadStream({ maxFileSize: 1024, maxFiles: 2 })) {
        if (part.type === 'field') {
          parts.push({ type: 'field', fieldName: part.fieldName, value: part.value });
        } else if (part.stream) {
          const reader = part.stream.getReader();
          const chunks: Uint8Array[] = [];
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
          }
          const combined = new Uint8Array(chunks.reduce((a, b) => a + b.byteLength, 0));
          let off = 0;
          for (const ch of chunks) { combined.set(ch, off); off += ch.byteLength; }
          parts.push({
            type: 'file',
            fieldName: part.fieldName,
            content: new TextDecoder().decode(combined)
          });
        }
      }
      expect(parts).toEqual([
        { type: 'field', fieldName: 'title', value: 'hello-world' },
        { type: 'file', fieldName: 'doc', content: 'chunked-file-content' }
      ]);

      // Missing boundary header -> 400
      ctx.reset(
        new Request('http://localhost/stream-up', {
          method: 'POST',
          headers: { 'content-type': 'multipart/form-data' },
          body: 'abc'
        })
      );
      await expect((async () => {
        for await (const _ of ctx.uploadStream()) { /* drain */ }
      })()).rejects.toMatchObject({ status: 400 });

      // Oversized file part -> 413
      ctx.reset(
        new Request('http://localhost/stream-up', {
          method: 'POST',
          headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
          body: rawBody
        })
      );
      await expect((async () => {
        for await (const part of ctx.uploadStream({ maxFileSize: 5 })) {
          if (part.stream) {
            const r = part.stream.getReader();
            while (!(await r.read()).done) { /* consume */ }
          }
        }
      })()).rejects.toMatchObject({ status: 413 });
    });
  });

  describe('5. Web Crypto & Config Loader Primitives', () => {
    it('round-trips binary base64url, timingSafeEqualStr (unequal & UTF-8), sha256Hex, and HMAC cache eviction', async () => {
      const binary = new Uint8Array(256);
      for (let i = 0; i < 256; i++) binary[i] = i;
      const encoded = base64UrlEncode(binary);
      expect(encoded.includes('+')).toBe(false);
      expect(encoded.includes('/')).toBe(false);
      expect(encoded.includes('=')).toBe(false);
      expect(Array.from(base64UrlDecode(encoded))).toEqual(Array.from(binary));

      const textEnc = base64UrlEncode('ສະບາຍດີ BareJS');
      expect(base64UrlDecodeText(textEnc)).toBe('ສະບາຍດີ BareJS');

      expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
      expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
      expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1]))).toBe(false);
      expect(timingSafeEqualStr('ລາວ', 'ລາວ')).toBe(true);
      expect(timingSafeEqualStr('ລາວ', 'ລາວ!')).toBe(false);

      const digest = await sha256Hex('barejs');
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(digest).toBe(await sha256Hex('barejs'));

      const sig = await hmacSha256Base64Url('my-secret', 'payload');
      expect(await hmacSha256VerifyBase64Url('my-secret', 'payload', sig)).toBe(true);
      expect(await hmacSha256VerifyBase64Url('my-secret', 'tampered', sig)).toBe(false);
      expect(await hmacSha256VerifyBase64Url('my-secret', 'payload', 'short-invalid')).toBe(false);

      // Exercise HMAC key cache eviction (>500 distinct keys)
      for (let i = 0; i < 505; i++) {
        await importHmacKey(`cache-evict-secret-${i}`);
      }
      const k = await importHmacKey('cache-evict-secret-504');
      expect(k).toBeDefined();
    });

    it('bootstrapConfig() falls back gracefully to DEFAULT_CONFIG when bare.config.js throws', async () => {
      const origCwdFn = process.cwd;
      const origWarn = console.warn;
      const dir = mkdtempSync(join(tmpdir(), 'barejs-loader-test-'));
      let warned = false;
      console.warn = () => { warned = true; };
      process.cwd = () => dir;
      try {
        writeFileSync(join(dir, 'bare.config.js'), 'throw new Error("corrupt config file");\n');
        const cfg = await bootstrapConfig();
        expect(warned).toBe(true);
        expect(cfg).toBeDefined();
      } finally {
        process.cwd = origCwdFn;
        console.warn = origWarn;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('keeps TRUSTED_FRAMING internal and enforces 413 on both trusted Content-Length and spoofed streams', async () => {
      expect('TRUSTED_FRAMING' in publicExports).toBe(false);

      const app = new BareJS();
      app.post('/j', async (ctx) => ({ body: await ctx.jsonBody(64) }));

      // 1. Trusted framing: Content-Length: 0 -> null body
      const rZero = new Request('http://localhost/j', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '0' },
        body: ''
      });
      (rZero as any)[TRUSTED_FRAMING] = true;
      expect(await (await app.fetch(rZero)).json()).toEqual({ body: null });

      // 2. Trusted framing: valid JSON within limit
      const payload = JSON.stringify({ hello: 'world' });
      const rOk = new Request('http://localhost/j', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
        body: payload
      });
      (rOk as any)[TRUSTED_FRAMING] = true;
      expect(await (await app.fetch(rOk)).json()).toEqual({ body: { hello: 'world' } });

      // 3. Trusted framing: oversized Content-Length -> 413
      const rTooBig = new Request('http://localhost/j', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '100' },
        body: 'x'.repeat(100)
      });
      (rTooBig as any)[TRUSTED_FRAMING] = true;
      expect((await app.fetch(rTooBig)).status).toBe(413);

      // 4. Untrusted synthetic ReadableStream with spoofed Content-Length -> early 413
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          pulls++;
          if (pulls > 50) { ctrl.close(); return; }
          ctrl.enqueue(new Uint8Array(64).fill(65));
        }
      });
      const rSpoof = new Request('http://localhost/j', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '5' },
        body: stream,
        duplex: 'half'
      } as any);
      expect((await app.fetch(rSpoof)).status).toBe(413);
      expect(pulls).toBeLessThan(5);
    });
  });
});
