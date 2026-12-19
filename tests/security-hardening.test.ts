import { describe, expect, it } from 'bun:test';
import {
  BareJS,
  bareAuth,
  createToken,
  compress,
  idempotency,
  redisStore,
  staticFile
} from '../src/index';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const b64url = (input: string | Uint8Array) => Buffer.from(input).toString('base64url');

describe('Security Hardening & Bug Fixes', () => {
  it('bareAuth rejects non-object JWT payload and enforces issuer & audience', async () => {
    const secret = 'hardening-secret';
    const app = new BareJS();

    app.get('/protected', bareAuth({ secret, issuer: 'https://auth.example.com', audience: 'api-v1' }), (ctx) => ({ user: ctx.user }));

    // Non-object payload (array)
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const arrayPayload = b64url(JSON.stringify(['admin']));
    const { createHmac } = await import('node:crypto');
    const sig = b64url(createHmac('sha256', secret).update(`${header}.${arrayPayload}`).digest());
    const resArr = await app.request('/protected', {
      headers: { Authorization: `Bearer ${header}.${arrayPayload}.${sig}` }
    });
    expect(resArr.status).toBe(401);

    // Wrong issuer
    const badIss = await createToken({ sub: '1', iss: 'https://evil.com', aud: 'api-v1' }, secret);
    const resIss = await app.request('/protected', {
      headers: { Authorization: `Bearer ${badIss}` }
    });
    expect(resIss.status).toBe(401);

    // Wrong audience
    const badAud = await createToken({ sub: '1', iss: 'https://auth.example.com', aud: 'other-api' }, secret);
    const resAud = await app.request('/protected', {
      headers: { Authorization: `Bearer ${badAud}` }
    });
    expect(resAud.status).toBe(401);

    // Valid issuer and array audience
    const valid = await createToken({ sub: '1', iss: 'https://auth.example.com', aud: ['web', 'api-v1'] }, secret);
    const resOk = await app.request('/protected', {
      headers: { Authorization: `Bearer ${valid}` }
    });
    expect(resOk.status).toBe(200);
    expect((await resOk.json()).user.sub).toBe('1');
  });

  it('bareAuth JWKS enforces cooldown on unknown kid and skips enc keys', async () => {
    const kp = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    let fetchCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount++;
      return Response.json({
        keys: [
          { ...jwk, kid: 'enc-key', use: 'enc', alg: 'ES256' },
          { ...jwk, kid: 'sig-key', use: 'sig', alg: 'ES256' }
        ]
      });
    }) as any;

    try {
      const app = new BareJS();
      app.get('/jwks', bareAuth({ jwksUri: 'https://idp.test/jwks.json', algorithms: ['ES256'] }), () => ({ ok: true }));

      const signJwt = async (kid: string) => {
        const header = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }));
        const payload = b64url(JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 60 }));
        const data = `${header}.${payload}`;
        const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(data));
        return `${data}.${b64url(new Uint8Array(sig))}`;
      };

      // Reject enc key
      const encToken = await signJwt('enc-key');
      const rEnc = await app.request('/jwks', { headers: { Authorization: `Bearer ${encToken}` } });
      expect(rEnc.status).toBe(401);

      // Spamming unknown kid should NOT re-fetch JWKS repeatedly (cooldown active)
      const beforeSpam = fetchCount;
      for (let i = 0; i < 5; i++) {
        const badTok = await signJwt(`unknown-${i}`);
        const rBad = await app.request('/jwks', { headers: { Authorization: `Bearer ${badTok}` } });
        expect(rBad.status).toBe(401);
      }
      expect(fetchCount).toBe(beforeSpam);

      // Valid sig key still works
      const goodTok = await signJwt('sig-key');
      const rOk = await app.request('/jwks', { headers: { Authorization: `Bearer ${goodTok}` } });
      expect(rOk.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('idempotency externalStore writes cache before releasing lock', async () => {
    const ops: string[] = [];
    const store = {
      data: new Map<string, any>(),
      async get(k: string) {
        return this.data.get(k);
      },
      async set(k: string, entry: any) {
        await new Promise((r) => setTimeout(r, 15));
        ops.push('set');
        this.data.set(k, entry);
      },
      async acquire() {
        ops.push('acquire');
        return true;
      },
      async release() {
        ops.push('release');
      }
    };

    const app = new BareJS();
    app.post('/pay', idempotency({ store }), (ctx) => ctx.status(201).json({ paid: true }));

    const res = await app.request('/pay', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'k-order-1' }
    });
    expect(res.status).toBe(201);
    await new Promise((r) => setTimeout(r, 40));

    expect(ops).toEqual(['acquire', 'set', 'release']);
  });

  it('redisStore recovers missing TTL (-1) and preserves empty rawBodyBase64', async () => {
    const kv = new Map<string, string>();
    const pexpireCalls: string[] = [];
    const mockClient = {
      async send(cmd: string, args: string[]) {
        if (cmd === 'INCR') {
          const next = Number(kv.get(args[0]!) || '0') + 1;
          kv.set(args[0]!, String(next));
          return next;
        }
        if (cmd === 'PTTL') return -1; // Simulate missing TTL
        if (cmd === 'PEXPIRE') {
          pexpireCalls.push(args[0]!);
          return 1;
        }
        if (cmd === 'GET') return kv.get(args[0]!) ?? null;
        if (cmd === 'SET') {
          kv.set(args[0]!, args[1]!);
          return 'OK';
        }
        if (cmd === 'DEL') {
          kv.delete(args[0]!);
          return 1;
        }
        return null;
      }
    };

    const store = redisStore(mockClient, { prefix: 'test:' });
    // Simulate count === 2 with PTTL === -1
    kv.set('test:rl:ip1', '1');
    const rl = await store.increment('ip1', 5000);
    expect(rl.count).toBe(2);
    expect(pexpireCalls).toContain('test:rl:ip1');

    // Empty rawBodyBase64 should still return rawBody (0-byte ArrayBuffer)
    await store.set('empty-res', { status: 204, rawBody: new ArrayBuffer(0), contentType: 'text/plain', expiresAt: Date.now() + 5000 }, 5000);
    const got = await store.get('empty-res');
    expect(got?.rawBody).toBeInstanceOf(ArrayBuffer);
    expect(got?.rawBody?.byteLength).toBe(0);
  });

  it('compress respects q=0 in Accept-Encoding', async () => {
    const app = new BareJS();
    app.use(compress({ minSize: 10, encodings: ['zstd', 'br', 'gzip'] }));
    app.get('/data', () => 'x'.repeat(200));

    const res = await app.request('/data', {
      headers: { 'Accept-Encoding': 'zstd;q=0, br;q=0, gzip' }
    });
    expect(res.headers.get('content-encoding')).toBe('gzip');

    const resNone = await app.request('/data', {
      headers: { 'Accept-Encoding': 'zstd;q=0, br;q=0, gzip;q=0' }
    });
    expect(resNone.headers.get('content-encoding')).toBeNull();
  });

  it('staticFile serves realFile safely when cacheMetadata is enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-static-sec-'));
    const outside = mkdtempSync(join(tmpdir(), 'bare-outside-'));
    try {
      writeFileSync(join(dir, 'hello.txt'), 'hello-safe');
      writeFileSync(join(outside, 'secret.txt'), 'top-secret');
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'escape.txt'));

      const app = new BareJS();
      app.use(staticFile(dir, { cacheMetadata: { maxEntries: 10, ttlMs: 5000 } }));

      const ok1 = await app.request('/hello.txt');
      expect(ok1.status).toBe(200);
      expect(await ok1.text()).toBe('hello-safe');

      // Cache hit
      const ok2 = await app.request('/hello.txt');
      expect(ok2.status).toBe(200);
      expect(await ok2.text()).toBe('hello-safe');

      // Symlink escape blocked
      const esc = await app.request('/escape.txt');
      expect(esc.status).toBe(403);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('jsonBody rejects oversized payload even with non-numeric Content-Length', async () => {
    const app = new BareJS();
    app.post('/limited', async (ctx) => {
      const body = await ctx.jsonBody(20);
      return { body };
    });

    const bigPayload = JSON.stringify({ data: 'a'.repeat(50) });
    const res = await app.request('/limited', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': 'invalid-number'
      },
      body: bigPayload
    });
    expect(res.status).toBe(413);
  });

  it('setCookie sanitizes name/path/domain and applies Set-Cookie on redirect/html/text without duplicates', async () => {
    const { Context } = await import('../src/index');
    const c = new Context();
    expect(() => c.setCookie('bad;name', '1')).toThrow();
    expect(() => c.setCookie('ok', '1', { path: '/\r\nSet-Cookie: evil=1' })).toThrow();
    expect(() => c.setCookie('ok', '1', { domain: 'a.com; evil' })).toThrow();

    const app = new BareJS();
    app.get('/mw-redirect', (ctx, next) => {
      ctx.setCookie('sid', 'abc123');
      return ctx.redirect('/login');
    }, () => ({ unreachable: true }));

    app.get('/html-cookie', (ctx) => ctx.setCookie('theme', 'dark').html('<h1>hi</h1>'));

    const redir = await app.request('/mw-redirect');
    expect(redir.status).toBe(302);
    expect(redir.headers.get('set-cookie')).toContain('sid=abc123');

    const html = await app.request('/html-cookie');
    expect(html.status).toBe(200);
    expect(html.headers.getSetCookie()).toHaveLength(1);
    expect(html.headers.get('set-cookie')).toContain('theme=dark');
  });

  it('getQuery ignores Object.prototype keys and response projector ignores __proto__', async () => {
    const { Type, createResponseFilter } = await import('../src/index');
    const app = new BareJS();
    app.get('/q', (ctx) => ({
      toStringVal: ctx.getQuery('toString') ?? null,
      constructorVal: ctx.getQuery('constructor') ?? null,
      real: ctx.getQuery('a') ?? null
    }));

    const res = await app.request('/q?a=1');
    const data = await res.json();
    expect(data).toEqual({ toStringVal: null, constructorVal: null, real: '1' });

    const schema = Type.Object({ name: Type.String(), ['__proto__']: Type.Optional(Type.Any()) } as any);
    const filter = createResponseFilter(schema);
    const out = filter({ name: 'alice', extra: 'secret' });
    expect(out).toEqual({ name: 'alice' });
  });

  it('radix JIT does not match /users or /users/ to /users/:id with empty param', async () => {
    const app = new BareJS();
    app.get('/users/:id', (ctx) => ({ id: ctx.params.id }));

    const r1 = await app.request('/users');
    expect(r1.status).toBe(404);

    const r2 = await app.request('/users/');
    expect(r2.status).toBe(404);

    const r3 = await app.request('/users/42');
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ id: '42' });
  });

  it('dynamic cors attaches headers when handler/middleware returns raw Response directly', async () => {
    const { cors } = await import('../src/index');
    const app = new BareJS();
    app.use(cors({ origin: ['https://app.example.com'], credentials: true }));
    app.get('/raw', () => Response.json({ ok: true }));
    app.get('/raw-async', async () => new Response('async-ok'));

    const res = await app.request('/raw', { headers: { Origin: 'https://app.example.com' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');

    const res2 = await app.request('/raw-async', { headers: { Origin: 'https://app.example.com' } });
    expect(res2.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  it('staticFallback executes global middleware such as securityHeaders and cors', async () => {
    const { cors, securityHeaders, staticFile } = await import('../src/index');
    const dir = mkdtempSync(join(tmpdir(), 'bare-static-mw-'));
    try {
      writeFileSync(join(dir, 'hello.txt'), 'hello static');
      const app = new BareJS();
      app.use(cors({ origin: 'https://static.example.com' }));
      app.use(securityHeaders());
      app.use(staticFile(dir));

      const res = await app.request('/hello.txt');
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('hello static');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('access-control-allow-origin')).toBe('https://static.example.com');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bareClient replaces overlapping param names like :id and :id_sub accurately', async () => {
    const { bareClient } = await import('../src/index');
    const app = new BareJS();
    app.get('/users/:id/items/:id_sub', (ctx) => ({
      id: ctx.params.id,
      id_sub: ctx.params.id_sub
    }));

    const client = bareClient(app);
    const data = await client.get('/users/:id/items/:id_sub', {
      params: { id: '42', id_sub: 'item-9' }
    });
    expect(data).toEqual({ id: '42', id_sub: 'item-9' });
  });

  it('trustProxy defaults to false and ignores spoofed X-Forwarded-For', async () => {
    const app = new BareJS();
    app.get('/ip', (ctx) => ({ ip: ctx.ip }));
    const res = await app.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '8.8.8.8' } }),
      '203.0.113.10'
    );
    expect((await res.json()).ip).toBe('203.0.113.10');
  });

  it('csrf() blocks state-changing requests missing Origin and Referer unless allowMissingOrigin or same-origin', async () => {
    const { csrf } = await import('../src/index');
    const app = new BareJS().use(csrf()).post('/mutate', () => ({ ok: true }));

    const missing = await app.request('/mutate', { method: 'POST' });
    expect(missing.status).toBe(403);

    const sameOrigin = await app.request('/mutate', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-origin' }
    });
    expect(sameOrigin.status).toBe(200);
  });

  it('timeout() detaches timed-out Context so pooled requests do not corrupt running handlers', async () => {
    const { timeout } = await import('../src/index');
    const app = new BareJS(1);
    app.use(timeout(20));

    let capturedAfterTimeout: string | undefined;
    app.get('/slow', async (ctx) => {
      ctx.set('tag', 'slow-req');
      await Bun.sleep(60);
      capturedAfterTimeout = ctx.get('tag');
      return { ok: true };
    });
    app.get('/fast', (ctx) => {
      ctx.set('tag', 'fast-req');
      return { tag: ctx.get('tag') };
    });

    const slowRes = await app.request('/slow');
    expect(slowRes.status).toBe(408);

    const fastRes = await app.request('/fast');
    expect(fastRes.status).toBe(200);
    expect(await fastRes.json()).toEqual({ tag: 'fast-req' });

    await Bun.sleep(60);
    expect(capturedAfterTimeout).toBe('slow-req');
  });

  it('short-circuiting middleware (rateLimit 429) retains cors and securityHeaders', async () => {
    const { cors, securityHeaders, rateLimit } = await import('../src/index');
    const app = new BareJS();
    app.use(cors({ origin: 'https://client.example.com' }));
    app.use(securityHeaders());
    app.use(rateLimit({ max: 1, windowMs: 10_000 }));
    app.get('/limited', () => ({ ok: true }));

    const ok = await app.request('/limited');
    expect(ok.status).toBe(200);

    const blocked = await app.request('/limited');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('access-control-allow-origin')).toBe('https://client.example.com');
    expect(blocked.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('jsonBody() enforces maxBytes even when Content-Length is spoofed smaller', async () => {
    const app = new BareJS();
    app.post('/json', async (ctx) => {
      const body = await ctx.jsonBody(10);
      return body;
    });

    const res = await app.request('/json', {
      method: 'POST',
      headers: {
        'Content-Type': 'Application/JSON',
        'Content-Length': '2'
      },
      body: JSON.stringify({ secret: 'this-is-way-longer-than-10-bytes' })
    });
    expect(res.status).toBe(413);
  });

  it('rpc() enforces maxBatchSize and hides internal error messages in production', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const app = new BareJS().rpc('/rpc', {
        fail: () => {
          throw new Error('sensitive db password');
        }
      }, { maxBatchSize: 2 });

      const errRes = await app.request('/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'fail', id: 1 })
      });
      const errJson: any = await errRes.json();
      expect(errJson.error.message).toBe('Internal error');

      const batchRes = await app.request('/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', method: 'fail', id: 1 },
          { jsonrpc: '2.0', method: 'fail', id: 2 },
          { jsonrpc: '2.0', method: 'fail', id: 3 }
        ])
      });
      expect(batchRes.status).toBe(400);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('compress() preserves Vary: Origin and ignores substring matches like x-br', async () => {
    const { cors, compress } = await import('../src/index');
    const app = new BareJS();
    app.use(cors({ origin: 'https://app.example.com' }));
    app.use(compress({ minSize: 10 }));
    app.get('/data', () => 'x'.repeat(200));

    const noMatch = await app.request('/data', {
      headers: { 'Accept-Encoding': 'x-br' }
    });
    expect(noMatch.headers.get('content-encoding')).toBeNull();

    const compressed = await app.request('/data', {
      headers: { 'Accept-Encoding': 'gzip' }
    });
    expect(compressed.headers.get('content-encoding')).toBe('gzip');
    const vary = compressed.headers.get('vary') || '';
    expect(vary.toLowerCase()).toContain('origin');
    expect(vary.toLowerCase()).toContain('accept-encoding');
  });

  it('csrf() enforces Sec-Fetch-Site: cross-site against allowedOrigins and falls back to Referer when Origin is absent', async () => {
    const { csrf } = await import('../src/index');

    // Without allowedOrigins, Sec-Fetch-Site: cross-site MUST block even if Origin matches request host
    const strictApp = new BareJS();
    strictApp.use(csrf());
    strictApp.post('/mutate', () => ({ ok: true }));

    const crossBlocked = await strictApp.request('/mutate', {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        Origin: 'http://localhost'
      }
    });
    expect(crossBlocked.status).toBe(403);
    expect((await crossBlocked.json()).message).toBe('Cross-site request blocked');

    // Missing Origin + valid same-origin Referer is allowed
    const refererOk = await strictApp.request('/mutate', {
      method: 'POST',
      headers: { Referer: 'http://localhost/dashboard' }
    });
    expect(refererOk.status).toBe(200);

    // Missing Origin + malformed Referer is rejected
    const badReferer = await strictApp.request('/mutate', {
      method: 'POST',
      headers: { Referer: 'not a valid url' }
    });
    expect(badReferer.status).toBe(403);
    expect((await badReferer.json()).message).toBe('Invalid Referer header');

    // With allowedOrigins, cross-site is allowed ONLY when Origin matches allowedOrigins
    const partnerApp = new BareJS();
    partnerApp.use(csrf({ allowedOrigins: ['https://partner.example'] }));
    partnerApp.post('/mutate', () => ({ ok: true }));

    const partnerOk = await partnerApp.request('/mutate', {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        Origin: 'https://partner.example'
      }
    });
    expect(partnerOk.status).toBe(200);

    const partnerNoOrigin = await partnerApp.request('/mutate', {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        Referer: 'https://partner.example/form'
      }
    });
    expect(partnerNoOrigin.status).toBe(403);
  });

  it('cors() emits Access-Control-Expose-Headers on raw Response returns and Allow-Credentials on preflight', async () => {
    const { cors } = await import('../src/index');
    const app = new BareJS();
    app.use(
      cors({
        origin: 'https://app.example.com',
        credentials: true,
        exposedHeaders: ['X-Request-Id', 'X-RateLimit-Remaining']
      })
    );
    app.get('/raw', () => new Response('raw-body', { status: 200 }));
    app.get('/json', () => ({ ok: true }));

    const preflight = await app.request('/raw', { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('vary')).toBe('Origin');

    const rawRes = await app.request('/raw');
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get('access-control-expose-headers')).toBe('X-Request-Id, X-RateLimit-Remaining');
    expect(rawRes.headers.get('access-control-allow-credentials')).toBe('true');

    const jsonRes = await app.request('/json');
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('access-control-expose-headers')).toBe('X-Request-Id, X-RateLimit-Remaining');
    expect(jsonRes.headers.get('vary')).toContain('Origin');
  });

  it('cors() never emits Allow-Credentials with wildcard origin or credentials: false, preserves Vary on thrown errors, and handles immutable 204/304 responses', async () => {
    const { cors } = await import('../src/index');

    // 1. Wildcard origin + credentials: true MUST NOT emit Access-Control-Allow-Credentials
    const wildApp = new BareJS();
    wildApp.use(cors({ origin: '*', credentials: true }));
    wildApp.get('/ping', () => ({ ok: true }));
    const wildPre = await wildApp.request('/ping', { method: 'OPTIONS' });
    expect(wildPre.headers.get('access-control-allow-credentials')).toBeNull();
    const wildGet = await wildApp.request('/ping');
    expect(wildGet.headers.get('access-control-allow-credentials')).toBeNull();
    // Wildcard static CORS must not unnecessarily emit Vary: Origin
    expect(wildGet.headers.get('vary')).toBeNull();

    // 2. Explicit origin + credentials: false + maxAge MUST emit Access-Control-Max-Age on preflight,
    //    MUST NOT emit Access-Control-Allow-Credentials,
    //    MUST preserve Vary: Origin even when route throws an error,
    //    and MUST clone immutable 204 / 304 responses with null body safely.
    const strictApp = new BareJS();
    strictApp.use(cors({ origin: 'https://app.example.com', credentials: false, maxAge: 3600 }));
    strictApp.get('/ok', () => ({ ok: true }));
    strictApp.get('/boom', () => {
      throw new Error('boom');
    });
    const makeImmutableNullStatus = (status: number) => {
      const r = new Response(null, { status });
      Object.defineProperty(r.headers, 'set', {
        value: () => {
          throw new TypeError('Headers are immutable');
        }
      });
      // Simulate proxied/fetch response where `.body` is a closed ReadableStream instead of null
      Object.defineProperty(r, 'body', {
        get: () => new ReadableStream({ start(c) { c.close(); } })
      });
      return r;
    };
    strictApp.get('/imm-204', () => makeImmutableNullStatus(204));
    strictApp.get('/imm-304', () => makeImmutableNullStatus(304));

    const strictPre = await strictApp.request('/ok', { method: 'OPTIONS' });
    expect(strictPre.headers.get('access-control-allow-credentials')).toBeNull();
    expect(strictPre.headers.get('access-control-max-age')).toBe('3600');
    const strictGet = await strictApp.request('/ok');
    expect(strictGet.headers.get('access-control-allow-credentials')).toBeNull();

    const errRes = await strictApp.request('/boom');
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get('vary')).toContain('Origin');

    const r204 = await strictApp.request('/imm-204');
    expect(r204.status).toBe(204);
    expect(r204.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const r304 = await strictApp.request('/imm-304');
    expect(r304.status).toBe(304);
    expect(r304.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    // 3. Dynamic CORS (array origin) emits Access-Control-Expose-Headers on raw Response returns
    const dynApp = new BareJS();
    dynApp.use(cors({ origin: ['https://app.example.com'], exposedHeaders: ['X-Dyn-Id'] }));
    dynApp.get('/dyn-raw', () => new Response('dyn', { status: 200 }));
    const dynRes = await dynApp.request('/dyn-raw', { headers: { Origin: 'https://app.example.com' } });
    expect(dynRes.status).toBe(200);
    expect(dynRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(dynRes.headers.get('access-control-expose-headers')).toBe('X-Dyn-Id');

    // 4. Invalid / negative / non-finite maxAge values MUST NOT emit Access-Control-Max-Age
    for (const badAge of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badAgeApp = new BareJS();
      badAgeApp.use(cors({ origin: 'https://app.example.com', maxAge: badAge }));
      badAgeApp.get('/x', () => ({ ok: true }));
      const pre = await badAgeApp.request('/x', { method: 'OPTIONS' });
      expect(pre.headers.get('access-control-max-age')).toBeNull();
    }
  });

  it('csrf() ignores invalid X-Forwarded-Proto and invalid X-Forwarded-Host values under trustProxy', async () => {
    const { csrf } = await import('../src/index');
    const app = new BareJS().trustProxy(true);
    app.use(csrf());
    app.post('/action', () => ({ ok: true }));

    // Invalid X-Forwarded-Proto ("javascript") must fall back to request protocol (http:) instead of corrupting origin
    const res = await app.fetch(
      new Request('http://internal.local/action', {
        method: 'POST',
        headers: {
          'X-Forwarded-Host': 'app.example.com',
          'X-Forwarded-Proto': 'javascript',
          Origin: 'http://app.example.com'
        }
      })
    );
    expect(res.status).toBe(200);

    // Invalid X-Forwarded-Host ("evil.com/path") must be ignored and fall back to valid Host header
    const spoofedRes = await app.fetch(
      new Request('http://internal.local/action', {
        method: 'POST',
        headers: {
          Host: 'app.example.com',
          'X-Forwarded-Host': 'evil.com/path',
          Origin: 'http://evil.com'
        }
      })
    );
    expect(spoofedRes.status).toBe(403);

    const fallbackHostRes = await app.fetch(
      new Request('http://internal.local/action', {
        method: 'POST',
        headers: {
          Host: 'app.example.com',
          'X-Forwarded-Host': 'evil.com/path',
          Origin: 'http://app.example.com'
        }
      })
    );
    expect(fallbackHostRes.status).toBe(200);
  });

  it('proxy-ip rejects malformed IPv4/IPv6 inputs, non-digit CIDR prefix bits, and supports ::/0 CIDR', async () => {
    const { isTrustedProxyIp } = await import('../src/core/proxy-ip');
    expect(isTrustedProxyIp('2001:db8::1', ['2001:db8::1'])).toBe(true);
    // parseInt("1z", 16) would return 1 if hex char validation were bypassed!
    expect(isTrustedProxyIp('2001:db8::1z', ['2001:db8::1'])).toBe(false);
    expect(isTrustedProxyIp('2001:db8::1G', ['2001:db8::1'])).toBe(false);
    expect(isTrustedProxyIp('2001:db8::1!', ['2001:db8::1'])).toBe(false);
    expect(isTrustedProxyIp('2001:db8::1/', ['2001:db8::1'])).toBe(false);

    // 5-octet IPv4 must be rejected (must not silently parse first 4 octets)
    expect(isTrustedProxyIp('10.0.0.1.99', ['10.0.0.1'])).toBe(false);

    // Non-digit CIDR prefix lengths (+8, whitespace, scientific notation) must be rejected
    expect(isTrustedProxyIp('10.1.2.3', ['10.0.0.0/+8'])).toBe(false);
    expect(isTrustedProxyIp('10.1.2.3', ['10.0.0.0/ 8'])).toBe(false);
    expect(isTrustedProxyIp('10.1.2.3', ['10.0.0.0/1e1'])).toBe(false);

    // Full expanded IPv4-mapped IPv6 rule must match ONLY the exact IPv4 address, never another IPv4
    expect(isTrustedProxyIp('10.0.0.1', ['0:0:0:0:0:ffff:10.0.0.1'])).toBe(true);
    expect(isTrustedProxyIp('10.0.0.2', ['0:0:0:0:0:ffff:10.0.0.1'])).toBe(false);

    // Non-zero IPv6 prefix with ::ffff:10.0.0.1 tail must NOT spoof IPv4 trusted rule 10.0.0.1
    expect(isTrustedProxyIp('2001:0:0:0:0:ffff:10.0.0.1', ['10.0.0.1'])).toBe(false);

    // IPv6 /0 CIDR matches any valid IPv6 address
    expect(isTrustedProxyIp('2001:db8::1', ['::/0'])).toBe(true);
  });

  it('proxy-ip enforces exact IPv4/IPv6/CIDR/Host boundaries and extractPeerIp shapes', async () => {
    const { isTrustedProxyIp, isValidHostHeader, extractPeerIp } = await import('../src/core/proxy-ip');

    // IPv4 parser boundaries (length !== 4, non-digits, digit '9', octet 255)
    expect(isTrustedProxyIp('10.0.0.1.99', ['10.0.0.0/24'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.+1', ['10.0.0.0/24'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0. 1', ['10.0.0.0/24'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.9', ['10.0.0.0/24'])).toBe(true);
    expect(isTrustedProxyIp('10.0.0.255', ['10.0.0.0/24'])).toBe(true);

    // IPv6 parser boundaries (:::, empty segment, hex boundaries 0/9/A/F/a/f, :: missing count)
    expect(isValidHostHeader('[:::]')).toBe(false);
    expect(isValidHostHeader('[2001:::1]')).toBe(false);
    expect(isValidHostHeader('[1234]')).toBe(false);
    expect(isValidHostHeader('[:1:2:3:4:5:6:7]')).toBe(false);
    expect(isValidHostHeader('[1:2:3:4:5:6:7:]')).toBe(false);
    expect(isValidHostHeader('[9:A:F:a:f:0::1]')).toBe(true);
    expect(isValidHostHeader('[1:2:3:4:5:6::8]')).toBe(true);
    expect(isValidHostHeader('[1:2:3:4:5:6:7::8]')).toBe(false);

    // Host header length, dot, and port 0..65535 exact boundaries
    expect(isValidHostHeader(null as any)).toBe(false);
    expect(isValidHostHeader('')).toBe(false);
    expect(isValidHostHeader('a'.repeat(255))).toBe(true);
    expect(isValidHostHeader('a'.repeat(256))).toBe(false);
    expect(isValidHostHeader('a..')).toBe(false);
    expect(isValidHostHeader('[::1]:0')).toBe(true);
    expect(isValidHostHeader('[::1]:65535')).toBe(true);
    expect(isValidHostHeader('[::1]:65536')).toBe(false);
    expect(isValidHostHeader('example.com:0')).toBe(true);
    expect(isValidHostHeader('example.com:65535')).toBe(true);
    expect(isValidHostHeader('example.com:65536')).toBe(false);

    // isTrustedProxyIp guard checks & malformed rules
    expect(isTrustedProxyIp('10.0.0.1', false)).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', [])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', {} as any)).toBe(false);
    expect(isTrustedProxyIp(undefined, ['10.0.0.1'])).toBe(false);
    expect(isTrustedProxyIp('', ['10.0.0.1'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', [null as any, '', '   ', '10.0.0.2'])).toBe(false);

    // Full expanded IPv4-mapped IPv6 peer against IPv4 CIDR + every group g[0..5] non-zero rejection
    expect(isTrustedProxyIp('0:0:0:0:0:ffff:10.0.0.1', ['10.0.0.0/24'])).toBe(true);
    const badMapped = [
      '1:0:0:0:0:ffff:10.0.0.1',
      '0:1:0:0:0:ffff:10.0.0.1',
      '0:0:1:0:0:ffff:10.0.0.1',
      '0:0:0:1:0:ffff:10.0.0.1',
      '0:0:0:0:1:ffff:10.0.0.1',
      '0:0:0:0:0:fffe:10.0.0.1'
    ];
    for (const addr of badMapped) {
      expect(isTrustedProxyIp(addr, ['10.0.0.0/24'])).toBe(false);
      // Also test as rule against IPv4 peer (guards line 189 ruleGroups[0..5])
      expect(isTrustedProxyIp('10.0.0.1', [addr])).toBe(false);
    }

    // ::ffff: exact vs CIDR rules + IPv4/IPv6 CIDR 0 / 32 / 128 exact boundaries & out-of-range
    expect(isTrustedProxyIp('10.0.0.1', ['::ffff:10.0.0.1'])).toBe(true);
    expect(isTrustedProxyIp('10.0.0.1', ['::ffff:10.0.0.0/104'])).toBe(true);
    expect(isTrustedProxyIp('2001:db8::1', ['2001:db8::1/128'])).toBe(true);
    expect(isTrustedProxyIp('2001:db8::2', ['2001:db8::1/128'])).toBe(false);
    expect(isTrustedProxyIp('2001:db8::1', ['2001:db8::/129'])).toBe(false);
    expect(isTrustedProxyIp('2001:db8::1', ['not:valid:v6/64'])).toBe(false);
    expect(isTrustedProxyIp('2001:db8::1', ['2001:db8::/abc'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', ['10.0.0.1/32'])).toBe(true);
    expect(isTrustedProxyIp('10.0.0.2', ['10.0.0.1/32'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', ['0.0.0.0/0'])).toBe(true);
    expect(isTrustedProxyIp('10.0.0.1', ['10.0.0.0/33'])).toBe(false);
    expect(isTrustedProxyIp('10.0.0.1', ['bad.ip/24'])).toBe(false);

    // extractPeerIp object shapes ({ ip }, Deno { remoteAddr: { hostname } })
    const dummyReq = new Request('http://localhost/');
    expect(extractPeerIp(dummyReq, { ip: '1.2.3.4' })).toBe('1.2.3.4');
    expect(extractPeerIp(dummyReq, { remoteAddr: { hostname: '5.6.7.8' } })).toBe('5.6.7.8');
  });

  it('cors() and csrf() cover remaining boundary & preflight branches', async () => {
    const { cors, csrf } = await import('../src/index');

    // CORS: default vs custom allowedHeaders, maxAge: 0, existing non-Origin Vary, empty origin '', async wildcard Vary
    const defApp = new BareJS().use(cors({ origin: '*' })).get('/a', async () => ({ ok: true }));
    const defPre = await defApp.request('/a', { method: 'OPTIONS' });
    expect(defPre.headers.get('access-control-allow-headers')).toBe('Content-Type, Authorization');
    const asyncWild = await defApp.request('/a');
    expect(asyncWild.headers.get('vary')).toBeNull();

    const zeroAgeApp = new BareJS()
      .use(cors({ origin: 'https://app.example.com', maxAge: 0, allowedHeaders: 'X-Custom' }))
      .get('/vary', (ctx) => {
        ctx.setHeader('Vary', 'Accept-Language');
        return { ok: true };
      });
    const zeroPre = await zeroAgeApp.request('/vary', { method: 'OPTIONS' });
    expect(zeroPre.headers.get('access-control-max-age')).toBe('0');
    expect(zeroPre.headers.get('access-control-allow-headers')).toBe('X-Custom');
    const varyRes = await zeroAgeApp.request('/vary');
    expect(varyRes.headers.get('vary')).toContain('Origin');
    expect(varyRes.headers.get('vary')).toContain('Accept-Language');

    const emptyOriginApp = new BareJS().use(cors({ origin: '' })).get('/raw', () => new Response('x'));
    const emptyRes = await emptyOriginApp.request('/raw');
    expect(emptyRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(emptyRes.headers.get('vary')).toContain('Origin');

    // Dynamic CORS: missing Origin header with permissive fn, OPTIONS credentials && matched matrix
    let fnSawNull = false;
    const fnApp = new BareJS()
      .use(
        cors({
          origin: (o) => {
            if (!o) fnSawNull = true;
            return true;
          }
        })
      )
      .get('/fn', () => ({ ok: true }));
    const fnRes = await fnApp.request('/fn');
    expect(fnSawNull).toBe(false);
    expect(fnRes.headers.get('access-control-allow-origin')).toBeNull();

    const dynCredsApp = new BareJS()
      .use(cors({ origin: ['https://ok.test'], credentials: true }))
      .get('/c', () => ({ ok: true }));
    const dynDisallowedPre = await dynCredsApp.request('/c', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.test' }
    });
    expect(dynDisallowedPre.headers.get('access-control-allow-credentials')).toBeNull();

    const dynNoCredsApp = new BareJS()
      .use(cors({ origin: ['https://ok.test'], credentials: false }))
      .get('/c', () => ({ ok: true }));
    const dynAllowedNoCredsPre = await dynNoCredsApp.request('/c', {
      method: 'OPTIONS',
      headers: { Origin: 'https://ok.test' }
    });
    expect(dynAllowedNoCredsPre.headers.get('access-control-allow-credentials')).toBeNull();

    // CSRF: Host header overrides internal URL origin (line 38) + cross-site with disallowed Origin when allowedOrigins is set (line 66)
    const csrfHostApp = new BareJS().use(csrf({ allowedOrigins: ['https://partner.example'] })).post('/p', () => ({ ok: true }));
    const hostMatch = await csrfHostApp.fetch(
      new Request('http://internal.local/p', {
        method: 'POST',
        headers: { Host: 'public.example.com', Origin: 'http://public.example.com' }
      })
    );
    expect(hostMatch.status).toBe(200);

    const crossEvil = await csrfHostApp.fetch(
      new Request('http://public.example.com/p', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' }
      })
    );
    expect(crossEvil.status).toBe(403);
    expect((await crossEvil.json()).message).toBe('Cross-site request blocked');
  });
});



