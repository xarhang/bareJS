import { describe, it, expect } from 'bun:test';
import {
  BareJS,
  redisStore,
  bareAuth as coreBareAuth,
  createToken as coreCreateToken,
  bareRpc as coreBareRpc,
  bareTreaty as coreBareTreaty
} from '../src/index';
import {
  BareEdge,
  bareAuth,
  createToken,
  basicAuth,
  hasRole,
  revokeToken,
  cors,
  csrf,
  idempotency,
  securityHeaders,
  bareRpc,
  bareTreaty
} from '../src/edge';
import { verifyWebhook, signWebhookPayload } from '../src/utils/webhooks';
import { metrics } from '../src/utils/metrics';
import { memoryStore, toIdempotencyStore } from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';

describe('Round 15 hardening & barejs/edge Web Crypto parity', () => {
  describe('1. barejs/edge Web Crypto security parity', () => {
    it('supports createToken, bareAuth, hasRole, revokeToken, and cookieName on BareEdge', async () => {
      const secret = 'edge-super-secret-key-32-chars-minimum!';
      const app = new BareEdge()
        .get('/admin', bareAuth({ secret, cookieName: 'jwt' }), hasRole('admin'), (ctx) => ({
          ok: true,
          sub: ctx.user?.sub
        }));

      const token = await createToken({ sub: 'u_1', role: 'admin', jti: 'jti-edge-1' }, secret, { expiresIn: '5m' });
      const userTok = await createToken({ sub: 'u_2', role: 'user' }, secret, { expiresIn: '5m' });

      const r1 = await app.request('/admin', { headers: { Authorization: `Bearer ${token}` } });
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ ok: true, sub: 'u_1' });

      // Cookie-based JWT auth
      const rCookie = await app.request('/admin', { headers: { Cookie: `jwt=${token}` } });
      expect(rCookie.status).toBe(200);

      // Wrong role -> 403
      const r403 = await app.request('/admin', { headers: { Authorization: `Bearer ${userTok}` } });
      expect(r403.status).toBe(403);

      // Revoked JTI -> 401
      revokeToken('jti-edge-1', 60_000);
      const rRev = await app.request('/admin', { headers: { Authorization: `Bearer ${token}` } });
      expect(rRev.status).toBe(401);
    });

    it('supports basicAuth, csrf, idempotency, and Web Crypto signed cookies on BareEdge', async () => {
      let calls = 0;
      const cookieSecret = 'cookie-hmac-secret-32-chars-long!!';
      const app = new BareEdge()
        .get('/ops', basicAuth({ user: 'ops', pass: 's3cr3t' }), () => ({ ops: true }))
        .post('/csrf-protected', csrf({ allowedOrigins: ['https://app.example.com'] }), () => ({ ok: true }))
        .post('/charge', idempotency({ ttlMs: 60_000 }), () => {
          calls++;
          return { chargeId: calls };
        })
        .post('/set-cookie', async (ctx) => {
          await ctx.setCookie('sid', 'session-42', { secret: cookieSecret, httpOnly: true });
          return { set: true };
        })
        .get('/get-cookie', async (ctx) => {
          const val = await ctx.getSignedCookie('sid', cookieSecret);
          return { val };
        });

      // Basic auth
      expect((await app.request('/ops')).status).toBe(401);
      const okBasic = await app.request('/ops', {
        headers: { Authorization: `Basic ${btoa('ops:s3cr3t')}` }
      });
      expect(okBasic.status).toBe(200);

      // CSRF
      const badCsrf = await app.request('/csrf-protected', {
        method: 'POST',
        headers: { Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' }
      });
      expect(badCsrf.status).toBe(403);
      const okCsrf = await app.request('/csrf-protected', {
        method: 'POST',
        headers: { Origin: 'https://app.example.com' }
      });
      expect(okCsrf.status).toBe(200);

      // Idempotency
      const c1 = await app.request('/charge', { method: 'POST', headers: { 'Idempotency-Key': 'k1' } });
      const c2 = await app.request('/charge', { method: 'POST', headers: { 'Idempotency-Key': 'k1' } });
      expect(await c1.json()).toEqual({ chargeId: 1 });
      expect(await c2.json()).toEqual({ chargeId: 1 });
      expect(c2.headers.get('x-idempotent-replayed')).toBe('true');
      expect(calls).toBe(1);

      // Signed cookies
      const setRes = await app.request('/set-cookie', { method: 'POST' });
      const setCookie = setRes.headers.get('set-cookie')!;
      expect(setCookie).toContain('sid=');
      const cookiePair = setCookie.split(';')[0]!;
      const getRes = await app.request('/get-cookie', { headers: { Cookie: cookiePair } });
      expect(await getRes.json()).toEqual({ val: 'session-42' });

      // Tampered signed cookie -> null
      const tamperedRes = await app.request('/get-cookie', { headers: { Cookie: `${cookiePair}tampered` } });
      expect(await tamperedRes.json()).toEqual({ val: null });
    });
  });

  describe('2. verifyWebhook streaming maxBytes & __proto__ stripping', () => {
    it('enforces maxBytes on chunked streams without Content-Length and strips __proto__', async () => {
      const secret = 'whsec_test_123';
      const app = new BareJS()
        .post('/hook', verifyWebhook({ secret, maxBytes: 64 }), (ctx) => ({
          hasProto: Object.hasOwn(ctx.body, '__proto__'),
          ok: ctx.body.ok
        }));

      // Oversized chunked ReadableStream without Content-Length header
      const bigBody = JSON.stringify({ data: 'x'.repeat(200) });
      const signedBig = await signWebhookPayload(bigBody, secret);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(bigBody.slice(0, 40)));
          controller.enqueue(new TextEncoder().encode(bigBody.slice(40)));
          controller.close();
        }
      });
      const reqBig = new Request('http://localhost/hook', {
        method: 'POST',
        headers: { 'x-bare-signature': signedBig.header },
        body: stream,
        duplex: 'half'
      } as RequestInit);
      const resBig = await app.fetch(reqBig);
      expect(resBig.status).toBe(413);

      // Valid payload containing __proto__
      const protoBody = '{"ok":true,"__proto__":{"polluted":true}}';
      const signedProto = await signWebhookPayload(protoBody, secret);
      const resProto = await app.request('/hook', {
        method: 'POST',
        headers: { 'x-bare-signature': signedProto.header },
        body: protoBody
      });
      expect(resProto.status).toBe(200);
      expect(await resProto.json()).toEqual({ hasProto: false, ok: true });
      expect(({} as any).polluted).toBeUndefined();
    });
  });

  describe('3. onRequest short-circuit/throw preserves onResponse & metrics inFlight', () => {
    it('does not leak metrics http_requests_in_flight when onRequest returns early or throws', async () => {
      const app = new BareJS()
        .use(metrics('/metrics'))
        .onRequest((req) => {
          const url = new URL(req.url);
          if (url.pathname === '/block') return new Response('Blocked', { status: 403 });
          if (url.pathname === '/boom') throw new Error('req hook crash');
        })
        .get('/ok', () => ({ ok: true }));

      expect((await app.request('/ok')).status).toBe(200);
      expect((await app.request('/block')).status).toBe(403);
      expect((await app.request('/boom')).status).toBe(500);

      const m = await (await app.request('/metrics')).text();
      expect(m).toContain('barejs_http_requests_in_flight 0');
    });
  });

  describe('4. Store headers preservation & CAS idempotency lock', () => {
    it('preserves headers in redisStore().set() JSON branch and enforces CAS lock in toIdempotencyStore()', async () => {
      const kv = new Map<string, string>();
      const mockRedis = {
        async get(k: string) { return kv.get(k) ?? null; },
        async set(k: string, v: string) { kv.set(k, v); return 'OK'; },
        async del(k: string) { kv.delete(k); return 1; },
        async incr(k: string) { const n = Number(kv.get(k) || '0') + 1; kv.set(k, String(n)); return n; }
      };
      const rs = redisStore(mockRedis, { prefix: 't:' });
      await rs.set('k1', { status: 201, body: { id: 1 }, headers: { location: '/items/1' }, expiresAt: Date.now() + 60_000 }, 60_000);
      const got = await rs.get('k1');
      expect(got?.headers).toEqual({ location: '/items/1' });

      // CAS token-verified lock in toIdempotencyStore
      const mem = memoryStore();
      const idemStore = toIdempotencyStore(mem);
      const tok1 = await idemStore.acquireToken!('job-1', 60_000);
      expect(tok1).toBeTruthy();
      expect(await idemStore.acquireToken!('job-1', 60_000)).toBeNull();
      // Stale/wrong token must NOT release the active lock
      await idemStore.release('job-1', 'wrong-token');
      expect(await idemStore.acquireToken!('job-1', 60_000)).toBeNull();
      // Correct token releases the lock
      await idemStore.release('job-1', tok1!);
      const tok2 = await idemStore.acquireToken!('job-1', 60_000);
      expect(tok2).toBeTruthy();
    });
  });

  describe('5. defineWorkflow UUID runId, suspendOnSleep & concurrency lock', () => {
    it('suspends on sleep when suspendOnSleep: true and resumes cleanly after wakeAt', async () => {
      const store = memoryStore();
      let stepRuns = 0;
      const wf = defineWorkflow(
        'sleep-flow',
        async (input: { x: number }, step) => {
          const a = await step.run('first', () => {
            stepRuns++;
            return input.x * 2;
          });
          await step.sleep('pause', 30);
          const b = await step.run('second', () => a + 1);
          return { b };
        },
        { store, suspendOnSleep: true }
      );

      const s1 = await wf.start({ x: 10 });
      expect(s1.runId.startsWith('wf_')).toBe(true);
      expect(s1.runId.length).toBeGreaterThan(20);
      expect(s1.status).toBe('waiting');
      expect(stepRuns).toBe(1);

      await new Promise((r) => setTimeout(r, 45));
      const s2 = await wf.resume(s1.runId);
      expect(s2.status).toBe('completed');
      expect(s2.output).toEqual({ b: 21 });
      expect(stepRuns).toBe(1); // memoized, never re-executed
    });
  });

  describe('6. Asymmetric CryptoKey & Post-Quantum ML-DSA (FIPS 204) JWT', () => {
    it('signs and verifies ES256 CryptoKey JWTs and supports ML-DSA-65 when runtime Web Crypto supports FIPS 204', async () => {
      // 1. Verify CryptoKey signing + verification on BareEdge (ES256, universal across all runtimes)
      const ecPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const ecTok = await createToken({ sub: 'pq-user', role: 'admin' }, ecPair.privateKey, { expiresIn: '5m' });
      const edgeApp = new BareEdge()
        .get('/ec', bareAuth({ publicKey: ecPair.publicKey, algorithms: ['ES256'] }), (ctx) => ({ sub: ctx.user?.sub }));
      const ecRes = await edgeApp.request('/ec', { headers: { Authorization: `Bearer ${ecTok}` } });
      expect(ecRes.status).toBe(200);
      expect(await ecRes.json()).toEqual({ sub: 'pq-user' });

      // 2. Probe native Web Crypto ML-DSA-65 (NIST FIPS 204 — supported on Bun >= 1.4 / Node >= 24.7)
      let mlPair: CryptoKeyPair | null = null;
      try {
        mlPair = (await crypto.subtle.generateKey({ name: 'ML-DSA-65' } as any, true, ['sign', 'verify'])) as CryptoKeyPair;
      } catch {
        mlPair = null;
      }

      if (mlPair) {
        const pqTok = await createToken({ sub: 'quantum-safe', role: 'admin' }, mlPair.privateKey, { expiresIn: '5m' });
        const pqEdge = new BareEdge()
          .get('/pq', bareAuth({ publicKey: mlPair.publicKey }), (ctx) => ({ sub: ctx.user?.sub }));
        const pqOk = await pqEdge.request('/pq', { headers: { Authorization: `Bearer ${pqTok}` } });
        expect(pqOk.status).toBe(200);
        expect(await pqOk.json()).toEqual({ sub: 'quantum-safe' });

        // Tampered ML-DSA signature must fail closed with 401
        const pqBad = await pqEdge.request('/pq', { headers: { Authorization: `Bearer ${pqTok.slice(0, -4)}AAAA` } });
        expect(pqBad.status).toBe(401);
      } else {
        // Older runtimes (Bun < 1.4 / Node < 24.7): ML-DSA allowlist still fails closed against HS256 downgrade
        const hsTok = await createToken({ sub: 'downgrade' }, 'secret-key-32-chars-minimum-1234', { expiresIn: '5m' });
        const pqStrict = new BareEdge()
          .get('/pq', bareAuth({ algorithms: ['ML-DSA-65'], secret: 'secret-key-32-chars-minimum-1234' }), () => ({ ok: true }));
        const res = await pqStrict.request('/pq', { headers: { Authorization: `Bearer ${hsTok}` } });
        expect(res.status).toBe(401);
      }
    });
  });

  describe('7. Extended JWS algorithms (HS384/512, PS256/512, ES384, EdDSA) & RFC 7515 crit fail-closed', () => {
    it('supports HS384, HS512, PS256, ES384, and EdDSA (CryptoKey + JWK) on both BareJS core and BareEdge', async () => {
      const secret = 'extended-hmac-secret-32-chars-min!';

      // HS384 & HS512 on core + edge
      const hs384Core = await coreCreateToken({ sub: 'hs384' }, secret, { algorithm: 'HS384', expiresIn: '5m' });
      const hs512Edge = await createToken({ sub: 'hs512' }, secret, { algorithm: 'HS512', expiresIn: '5m' });

      const coreHmacApp = new BareJS()
        .get('/me', coreBareAuth({ secret, algorithms: ['HS384', 'HS512'] }), (ctx) => ({ sub: ctx.user?.sub }));
      const edgeHmacApp = new BareEdge()
        .get('/me', bareAuth({ secret, algorithms: ['HS384', 'HS512'] }), (ctx) => ({ sub: ctx.user?.sub }));

      expect(await (await coreHmacApp.request('/me', { headers: { Authorization: `Bearer ${hs384Core}` } })).json()).toEqual({ sub: 'hs384' });
      expect(await (await coreHmacApp.request('/me', { headers: { Authorization: `Bearer ${hs512Edge}` } })).json()).toEqual({ sub: 'hs512' });
      expect(await (await edgeHmacApp.request('/me', { headers: { Authorization: `Bearer ${hs384Core}` } })).json()).toEqual({ sub: 'hs384' });
      expect(await (await edgeHmacApp.request('/me', { headers: { Authorization: `Bearer ${hs512Edge}` } })).json()).toEqual({ sub: 'hs512' });

      // RSA-PSS (PS256)
      const pssPair = await crypto.subtle.generateKey(
        { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify']
      );
      const psTok = await coreCreateToken({ sub: 'ps256-user' }, pssPair.privateKey, { expiresIn: '5m' });
      const corePsApp = new BareJS().get('/ps', coreBareAuth({ publicKey: pssPair.publicKey }), (ctx) => ({ sub: ctx.user?.sub }));
      const edgePsApp = new BareEdge().get('/ps', bareAuth({ publicKey: pssPair.publicKey }), (ctx) => ({ sub: ctx.user?.sub }));
      expect(await (await corePsApp.request('/ps', { headers: { Authorization: `Bearer ${psTok}` } })).json()).toEqual({ sub: 'ps256-user' });
      expect(await (await edgePsApp.request('/ps', { headers: { Authorization: `Bearer ${psTok}` } })).json()).toEqual({ sub: 'ps256-user' });

      // ECDSA P-384 (ES384)
      const ec384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
      const es384Tok = await createToken({ sub: 'es384-user' }, ec384.privateKey, { expiresIn: '5m' });
      const coreEc384 = new BareJS().get('/es', coreBareAuth({ publicKey: ec384.publicKey }), (ctx) => ({ sub: ctx.user?.sub }));
      expect(await (await coreEc384.request('/es', { headers: { Authorization: `Bearer ${es384Tok}` } })).json()).toEqual({ sub: 'es384-user' });

      // EdDSA (Ed25519) with CryptoKey & exported BareJwk
      let edPair: CryptoKeyPair | null = null;
      try {
        edPair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
      } catch {
        edPair = null;
      }
      if (edPair) {
        const edJwk = await crypto.subtle.exportKey('jwk', edPair.publicKey) as any;
        const edTok = await coreCreateToken({ sub: 'ed25519-user' }, edPair.privateKey, { expiresIn: '5m' });
        const coreEd = new BareJS().get('/ed', coreBareAuth({ publicKey: edJwk }), (ctx) => ({ sub: ctx.user?.sub }));
        const edgeEd = new BareEdge().get('/ed', bareAuth({ publicKey: edJwk }), (ctx) => ({ sub: ctx.user?.sub }));
        expect(await (await coreEd.request('/ed', { headers: { Authorization: `Bearer ${edTok}` } })).json()).toEqual({ sub: 'ed25519-user' });
        expect(await (await edgeEd.request('/ed', { headers: { Authorization: `Bearer ${edTok}` } })).json()).toEqual({ sub: 'ed25519-user' });
      }
    });

    it('fails closed (401) when JWS header contains RFC 7515 crit extension on both core and edge', async () => {
      const secret = 'crit-header-test-secret-32-chars!!';
      // Construct a legitimately signed HS256 JWT whose header includes `crit: ["exp"]`
      const hdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', crit: ['b64'] })).toString('base64url');
      const body = Buffer.from(JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
      const data = `${hdr}.${body}`;
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))).toString('base64url');
      const critToken = `${data}.${sig}`;

      // Core sync HS256 fast-path
      const coreSync = new BareJS().get('/x', coreBareAuth(secret), () => ({ ok: true }));
      expect((await coreSync.request('/x', { headers: { Authorization: `Bearer ${critToken}` } })).status).toBe(401);

      // Core multi-alg async path
      const coreAsync = new BareJS().get('/x', coreBareAuth({ secret, algorithms: ['HS256', 'HS384'] }), () => ({ ok: true }));
      expect((await coreAsync.request('/x', { headers: { Authorization: `Bearer ${critToken}` } })).status).toBe(401);

      // BareEdge path
      const edgeApp = new BareEdge().get('/x', bareAuth(secret), () => ({ ok: true }));
      expect((await edgeApp.request('/x', { headers: { Authorization: `Bearer ${critToken}` } })).status).toBe(401);

      // Non-canonical base64url signature ('=') must be rejected upfront on BareEdge
      const validTok = await createToken({ sub: 'u1' }, secret, { expiresIn: '5m' });
      expect((await edgeApp.request('/x', { headers: { Authorization: `Bearer ${validTok}=` } })).status).toBe(401);

      // Passing a string secret with an asymmetric algorithm must throw instead of silently signing HMAC
      await expect(coreCreateToken({ sub: 'u1' }, secret, { algorithm: 'RS256' })).rejects.toThrow(/CryptoKey/);
      await expect(createToken({ sub: 'u1' }, secret, { algorithm: 'EdDSA' })).rejects.toThrow(/CryptoKey/);
    });
  });

  describe('8. Docs-to-Code parity: cors(RegExp, methods[], maxAge) & EdgeContext.deleteCookie(opts)', () => {
    it('supports RegExp origin, string[] methods, maxAge preflight header, and EdgeContext.deleteCookie(options)', async () => {
      const app = new BareEdge()
        .use(cors({
          origin: /^https:\/\/[a-z0-9-]+\.example\.com$/,
          methods: ['GET', 'POST'],
          credentials: true,
          maxAge: 86400
        }))
        .get('/ping', () => ({ ok: true }))
        .post('/logout', (ctx) => {
          ctx.deleteCookie('sid', { path: '/', domain: '.example.com', secure: true, sameSite: 'Strict' });
          return { ok: true };
        });

      const preflight = await app.request('/ping', {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example.com' }
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET,POST');
      expect(preflight.headers.get('access-control-max-age')).toBe('86400');
      expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');

      const rejected = await app.request('/ping', {
        headers: { Origin: 'https://evil.org' }
      });
      expect(rejected.headers.get('access-control-allow-origin')).toBeNull();

      const logout = await app.request('/logout', { method: 'POST' });
      const sc = logout.headers.get('set-cookie')!;
      expect(sc).toContain('sid=');
      expect(sc).toContain('Max-Age=0');
      expect(sc).toContain('Domain=.example.com');
      expect(sc).toContain('Secure');
      expect(sc).toContain('SameSite=Strict');

      // securityHeaders() safe OWASP defaults (never surprise-breaks OAuth popups / CDN / Scalar docs)
      const defApp = new BareEdge().use(securityHeaders()).get('/h', () => ({ ok: true }));
      const defRes = await defApp.request('/h');
      expect(defRes.headers.get('permissions-policy')).toBe('geolocation=(), microphone=(), camera=()');
      expect(defRes.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');
      expect(defRes.headers.get('cross-origin-resource-policy')).toBeNull();
      expect(defRes.headers.get('content-security-policy')).toBeNull();

      // securityHeaders() strict OWASP opt-in preset + false opt-outs
      const strictApp = new BareEdge()
        .use(securityHeaders({
          contentSecurityPolicy: 'strict-api',
          crossOriginOpenerPolicy: 'same-origin',
          crossOriginResourcePolicy: 'same-origin',
          permissionsPolicy: false
        }))
        .get('/h', () => ({ ok: true }));
      const strictRes = await strictApp.request('/h');
      expect(strictRes.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(strictRes.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(strictRes.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(strictRes.headers.get('permissions-policy')).toBeNull();

      // bareRpc primary export & bareTreaty backward-compatible alias parity on Core + Edge
      expect(coreBareRpc).toBe(coreBareTreaty);
      expect(bareRpc).toBe(bareTreaty);
      const rpcApp = new BareJS().get('/hello/:name', (ctx) => ({ hi: ctx.params.name }));
      const rpcRes = await coreBareRpc(rpcApp).hello({ name: 'barejs' }).get();
      expect(rpcRes.ok && rpcRes.data).toEqual({ hi: 'barejs' });
    });
  });

  describe('9. Deep Security Hardening: RFC 6455 WS frames, Edge JWKS kid rotation & JWT alg confusion', () => {
    it('rejects RFC 6455 protocol violations (unmasked, RSV bits, reserved opcode, fragmented/oversized control, stray continuation) with 1002', async () => {
      const { EventEmitter } = await import('node:events');
      const { attachNodeWebSocket } = await import('../src/runtime/node-ws');

      const closeCodes: number[] = [];
      const activeSockets = new Set<any>();
      const fakeServer: any = new EventEmitter();
      attachNodeWebSocket(fakeServer, {
        routes: new Map([['/ws', { open() {}, message() {}, close() {} }]]),
        adapter: {
          open() {},
          message() {},
          close(_ws: any, code: number) { closeCodes.push(code); }
        }
      }, activeSockets, true);

      const sendRawFrameAfterUpgrade = async (frame: Buffer): Promise<{ destroyed: boolean; writes: Buffer[] }> => {
        const sock: any = new EventEmitter();
        const writes: Buffer[] = [];
        sock.destroyed = false;
        sock.write = (chunk: any) => { writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; };
        sock.end = (chunk?: any) => { if (chunk) sock.write(chunk); sock.destroyed = true; };
        sock.destroy = () => { sock.destroyed = true; };
        const fakeReq: any = {
          url: '/ws',
          headers: {
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'sec-websocket-version': '13'
          }
        };
        fakeServer.emit('upgrade', fakeReq, sock, Buffer.alloc(0));
        // Allow async upgrade handler microtasks (getWss) to settle
        await new Promise((r) => setTimeout(r, 5));
        sock.emit('data', frame);
        return { destroyed: sock.destroyed, writes };
      };

      const maskPayload = (b0: number, payload: Buffer): Buffer => {
        const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
        const masked = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
        if (payload.length < 126) {
          return Buffer.concat([Buffer.from([b0, 0x80 | payload.length]), mask, masked]);
        }
        const hdr = Buffer.alloc(4);
        hdr[0] = b0;
        hdr[1] = 0x80 | 126;
        hdr.writeUInt16BE(payload.length, 2);
        return Buffer.concat([hdr, mask, masked]);
      };

      // 1. Unmasked client text frame (RFC 6455 §5.1)
      expect((await sendRawFrameAfterUpgrade(Buffer.from([0x81, 0x02, 0x68, 0x69]))).destroyed).toBe(true);
      // 2. Non-zero RSV1 bit (0xC1)
      expect((await sendRawFrameAfterUpgrade(maskPayload(0xc1, Buffer.from('hi')))).destroyed).toBe(true);
      // 3. Reserved non-control opcode 0x3 (0x83)
      expect((await sendRawFrameAfterUpgrade(maskPayload(0x83, Buffer.from('hi')))).destroyed).toBe(true);
      // 4. Fragmented Ping control frame (fin=0, opcode=0x9 -> 0x09)
      expect((await sendRawFrameAfterUpgrade(maskPayload(0x09, Buffer.from('ping')))).destroyed).toBe(true);
      // 5. Oversized Ping control frame (payloadLen=126)
      expect((await sendRawFrameAfterUpgrade(maskPayload(0x89, Buffer.alloc(126, 0x41)))).destroyed).toBe(true);
      // 6. Unexpected continuation frame (fin=1, opcode=0x0 -> 0x80)
      expect((await sendRawFrameAfterUpgrade(maskPayload(0x80, Buffer.from('stray')))).destroyed).toBe(true);

      expect(closeCodes.length).toBe(6);
      expect(closeCodes.every((c) => c === 1002)).toBe(true);
      expect(activeSockets.size).toBe(0);
    });

    it('rotates Edge JWKS keys on unknown kid and fails closed on forged kid or alg confusion', async () => {
      const k1 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const k2 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const jwk1 = { ...(await crypto.subtle.exportKey('jwk', k1.publicKey) as any), kid: 'kid-1', alg: 'ES256', use: 'sig' };
      const jwk2 = { ...(await crypto.subtle.exportKey('jwk', k2.publicKey) as any), kid: 'kid-2', alg: 'ES256', use: 'sig' };

      let activeKeys = [jwk1];
      let fetchCount = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: any) => {
        if (String(input) === 'https://jwks.example.test/.well-known/jwks.json') {
          fetchCount++;
          return new Response(JSON.stringify({ keys: activeKeys }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      try {
        const edgeApp = new BareEdge()
          .get('/jwks', bareAuth({
            jwksUri: 'https://jwks.example.test/.well-known/jwks.json',
            algorithms: ['ES256']
          }), (ctx) => ({ sub: ctx.user?.sub }));

        const tok1 = await createToken({ sub: 'u1' }, k1.privateKey, { kid: 'kid-1', expiresIn: '5m' });
        const r1 = await edgeApp.request('/jwks', { headers: { Authorization: `Bearer ${tok1}` } });
        expect(r1.status).toBe(200);
        expect(fetchCount).toBe(1);

        // Rotate JWKS to kid-2 -> unknown kid triggers force-refresh
        activeKeys = [jwk2];
        const tok2 = await createToken({ sub: 'u2' }, k2.privateKey, { kid: 'kid-2', expiresIn: '5m' });
        const r2 = await edgeApp.request('/jwks', { headers: { Authorization: `Bearer ${tok2}` } });
        expect(r2.status).toBe(200);
        expect(await r2.json()).toEqual({ sub: 'u2' });
        expect(fetchCount).toBe(2);

        // Unknown kid-3 fails closed (401) without crashing
        const tok3 = await createToken({ sub: 'u3' }, k2.privateKey, { kid: 'kid-3', expiresIn: '5m' });
        const r3 = await edgeApp.request('/jwks', { headers: { Authorization: `Bearer ${tok3}` } });
        expect(r3.status).toBe(401);

        // Algorithm confusion: HS256 token sent to ES256 JWKS endpoint -> 401
        const hsTok = await createToken({ sub: 'evil' }, 'secret-key-32-chars-minimum-1234', { expiresIn: '5m' });
        const r4 = await edgeApp.request('/jwks', { headers: { Authorization: `Bearer ${hsTok}` } });
        expect(r4.status).toBe(401);

        // alg: none attack -> 401
        const noneHdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
        const noneBody = Buffer.from(JSON.stringify({ sub: 'admin' })).toString('base64url');
        const r5 = await edgeApp.request('/jwks', { headers: { Authorization: `Bearer ${noneHdr}.${noneBody}.` } });
        expect(r5.status).toBe(401);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });
});



