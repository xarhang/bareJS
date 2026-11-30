import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BareJS,
  Type,
  bareAuth,
  createToken,
  revokeToken,
  csrf,
  staticFile,
  bareClient,
  bareTreaty,
  type StandardSchemaV1
} from '../src/index';
import { BareEdge } from '../src/edge';
import { serveUws } from '../src/runtime/uws';

describe('Security & Regression Suite (RCE, Fail-Closed, Traversal, uWS, Spoofing)', () => {
  // ── 1. Codegen / RCE Injection Resistance (GHSA-952m-m7x7-mg46 class) ──
  test('schema property names with JS injection payloads cannot execute code in JIT projector', async () => {
    let pwned = false;
    (globalThis as any).__barejs_rce_flag = () => { pwned = true; };

    const payloads = [
      'x,globalThis.__barejs_rce_flag(),y',
      'a"];globalThis.__barejs_rce_flag();//',
      'a\'];globalThis.__barejs_rce_flag();//',
      'a`${globalThis.__barejs_rce_flag()}`',
      'a\n;globalThis.__barejs_rce_flag();//',
      'a\u2028globalThis.__barejs_rce_flag()'
    ];

    try {
      const props: Record<string, any> = {};
      for (const p of payloads) props[p] = Type.Optional(Type.String());

      const app = new BareJS().post(
        '/codegen-test',
        { body: Type.Object(props), response: Type.Object(props) },
        (ctx) => ({ ...ctx.body, secret_leak: 'must-strip' })
      );

      const input: Record<string, string> = {};
      for (const p of payloads) input[p] = 'safe-val';

      const res = await app.request('/codegen-test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input)
      });

      expect(res.status).toBe(200);
      expect(pwned).toBe(false);
      const out = await res.json();
      expect(out.secret_leak).toBeUndefined();
      for (const p of payloads) {
        expect(out[p]).toBe('safe-val');
      }
    } finally {
      delete (globalThis as any).__barejs_rce_flag;
    }
  });

  test('route paths containing quotes, backticks, or template expressions cannot execute code', async () => {
    let pwned = false;
    (globalThis as any).__barejs_route_rce = () => { pwned = true; };
    try {
      const app = new BareJS()
        .get('/safe/${globalThis.__barejs_route_rce()}', () => 'ok1')
        .get('/quote"test', () => 'ok2')
        .get("/single'quote", () => 'ok3');
      app.compile();

      expect(pwned).toBe(false);
      const r1 = await app.request('/safe/$%7BglobalThis.__barejs_route_rce()%7D');
      expect(r1.status).toBe(404); // encoded path does not match literal, and never executed
      expect(pwned).toBe(false);
    } finally {
      delete (globalThis as any).__barejs_route_rce;
    }
  });

  // ── 2. Async Standard Schema Fail-Closed (GHSA-7f78-4837-6rc4 class) ──
  test('async Standard Schema fails closed on issues across query, headers, params, body, and response', async () => {
    const rejectAsync = (msg: string): StandardSchemaV1 => ({
      '~standard': {
        version: 1,
        vendor: 'fail-closed-test',
        validate: async () => {
          await Bun.sleep(2);
          return { issues: [{ message: msg }] };
        }
      }
    });

    const app = new BareJS()
      .get('/q', { query: rejectAsync('bad query') }, () => 'should-not-run')
      .get('/h', { headers: rejectAsync('bad header') }, () => 'should-not-run')
      .get('/p/:id', { params: rejectAsync('bad param') }, () => 'should-not-run')
      .post('/b', { body: rejectAsync('bad body') }, () => 'should-not-run')
      .get('/r', { response: rejectAsync('bad response') }, () => ({ leaked: true }));

    expect((await app.request('/q?a=1')).status).toBe(400);
    expect((await app.request('/h', { headers: { 'x-test': '1' } })).status).toBe(400);
    expect((await app.request('/p/123')).status).toBe(400);
    expect((await app.request('/b', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(400);
    const rResp = await app.request('/r');
    expect(rResp.status).toBe(500);
    expect(await rResp.text()).not.toContain('leaked');
  });

  test('Standard Schema returning malformed non-spec values or throwing synchronously fails closed', async () => {
    const weirdOutputs: any[] = [null, undefined, 'ok', 123, {}];
    const app = new BareJS();
    weirdOutputs.forEach((ret, i) => {
      app.post(`/weird/${i}`, {
        body: {
          '~standard': { version: 1, vendor: 'weird', validate: () => Promise.resolve(ret) }
        } as any
      }, () => 'should-not-run');
    });
    app.post('/sync-throw', {
      body: {
        '~standard': { version: 1, vendor: 'throw', validate: () => { throw new Error('boom'); } }
      } as any
    }, () => 'should-not-run');

    for (let i = 0; i < weirdOutputs.length; i++) {
      const r = await app.request(`/weird/${i}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 })
      });
      expect(r.status).toBe(400);
    }

    const rThrow = await app.request('/sync-throw', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 })
    });
    expect(rThrow.status).toBe(400);
  });

  // ── 3. Prototype Pollution Resistance (Core & Edge) ──
  test('blocks prototype pollution across JSON body, query, cookies, and BareEdge', async () => {
    const app = new BareJS().post('/pp', async (ctx) => {
      const body = await ctx.jsonBody();
      return {
        hasProtoInBody: Object.hasOwn(body, '__proto__'),
        hasProtoInQuery: Object.hasOwn(ctx.query, '__proto__'),
        hasProtoInCookie: Object.hasOwn(ctx.cookies, '__proto__')
      };
    });

    const res = await app.request('/pp?__proto__=bad&constructor=bad&prototype=bad&ok=1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: '__proto__=bad; constructor=bad; ok=yes'
      },
      body: '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},"ok":1}'
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.hasProtoInBody).toBe(false);
    expect(data.hasProtoInQuery).toBe(false);
    expect(data.hasProtoInCookie).toBe(false);
    expect(({} as any).polluted).toBeUndefined();
    expect(({} as any).polluted2).toBeUndefined();

    const edge = new BareEdge().get('/edge-pp', (ctx) => ({
      qProto: '__proto__' in ctx.query,
      cProto: '__proto__' in ctx.cookies,
      ok: ctx.query.ok
    }));
    const er = await edge.request('/edge-pp?__proto__=x&ok=yes', {
      headers: { cookie: '__proto__=x; constructor=y' }
    });
    expect(await er.json()).toEqual({ qProto: false, cProto: false, ok: 'yes' });
  });

  // ── 4. Static File Path Traversal & Null Byte Protection ──
  test('staticFile blocks directory traversal, encoded dot-dot, and null bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'barejs-sec-static-'));
    try {
      writeFileSync(join(dir, 'public.txt'), 'public-ok');
      const app = new BareJS().use(staticFile(dir, { etag: false, cacheMetadata: false }));

      const ok = await app.request('/public.txt');
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe('public-ok');

      const attacks = [
        '/../etc/passwd',
        '/%2e%2e/etc/passwd',
        '/%2e%2e%2f%2e%2e%2fetc/passwd',
        '/public.txt%00.png',
        '/..%5c..%5cetc/passwd'
      ];
      for (const path of attacks) {
        const r = await app.request(path);
        expect([400, 403, 404]).toContain(r.status);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── 5. uWebSockets.js Ephemeral Buffer Copy & Streaming Framing Regression ──
  test('serveUws copies ephemeral ArrayBuffer across multi-chunk POST without corruption', async () => {
    let anyHandler: any = null;
    const mockApp = {
      any(_p: string, h: any) { anyHandler = h; return mockApp; },
      listen(_h: string, _p: number, cb: (t: any) => void) { cb({}); }
    };
    const mockUws = {
      App: () => mockApp,
      us_socket_local_port: () => 8080,
      us_listen_socket_close: () => {}
    };

    let receivedBody = '';
    const handle = serveUws(
      {
        port: 8080,
        hostname: '127.0.0.1',
        reusePort: true,
        maxRequestBodySize: 1024,
        async fetch(req) {
          receivedBody = await req.text();
          return new Response(receivedBody);
        }
      },
      mockUws
    );

    let onDataCb: ((ab: ArrayBuffer, isLast: boolean) => void) | null = null;
    let writtenBody = '';
    const writtenHeaders: Record<string, string> = {};
    const mockRes = {
      onAborted() {},
      onData(cb: (ab: ArrayBuffer, isLast: boolean) => void) { onDataCb = cb; },
      getRemoteAddressAsText() { return Buffer.from('127.0.0.1'); },
      cork(fn: () => void) { fn(); },
      writeStatus() {},
      writeHeader(k: string, v: string) { writtenHeaders[k.toLowerCase()] = v; },
      write(chunk: any) { writtenBody += Buffer.from(chunk).toString('utf8'); return true; },
      end(chunk?: any) { if (chunk) writtenBody += Buffer.from(chunk).toString('utf8'); }
    };
    const mockReq = {
      getMethod: () => 'post',
      getUrl: () => '/chunked',
      getQuery: () => '',
      forEach(cb: (k: string, v: string) => void) { cb('host', 'localhost'); }
    };

    anyHandler(mockRes, mockReq);
    expect(onDataCb).not.toBeNull();

    // Reuse & zero the SAME ArrayBuffer after each chunk (exact uWebSockets.js C++ behavior!)
    const sharedBuf = new ArrayBuffer(16);
    const view = new Uint8Array(sharedBuf);
    const sendChunk = (str: string, isLast: boolean) => {
      const bytes = Buffer.from(str);
      view.set(bytes);
      onDataCb!(sharedBuf.slice(0, bytes.length), isLast);
      // Immediately overwrite original memory
      view.fill(0);
    };

    // Also test in-place mutation of the exact ArrayBuffer passed to onDataCb
    const mutBuf1 = new Uint8Array(Buffer.from('hello-')).buffer;
    onDataCb!(mutBuf1, false);
    new Uint8Array(mutBuf1).fill(0x58); // overwrite with 'XXXXXX' right after callback returns!

    const mutBuf2 = new Uint8Array(Buffer.from('world-')).buffer;
    onDataCb!(mutBuf2, false);
    new Uint8Array(mutBuf2).fill(0x59); // overwrite with 'YYYYYY'!

    sendChunk('2026', true);

    await new Promise((r) => setTimeout(r, 20));
    expect(receivedBody).toBe('hello-world-2026');
    expect(writtenBody).toBe('hello-world-2026');
    expect(writtenHeaders['content-length']).toBeUndefined();
    expect(writtenHeaders['transfer-encoding']).toBeUndefined();
    handle.stop();
  });

  test('serveUws enforces 413 Payload Too Large across multi-chunk POST', () => {
    let anyHandler: any = null;
    const mockApp = {
      any(_p: string, h: any) { anyHandler = h; return mockApp; },
      listen(_h: string, _p: number, cb: (t: any) => void) { cb({}); }
    };
    const mockUws = {
      App: () => mockApp,
      us_socket_local_port: () => 8080,
      us_listen_socket_close: () => {}
    };

    let fetchCalled = false;
    const handle = serveUws(
      {
        port: 8080,
        hostname: '127.0.0.1',
        reusePort: true,
        maxRequestBodySize: 10,
        fetch() { fetchCalled = true; return new Response('ok'); }
      },
      mockUws
    );

    let onDataCb: any = null;
    let statusOut = '';
    const mockRes = {
      onAborted() {},
      onData(cb: any) { onDataCb = cb; },
      getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
      cork(fn: () => void) { fn(); },
      writeStatus(s: string) { statusOut = s; },
      writeHeader() {},
      end() {}
    };
    anyHandler(mockRes, {
      getMethod: () => 'post',
      getUrl: () => '/big',
      getQuery: () => '',
      forEach() {}
    });

    onDataCb(new Uint8Array(Buffer.from('123456')).buffer, false);
    onDataCb(new Uint8Array(Buffer.from('789012')).buffer, true);

    expect(statusOut).toBe('413 Payload Too Large');
    expect(fetchCalled).toBe(false);
    handle.stop();
  });

  // ── 6. TrustProxy CIDR Spoofing, CSRF, & JWT Hardening ──
  test('trustProxy CIDR allowlist blocks spoofed X-Forwarded-For from untrusted IPs', async () => {
    const app = new BareJS()
      .trustProxy(['10.0.0.0/8'])
      .get('/ip', (ctx) => ({ ip: ctx.ip }));
    app.compile();

    // Untrusted external client spoofing X-Forwarded-For: 127.0.0.1
    const rUntrusted = await app.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '127.0.0.1' } }),
      '203.0.113.5'
    );
    expect(await rUntrusted.json()).toEqual({ ip: '203.0.113.5' });

    // Trusted internal load balancer inside 10.0.0.0/8
    const rTrusted = await app.fetch(
      new Request('http://localhost/ip', { headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.1' } }),
      '10.1.2.3'
    );
    expect(await rTrusted.json()).toEqual({ ip: '198.51.100.7' });
  });

  test('bareAuth rejects alg=none, tampered signature, expired token, and revoked jti', async () => {
    const SECRET = 'super-secret-jwt-key-32-chars-min!!';
    const app = new BareJS()
      .get('/secret', bareAuth({ secret: SECRET }), (ctx) => ({ user: ctx.user }));

    // 1. alg: none bypass attempt
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const nonePayload = Buffer.from(JSON.stringify({ sub: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    const rNone = await app.request('/secret', { headers: { authorization: `Bearer ${noneHeader}.${nonePayload}.` } });
    expect(rNone.status).toBe(401);

    // 2. Expired token
    const expired = await createToken({ sub: 'u1', exp: Math.floor(Date.now() / 1000) - 10 }, SECRET);
    const rExp = await app.request('/secret', { headers: { authorization: `Bearer ${expired}` } });
    expect(rExp.status).toBe(401);

    // 3. Valid token -> then revoked via jti
    const valid = await createToken({ sub: 'u2', jti: 'jti-revoke-test', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const rOk = await app.request('/secret', { headers: { authorization: `Bearer ${valid}` } });
    expect(rOk.status).toBe(200);

    revokeToken('jti-revoke-test', 60_000);
    const rRevoked = await app.request('/secret', { headers: { authorization: `Bearer ${valid}` } });
    expect(rRevoked.status).toBe(401);
  });

  test('csrf middleware blocks cross-origin POST and allows configured origin', async () => {
    const app = new BareJS()
      .use(csrf({ allowedOrigins: ['https://app.example.com'] }))
      .post('/transfer', () => ({ transferred: true }));

    const rEvil = await app.request('/transfer', {
      method: 'POST',
      headers: { origin: 'https://evil.attacker.test' }
    });
    expect(rEvil.status).toBe(403);

    const rGood = await app.request('/transfer', {
      method: 'POST',
      headers: { origin: 'https://app.example.com' }
    });
    expect(rGood.status).toBe(200);
  });

  // ── 7. bareTreaty Param Injection / Encoding Resistance ──
  test('bareTreaty URL-encodes path params to prevent path traversal or query injection', async () => {
    const app = new BareJS().get('/users/:id', (ctx) => ({ id: decodeURIComponent(ctx.params.id!) }));
    const api = bareTreaty(app);

    const r = await api.users('../admin?role=super').get<{ id: string }>();
    expect(r.ok).toBe(true);
    expect(r.data?.id).toBe('../admin?role=super');

    const client = bareClient(app);
    const r404 = await client.safe.get('/does-not-exist');
    expect(r404.ok).toBe(false);
    expect(r404.status).toBe(404);
  });
});
