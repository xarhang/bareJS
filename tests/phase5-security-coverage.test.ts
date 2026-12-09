import { describe, it, expect } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import {
  isHmacAlg,
  isMlDsaAlg,
  isSupportedAsymmetricAlg,
  getHmacHash,
  getNodeHmacHash,
  getAsymmetricAlgParams,
  getVerifyParams,
  getExpectedKty,
  inferAlgFromCryptoKey,
  inferDefaultAlgsFromKey,
  inferJwkAlg,
  parseDurationSeconds,
  stripProtoKeys,
  pemToDerWeb
} from '../src/security/jwt-algs';
import { cors } from '../src/security/cors';
import { redisStore } from '../src/security/store';
import {
  bareAuth as edgeBareAuth,
  createToken as edgeCreateToken,
  revokeToken as edgeRevokeToken,
  isTokenRevoked as edgeIsTokenRevoked,
  basicAuth as edgeBasicAuth,
  hasRole as edgeHasRole
} from '../src/security/edge-auth';

describe('Phase 5: Security & Auth Production Coverage', () => {
  describe('1. jwt-algs.ts Complete Algorithm Matrix & Key Inference', () => {
    it('covers all 16 JWS algorithm params, verify params, kty, and hash mappings', () => {
      expect(isHmacAlg('HS256')).toBe(true);
      expect(isHmacAlg('HS384')).toBe(true);
      expect(isHmacAlg('HS512')).toBe(true);
      expect(isMlDsaAlg('ML-DSA-44')).toBe(true);
      expect(isMlDsaAlg('ML-DSA-65')).toBe(true);
      expect(isMlDsaAlg('ML-DSA-87')).toBe(true);

      expect(getHmacHash('HS256')).toBe('SHA-256');
      expect(getHmacHash('HS384')).toBe('SHA-384');
      expect(getHmacHash('HS512')).toBe('SHA-512');
      expect(getNodeHmacHash('HS256')).toBe('sha256');
      expect(getNodeHmacHash('HS384')).toBe('sha384');
      expect(getNodeHmacHash('HS512')).toBe('sha512');

      const asymAlgs = [
        'RS256', 'RS384', 'RS512',
        'PS256', 'PS384', 'PS512',
        'ES256', 'ES384', 'ES512',
        'EdDSA',
        'ML-DSA-44', 'ML-DSA-65', 'ML-DSA-87'
      ] as const;

      for (const alg of asymAlgs) {
        expect(isSupportedAsymmetricAlg(alg)).toBe(true);
        expect(getAsymmetricAlgParams(alg)).toBeDefined();
        expect(getVerifyParams(alg)).toBeDefined();
      }

      expect(getExpectedKty('RS256')).toBe('RSA');
      expect(getExpectedKty('PS512')).toBe('RSA');
      expect(getExpectedKty('ES384')).toBe('EC');
      expect(getExpectedKty('EdDSA')).toBe('OKP');
      expect(getExpectedKty('ML-DSA-65')).toBe('AKP');
    });

    it('infers algorithms from CryptoKey, JWK, duration strings, stripProtoKeys, and pemToDerWeb', () => {
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'ML-DSA-65' } } as any)).toBe('ML-DSA-65');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'Ed25519' } } as any)).toBe('EdDSA');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'ECDSA', namedCurve: 'P-256' } } as any)).toBe('ES256');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'ECDSA', namedCurve: 'P-384' } } as any)).toBe('ES384');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'ECDSA', namedCurve: 'P-521' } } as any)).toBe('ES512');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'RSA-PSS', hash: { name: 'SHA-256' } } } as any)).toBe('PS256');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'RSA-PSS', hash: { name: 'SHA-384' } } } as any)).toBe('PS384');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'RSA-PSS', hash: 'SHA-512' } } as any)).toBe('PS512');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-384' } } } as any)).toBe('RS384');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-512' } } } as any)).toBe('RS512');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'HMAC', hash: { name: 'SHA-256' } } } as any)).toBe('HS256');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'HMAC', hash: { name: 'SHA-384' } } } as any)).toBe('HS384');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'HMAC', hash: { name: 'SHA-512' } } } as any)).toBe('HS512');
      expect(inferAlgFromCryptoKey({ algorithm: { name: 'UNKNOWN' } } as any)).toBeUndefined();
      expect(inferAlgFromCryptoKey({} as any)).toBeUndefined();

      expect(inferDefaultAlgsFromKey({ kty: 'OKP', crv: 'Ed25519' })).toEqual(['EdDSA']);
      expect(inferDefaultAlgsFromKey({ kty: 'EC', crv: 'P-384' })).toEqual(['ES384']);
      expect(inferDefaultAlgsFromKey({ kty: 'EC', crv: 'P-521' })).toEqual(['ES512']);
      expect(inferDefaultAlgsFromKey({ kty: 'EC', crv: 'P-256' })).toEqual(['ES256']);
      expect(inferDefaultAlgsFromKey({ kty: 'RSA' })).toBeNull();

      expect(inferJwkAlg({ kty: 'OKP' })).toBe('EdDSA');
      expect(inferJwkAlg({ kty: 'EC', crv: 'P-384' })).toBe('ES384');
      expect(inferJwkAlg({ kty: 'EC', crv: 'P-521' })).toBe('ES512');
      expect(inferJwkAlg({ kty: 'EC', crv: 'P-256' })).toBe('ES256');
      expect(inferJwkAlg({ kty: 'RSA' })).toBe('RS256');

      expect(parseDurationSeconds(10)).toBe(10);
      expect(parseDurationSeconds('30s')).toBe(30);
      expect(parseDurationSeconds('2m')).toBe(120);
      expect(parseDurationSeconds('1h')).toBe(3600);
      expect(parseDurationSeconds('2d')).toBe(172800);
      expect(() => parseDurationSeconds('invalid')).toThrow(/Invalid expiresIn/);

      // stripProtoKeys handles nested arrays and objects
      const payload = JSON.parse('{"arr":[{"__proto__":{"p":1},"ok":true}],"__proto__":{"q":2}}');
      stripProtoKeys(payload);
      expect(Object.hasOwn(payload, '__proto__')).toBe(false);
      expect(Object.hasOwn(payload.arr[0], '__proto__')).toBe(false);

      // pemToDerWeb decodes PEM body to ArrayBuffer
      const der = pemToDerWeb('-----BEGIN PUBLIC KEY-----\nAQIDBA==\n-----END PUBLIC KEY-----');
      expect(Array.from(new Uint8Array(der))).toEqual([1, 2, 3, 4]);
    });
  });

  describe('2. cors.ts Static Empty, Sync/Async Response & Vary-Origin Branches', () => {
    it('handles empty origin "", static origin with async/plain returns, and dynamic origin sync/async with Vary merging', async () => {
      // 1. origin: '' (strictly disabled cross-origin, still sets Vary: Origin)
      const appEmpty = new BareJS();
      appEmpty.use(cors({ origin: '' }));
      appEmpty.get('/async', async () => new Response('ok', { headers: { Vary: 'Accept-Encoding' } }));
      appEmpty.get('/plain', () => ({ ok: true }));

      const rOpt = await appEmpty.fetch(new Request('http://localhost/async', { method: 'OPTIONS' }));
      expect(rOpt.status).toBe(204);
      expect(rOpt.headers.get('vary')).toBe('Origin');

      const rAsync = await appEmpty.fetch(new Request('http://localhost/async'));
      expect(rAsync.headers.get('vary')).toBe('Accept-Encoding, Origin');

      const rPlain = await appEmpty.fetch(new Request('http://localhost/plain'));
      expect(rPlain.headers.get('vary')).toBe('Origin');

      // 2. Static non-wildcard origin with exposedHeaders + plain async object return
      const appStatic = new BareJS();
      appStatic.use(cors({ origin: 'https://app.example.com', credentials: true, exposedHeaders: ['X-Total'], maxAge: 600 }));
      appStatic.get('/obj', async (ctx) => {
        ctx.setHeader('Vary', 'Accept-Encoding');
        return { ok: true };
      });
      const rStatic = await appStatic.fetch(new Request('http://localhost/obj'));
      expect(rStatic.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect(rStatic.headers.get('access-control-allow-credentials')).toBe('true');
      expect(rStatic.headers.get('access-control-expose-headers')).toBe('X-Total');
      expect(rStatic.headers.get('vary')).toContain('Origin');

      // 3. Dynamic origin (RegExp) with sync Response, async Response, matched & unmatched origins
      const appDyn = new BareJS();
      appDyn.use(cors({ origin: /^https:\/\/.*\.barejs\.dev$/, credentials: true, exposedHeaders: 'X-Req-Id', maxAge: 300 }));
      appDyn.get('/sync-res', () => new Response('sync', { headers: { Vary: 'Accept' } }));
      appDyn.get('/async-res', async () => new Response('async', { headers: { 'Access-Control-Allow-Origin': 'stale' } }));
      appDyn.get('/plain', () => ({ ok: true }));

      const rMatchSync = await appDyn.fetch(new Request('http://localhost/sync-res', { headers: { Origin: 'https://docs.barejs.dev' } }));
      expect(rMatchSync.headers.get('access-control-allow-origin')).toBe('https://docs.barejs.dev');
      expect(rMatchSync.headers.get('access-control-allow-credentials')).toBe('true');
      expect(rMatchSync.headers.get('access-control-expose-headers')).toBe('X-Req-Id');
      expect(rMatchSync.headers.get('vary')).toBe('Accept, Origin');

      const rUnmatchSync = await appDyn.fetch(new Request('http://localhost/sync-res', { headers: { Origin: 'https://evil.com' } }));
      expect(rUnmatchSync.headers.get('access-control-allow-origin')).toBeNull();

      // Direct onion-middleware invocation covering async & sync Response post-processing in cors.ts
      const { Context } = await import('../src/core/context');
      const dynMw = cors({ origin: /^https:\/\/.*\.barejs\.dev$/, credentials: true, exposedHeaders: 'X-Req-Id' });
      const ctx1 = new Context();
      ctx1.reset(new Request('http://localhost/x', { headers: { Origin: 'https://evil.com' } }));
      const outUnmatchAsync = await dynMw(ctx1, async () => new Response('a', { headers: { 'Access-Control-Allow-Origin': 'stale', 'Access-Control-Allow-Credentials': 'true' } }));
      expect(outUnmatchAsync.headers.get('access-control-allow-origin')).toBeNull();
      expect(outUnmatchAsync.headers.get('access-control-allow-credentials')).toBeNull();

      const ctx2 = new Context();
      ctx2.reset(new Request('http://localhost/x', { headers: { Origin: 'https://app.barejs.dev' } }));
      const outMatchSync = dynMw(ctx2, () => new Response('s', { headers: { Vary: 'Accept' } }));
      expect(outMatchSync.headers.get('access-control-allow-origin')).toBe('https://app.barejs.dev');
      expect(outMatchSync.headers.get('access-control-allow-credentials')).toBe('true');
      expect(outMatchSync.headers.get('vary')).toBe('Accept, Origin');

      const emptyMw = cors({ origin: '' });
      const ctx3 = new Context();
      ctx3.reset(new Request('http://localhost/x'));
      const outEmptyAsync = await emptyMw(ctx3, async () => new Response('e', { headers: { Vary: 'Accept' } }));
      expect(outEmptyAsync.headers.get('vary')).toBe('Accept, Origin');
      const outEmptyPlain = await emptyMw(ctx3, async () => ({ plain: true }));
      expect(outEmptyPlain).toEqual({ plain: true });
    });
  });

  describe('3. security/store.ts Redis Fallback Paths (expire, ttl, invalid JSON, eval fallback)', () => {
    it('falls back to expire(), ttl(), handles corrupt JSON, and falls back when eval() throws', async () => {
      const kv = new Map<string, string>();
      let expireCalled = 0;
      let ttlCalled = 0;
      const legacyClient = {
        get: async (k: string) => kv.get(k) ?? null,
        del: async (k: string) => { kv.delete(k); },
        incr: async (k: string) => {
          const n = Number(kv.get(k) || 0) + 1;
          kv.set(k, String(n));
          return n;
        },
        set: async (k: string, v: string, ...args: any[]) => {
          // Simulate client that rejects 4-arg SET PX on normal set, but supports NX
          if (args.length === 2 && args[0] === 'PX') throw new Error('syntax error');
          if (args.includes('NX') && kv.has(k)) return null;
          kv.set(k, v);
          return 'OK';
        },
        expire: async () => { expireCalled++; },
        ttl: async () => { ttlCalled++; return 10; },
        eval: async () => { throw new Error('NOSCRIPT'); }
      };

      const store = redisStore(legacyClient, { prefix: 't:' });
      const rl = await store.increment('ip1', 5000);
      expect(rl.count).toBe(1);
      expect(expireCalled).toBeGreaterThanOrEqual(1);
      expect(ttlCalled).toBe(1);

      // setWithTtl fallback path (set throws on PX -> retries set + expire)
      await store.revoke('tok-1', 5000);
      expect(await store.isRevoked('tok-1')).toBe(true);

      // Corrupt JSON in get() returns undefined
      kv.set('t:idem:corrupt', '{bad-json');
      expect(await store.get('corrupt')).toBeUndefined();

      // acquire + release falls back to GET+DEL when eval() throws
      expect(await store.acquire('k1', 5000)).toBe(true);
      await store.release('k1');
      expect(kv.has('t:idem:lock:k1')).toBe(false);
    });
  });

  describe('4. edge-auth.ts Validation, Revocation, Claims & BasicAuth Edge Cases', () => {
    it('rejects malformed tokens, invalid encoding, expired/nbf/iss/aud mismatches, revocationStore, custom isRevoked, and basicAuth failures', async () => {
      const secret = 'edge-test-secret-key';
      const revokedSet = new Set<string>();
      const revStore = {
        revoke: (k: string) => { revokedSet.add(k); },
        isRevoked: (k: string) => revokedSet.has(k)
      };

      const app = new BareEdge();
      app.get(
        '/protected',
        edgeBareAuth({
          secret,
          issuer: 'bare-iss',
          audience: 'bare-aud',
          revocationStore: revStore,
          isRevoked: (p) => p.banned === true
        }),
        (ctx) => ctx.json({ user: ctx.user })
      );
      app.get('/basic', edgeBasicAuth({ user: 'admin', pass: 'secret' }), edgeHasRole('admin'), (ctx) => ctx.json({ ok: true }));

      // Malformed token (wrong dot count)
      const rMal = await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: 'Bearer a.b' } }));
      expect(rMal.status).toBe(401);

      // Invalid base64/JSON encoding
      const rEnc = await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: 'Bearer !!!.!!!.abc' } }));
      expect(rEnc.status).toBe(401);

      // Expired token
      const expTok = await edgeCreateToken({ sub: '1', iss: 'bare-iss', aud: 'bare-aud', exp: Math.floor(Date.now() / 1000) - 60 }, secret);
      expect((await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: `Bearer ${expTok}` } }))).status).toBe(401);

      // Not-before (nbf) in future
      const nbfTok = await edgeCreateToken({ sub: '1', iss: 'bare-iss', aud: 'bare-aud', nbf: Math.floor(Date.now() / 1000) + 600 }, secret);
      expect((await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: `Bearer ${nbfTok}` } }))).status).toBe(401);

      // Wrong issuer
      const issTok = await edgeCreateToken({ sub: '1', iss: 'wrong-iss', aud: 'bare-aud' }, secret);
      expect((await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: `Bearer ${issTok}` } }))).status).toBe(401);

      // Wrong audience
      const audTok = await edgeCreateToken({ sub: '1', iss: 'bare-iss', aud: ['other-aud'] }, secret);
      expect((await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: `Bearer ${audTok}` } }))).status).toBe(401);

      // Revoked via revocationStore (by jti)
      const jtiTok = await edgeCreateToken({ sub: '1', jti: 'jti-revoked-1', iss: 'bare-iss', aud: 'bare-aud' }, secret);
      await edgeRevokeToken('jti-revoked-1', 5000, revStore);
      expect(await edgeIsTokenRevoked('jti-revoked-1', revStore)).toBe(true);
      expect((await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: `Bearer ${jtiTok}` } }))).status).toBe(401);

      // Revoked via custom isRevoked callback
      const banTok = await edgeCreateToken({ sub: '1', banned: true, iss: 'bare-iss', aud: 'bare-aud' }, secret);
      expect((await app.fetch(new Request('http://localhost/protected', { headers: { Authorization: `Bearer ${banTok}` } }))).status).toBe(401);

      // In-memory revokeToken TTL expiration check
      edgeRevokeToken('temp-jti', -1);
      expect(edgeIsTokenRevoked('temp-jti')).toBe(false);

      // BasicAuth invalid base64, missing colon, wrong password
      expect((await app.fetch(new Request('http://localhost/basic', { headers: { Authorization: 'Basic %%%' } }))).status).toBe(401);
      expect((await app.fetch(new Request('http://localhost/basic', { headers: { Authorization: `Basic ${btoa('nocolon')}` } }))).status).toBe(401);
      expect((await app.fetch(new Request('http://localhost/basic', { headers: { Authorization: `Basic ${btoa('admin:wrong')}` } }))).status).toBe(401);
    });
  });
});
