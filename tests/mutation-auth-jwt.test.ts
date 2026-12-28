import { afterEach, describe, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { BareJS, bareAuth, basicAuth, createToken, hasRole, isTokenRevoked, revokeToken } from '../src/index';
import {
  getDefaultRevokeTtlMs,
  getEcdsaTwinToken,
  getExpectedEcCurve,
  inferDefaultAlgsFromKey,
  inferJwkAlg,
  isJsonWebKey,
  stripProtoKeys
} from '../src/security/jwt-algs';
import { isMemRevoked, makeRoomForRevoked, revokedTokens, setRevokedEntry } from '../src/security/revoked';

const b64url = (v: string | Uint8Array): string => Buffer.from(v).toString('base64url');
const makeHsToken = (header: Record<string, any>, payloadStr: string, secret: string, nodeAlg: 'sha256' | 'sha384' | 'sha512' = 'sha256'): string => {
  const h = b64url(JSON.stringify(header));
  const p = b64url(payloadStr);
  const data = `${h}.${p}`;
  const sig = createHmac(nodeAlg, secret).update(data).digest('base64url');
  return `${data}.${sig}`;
};

const origDateNow = Date.now;
const origPerfNow = performance.now.bind(performance);
const origFetch = globalThis.fetch;
const origImportKey = crypto.subtle.importKey.bind(crypto.subtle);
const realMapSize = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;

const withFakeRevokedOffset = (offset: number, fn: () => void) => {
  Object.defineProperty(revokedTokens, 'size', {
    configurable: true,
    get() {
      return offset + realMapSize.call(this);
    }
  });
  try {
    fn();
  } finally {
    delete (revokedTokens as any).size;
  }
};

afterEach(() => {
  Date.now = origDateNow;
  globalThis.fetch = origFetch;
  crypto.subtle.importKey = origImportKey;
  performance.now = origPerfNow;
  delete (revokedTokens as any).size;
  revokedTokens.clear();
});

describe('Mutation coverage: revoked.ts', () => {
  it('stores keys of length exactly 64 verbatim and hashes keys of length 65', () => {
    const k64 = 'a'.repeat(64);
    const k65 = 'b'.repeat(65);
    const exp = Date.now() + 60_000;
    setRevokedEntry(k64, exp);
    setRevokedEntry(k65, exp);
    expect(revokedTokens.has(k64)).toBe(true);
    expect(revokedTokens.has(k65)).toBe(false);
    expect(isMemRevoked(k64)).toBe(true);
    expect(isMemRevoked(k65)).toBe(true);
  });

  it('enforces exact capacity boundary, sweep interval boundary, and expiry boundary', () => {
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;

    // Exact boundary: size + count === 1_000_000 must succeed
    withFakeRevokedOffset(999_999, () => {
      expect(() => makeRoomForRevoked(1)).not.toThrow();
    });

    // Put one expired entry (exp === fakeNow) and trigger sweep at fakeNow = 1_000_000
    setRevokedEntry('exp-exact', fakeNow);
    withFakeRevokedOffset(999_999, () => {
      // size = 1_000_000, count = 1 -> triggers sweep -> deletes exp-exact -> size = 999_999 -> 999_999 + 1 <= 1_000_000
      expect(() => makeRoomForRevoked(1)).not.toThrow();
      expect(revokedTokens.has('exp-exact')).toBe(false);
    });

    // Sweep interval boundary: at fakeNow + 9_999, sweep must NOT run even with an expired entry
    fakeNow += 9_999;
    setRevokedEntry('exp-wait', fakeNow);
    withFakeRevokedOffset(999_999, () => {
      expect(() => makeRoomForRevoked(1)).toThrow(/revokeToken\(\) can hold/);
      expect(revokedTokens.has('exp-wait')).toBe(true);
    });

    // At fakeNow + 10_000 (exact >= boundary), sweep DOES run and deletes exp-wait
    fakeNow += 1;
    withFakeRevokedOffset(999_999, () => {
      expect(() => makeRoomForRevoked(1)).not.toThrow();
      expect(revokedTokens.has('exp-wait')).toBe(false);
    });

    // Keep an entry expiring 1ms in the future; sweep must NOT delete it and must throw 503
    fakeNow += 10_000;
    setRevokedEntry('exp-future', fakeNow + 1);
    withFakeRevokedOffset(999_999, () => {
      let caught: any;
      try {
        makeRoomForRevoked(1);
      } catch (e) {
        caught = e;
      }
      expect(caught?.status).toBe(503);
      expect(revokedTokens.has('exp-future')).toBe(true);
    });

    // isMemRevoked boundary: now === exp returns false and removes entry
    fakeNow += 1;
    expect(isMemRevoked('exp-future')).toBe(false);
    expect(revokedTokens.has('exp-future')).toBe(false);
  });

  it('returns false quickly when revokedTokens is empty', () => {
    expect(revokedTokens.size).toBe(0);
    expect(isMemRevoked('never-seen')).toBe(false);
  });
});

describe('Mutation coverage: jwt-algs.ts', () => {
  it('maps EC curves, detects JWKs, and infers algorithms', () => {
    expect(getExpectedEcCurve('ES256')).toBe('P-256');
    expect(getExpectedEcCurve('ES384')).toBe('P-384');
    expect(getExpectedEcCurve('ES512')).toBe('P-521');
    expect(getExpectedEcCurve('RS256')).toBeUndefined();

    expect(isJsonWebKey(null)).toBe(false);
    expect(isJsonWebKey('str')).toBe(false);
    expect(isJsonWebKey({})).toBe(false);
    expect(isJsonWebKey({ kty: 123 })).toBe(false);
    expect(isJsonWebKey({ kty: 'RSA' })).toBe(true);

    expect(inferDefaultAlgsFromKey(undefined)).toBeNull();
    expect(inferDefaultAlgsFromKey('secret')).toBeNull();
    expect(inferDefaultAlgsFromKey({ kty: 'RSA', alg: 'RS384' })).toEqual(['RS384']);
    expect(inferDefaultAlgsFromKey({ kty: 'EC', crv: 'P-256' })).toEqual(['ES256']);
    expect(inferDefaultAlgsFromKey({ kty: 'EC', crv: 'P-384' })).toEqual(['ES384']);
    expect(inferDefaultAlgsFromKey({ kty: 'EC', crv: 'P-521' })).toEqual(['ES512']);
    expect(inferDefaultAlgsFromKey({ kty: 'EC', crv: 'secp256k1' })).toBeNull();
    expect(inferDefaultAlgsFromKey({ kty: 'RSA' })).toBeNull();

    expect(inferJwkAlg({ kty: 'RSA', alg: 'PS512' })).toBe('PS512');
    expect(inferJwkAlg({ kty: 'OKP' })).toBe('EdDSA');
    expect(inferJwkAlg({ kty: 'EC', crv: 'P-384' })).toBe('ES384');
    expect(inferJwkAlg({ kty: 'EC', crv: 'P-521' })).toBe('ES512');
    expect(inferJwkAlg({ kty: 'EC', crv: 'P-256' })).toBe('ES256');
    expect(inferJwkAlg({ kty: 'RSA' })).toBe('RS256');
  });

  it('computes default revocation TTLs for bare JTIs, JWTs without exp, and JWTs with numeric exp', () => {
    const fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    expect(getDefaultRevokeTtlMs('bare-jti')).toBe(3600_000);
    expect(getDefaultRevokeTtlMs('a.b')).toBe(3600_000);
    expect(getDefaultRevokeTtlMs('a.b.c.d')).toBe(3600_000);

    const noExp = `${b64url('{"alg":"HS256"}')}.${b64url('{"sub":"u1"}')}.sig`;
    expect(getDefaultRevokeTtlMs(noExp)).toBe(10 * 365 * 86_400_000);

    const strExp = `${b64url('{"alg":"HS256"}')}.${b64url('{"exp":"9999999999"}')}.sig`;
    expect(getDefaultRevokeTtlMs(strExp)).toBe(10 * 365 * 86_400_000);

    const futureExp = Math.floor(fakeNow / 1000) + 7200;
    const withExp = `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp: futureExp }))}.sig`;
    expect(getDefaultRevokeTtlMs(withExp)).toBe(7200_000);
  });

  it('rejects malformed, non-canonical, and out-of-range ECDSA signatures in getEcdsaTwinToken', () => {
    expect(getEcdsaTwinToken('nodots')).toBeNull();
    expect(getEcdsaTwinToken('.b.c')).toBeNull();
    expect(getEcdsaTwinToken('a..c')).toBeNull();
    expect(getEcdsaTwinToken('a.b.c.d')).toBeNull();
    expect(getEcdsaTwinToken('a.b.bad+sig')).toBeNull();

    const h = b64url(JSON.stringify({ alg: 'ES256' }));
    const p = b64url(JSON.stringify({ sub: 'u1' }));

    // Wrong length (63 bytes)
    expect(getEcdsaTwinToken(`${h}.${p}.${b64url(new Uint8Array(63))}`)).toBeNull();

    // Non-canonical base64url (64 bytes -> 86 base64url chars; flip unused padding bit in last char)
    const sigValid = new Uint8Array(64);
    sigValid[63] = 1;
    const canonB64 = b64url(sigValid);
    const nonCanonLast = canonB64.endsWith('A') ? 'B' : 'A';
    const nonCanonB64 = canonB64.slice(0, -1) + nonCanonLast;
    if (nonCanonB64 !== canonB64 && Buffer.from(nonCanonB64, 'base64url').length === 64) {
      expect(getEcdsaTwinToken(`${h}.${p}.${nonCanonB64}`)).toBeNull();
    }

    // Exact curve order P256_N for s (s === orderN must return null)
    const p256N = Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', 'hex');
    const sigEqN = new Uint8Array(64);
    sigEqN.set(p256N, 32);
    expect(getEcdsaTwinToken(`${h}.${p}.${b64url(sigEqN)}`)).toBeNull();

    // s === 0 must return null
    expect(getEcdsaTwinToken(`${h}.${p}.${b64url(new Uint8Array(64))}`)).toBeNull();

    // Valid ES256 signature returns a distinct twin that maps back
    const twin = getEcdsaTwinToken(`${h}.${p}.${b64url(sigValid)}`)!;
    expect(twin).toBeTruthy();
    expect(twin).not.toBe(`${h}.${p}.${b64url(sigValid)}`);
    expect(getEcdsaTwinToken(twin)).toBe(`${h}.${p}.${b64url(sigValid)}`);
  });

  it('strips __proto__, constructor, and prototype keys recursively across arrays and objects', () => {
    stripProtoKeys(null);
    stripProtoKeys('primitive');
    stripProtoKeys(42);

    const parsed = JSON.parse('{"ok":1,"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"arr":[1,null,{"constructor":{"x":1},"prototype":{"y":2},"__proto__":{"z":3},"keep":true}],"nested":{"__proto__":{"a":1},"str":"hi"}}');
    stripProtoKeys(parsed);
    expect(Object.hasOwn(parsed, '__proto__')).toBe(false);
    expect(Object.hasOwn(parsed, 'constructor')).toBe(false);
    expect(Object.hasOwn(parsed, 'prototype')).toBe(false);
    expect(parsed.ok).toBe(1);
    expect(Object.hasOwn(parsed.arr[2], '__proto__')).toBe(false);
    expect(Object.hasOwn(parsed.arr[2], 'constructor')).toBe(false);
    expect(Object.hasOwn(parsed.arr[2], 'prototype')).toBe(false);
    expect(parsed.arr[2].keep).toBe(true);
    expect(Object.hasOwn(parsed.nested, '__proto__')).toBe(false);
    expect(parsed.nested.str).toBe('hi');
  });
});

describe('Mutation coverage: auth.ts', () => {
  it('validates createToken arguments, key caching, eviction, kid, and existing exp', async () => {
    await expect(createToken({ sub: 'u1' }, 'secret', { kid: 123 as any })).rejects.toThrow(TypeError);
    await expect(createToken({ sub: 'u1' }, {} as any)).rejects.toThrow();

    const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    await expect(createToken({ sub: 'u1' }, aesKey)).rejects.toThrow(/Unsupported or unknown CryptoKey algorithm/);

    const tokWithKid = await createToken({ sub: 'u1', exp: 9999999999 }, 'cache-secret', { kid: 'k-1', expiresIn: 10 });
    const [hB64, pB64] = tokWithKid.split('.');
    expect(JSON.parse(Buffer.from(hB64!, 'base64url').toString('utf8')).kid).toBe('k-1');
    expect(JSON.parse(Buffer.from(pB64!, 'base64url').toString('utf8')).exp).toBe(9999999999);

    // Cache hit verification
    let importCalls = 0;
    crypto.subtle.importKey = (async (...args: any[]) => {
      importCalls++;
      return (origImportKey as any)(...args);
    }) as any;
    await createToken({ sub: '1' }, 'hit-cache-secret');
    await createToken({ sub: '2' }, 'hit-cache-secret');
    expect(importCalls).toBe(1);

    // Eviction boundary (1000 cached keys)
    crypto.subtle.importKey = origImportKey;
    for (let i = 0; i < 1002; i++) {
      await createToken({ i }, `evict-secret-${i}`);
    }
    let reimportCalls = 0;
    crypto.subtle.importKey = (async (...args: any[]) => {
      reimportCalls++;
      return (origImportKey as any)(...args);
    }) as any;
    // First evicted key must be re-imported
    await createToken({ i: 0 }, 'evict-secret-0');
    expect(reimportCalls).toBe(1);
    // Most recent key must still be cached
    await createToken({ i: 1001 }, 'evict-secret-1001');
    expect(reimportCalls).toBe(1);
  });

  it('handles ES256 twin revocation in memory, revocationStore, and custom isRevoked', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as any;
    const tok = await createToken({ sub: 'u1', jti: 'jti-ec-1' }, pair.privateKey, { algorithm: 'ES256' });
    const twin = getEcdsaTwinToken(tok)!;
    expect(twin).toBeTruthy();

    // Bare JTI store lookup (no twin)
    let queriedKey = '';
    const bareStore = {
      revoke: () => {},
      isRevoked: (k: string) => {
        queriedKey = k;
        return k === 'bare-jti';
      }
    };
    expect(await isTokenRevoked('bare-jti', bareStore)).toBe(true);
    expect(queriedKey).toBe('bare-jti');

    // Memory revocation of original blocks twin
    revokeToken(tok, 60_000);
    expect(isTokenRevoked(twin)).toBe(true);
    revokedTokens.clear();

    // Memory revocation of twin alone blocks original in bareAuth
    const appMem = new BareJS();
    appMem.get('/p', bareAuth({ publicKey: pubJwk, algorithms: ['ES256'] }), (ctx) => ({ user: ctx.user }));
    revokeToken(twin, 60_000);
    expect((await appMem.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);
    revokedTokens.clear();

    // revocationStore revoking ONLY twin blocks original
    const appStore = new BareJS();
    appStore.get('/p', bareAuth({
      publicKey: pubJwk,
      algorithms: ['ES256'],
      revocationStore: { revoke: () => {}, isRevoked: async (k) => k === twin }
    }), () => ({ ok: true }));
    expect((await appStore.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);

    // revocationStore revoking ONLY jti blocks token
    const appStoreJti = new BareJS();
    appStoreJti.get('/p', bareAuth({
      publicKey: pubJwk,
      algorithms: ['ES256'],
      revocationStore: { revoke: () => {}, isRevoked: async (k) => k === 'jti-ec-1' }
    }), () => ({ ok: true }));
    expect((await appStoreJti.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);

    // revocationStore + customRevoked rejecting only twin
    const appBoth = new BareJS();
    appBoth.get('/p', bareAuth({
      publicKey: pubJwk,
      algorithms: ['ES256'],
      revocationStore: { revoke: () => {}, isRevoked: async () => false },
      isRevoked: async (_p, t) => t === twin
    }), () => ({ ok: true }));
    expect((await appBoth.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);

    // customRevoked alone (no store) rejecting only twin
    const appCustomTwin = new BareJS();
    appCustomTwin.get('/p', bareAuth({
      publicKey: pubJwk,
      algorithms: ['ES256'],
      isRevoked: async (_p, t) => t === twin
    }), () => ({ ok: true }));
    expect((await appCustomTwin.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);

    // customRevoked returning false passes
    const appCustomOk = new BareJS();
    appCustomOk.get('/p', bareAuth({
      publicKey: pubJwk,
      algorithms: ['ES256'],
      isRevoked: async () => false
    }), () => ({ ok: true }));
    expect((await appCustomOk.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(200);

    // Wrong curve JWK must be rejected with 401
    const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
    const p384Jwk = (await crypto.subtle.exportKey('jwk', p384.publicKey)) as any;
    const appBadCurve = new BareJS();
    appBadCurve.get('/p', bareAuth({ publicKey: p384Jwk, algorithms: ['ES256'] }), () => ({ ok: true }));
    expect((await appBadCurve.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);

    // importPublicKey caches JWK (fresh keypair not yet in pemKeyCache)
    const fresh = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const freshJwk = (await crypto.subtle.exportKey('jwk', fresh.publicKey)) as any;
    const freshTok = await createToken({ sub: 'fresh' }, fresh.privateKey, { algorithm: 'ES256' });
    let jwkImports = 0;
    crypto.subtle.importKey = (async (...args: any[]) => {
      jwkImports++;
      return (origImportKey as any)(...args);
    }) as any;
    const appCache = new BareJS();
    appCache.get('/p', bareAuth({ publicKey: freshJwk, algorithms: ['ES256'] }), () => ({ ok: true }));
    expect((await appCache.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${freshTok}` } }))).status).toBe(200);
    expect((await appCache.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${freshTok}` } }))).status).toBe(200);
    expect(jwkImports).toBe(1);
  });

  it('checks cookie extraction, direct middleware next forms, claim boundaries, and secret requirement', async () => {
    const secret = 'claims-secret-0123456789';
    expect(() => bareAuth({ algorithms: ['HS256'] })).toThrow();
    expect(() => bareAuth({ jwksUri: 'https://jwks.example/keys' })).not.toThrow();

    const appCookie = new BareJS();
    appCookie.get('/c', bareAuth({ secret, cookieName: 'jwt' }), (ctx) => ({ sub: ctx.user.sub }));
    const goodTok = await createToken({ sub: 'cookie-u' }, secret);
    expect((await appCookie.fetch(new Request('http://x/c', { headers: { Cookie: `jwt=${goodTok}` } }))).status).toBe(200);
    expect((await appCookie.fetch(new Request('http://x/c', { headers: { Cookie: 'jwt=' } }))).status).toBe(401);
    expect((await appCookie.fetch(new Request('http://x/c'))).status).toBe(401);

    // Inherited property name must not be read from cookies
    const appProtoCookie = new BareJS();
    appProtoCookie.get('/c', bareAuth({ secret, cookieName: 'toString' }), () => ({ ok: true }));
    expect((await appProtoCookie.fetch(new Request('http://x/c', { headers: { Cookie: `other=${goodTok}` } }))).status).toBe(401);

    // Direct middleware call: next as [], [fn], fn, undefined
    const mw = bareAuth(secret);
    const makeCtx = () => {
      const store = new Map<string, any>();
      return {
        req: new Request('http://x/t', { headers: { Authorization: `Bearer ${goodTok}` } }),
        set: (k: string, v: any) => store.set(k, v),
        get: (k: string) => store.get(k),
        status: () => ({ send: (m: string) => ({ status: 401, m }) })
      };
    };
    expect(await mw(makeCtx(), [] as any)).toBeUndefined();
    expect(await mw(makeCtx(), undefined as any)).toBeUndefined();
    let chainCalled = false;
    await mw(makeCtx(), [(ctx: any, rest: any[]) => { chainCalled = Array.isArray(rest) && ctx.get('user').sub === 'cookie-u'; }] as any);
    expect(chainCalled).toBe(true);
    let fnCalled = false;
    await mw(makeCtx(), (() => { fnCalled = true; return 'ok'; }) as any);
    expect(fnCalled).toBe(true);

    // Exact exp & nbf boundaries + bad payload types + string aud + HS256 revocationStore-only path
    const fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    const nowSec = fakeNow / 1000;
    const appClaims = new BareJS();
    appClaims.get('/p', bareAuth({ secret, audience: 'api-v1' }), (ctx) => ({ u: ctx.user }));

    const badPayload = async (raw: string) => {
      const t = makeHsToken({ alg: 'HS256', typ: 'JWT' }, raw, secret);
      return (await appClaims.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${t}` } }))).status;
    };
    expect(await badPayload('null')).toBe(401);
    expect(await badPayload('"str"')).toBe(401);
    expect(await badPayload('[1,2]')).toBe(401);
    expect(await badPayload(JSON.stringify({ exp: 'soon', aud: 'api-v1' }))).toBe(401);
    expect(await badPayload(JSON.stringify({ exp: nowSec, aud: 'api-v1' }))).toBe(401);
    expect(await badPayload(JSON.stringify({ nbf: 'later', aud: 'api-v1' }))).toBe(401);
    expect(await badPayload(JSON.stringify({ nbf: nowSec, aud: 'api-v1' }))).toBe(200);
    expect(await badPayload(JSON.stringify({ aud: 123 }))).toBe(401);
    expect(await badPayload(JSON.stringify({ aud: 'api-v1' }))).toBe(200);

    // HS256 fast path with revocationStore only (no customRevoked)
    const appStoreOnly = new BareJS();
    appStoreOnly.get('/p', bareAuth({
      secret,
      revocationStore: { revoke: () => {}, isRevoked: async (k) => k === goodTok }
    }), () => ({ ok: true }));
    expect((await appStoreOnly.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${goodTok}` } }))).status).toBe(401);

    // HS256 fast path header & payload sanitization
    const appFast = new BareJS();
    appFast.get('/p', bareAuth(secret), (ctx) => ({
      hasProto: Object.hasOwn(ctx.user, '__proto__'),
      hasCtor: Object.hasOwn(ctx.user, 'constructor'),
      hasProt: Object.hasOwn(ctx.user, 'prototype'),
      sub: ctx.user.sub
    }));
    expect((await appFast.fetch(new Request('http://x/p'))).status).toBe(401);
    expect((await appFast.fetch(new Request('http://x/p', { headers: { Authorization: 'Bearer a.b' } }))).status).toBe(401);
    expect((await appFast.fetch(new Request('http://x/p', { headers: { Authorization: 'Bearer a.b.c.d' } }))).status).toBe(401);
    expect((await appFast.fetch(new Request('http://x/p', { headers: { Authorization: 'Bearer a.b.bad!' } }))).status).toBe(401);
    expect((await appFast.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${makeHsToken({ alg: 'HS256', kid: 42 }, '{"sub":"x"}', secret)}` } }))).status).toBe(401);
    const badSigLen = `${b64url('{"alg":"HS256"}')}.${b64url('{"sub":"x"}')}.abcd`;
    expect((await appFast.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${badSigLen}` } }))).status).toBe(401);

    for (const raw of [
      '{"sub":"ok","__proto__":{"p":1}}',
      '{"sub":"ok","constructor":{"p":1}}',
      '{"sub":"ok","prototype":{"p":1}}',
      '{"sub":"ok","\\u005f\\u005fproto\\u005f\\u005f":{"p":1}}'
    ]) {
      const res = await appFast.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${makeHsToken({ alg: 'HS256' }, raw, secret)}` } }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.hasProto).toBe(false);
      expect(body.hasCtor).toBe(false);
      expect(body.hasProt).toBe(false);
    }
  });

  it('exercises multi-alg path (HS384/RS256) malformed tokens and payload sanitization', async () => {
    const secret = 'multi-alg-secret-0123456789';
    const appMulti = new BareJS();
    appMulti.get('/p', bareAuth({ secret, algorithms: ['HS384'] }), (ctx) => ({
      hasProto: Object.hasOwn(ctx.user, '__proto__'),
      hasCtor: Object.hasOwn(ctx.user, 'constructor'),
      hasProt: Object.hasOwn(ctx.user, 'prototype'),
      sub: ctx.user.sub
    }));
    expect((await appMulti.fetch(new Request('http://x/p'))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: 'Bearer a.b' } }))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: 'Bearer a.b.c.d' } }))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: 'Bearer a.b.bad!' } }))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${makeHsToken({ alg: 'HS256' }, '{"sub":"x"}', secret)}` } }))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${makeHsToken({ alg: 'HS384', kid: 99 }, '{"sub":"x"}', secret, 'sha384')}` } }))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${b64url('null')}.${b64url('{}')}.abcd` } }))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${b64url('{"alg":"HS384"}')}.${b64url('{}')}.abcd` } }))).status).toBe(401);
    expect((await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${makeHsToken({ alg: 'HS384' }, '{"sub":"x"}', 'wrong-secret', 'sha384')}` } }))).status).toBe(401);

    for (const raw of [
      '{"sub":"ok","__proto__":{"p":1}}',
      '{"sub":"ok","constructor":{"p":1}}',
      '{"sub":"ok","prototype":{"p":1}}',
      '{"sub":"ok","\\u005f\\u005fproto\\u005f\\u005f":{"p":1}}'
    ]) {
      const res = await appMulti.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${makeHsToken({ alg: 'HS384' }, raw, secret, 'sha384')}` } }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.hasProto).toBe(false);
      expect(body.hasCtor).toBe(false);
      expect(body.hasProt).toBe(false);
    }

    // No publicKey and no jwksUri for RS256 -> 401
    const appNoKey = new BareJS();
    appNoKey.get('/p', bareAuth({ algorithms: ['RS256'] }), () => ({ ok: true }));
    expect((await appNoKey.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${b64url('{"alg":"RS256"}')}.${b64url('{}')}.abcd` } }))).status).toBe(401);

    // Non-canonical base64url signature in asymmetric verify
    const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const rsTok = await createToken({ sub: 'rs' }, rsa.privateKey, { algorithm: 'RS256' });
    const appRs = new BareJS();
    appRs.get('/p', bareAuth({ publicKey: rsa.publicKey, algorithms: ['RS256'] }), () => ({ ok: true }));
    expect((await appRs.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${rsTok}` } }))).status).toBe(200);
    const [rh, rp, rs] = rsTok.split('.');
    const badLast = rs!.endsWith('A') ? 'B' : 'A';
    expect((await appRs.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${rh}.${rp}.${rs!.slice(0, -1)}${badLast}` } }))).status).toBe(401);
    const tampered = `${rh}.${rp}.${b64url(new Uint8Array(256).fill(7))}`;
    expect((await appRs.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tampered}` } }))).status).toBe(401);
  });

  it('exercises JWKS TTL, force-refresh cooldown, in-flight dedup, failure backoff, and EdDSA curve filtering', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as any;
    const tok = await createToken({ sub: 'jwks-u' }, pair.privateKey, { algorithm: 'ES256', kid: 'k1' });
    const tokUnknown = await createToken({ sub: 'jwks-u' }, pair.privateKey, { algorithm: 'ES256', kid: 'k-miss' });

    let fakeNow = 10_000_000;
    let fakePerf = 10_000;
    Date.now = () => fakeNow;
    performance.now = () => fakePerf;

    let calls = 0;
    let mode: 'ok' | 'http500' | 'nokeys' | 'empty' | 'nulls' = 'ok';
    let gate: (() => void) | null = null;
    globalThis.fetch = (async () => {
      calls++;
      if (gate) {
        await new Promise<void>((r) => { gate = r; });
      }
      if (mode === 'http500') return new Response('err', { status: 500 });
      if (mode === 'nokeys') return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      if (mode === 'empty') return new Response(JSON.stringify({ keys: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (mode === 'nulls') return new Response(JSON.stringify({ keys: [null, 'bad', { ...pubJwk, kid: 'k1', alg: 'ES256', use: 'sig' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ keys: [{ ...pubJwk, kid: 'k1', alg: 'ES256', use: 'sig' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    const app = new BareJS();
    app.get('/p', bareAuth({ jwksUri: 'https://jwks.test/k', algorithms: ['ES256'], jwksCacheTtlMs: 60_000 }), () => ({ ok: true }));

    // In-flight dedup: 2 parallel calls trigger only 1 fetch
    gate = () => {};
    const p1 = app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }));
    const p2 = app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }));
    await new Promise((r) => setTimeout(r, 5));
    const release = gate!;
    gate = null;
    release();
    expect((await p1).status).toBe(200);
    expect((await p2).status).toBe(200);
    expect(calls).toBe(1);

    // Cache hit before TTL expiry
    fakeNow += 59_999;
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(200);
    expect(calls).toBe(1);

    // Exact TTL boundary (now - fetchedAt === 60_000) triggers refresh
    fakeNow += 1;
    mode = 'nulls';
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(200);
    expect(calls).toBe(2);

    // Force-refresh cooldown boundary: unknown kid refreshes once, then respects 15s cooldown (within 60s TTL)
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tokUnknown}` } }))).status).toBe(401);
    expect(calls).toBe(3);
    fakeNow += 14_999;
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tokUnknown}` } }))).status).toBe(401);
    expect(calls).toBe(3);
    fakeNow += 1; // exact 15_000 boundary -> allowed to refresh again
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tokUnknown}` } }))).status).toBe(401);
    expect(calls).toBe(4);

    // Empty keys triggers failure backoff (< 1000ms)
    mode = 'empty';
    fakeNow += 70_000;
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);
    expect(calls).toBe(5);
    fakeNow += 70_000;
    fakePerf += 999;
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);
    expect(calls).toBe(5);
    fakePerf += 1; // exact 1000ms backoff boundary -> allowed to retry
    mode = 'http500';
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);
    expect(calls).toBe(6);

    // nokeys error body
    fakePerf += 2000;
    mode = 'nokeys';
    expect((await app.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok}` } }))).status).toBe(401);
    expect(calls).toBe(7);

    // EdDSA JWKS filtering: crv X25519 rejected, Ed25519 accepted (normalize Bun's exported alg: 'Ed25519' to RFC 8037 'EdDSA')
    const ed = await crypto.subtle.generateKey({ name: 'Ed25519' } as any, true, ['sign', 'verify']);
    const { alg: _exportedAlg, ...edJwk } = (await crypto.subtle.exportKey('jwk', (ed as any).publicKey)) as any;
    const edTok = await createToken({ sub: 'ed' }, (ed as any).privateKey, { algorithm: 'EdDSA', kid: 'ed1' });
    globalThis.fetch = (async () => new Response(JSON.stringify({
      keys: [
        { ...edJwk, kid: 'ed1', alg: 'EdDSA', crv: 'X25519' },
        { ...edJwk, kid: 'ed1', alg: 'EdDSA', crv: 'Ed25519' }
      ]
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as any;
    const appEd = new BareJS();
    appEd.get('/p', bareAuth({ jwksUri: 'https://jwks.test/ed', algorithms: ['EdDSA'] }), () => ({ ok: true }));
    expect((await appEd.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${edTok}` } }))).status).toBe(200);
  });

  it('checks basicAuth malformed headers and hasRole input validation', async () => {
    const app = new BareJS();
    app.get('/b', basicAuth({ user: 'admin', pass: 'secret' }), () => ({ ok: true }));
    const rMissing = await app.fetch(new Request('http://x/b'));
    expect(rMissing.status).toBe(401);
    expect((await rMissing.json()).message).toBe('Basic Auth required');
    const rBearer = await app.fetch(new Request('http://x/b', { headers: { Authorization: 'Bearer tok' } }));
    expect(rBearer.status).toBe(401);
    expect((await rBearer.json()).message).toBe('Basic Auth required');
    const rEmpty = await basicAuth({ user: 'admin', pass: 'secret' })({
      req: { headers: { get: (k: string) => (k.toLowerCase() === 'authorization' ? 'Basic   ' : null) } },
      setHeader() { return this; },
      status(code: number) { return { json: (body: any) => ({ status: code, body }) }; }
    } as any, async () => 'OK');
    expect(rEmpty.status).toBe(401);
    expect(rEmpty.body.message).toBe('Missing credentials');
    const rNoColon = await app.fetch(new Request('http://x/b', { headers: { Authorization: 'Basic YWJj' } }));
    expect(rNoColon.status).toBe(401);
    expect((await rNoColon.json()).message).toBe('Invalid credentials');
    expect((await app.fetch(new Request('http://x/b', { headers: { Authorization: 'Basic ' + Buffer.from('admin:secret').toString('base64') } }))).status).toBe(200);

    expect(() => hasRole('')).toThrow(TypeError);
    expect(() => hasRole(123 as any)).toThrow(TypeError);
  });

  it('kills remaining auth.ts mutants via exact error bodies, boundaries, and sync/async checks', async () => {
    const secret = 'exact-body-secret-0123456789';

    // 1. keyCache exact eviction boundary at 1000 (not > 1000)
    // Fill 1000 unique secrets so cache.size === 1000; 1001st must evict #0
    for (let i = 0; i < 1000; i++) {
      await createToken({ i }, `exact-evict-${i}`);
    }
    await createToken({ i: 1000 }, 'exact-evict-1000');
    let reimp = 0;
    crypto.subtle.importKey = (async (...args: any[]) => {
      reimp++;
      return (origImportKey as any)(...args);
    }) as any;
    await createToken({ i: 0 }, 'exact-evict-0');
    expect(reimp).toBe(1);
    crypto.subtle.importKey = origImportKey;

    // 2. createToken non-CryptoKey object error message & ML-DSA fallback message
    await expect(createToken({ sub: 'u1' }, {} as any)).rejects.toThrow(/must be a string or a CryptoKey/);
    const fakeMlDsa = { algorithm: { name: 'ML-DSA-44' } } as any;
    await expect(createToken({ sub: 'u1' }, fakeMlDsa, { algorithm: 'ML-DSA-44' })).rejects.toThrow(/requires Bun >= 1\.4 or Node\.js >= 24\.7/);

    // 3. revokeToken stores twin directly (2 entries in map) & isTokenRevoked returns synchronously for bare JTI with sync store
    const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const ecJwk = (await crypto.subtle.exportKey('jwk', ec.publicKey)) as any;
    const ecTok = await createToken({ sub: 'u1', jti: 'j-1' }, ec.privateKey, { algorithm: 'ES256' });
    const ecTwin = getEcdsaTwinToken(ecTok)!;
    revokeToken(ecTok, 60_000);
    expect(revokedTokens.size).toBe(2);
    expect(isMemRevoked(ecTwin)).toBe(true);
    revokedTokens.clear();

    const syncStore = { revoke: () => {}, isRevoked: (k: string) => k === 'plain-jti' };
    expect(isTokenRevoked('plain-jti', syncStore)).toBe(true);

    // 4. importPublicKey exact error text for wrong curve JWK & validateCryptoKeyForAlg mismatch & pemKeyCache eviction at 1000
    const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
    const p384Jwk = (await crypto.subtle.exportKey('jwk', p384.publicKey)) as any;
    const appBadCrv = new BareJS();
    appBadCrv.get('/p', bareAuth({ publicKey: p384Jwk, algorithms: ['ES256'] }), () => ({ ok: true }));
    const badCrvRes = await appBadCrv.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${ecTok}` } }));
    expect(badCrvRes.status).toBe(401);
    expect(await badCrvRes.text()).toContain('Invalid signature');

    // validateCryptoKeyForAlg mismatch inside importPublicKey (mock returns P-384 key for ES256 JWK)
    const fakeEcPub = { ...ecJwk };
    crypto.subtle.importKey = (async () => p384.publicKey) as any;
    const appMismatch = new BareJS();
    appMismatch.get('/p', bareAuth({ publicKey: fakeEcPub, algorithms: ['ES256'] }), () => ({ ok: true }));
    const mismatchRes = await appMismatch.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${ecTok}` } }));
    expect(mismatchRes.status).toBe(401);
    expect(await mismatchRes.text()).toContain('Invalid signature');
    crypto.subtle.importKey = origImportKey;

    // pemKeyCache exact eviction boundary at 1000 using distinct whitespace-padded PEMs
    const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const spki = await crypto.subtle.exportKey('spki', rsa.publicKey);
    const basePem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString('base64')}\n-----END PUBLIC KEY-----`;
    const rsTok = await createToken({ sub: 'rs' }, rsa.privateKey, { algorithm: 'RS256' });
    let pemImports = 0;
    crypto.subtle.importKey = (async (...args: any[]) => {
      pemImports++;
      return (origImportKey as any)(...args);
    }) as any;
    for (let i = 0; i < 1000; i++) {
      const appPem = new BareJS();
      appPem.get('/p', bareAuth({ publicKey: `${basePem}${' '.repeat(i + 1)}`, algorithms: ['RS256'] }), () => ({ ok: true }));
      expect((await appPem.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${rsTok}` } }))).status).toBe(200);
    }
    const appPem1001 = new BareJS();
    appPem1001.get('/p', bareAuth({ publicKey: `${basePem}${' '.repeat(1001)}`, algorithms: ['RS256'] }), () => ({ ok: true }));
    await appPem1001.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${rsTok}` } }));
    const beforeReimport = pemImports;
    const appPem0 = new BareJS();
    appPem0.get('/p', bareAuth({ publicKey: `${basePem} `, algorithms: ['RS256'] }), () => ({ ok: true }));
    await appPem0.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${rsTok}` } }));
    expect(pemImports).toBe(beforeReimport + 1);
    crypto.subtle.importKey = origImportKey;

    // 5. Direct sync vs async checks for isSymmetricOnly (L342, L345) and revocationStore (L404)
    const tok = await createToken({ sub: 's' }, secret);
    const mkCtx = (hdrs: Record<string, string>, cookies?: any) => {
      const store = new Map<string, any>();
      return {
        req: new Request('http://x/t', { headers: hdrs }),
        cookies,
        set: (k: string, v: any) => store.set(k, v),
        get: (k: string) => store.get(k),
        status: (code: number) => ({ send: (m: string) => ({ code, m }) })
      };
    };
    const syncMw = bareAuth(secret);
    const syncOut = syncMw(mkCtx({ Authorization: `Bearer ${tok}` }), () => 'SYNC_OK');
    expect(syncOut as any).toBe('SYNC_OK');

    const multiMw = bareAuth({ secret, algorithms: ['HS256', 'HS384'] });
    const multiOut = multiMw(mkCtx({ Authorization: `Bearer ${tok}` }), () => 'OK');
    expect(typeof (multiOut as any)?.then).toBe('function');
    await multiOut;

    const storeMw = bareAuth({ secret, revocationStore: { revoke: () => {}, isRevoked: () => false } });
    const storeOut = storeMw(mkCtx({ Authorization: `Bearer ${tok}` }), () => 'OK');
    expect(typeof (storeOut as any)?.then).toBe('function');
    await storeOut;

    // Cookie extraction with undefined cookies & empty cookie value
    const cookieMw = bareAuth({ secret, cookieName: 'sid' });
    expect(await cookieMw(mkCtx({}, undefined), () => 'OK')).toEqual({ code: 401, m: 'Bearer token required' });
    expect(await cookieMw(mkCtx({}, { sid: '' }), () => 'OK')).toEqual({ code: 401, m: 'Bearer token required' });
    expect(await cookieMw(mkCtx({}, Object.create(null)), () => 'OK')).toEqual({ code: 401, m: 'Bearer token required' });

    // 6. Claim error messages & revocation call-args (kills L265, L271, L279, L296, L297, L304, L305, L309)
    const mkHs = (hdr: any, rawPayload: string, alg: 'sha256' | 'sha384' = 'sha256') => makeHsToken(hdr, rawPayload, secret, alg);
    expect(await syncMw(mkCtx({ Authorization: `Bearer ${mkHs({ alg: 'HS256' }, 'null')}` }), () => 'OK')).toEqual({ code: 401, m: 'Invalid token payload' });
    expect(await syncMw(mkCtx({ Authorization: `Bearer ${mkHs({ alg: 'HS256' }, '[1]')}` }), () => 'OK')).toEqual({ code: 401, m: 'Invalid token payload' });
    expect(await syncMw(mkCtx({ Authorization: `Bearer ${mkHs({ alg: 'HS256' }, '{"exp":"bad"}')}` }), () => 'OK')).toEqual({ code: 401, m: 'Invalid token payload' });
    expect(await syncMw(mkCtx({ Authorization: `Bearer ${mkHs({ alg: 'HS256' }, '{"nbf":"bad"}')}` }), () => 'OK')).toEqual({ code: 401, m: 'Invalid token payload' });

    // HS256 fast path exact error messages (L353, L360, L370)
    expect(await syncMw(mkCtx({ Authorization: 'Bearer a.b' }), () => 'OK')).toEqual({ code: 401, m: 'Malformed JWT token' });
    expect(await syncMw(mkCtx({ Authorization: 'Bearer a.b.c.d' }), () => 'OK')).toEqual({ code: 401, m: 'Malformed JWT token' });
    expect(await syncMw(mkCtx({ Authorization: 'Bearer a.b.c!d' }), () => 'OK')).toEqual({ code: 401, m: 'Invalid signature' });
    expect(await syncMw(mkCtx({ Authorization: `Bearer ${b64url('{"alg":"HS256"}')}.${b64url('{}')}.abcd` }), () => 'OK')).toEqual({ code: 401, m: 'Invalid signature' });

    // Multi-alg path exact error messages (L499, L506, L515, L534, L544)
    const hs384Mw = bareAuth({ secret, algorithms: ['HS384'] });
    expect(await hs384Mw(mkCtx({ Authorization: 'Bearer a.b' }), () => 'OK')).toEqual({ code: 401, m: 'Malformed JWT token' });
    expect(await hs384Mw(mkCtx({ Authorization: 'Bearer a.b.c.d' }), () => 'OK')).toEqual({ code: 401, m: 'Malformed JWT token' });
    expect(await hs384Mw(mkCtx({ Authorization: 'Bearer a.b.c!d' }), () => 'OK')).toEqual({ code: 401, m: 'Invalid signature' });
    expect(await hs384Mw(mkCtx({ Authorization: `Bearer ${b64url('null')}.${b64url('{}')}.abcd` }), () => 'OK')).toEqual({ code: 401, m: 'Malformed JWT token' });
    expect(await hs384Mw(mkCtx({ Authorization: `Bearer ${b64url('123')}.${b64url('{}')}.abcd` }), () => 'OK')).toEqual({ code: 401, m: 'Malformed JWT token' });
    expect(await hs384Mw(mkCtx({ Authorization: `Bearer ${b64url('{"alg":"HS384"}')}.${b64url('{}')}.abcd` }), () => 'OK')).toEqual({ code: 401, m: 'Invalid signature' });

    const rsNoKeyMw = bareAuth({ algorithms: ['RS256'] });
    expect(await rsNoKeyMw(mkCtx({ Authorization: `Bearer ${b64url('{"alg":"RS256"}')}.${b64url('{}')}.abcd` }), () => 'OK')).toEqual({ code: 401, m: 'Invalid signature' });

    // revocationStore + customRevoked call counts for non-ECDSA token with no jti
    const storeCalls: string[] = [];
    const customCalls: string[] = [];
    const revMw = bareAuth({
      secret,
      revocationStore: { revoke: () => {}, isRevoked: async (k) => { storeCalls.push(k); return false; } },
      isRevoked: async (_d, t) => { customCalls.push(t); return false; }
    });
    expect(await revMw(mkCtx({ Authorization: `Bearer ${tok}` }), () => 'OK')).toBe('OK');
    expect(storeCalls).toEqual([tok]);
    expect(customCalls).toEqual([tok]);

    // Memory revocation by token alone AND by jti alone
    const jtiTok = await createToken({ sub: 'u1', jti: 'only-this-jti' }, secret);
    revokeToken('only-this-jti', 60_000);
    expect(await syncMw(mkCtx({ Authorization: `Bearer ${jtiTok}` }), () => 'OK')).toEqual({ code: 401, m: 'Token revoked' });
    revokedTokens.clear();
    revokeToken(jtiTok, 60_000);
    expect(await syncMw(mkCtx({ Authorization: `Bearer ${jtiTok}` }), () => 'OK')).toEqual({ code: 401, m: 'Token revoked' });
    revokedTokens.clear();

    // 7. JWKS HTTP 500 with VALID JSON keys must still reject (kills L436 !res.ok), plus jwkKeyCache hit & validateCryptoKeyForAlg skip (L469, L484)
    let jwksCalls = 0;
    globalThis.fetch = (async () => {
      jwksCalls++;
      return new Response(JSON.stringify({ keys: [{ ...ecJwk, kid: 'k500', alg: 'ES256' }] }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }) as any;
    const app500 = new BareJS();
    app500.get('/p', bareAuth({ jwksUri: 'https://jwks.test/500', algorithms: ['ES256'] }), () => ({ ok: true }));
    const tok500 = await createToken({ sub: 'u' }, ec.privateKey, { algorithm: 'ES256', kid: 'k500' });
    expect((await app500.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tok500}` } }))).status).toBe(401);
    expect(jwksCalls).toBe(1);

    // jwkKeyCache hit avoids repeat importKey, and validateCryptoKeyForAlg skips wrong-curve key
    let importCount = 0;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      keys: [
        { ...p384Jwk, kid: 'k-mix', alg: 'ES256' },
        { ...ecJwk, kid: 'k-mix', alg: 'ES256' }
      ]
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as any;
    crypto.subtle.importKey = (async (fmt: any, keyData: any, ...rest: any[]) => {
      importCount++;
      if (keyData?.crv === 'P-384') return p384.publicKey;
      return (origImportKey as any)(fmt, keyData, ...rest);
    }) as any;
    const tokMix = await createToken({ sub: 'u' }, ec.privateKey, { algorithm: 'ES256', kid: 'k-mix' });
    const appMix = new BareJS();
    appMix.get('/p', bareAuth({ jwksUri: 'https://jwks.test/mix', algorithms: ['ES256'], jwksCacheTtlMs: 60_000 }), () => ({ ok: true }));
    expect((await appMix.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tokMix}` } }))).status).toBe(200);
    const importsAfterFirst = importCount;
    expect((await appMix.fetch(new Request('http://x/p', { headers: { Authorization: `Bearer ${tokMix}` } }))).status).toBe(200);
    expect(importCount).toBe(importsAfterFirst);
    crypto.subtle.importKey = origImportKey;
  });
});
