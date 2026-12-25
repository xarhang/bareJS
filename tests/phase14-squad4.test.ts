import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import {
  getEcdsaTwinToken,
  inferAlgFromCryptoKey,
  validateCryptoKeyForAlg
} from '../src/security/jwt-algs';
import {
  bareAuth,
  createToken,
  isTokenRevoked,
  revokeToken
} from '../src/security/auth';
import {
  bareAuth as edgeBareAuth,
  createToken as edgeCreateToken,
  isTokenRevoked as edgeIsTokenRevoked,
  revokeToken as edgeRevokeToken
} from '../src/security/edge-auth';
import { cors } from '../src/security/cors';
import { securityHeaders } from '../src/security/headers';
import { redisStore, type CachedIdempotentEntry, type IdempotencyStore, type RevocationStore } from '../src/security/store';
import { idempotency } from '../src/security/idempotency';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import { base64UrlDecode, base64UrlEncode } from '../src/core/web-crypto';

/**
 * Helper that produces a Node 22 Undici / Cloudflare Workers-like Response whose
 * `headers` object throws TypeError("Headers are immutable") on any mutation.
 */
function makeImmutableResponse(body: BodyInit | null, init: ResponseInit): Response {
  const res = new Response(body, init);
  const immutableHeaders = new Headers(res.headers);
  const fail = () => {
    throw new TypeError('Headers are immutable');
  };
  immutableHeaders.set = fail as any;
  immutableHeaders.append = fail as any;
  immutableHeaders.delete = fail as any;
  Object.defineProperty(res, 'headers', { value: immutableHeaders, configurable: true });
  return res;
}

/** Mutates trailing unused bits in the final Base64URL char without changing decoded bytes. */
function mutateTrailingBase64UrlBit(b64url: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = b64url[b64url.length - 1]!;
  const idx = alphabet.indexOf(last);
  const origBytes = base64UrlDecode(b64url);
  for (let delta = 1; delta < 64; delta++) {
    const candidateChar = alphabet[(idx + delta) % 64]!;
    const mutated = b64url.slice(0, -1) + candidateChar;
    if (mutated === b64url) continue;
    try {
      const dec = base64UrlDecode(mutated);
      if (dec.length === origBytes.length && dec.every((b, i) => b === origBytes[i])) {
        return mutated;
      }
    } catch {}
  }
  throw new Error('Could not find non-canonical trailing-bit mutation');
}

describe('Phase 14 Squad 4: Security & Idempotency Audit Fixes (17 Findings)', () => {
  // ── 1. jwt-algs.ts (3.1) ────────────────────────────────────────────────
  describe('3.1 jwt-algs.ts strict CryptoKey validation & multi-curve ECDSA twins', () => {
    it('inferAlgFromCryptoKey rejects SHA-1 and unknown hashes/curves; accepts exact SHA-256/384/512 & P-256/384/521', async () => {
      const sha1Hmac = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-1' }, false, ['sign', 'verify']);
      const sha1Rsa = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' },
        false,
        ['sign', 'verify']
      );
      const sha1Pss = await crypto.subtle.generateKey(
        { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' },
        false,
        ['sign', 'verify']
      );
      expect(inferAlgFromCryptoKey(sha1Hmac)).toBeUndefined();
      expect(inferAlgFromCryptoKey(sha1Rsa.publicKey)).toBeUndefined();
      expect(inferAlgFromCryptoKey(sha1Pss.publicKey)).toBeUndefined();

      // Synthetic unsupported EC curve
      const fakeCurveKey = { algorithm: { name: 'ECDSA', namedCurve: 'secp256k1' } } as unknown as CryptoKey;
      expect(inferAlgFromCryptoKey(fakeCurveKey)).toBeUndefined();
      expect(validateCryptoKeyForAlg(fakeCurveKey, 'ES256')).toBe(false);

      // Valid keys match only their exact JWT alg
      const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
      const p521 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-521' }, false, ['sign', 'verify']);
      expect(inferAlgFromCryptoKey(p256.publicKey)).toBe('ES256');
      expect(inferAlgFromCryptoKey(p384.publicKey)).toBe('ES384');
      expect(inferAlgFromCryptoKey(p521.publicKey)).toBe('ES512');
      expect(validateCryptoKeyForAlg(p256.publicKey, 'ES256')).toBe(true);
      expect(validateCryptoKeyForAlg(p256.publicKey, 'ES384')).toBe(false);
      expect(validateCryptoKeyForAlg(sha1Rsa.publicKey, 'RS256')).toBe(false);
    });

    it('getEcdsaTwinToken computes valid malleable twins for ES256, ES384, and ES512', async () => {
      for (const { alg, curve, hash } of [
        { alg: 'ES256' as const, curve: 'P-256', hash: 'SHA-256' },
        { alg: 'ES384' as const, curve: 'P-384', hash: 'SHA-384' },
        { alg: 'ES512' as const, curve: 'P-521', hash: 'SHA-512' }
      ]) {
        const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, false, ['sign', 'verify']);
        const tok = await createToken({ sub: `user-${alg}` }, kp.privateKey, { algorithm: alg });
        const twin = getEcdsaTwinToken(tok);
        expect(twin).not.toBeNull();
        expect(twin).not.toBe(tok);
        // Involution: twin of twin equals original
        expect(getEcdsaTwinToken(twin!)).toBe(tok);

        // Cryptographically verify twin signature with Web Crypto
        const parts = twin!.split('.');
        const ok = await crypto.subtle.verify(
          { name: 'ECDSA', hash },
          kp.publicKey,
          base64UrlDecode(parts[2]!) as any,
          new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
        );
        expect(ok).toBe(true);
      }

      // Non-ECDSA tokens return null
      const hsTok = await createToken({ sub: 'u1' }, 'super-secret-key');
      expect(getEcdsaTwinToken(hsTok)).toBeNull();
      expect(getEcdsaTwinToken('not.a.valid.jwt.token')).toBeNull();
    });
  });

  // ── 2. auth.ts (1.1, 1.2, 1.3, 1.4) ─────────────────────────────────────
  describe('1.1–1.4 auth.ts ECDSA twins, bounded revocation, CryptoKey validation, JWKS crv', () => {
    it('1.1 revokes ES256, ES384, and ES512 malleable twins in-memory and with external revocationStore', async () => {
      for (const { alg, curve } of [
        { alg: 'ES256' as const, curve: 'P-256' },
        { alg: 'ES384' as const, curve: 'P-384' },
        { alg: 'ES512' as const, curve: 'P-521' }
      ]) {
        const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, false, ['sign', 'verify']);
        const tokMem = await createToken({ sub: `mem-${alg}` }, kp.privateKey, { algorithm: alg });
        const twinMem = getEcdsaTwinToken(tokMem)!;
        expect(twinMem).toBeTruthy();

        const appMem = new BareJS();
        appMem.get('/me', bareAuth({ publicKey: kp.publicKey, algorithms: [alg] }), (ctx) => ({ user: ctx.get('user') }));

        // Valid before revocation
        expect((await appMem.request('/me', { headers: { Authorization: `Bearer ${twinMem}` } })).status).toBe(200);

        // Revoke original -> twin is rejected both by isTokenRevoked and middleware
        revokeToken(tokMem, 60_000);
        expect(isTokenRevoked(twinMem)).toBe(true);
        expect((await appMem.request('/me', { headers: { Authorization: `Bearer ${twinMem}` } })).status).toBe(401);

        // External RevocationStore (even if ONLY orig was inserted directly into store)
        const revokedSet = new Set<string>();
        const store: RevocationStore = {
          revoke: async (k) => { revokedSet.add(k); },
          isRevoked: async (k) => revokedSet.has(k)
        };
        const tokExt = await createToken({ sub: `ext-${alg}` }, kp.privateKey, { algorithm: alg });
        const twinExt = getEcdsaTwinToken(tokExt)!;

        const appExt = new BareJS();
        appExt.get('/me', bareAuth({ publicKey: kp.publicKey, algorithms: [alg], revocationStore: store }), (ctx) => ({ user: ctx.get('user') }));

        // Direct store revocation of original ONLY -> middleware & isTokenRevoked still catch twin
        await store.revoke(tokExt, 60_000);
        expect(await isTokenRevoked(twinExt, store)).toBe(true);
        expect((await appExt.request('/me', { headers: { Authorization: `Bearer ${twinExt}` } })).status).toBe(401);

        // revokeToken(tok, ttl, store) also stores both orig and twin
        const tokExt2 = await createToken({ sub: `ext2-${alg}` }, kp.privateKey, { algorithm: alg });
        const twinExt2 = getEcdsaTwinToken(tokExt2)!;
        await revokeToken(tokExt2, 60_000, store);
        expect(revokedSet.has(tokExt2)).toBe(true);
        expect(revokedSet.has(twinExt2)).toBe(true);
      }
    });

    it('1.2 revokeToken takes O(1) time and never forgets a token (even with ECDSA twins)', async () => {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const firstToken = await createToken({ sub: 'oldest' }, kp.privateKey, { algorithm: 'ES256' });
      revokeToken(firstToken, 3_600_000);

      const t0 = performance.now();
      for (let i = 0; i < 11_000; i++) {
        revokeToken(`flood-jti-${i}`, 3_600_000);
      }
      const elapsedMs = performance.now() - t0;
      // O(1) amortized: 11,000 revocations should be well under 500ms (O(N²) would take seconds)
      expect(elapsedMs).toBeLessThan(500);
      // A flood of revocations must not make an older token valid again
      expect(isTokenRevoked(firstToken)).toBe(true);
      // Newest entry is still revoked
      expect(isTokenRevoked('flood-jti-10999')).toBe(true);
    });

    it('1.3 createToken and bareAuth validate CryptoKey algorithm/hash/curve strictly', async () => {
      const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const rsa256 = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        false,
        ['sign', 'verify']
      );
      const rsaSha1 = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' },
        false,
        ['sign', 'verify']
      );

      // createToken rejects mismatched algorithm or SHA-1 key
      await expect(createToken({ sub: 'x' }, p256.privateKey, { algorithm: 'ES384' })).rejects.toThrow();
      await expect(createToken({ sub: 'x' }, rsa256.privateKey, { algorithm: 'RS384' })).rejects.toThrow();
      await expect(createToken({ sub: 'x' }, rsa256.privateKey, { algorithm: 'PS256' })).rejects.toThrow();
      await expect(createToken({ sub: 'x' }, rsaSha1.privateKey)).rejects.toThrow();
      await expect(createToken({ sub: 'x' }, rsaSha1.privateKey, { algorithm: 'RS256' })).rejects.toThrow();

      // bareAuth rejects verification if publicKey CryptoKey does not match token alg
      const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
      const es384Tok = await createToken({ sub: 'u' }, p384.privateKey, { algorithm: 'ES384' });
      const app = new BareJS();
      app.get('/sec', bareAuth({ publicKey: p256.publicKey, algorithms: ['ES256', 'ES384'] }), () => ({ ok: true }));
      expect((await app.request('/sec', { headers: { Authorization: `Bearer ${es384Tok}` } })).status).toBe(401);
    });

    it('1.4 JWKS matchJwk verifies k.crv matches ES256/ES384/ES512', async () => {
      const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
      const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const jwk384 = await crypto.subtle.exportKey('jwk', p384.publicKey);
      const jwk256 = await crypto.subtle.exportKey('jwk', p256.publicKey);
      delete jwk384.alg;
      delete jwk256.alg;

      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        Response.json({ keys: [jwk384, jwk256] })) as any;
      try {
        const es256Tok = await createToken({ sub: 'ec256' }, p256.privateKey, { algorithm: 'ES256' });
        const app = new BareJS();
        app.get('/jwks', bareAuth({ jwksUri: 'https://jwks.test/keys', algorithms: ['ES256', 'ES384'] }), (ctx) => ({
          sub: ctx.get('user').sub
        }));

        // Even though P-384 JWK appears first and omits alg/kid, matchJwk skips it and selects P-256
        const res = await app.request('/jwks', { headers: { Authorization: `Bearer ${es256Tok}` } });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ sub: 'ec256' });
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  // ── 3. edge-auth.ts (2.1, 2.2, 2.3, 2.4) ────────────────────────────────
  describe('2.1–2.4 edge-auth.ts canonical Base64URL, ECDSA twins, CryptoKey check, lazy JWKS', () => {
    it('2.1 rejects non-canonical Base64URL signature trailing-bit mutations on asymmetric JWTs', async () => {
      const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const tok = await edgeCreateToken({ sub: 'alice' }, p256.privateKey, { algorithm: 'ES256' });
      const [h, p, s] = tok.split('.');
      const nonCanonicalSig = mutateTrailingBase64UrlBit(s!);
      const mutatedTok = `${h}.${p}.${nonCanonicalSig}`;
      expect(mutatedTok).not.toBe(tok);

      const app = new BareEdge();
      app.use(edgeBareAuth({ publicKey: p256.publicKey, algorithms: ['ES256'] }));
      app.get('/me', (ctx) => ctx.json({ sub: ctx.user.sub }));

      // Original passes
      expect((await app.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(200);
      // Non-canonical trailing-bit mutation MUST be rejected (prevents revocation bypass)
      expect((await app.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${mutatedTok}` } }))).status).toBe(401);
    });

    it('2.2 revokes ES256/ES384/ES512 twins in edge-auth (in-memory & external store) and forgets none', async () => {
      for (const { alg, curve } of [
        { alg: 'ES256' as const, curve: 'P-256' },
        { alg: 'ES384' as const, curve: 'P-384' },
        { alg: 'ES512' as const, curve: 'P-521' }
      ]) {
        const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, false, ['sign', 'verify']);
        const tok = await edgeCreateToken({ sub: `edge-${alg}` }, kp.privateKey, { algorithm: alg });
        const twin = getEcdsaTwinToken(tok)!;
        expect(twin).toBeTruthy();

        const app = new BareEdge();
        app.use(edgeBareAuth({ publicKey: kp.publicKey, algorithms: [alg] }));
        app.get('/me', (ctx) => ctx.json({ ok: true }));

        expect((await app.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${twin}` } }))).status).toBe(200);
        edgeRevokeToken(tok, 60_000);
        expect(edgeIsTokenRevoked(twin)).toBe(true);
        expect((await app.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${twin}` } }))).status).toBe(401);

        // External store
        const set = new Set<string>();
        const store: RevocationStore = {
          revoke: async (k) => { set.add(k); },
          isRevoked: async (k) => set.has(k)
        };
        const tok2 = await edgeCreateToken({ sub: `edge-ext-${alg}` }, kp.privateKey, { algorithm: alg });
        const twin2 = getEcdsaTwinToken(tok2)!;
        const app2 = new BareEdge();
        app2.use(edgeBareAuth({ publicKey: kp.publicKey, algorithms: [alg], revocationStore: store }));
        app2.get('/me', (ctx) => ctx.json({ ok: true }));

        await store.revoke(tok2, 60_000);
        expect(await edgeIsTokenRevoked(twin2, store)).toBe(true);
        expect((await app2.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${twin2}` } }))).status).toBe(401);
      }

      // A flood of revocations must not make an older token valid again
      edgeRevokeToken('edge-oldest', 3_600_000);
      for (let i = 0; i < 10_500; i++) edgeRevokeToken(`edge-flood-${i}`, 3_600_000);
      expect(edgeIsTokenRevoked('edge-oldest')).toBe(true);
      expect(edgeIsTokenRevoked('edge-flood-10499')).toBe(true);
    });

    it('2.3 edgeCreateToken and edgeBareAuth validate CryptoKey strictly', async () => {
      const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const rsaSha1 = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' },
        false,
        ['sign', 'verify']
      );
      await expect(edgeCreateToken({ sub: 'u' }, p256.privateKey, { algorithm: 'ES512' })).rejects.toThrow();
      await expect(edgeCreateToken({ sub: 'u' }, rsaSha1.privateKey)).rejects.toThrow();
      await expect(edgeCreateToken({ sub: 'u' }, rsaSha1.privateKey, { algorithm: 'RS256' })).rejects.toThrow();

      const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
      const tok384 = await edgeCreateToken({ sub: 'u' }, p384.privateKey, { algorithm: 'ES384' });
      const app = new BareEdge();
      app.use(edgeBareAuth({ publicKey: p256.publicKey, algorithms: ['ES256', 'ES384'] }));
      app.get('/sec', (ctx) => ctx.json({ ok: true }));
      expect((await app.fetch(new Request('http://localhost/sec', { headers: { Authorization: `Bearer ${tok384}` } }))).status).toBe(401);
    });

    it('2.4 edgeBareAuth lazy JWKS supports keyless tokens matching JWK with kid, RSA JWKs omitting alg (RS384/PS256), and EC crv matching', async () => {
      const rsa384 = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
        true,
        ['sign', 'verify']
      );
      const rsaPss = await crypto.subtle.generateKey(
        { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify']
      );
      const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
      const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

      const jwkRsa384: any = await crypto.subtle.exportKey('jwk', rsa384.publicKey);
      delete jwkRsa384.alg;
      jwkRsa384.kid = 'rsa-key-1';

      const jwkPss: any = await crypto.subtle.exportKey('jwk', rsaPss.publicKey);
      delete jwkPss.alg;
      jwkPss.kid = 'pss-key-1';

      const jwkEc384: any = await crypto.subtle.exportKey('jwk', p384.publicKey);
      delete jwkEc384.alg;
      jwkEc384.kid = 'ec-384';

      const jwkEc256: any = await crypto.subtle.exportKey('jwk', p256.publicKey);
      delete jwkEc256.alg;
      jwkEc256.kid = 'ec-256';

      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        Response.json({ keys: [jwkRsa384, jwkPss, jwkEc384, jwkEc256] })) as any;
      try {
        const app = new BareEdge();
        app.use(edgeBareAuth({
          jwksUri: 'https://edge-jwks.test/keys',
          algorithms: ['RS384', 'PS256', 'ES256', 'ES384']
        }));
        app.get('/me', (ctx) => ctx.json({ sub: ctx.user.sub }));

        // Keyless RS384 token matches jwkRsa384 (which has kid 'rsa-key-1' and omits alg)
        const tokRs384Keyless = await edgeCreateToken({ sub: 'rs384-nokid' }, rsa384.privateKey, { algorithm: 'RS384' });
        const r1 = await app.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${tokRs384Keyless}` } }));
        expect(r1.status).toBe(200);
        expect(await r1.json()).toEqual({ sub: 'rs384-nokid' });

        // PS256 token with kid matches jwkPss (which omits alg)
        const tokPs256 = await edgeCreateToken({ sub: 'ps256-kid' }, rsaPss.privateKey, { algorithm: 'PS256', kid: 'pss-key-1' });
        const r2 = await app.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${tokPs256}` } }));
        expect(r2.status).toBe(200);
        expect(await r2.json()).toEqual({ sub: 'ps256-kid' });

        // Keyless ES256 token skips EC P-384 JWK and matches EC P-256 JWK (with kid 'ec-256')
        const tokEs256 = await edgeCreateToken({ sub: 'es256-nokid' }, p256.privateKey, { algorithm: 'ES256' });
        const r3 = await app.fetch(new Request('http://localhost/me', { headers: { Authorization: `Bearer ${tokEs256}` } }));
        expect(r3.status).toBe(200);
        expect(await r3.json()).toEqual({ sub: 'es256-nokid' });
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  // ── 4. cors.ts (5.1) & headers.ts (7.1) ─────────────────────────────────
  describe('5.1 & 7.1 cors.ts & headers.ts immutable Response header handling', () => {
    it('5.1 cors() clones immutable Response (Response.redirect / proxied fetch) for static, empty, and dynamic origins', async () => {
      // Static origin (sync and async)
      const staticMw = cors({ origin: 'https://app.example.com', credentials: true, exposedHeaders: 'X-Req-Id' });
      const makeCtx = (origin?: string) => ({
        req: new Request('https://api.example.com/go', origin ? { headers: { origin } } : undefined),
        _headers: {} as Record<string, string>,
        setHeader(k: string, v: string) { this._headers[k.toLowerCase()] = v; }
      });

      const rStaticSync = staticMw(makeCtx('https://app.example.com'), () =>
        makeImmutableResponse(null, { status: 302, headers: { Location: 'https://dest.example.com' } })
      );
      expect(rStaticSync).toBeInstanceOf(Response);
      expect(rStaticSync.status).toBe(302);
      expect(rStaticSync.headers.get('location')).toBe('https://dest.example.com');
      expect(rStaticSync.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect(rStaticSync.headers.get('access-control-allow-credentials')).toBe('true');
      expect(rStaticSync.headers.get('vary')).toBe('Origin');

      const rStaticAsync = await staticMw(makeCtx('https://app.example.com'), async () =>
        makeImmutableResponse('proxied-body', { status: 200, headers: { 'x-upstream': '1' } })
      );
      expect(rStaticAsync.status).toBe(200);
      expect(await rStaticAsync.text()).toBe('proxied-body');
      expect(rStaticAsync.headers.get('x-upstream')).toBe('1');
      expect(rStaticAsync.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

      // Empty origin ('')
      const emptyMw = cors({ origin: '' });
      const rEmpty = await emptyMw(makeCtx('https://evil.example'), async () =>
        makeImmutableResponse('ok', { status: 200 })
      );
      expect(rEmpty.headers.get('vary')).toBe('Origin');

      // Dynamic origin (allowed and disallowed)
      const dynMw = cors({ origin: ['https://allowed.example'], credentials: true });
      const rDynAllowed = await dynMw(makeCtx('https://allowed.example'), async () =>
        makeImmutableResponse('yes', { status: 200 })
      );
      expect(rDynAllowed.headers.get('access-control-allow-origin')).toBe('https://allowed.example');
      expect(rDynAllowed.headers.get('access-control-allow-credentials')).toBe('true');

      const rDynDenied = await dynMw(makeCtx('https://evil.example'), async () =>
        makeImmutableResponse('no', {
          status: 200,
          headers: { 'Access-Control-Allow-Origin': 'https://evil.example', 'Access-Control-Allow-Credentials': 'true' }
        })
      );
      expect(rDynDenied.headers.get('access-control-allow-origin')).toBeNull();
      expect(rDynDenied.headers.get('access-control-allow-credentials')).toBeNull();
      expect(rDynDenied.headers.get('vary')).toBe('Origin');
    });

    it('7.1 securityHeaders() clones immutable Response without throwing TypeError', async () => {
      const secMw = securityHeaders({ contentSecurityPolicy: 'strict-api' });
      const ctx: any = { _headers: undefined };

      const rSync = secMw(ctx, () =>
        makeImmutableResponse(null, { status: 302, headers: { Location: '/login' } })
      ) as Response;
      expect(rSync.status).toBe(302);
      expect(rSync.headers.get('location')).toBe('/login');
      expect(rSync.headers.get('x-content-type-options')).toBe('nosniff');
      expect(rSync.headers.get('x-frame-options')).toBe('DENY');
      expect(rSync.headers.get('content-security-policy')).toContain("default-src 'none'");

      const rAsync = await (secMw(ctx, async () =>
        makeImmutableResponse('hello', { status: 200, headers: { 'X-Frame-Options': 'SAMEORIGIN' } })
      ) as Promise<Response>);
      expect(await rAsync.text()).toBe('hello');
      // Existing header preserved, missing security headers added
      expect(rAsync.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(rAsync.headers.get('x-content-type-options')).toBe('nosniff');
      expect(rAsync.headers.get('strict-transport-security')).toContain('max-age=');
    });
  });

  // ── 5. store.ts (9.1) ───────────────────────────────────────────────────
  describe('9.1 store.ts FIFO lock release & lockTokens cap', () => {
    it('prevents LIFO lock theft when Request A expires and Request B acquires the lock', async () => {
      const kv = new Map<string, { val: string; exp: number }>();
      const mockRedis = {
        async get(k: string) {
          const e = kv.get(k);
          if (!e) return null;
          if (Date.now() >= e.exp) { kv.delete(k); return null; }
          return e.val;
        },
        async set(k: string, v: string, ...args: any[]) {
          const pxIdx = args.indexOf('PX');
          const ttl = pxIdx !== -1 ? Number(args[pxIdx + 1]) : 60_000;
          const nx = args.includes('NX');
          if (nx) {
            const cur = kv.get(k);
            if (cur && Date.now() < cur.exp) return null;
          }
          kv.set(k, { val: v, exp: Date.now() + ttl });
          return 'OK';
        },
        async del(k: string) {
          return kv.delete(k) ? 1 : 0;
        },
        async eval(_script: string, _numKeys: number, key: string, expectedVal: string) {
          const cur = await this.get(key);
          if (cur === expectedVal) {
            kv.delete(key);
            return 1;
          }
          return 0;
        }
      };

      const store = redisStore(mockRedis);

      // Request A acquires lock with 25ms TTL
      expect(await store.acquire('order-1', 25)).toBe(true);
      await sleep(40);

      // TTL expired -> Request B acquires lock
      expect(await store.acquire('order-1', 30_000)).toBe(true);
      const tokenB = await mockRedis.get('barejs:idem:lock:order-1');
      expect(tokenB).toBeTruthy();

      // Request A finally finishes and calls release() -> FIFO shifts tokenA (expired), MUST NOT delete tokenB!
      await store.release('order-1');
      expect(await mockRedis.get('barejs:idem:lock:order-1')).toBe(tokenB);

      // Request C still sees the lock held by Request B
      expect(await store.acquire('order-1', 30_000)).toBe(false);

      // Request B finishes and calls release() -> shifts tokenB -> lock is cleanly released
      await store.release('order-1');
      expect(await mockRedis.get('barejs:idem:lock:order-1')).toBeNull();
    });

    it('caps lockTokens map so un-released locks across >10,000 keys never leak memory indefinitely', async () => {
      const mockRedis = {
        set: async () => 'OK',
        get: async () => null,
        del: async () => 1
      };
      const store = redisStore(mockRedis);
      for (let i = 0; i < 10_500; i++) {
        expect(await store.acquire(`leaked-${i}`, 1)).toBe(true);
      }
      // After >10,000 un-released locks, acquire/release still work smoothly
      expect(await store.acquire('fresh-key', 5000)).toBe(true);
      await store.release('fresh-key');
    });
  });

  // ── 6. idempotency.ts (10.1, 10.2, 10.3) ────────────────────────────────
  describe('10.1–10.3 idempotency.ts delimiter collision, short-circuit release, generator streams', () => {
    it('10.1 prevents cross-tenant cache key delimiter collision with colons in scope/key/path', async () => {
      const app = new BareJS();
      app.use(idempotency({
        keyScope: (ctx) => ctx.req.headers.get('x-tenant') || ''
      }));
      let n = 0;
      app.post('/charge', (ctx) => ({ tx: ++n, tenant: ctx.req.headers.get('x-tenant') }));

      // Tenant A: scope="org:1", key="pay" -> previously collided with Tenant B: scope="org", key="1:pay"
      const rA = await app.request('/charge', {
        method: 'POST',
        headers: { 'x-tenant': 'org:1', 'idempotency-key': 'pay' }
      });
      expect(await rA.json()).toEqual({ tx: 1, tenant: 'org:1' });

      const rB = await app.request('/charge', {
        method: 'POST',
        headers: { 'x-tenant': 'org', 'idempotency-key': '1:pay' }
      });
      expect(rB.headers.get('x-idempotent-replayed')).toBeNull();
      expect(await rB.json()).toEqual({ tx: 2, tenant: 'org' });
    });

    it('10.2 awaits externalStore.release before returning a downstream middleware short-circuit response', async () => {
      const cache = new Map<string, CachedIdempotentEntry>();
      const locks = new Map<string, string>();
      let releaseCompleted = false;
      const store: IdempotencyStore = {
        get: async (k) => cache.get(k),
        set: async (k, e) => { cache.set(k, e); },
        acquire: async (k) => {
          if (locks.has(k)) return false;
          locks.set(k, 'tok');
          return true;
        },
        acquireToken: async (k) => {
          if (locks.has(k)) return null;
          const t = crypto.randomUUID();
          locks.set(k, t);
          return t;
        },
        release: async (k, tok) => {
          // Simulate realistic async Redis RTT
          await sleep(30);
          if (!tok || locks.get(k) === tok) locks.delete(k);
          releaseCompleted = true;
        }
      };

      const app = new BareJS();
      let allow = false;
      app.post(
        '/pay',
        idempotency({ store }),
        (ctx) => {
          if (!allow) return ctx.status(403).json({ error: 'forbidden' });
        },
        () => ({ charged: true })
      );

      // 1st request short-circuits with 403 in downstream middleware
      const r1 = await app.request('/pay', {
        method: 'POST',
        headers: { 'idempotency-key': 'short-circuit-1' }
      });
      expect(r1.status).toBe(403);
      // Lock MUST ALREADY be released before r1 resolved!
      expect(releaseCompleted).toBe(true);
      expect(locks.size).toBe(0);

      // Immediate retry succeeds (200) instead of failing with spurious 409!
      allow = true;
      const r2 = await app.request('/pay', {
        method: 'POST',
        headers: { 'idempotency-key': 'short-circuit-1' }
      });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ charged: true });
    });

    it('10.3 detects sync & async generator handlers as streaming and never caches them as "{}"', async () => {
      // In-memory store
      const appMem = new BareJS();
      appMem.use(idempotency());
      let runs = 0;
      appMem.post('/gen', async function* () {
        const id = ++runs;
        yield `chunk-${id}-a `;
        yield `chunk-${id}-b`;
      });

      const g1 = await appMem.request('/gen', { method: 'POST', headers: { 'idempotency-key': 'gen-1' } });
      expect(g1.status).toBe(200);
      expect(await g1.text()).toBe('chunk-1-a chunk-1-b');

      // Second call must NOT return cached "{}" — it must stream fresh output
      const g2 = await appMem.request('/gen', { method: 'POST', headers: { 'idempotency-key': 'gen-1' } });
      expect(g2.status).toBe(200);
      expect(g2.headers.get('x-idempotent-replayed')).toBeNull();
      expect(await g2.text()).toBe('chunk-2-a chunk-2-b');

      // External store
      const extCache = new Map<string, CachedIdempotentEntry>();
      const extLocks = new Set<string>();
      const extStore: IdempotencyStore = {
        get: async (k) => extCache.get(k),
        set: async (k, e) => { extCache.set(k, e); },
        acquire: async (k) => { if (extLocks.has(k)) return false; extLocks.add(k); return true; },
        release: async (k) => { extLocks.delete(k); }
      };
      const appExt = new BareJS();
      appExt.use(idempotency({ store: extStore }));
      appExt.post('/gen-ext', function* () {
        yield 'sync-a';
        yield '-b';
      });
      const e1 = await appExt.request('/gen-ext', { method: 'POST', headers: { 'idempotency-key': 'gen-ext-1' } });
      expect(await e1.text()).toBe('sync-a-b');
      expect(extCache.size).toBe(0);
      expect(extLocks.size).toBe(0);
    });
  });

  // ── 7. edge-idempotency.ts (11.1, 11.2) ─────────────────────────────────
  describe('11.1–11.2 edge-idempotency.ts delimiter collision & best-effort cache write', () => {
    it('11.1 prevents cross-tenant cache key delimiter collision in edge-idempotency', async () => {
      const app = new BareEdge();
      app.use(edgeIdempotency({
        keyScope: (ctx) => ctx.req.headers.get('x-tenant') || ''
      }));
      let n = 0;
      app.post('/charge', (ctx) => ctx.json({ tx: ++n, tenant: ctx.req.headers.get('x-tenant') }));

      const rA = await app.fetch(new Request('http://localhost/charge', {
        method: 'POST',
        headers: { 'x-tenant': 'org:1', 'idempotency-key': 'pay' }
      }));
      expect(await rA.json()).toEqual({ tx: 1, tenant: 'org:1' });

      const rB = await app.fetch(new Request('http://localhost/charge', {
        method: 'POST',
        headers: { 'x-tenant': 'org', 'idempotency-key': '1:pay' }
      }));
      expect(rB.headers.get('x-idempotent-replayed')).toBeNull();
      expect(await rB.json()).toEqual({ tx: 2, tenant: 'org' });
    });

    it('11.2 externalStore.set failure after handler execution still returns original 200 response and keeps the lock', async () => {
      let released = false;
      const flakyStore: IdempotencyStore = {
        get: async () => undefined,
        set: async () => { throw new Error('Redis OOM / ECONNRESET'); },
        acquire: async () => true,
        acquireToken: async () => 'tok-1',
        release: async () => { released = true; }
      };

      const app = new BareEdge();
      app.use(edgeIdempotency({ store: flakyStore }));
      let charges = 0;
      app.post('/pay', (ctx) => {
        charges++;
        return ctx.json({ ok: true, chargeId: 'ch_123' }, 200);
      });

      const res = await app.fetch(new Request('http://localhost/pay', {
        method: 'POST',
        headers: { 'idempotency-key': 'pay-flaky-1' }
      }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, chargeId: 'ch_123' });
      expect(charges).toBe(1);
      // Releasing it would let a retry charge again, because no response was stored to replay
      expect(released).toBe(false);
    });
  });

  // ── 8. Zero node:* imports in edge/shared modules ───────────────────────
  describe('Zero node:* imports in edge & shared security modules', () => {
    it('contains zero node:* imports in edge-auth, edge-idempotency, jwt-algs, cors, headers', async () => {
      for (const file of [
        'src/security/edge-auth.ts',
        'src/security/edge-idempotency.ts',
        'src/security/jwt-algs.ts',
        'src/security/cors.ts',
        'src/security/headers.ts'
      ]) {
        const src = readFileSync(file, 'utf8');
        expect(src).not.toMatch(/from\s+['"]node:/);
        expect(src).not.toMatch(/require\s*\(\s*['"]node:/);
      }
    });
  });
});
