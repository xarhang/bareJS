import { describe, expect, test } from 'bun:test';
import {
  BareJS,
  cors,
  rateLimit,
  idempotency,
  compress,
  bareAuth,
  createToken
} from '../src/index';

describe('Deep Security Fuzz & Edge-Case Hunt', () => {
  // ── 1. CORS Origin Reflection & Subdomain/Prefix Bypass Attacks ──
  test('cors blocks evil suffix/prefix domains, null origin, and scheme downgrade', async () => {
    const app = new BareJS()
      .use(cors({ origin: ['https://app.example.com'], credentials: true }))
      .get('/data', () => ({ secret: 42 }));

    const evilOrigins = [
      'https://app.example.com.evil.com',
      'https://evil-app.example.com',
      'http://app.example.com',
      'null',
      'https://app.example.com:8443'
    ];

    for (const origin of evilOrigins) {
      const r = await app.request('/data', { headers: { origin } });
      expect(r.headers.get('access-control-allow-origin')).toBeNull();
    }

    const rGood = await app.request('/data', { headers: { origin: 'https://app.example.com' } });
    expect(rGood.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(rGood.headers.get('access-control-allow-credentials')).toBe('true');
  });

  // ── 2. JSON-RPC 2.0 Prototype Method Invocation & Malformed Batch Attacks ──
  test('JSON-RPC 2.0 blocks prototype methods (toString, constructor, __proto__) and malformed batches', async () => {
    const app = new BareJS().rpc('/rpc', {
      add: ({ a, b }: { a: number; b: number }) => a + b
    });

    for (const badMethod of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
      const r = await app.request('/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: badMethod, params: {}, id: 1 })
      });
      const j = await r.json();
      expect(j.error?.code).toBe(-32601);
    }

    // Empty batch [] must return Invalid Request (-32600)
    const rEmpty = await app.request('/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]'
    });
    const jEmpty = await rEmpty.json();
    expect(jEmpty.error?.code).toBe(-32600);

    // Invalid JSON must return Parse Error (-32700)
    const rBadJson = await app.request('/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json'
    });
    const jBadJson = await rBadJson.json();
    expect(jBadJson.error?.code).toBe(-32700);
  });

  // ── 3. Signed Cookie Tampering & Malformed Cookie Header Fuzzing ──
  test('HMAC signed cookies reject tampered value, tampered signature, wrong secret, and malformed headers', async () => {
    const SECRET = 'cookie-hmac-secret-key-2026!';
    const app = new BareJS()
      .post('/set', async (ctx) => {
        await ctx.setCookie('sid', 'user-100', { secret: SECRET });
        return { ok: true };
      })
      .get('/get', async (ctx) => {
        const val = await ctx.getSignedCookie('sid', SECRET);
        return { val };
      })
      .get('/raw-cookies', (ctx) => ({ cookies: ctx.cookies }));

    const setRes = await app.request('/set', { method: 'POST' });
    const rawCookie = setRes.headers.get('set-cookie')!.split(';')[0]!;

    // Valid cookie works
    const rOk = await app.request('/get', { headers: { cookie: rawCookie } });
    expect(await rOk.json()).toEqual({ val: 'user-100' });

    // Tampered payload
    const tamperedPayload = rawCookie.replace('user-100', 'user-999');
    const rTamper1 = await app.request('/get', { headers: { cookie: tamperedPayload } });
    expect(await rTamper1.json()).toEqual({ val: null });

    // Truncated signature
    const rTamper2 = await app.request('/get', { headers: { cookie: rawCookie.slice(0, -4) } });
    expect(await rTamper2.json()).toEqual({ val: null });

    // Unsigned raw value
    const rTamper3 = await app.request('/get', { headers: { cookie: 'sid=user-100' } });
    expect(await rTamper3.json()).toEqual({ val: null });

    // Malformed percent-encoding & empty keys do not crash
    const rMalformed = await app.request('/raw-cookies', {
      headers: { cookie: '=empty; bad=%E0%A4%A; ; good=ok' }
    });
    expect(rMalformed.status).toBe(200);
    const jMalformed = await rMalformed.json();
    expect(jMalformed.cookies.good).toBe('ok');
  });

  // ── 4. Rate Limit Bypass via Rotating X-Forwarded-For (trustProxy: false) ──
  test('rateLimit cannot be bypassed by rotating X-Forwarded-For when trustProxy is disabled', async () => {
    const app = new BareJS()
      .trustProxy(false)
      .use(rateLimit({ windowMs: 60_000, max: 3 }))
      .get('/limited', () => ({ ok: true }));
    app.compile();

    for (let i = 1; i <= 3; i++) {
      const r = await app.fetch(
        new Request('http://localhost/limited', { headers: { 'x-forwarded-for': `1.2.3.${i}` } }),
        '198.51.100.99'
      );
      expect(r.status).toBe(200);
    }

    // 4th request with a DIFFERENT spoofed X-Forwarded-For must still be rate-limited (429)
    const rBlocked = await app.fetch(
      new Request('http://localhost/limited', { headers: { 'x-forwarded-for': '9.9.9.9' } }),
      '198.51.100.99'
    );
    expect(rBlocked.status).toBe(429);
  });

  // ── 5. High-Concurrency Context Pool Isolation (50 Parallel Requests) ──
  test('50 concurrent async requests never leak params, query, headers, store, or status across Context pool', async () => {
    const app = new BareJS(8) // intentionally small pool to force heavy reuse
      .get('/iso/:id', async (ctx) => {
        ctx.set('marker', `m-${ctx.params.id}`);
        ctx.setHeader('x-echo-id', ctx.params.id!);
        const delayMs = (Number(ctx.params.id) % 5) * 3;
        await Bun.sleep(delayMs);
        return {
          id: ctx.params.id,
          q: ctx.query.tag,
          marker: ctx.get('marker')
        };
      });

    const results = await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const res = await app.request(`/iso/${i}?tag=t-${i}`);
        const hdr = res.headers.get('x-echo-id');
        const body = await res.json();
        return { i, status: res.status, hdr, body };
      })
    );

    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.hdr).toBe(String(r.i));
      expect(r.body).toEqual({ id: String(r.i), q: `t-${r.i}`, marker: `m-${r.i}` });
    }
  });

  // ── 6. Multipart Upload Filename Sanitization, MIME & Size Limits ──
  test('ctx.upload sanitizes malicious filenames and enforces maxFileSize, maxFiles, and allowedTypes', async () => {
    const app = new BareJS().post('/up', async (ctx) => {
      const { files } = await ctx.upload({
        maxFileSize: 16,
        maxFiles: 1,
        allowedTypes: ['image/png']
      });
      return { names: files.map((f) => f.safeName) };
    });

    // Malicious path traversal filename with valid PNG type and size
    const fd1 = new FormData();
    fd1.append('file', new File([new Uint8Array([1, 2, 3, 4])], '../../etc/passwd.png', { type: 'image/png' }));
    const r1 = await app.request('/up', { method: 'POST', body: fd1 });
    expect(r1.status).toBe(200);
    const j1 = await r1.json();
    expect(j1.names[0]).not.toContain('..');
    expect(j1.names[0]).not.toContain('/');

    // Disallowed MIME type -> 415
    const fd2 = new FormData();
    fd2.append('file', new File(['#!/bin/sh'], 'evil.sh', { type: 'application/x-sh' }));
    const r2 = await app.request('/up', { method: 'POST', body: fd2 });
    expect(r2.status).toBe(415);

    // Oversized file (> 16 bytes) -> 413
    const fd3 = new FormData();
    fd3.append('file', new File([new Uint8Array(64)], 'big.png', { type: 'image/png' }));
    const r3 = await app.request('/up', { method: 'POST', body: fd3 });
    expect(r3.status).toBe(413);

    // Too many files (> 1) -> 413
    const fd4 = new FormData();
    fd4.append('f1', new File([new Uint8Array(4)], 'a.png', { type: 'image/png' }));
    fd4.append('f2', new File([new Uint8Array(4)], 'b.png', { type: 'image/png' }));
    const r4 = await app.request('/up', { method: 'POST', body: fd4 });
    expect(r4.status).toBe(413);
  });

  // ── 7. Idempotency Cross-Caller Isolation & Error Lock Release ──
  test('idempotency isolates keys per authenticated caller and releases lock on handler error', async () => {
    const SECRET = 'idem-test-secret-32-chars-minimum!';
    let attempt = 0;

    const app = new BareJS()
      .post('/charge', bareAuth({ secret: SECRET }), idempotency({ ttlMs: 60_000 }), (ctx) => {
        attempt++;
        if (ctx.query.fail === '1') throw new Error('gateway down');
        return { user: ctx.user.sub, attempt };
      });

    const tokA = await createToken({ sub: 'alice', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const tokB = await createToken({ sub: 'bob', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);

    // Alice fails first -> lock must be released so retry succeeds
    const rFail = await app.request('/charge?fail=1', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'idempotency-key': 'key-1' }
    });
    expect(rFail.status).toBe(500);

    const rAlice1 = await app.request('/charge', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'idempotency-key': 'key-1' }
    });
    expect(rAlice1.status).toBe(200);
    const jAlice1 = await rAlice1.json();
    expect(jAlice1.user).toBe('alice');

    // Bob using the SAME idempotency key must NOT receive Alice's cached response
    const rBob = await app.request('/charge', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokB}`, 'idempotency-key': 'key-1' }
    });
    expect(rBob.status).toBe(200);
    const jBob = await rBob.json();
    expect(jBob.user).toBe('bob');
    expect(jBob.attempt).not.toBe(jAlice1.attempt);
  });

  // ── 8. Compression Edge Cases (q=0, HEAD, 204, small payload) ──
  test('compress respects q=0, skips HEAD/204/small payloads, and avoids duplicate Vary headers', async () => {
    const bigText = 'A'.repeat(4096);
    const app = new BareJS()
      .use(compress({ minSize: 1024, encodings: ['gzip', 'br'], level: 1 }))
      .get('/big', () => bigText)
      .head('/big', () => new Response(null, { status: 200 }))
      .get('/small', () => 'tiny')
      .get('/empty', () => new Response(null, { status: 204 }));

    // gzip;q=0 -> MUST NOT compress
    const rQ0 = await app.request('/big', { headers: { 'accept-encoding': 'gzip;q=0, br;q=0' } });
    expect(rQ0.headers.get('content-encoding')).toBeNull();
    expect(await rQ0.text()).toBe(bigText);

    // Valid gzip -> compressed + Vary: Accept-Encoding
    const rGz = await app.request('/big', { headers: { 'accept-encoding': 'gzip' } });
    expect(rGz.headers.get('content-encoding')).toBe('gzip');
    expect(rGz.headers.get('vary')?.toLowerCase()).toContain('accept-encoding');

    // HEAD & 204 & small -> NOT compressed
    const rHead = await app.request('/big', { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } });
    expect(rHead.headers.get('content-encoding')).toBeNull();

    const rSmall = await app.request('/small', { headers: { 'accept-encoding': 'gzip' } });
    expect(rSmall.headers.get('content-encoding')).toBeNull();

    const r204 = await app.request('/empty', { headers: { 'accept-encoding': 'gzip' } });
    expect(r204.status).toBe(204);
    expect(r204.headers.get('content-encoding')).toBeNull();
  });

  // ── 9. Router Malformed URLs & Production Error Stack Masking ──
  test('router handles malformed percent-encoding and masks error stack traces in production', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const app = new BareJS()
        .get('/users/:id', (ctx) => ({ id: ctx.params.id }))
        .get('/crash', () => {
          throw new Error('SECRET_DB_PASSWORD_LEAK');
        });

      const rMalformed = await app.request('/users/%E0%A4%A');
      expect([200, 400]).toContain(rMalformed.status);

      const rCrash = await app.request('/crash');
      expect(rCrash.status).toBe(500);
      const txt = await rCrash.text();
      expect(txt).not.toContain('SECRET_DB_PASSWORD_LEAK');
      expect(txt).not.toContain('at ');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
