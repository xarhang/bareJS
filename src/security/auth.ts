import { checkLimits } from '../core/check-limit';
import type { CryptoKey } from '../core/crypto-key';
import type { Next } from '../core/context';
import type { RevocationStore } from './store';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { requireSecret } from '../core/web-crypto';
import { clusterLink } from '../core/cluster-link';
import { isMemRevoked, makeRoomForRevoked, revokedTokens, setRevokedEntry } from './revoked';
import { requestOf } from '../core/head-request';
import {
  type AsymmetricJwtAlgorithm,
  type BareAuthOptions,
  type BareJwk,
  type CreateTokenOptions,
  type HmacJwtAlgorithm,
  type JwtAlgorithm,
  getAsymmetricAlgParams,
  getDefaultRevokeTtlMs,
  getEcdsaTwinToken,
  getExpectedEcCurve,
  getExpectedKty,
  getHmacHash,
  getNodeHmacHash,
  getVerifyParams,
  inferAlgFromCryptoKey,
  inferDefaultAlgsFromKey,
  isHmacAlg,
  isJsonWebKey,
  isMlDsaAlg,
  parseDurationSeconds,
  requireBasicCredentials,
  stripProtoKeys,
  validateCryptoKeyForAlg
} from './jwt-algs';
import { isWithin } from '../core/clock';

export type { BareAuthOptions, BareJwk, CreateTokenOptions, HmacJwtAlgorithm, JwtAlgorithm };

/**
 * UTILS: Internal Crypto Helpers using Native Web Crypto & Node Crypto
 * Optimized for Bun performance and constant-time security.
 */
const encoder = new TextEncoder();

// Base64Url Helpers (RFC 4648) using native C++ Buffer encoding
const base64Url = (input: Uint8Array | string): string => {
  return Buffer.from(input).toString('base64url');
};

const fromBase64Url = (str: string): string => {
  return Buffer.from(str, 'base64url').toString('utf-8');
};

// PERF: Cache CryptoKeys to avoid repeated async importKey calls for createToken
const keyCache = new Map<string, CryptoKey>();

const importKey = async (secret: string, alg: HmacJwtAlgorithm = 'HS256'): Promise<CryptoKey> => {
  const cacheId = `${alg}:${secret}`;
  if (keyCache.has(cacheId)) return keyCache.get(cacheId)!;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: getHmacHash(alg) },
    false,
    ["sign", "verify"]
  );

  if (keyCache.size >= 1000) {
    const oldest = keyCache.keys().next().value;
    if (oldest !== undefined) keyCache.delete(oldest);
  }
  keyCache.set(cacheId, key);
  return key;
};

/**
 * 4. TOKEN GENERATOR (Standard JWT)
 */
export const createToken = async (
  payload: object,
  secretOrKey: string | CryptoKey,
  options?: CreateTokenOptions
): Promise<string> => {
  let alg: JwtAlgorithm = options?.algorithm ?? 'HS256';
  if (options?.kid && typeof options.kid !== 'string') throw new TypeError('[BareJS Auth] "kid" must be a string');
  if (typeof secretOrKey !== 'string') {
    if (!(secretOrKey as any)?.algorithm) requireSecret(secretOrKey, '[BareJS Auth] createToken()', 'a string or a CryptoKey');
    if (!options?.algorithm) {
      const inferred = inferAlgFromCryptoKey(secretOrKey);
      if (!inferred) {
        throw new Error('[BareJS Auth] Unsupported or unknown CryptoKey algorithm');
      }
      alg = inferred;
    } else if (!validateCryptoKeyForAlg(secretOrKey, alg)) {
      throw new Error(`[BareJS Auth] CryptoKey algorithm does not match requested JWT algorithm "${alg}"`);
    }
  }
  const hdrObj: Record<string, any> = { alg, typ: "JWT" };
  if (options?.kid) hdrObj.kid = options.kid;
  const header = JSON.stringify(hdrObj);
  const finalPayload: Record<string, any> =
    options?.expiresIn !== undefined && (payload as any).exp === undefined
      ? { ...payload, exp: Math.floor(Date.now() / 1000) + parseDurationSeconds(options.expiresIn) }
      : (payload as Record<string, any>);
  const body = JSON.stringify(finalPayload);

  const encodedHeader = base64Url(header);
  const encodedBody = base64Url(body);
  const data = `${encodedHeader}.${encodedBody}`;

  let signature: ArrayBuffer;
  if (typeof secretOrKey === 'string') {
    if (!isHmacAlg(alg)) {
      throw new Error(`[BareJS Auth] Algorithm "${alg}" requires a CryptoKey private key, not a string secret`);
    }
    const key = await importKey(requireSecret(secretOrKey, '[BareJS Auth] createToken()'), alg);
    signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  } else {
    const signParams = isHmacAlg(alg) ? 'HMAC' : getVerifyParams(alg);
    try {
      signature = await crypto.subtle.sign(signParams as any, secretOrKey, encoder.encode(data));
    } catch (err: any) {
      if (isMlDsaAlg(alg)) {
        throw new Error(`[BareJS Auth] ${alg} requires Bun >= 1.4 or Node.js >= 24.7 (Web Crypto FIPS 204): ${err?.message || err}`);
      }
      throw err;
    }
  }
  const encodedSig = base64Url(new Uint8Array(signature));

  return `${data}.${encodedSig}`;
};

/**
 * Revoke a JWT token or JTI for ttlMs. Default: until the token's `exp` (at least 1 hour), or 1 hour for a JTI.
 * Optionally delegates to an external RevocationStore (e.g. redisStore).
 *
 * This process refuses the token at once. Under `listenCluster()`, `await` it to be sure that every worker does.
 */
export function revokeToken(tokenOrJti: string, ttlMs?: number): void | Promise<void>;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number, store: RevocationStore): Promise<void>;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number = getDefaultRevokeTtlMs(tokenOrJti), store?: RevocationStore): void | Promise<void> {
  checkLimits('revokeToken()', { ttlMs });
  const twin = getEcdsaTwinToken(tokenOrJti);
  if (store) {
    if (twin) {
      return Promise.all([store.revoke(tokenOrJti, ttlMs), store.revoke(twin, ttlMs)]).then(() => {});
    }
    return store.revoke(tokenOrJti, ttlMs);
  }
  const exp = Date.now() + ttlMs;
  makeRoomForRevoked(twin ? 2 : 1);
  setRevokedEntry(tokenOrJti, exp);
  if (twin) setRevokedEntry(twin, exp);
  const link = clusterLink();
  if (!link) return;
  const done = link.call<void>('revoke', [twin ? [tokenOrJti, twin] : [tokenOrJti], exp]);
  done.catch(() => {}); // for callers that do not wait
  return done;
}

/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string): boolean;
/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string, store: RevocationStore): Promise<boolean>;
/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string, store?: RevocationStore): boolean | Promise<boolean> {
  if (store) {
    const twin = getEcdsaTwinToken(tokenOrJti);
    if (!twin) return store.isRevoked(tokenOrJti);
    return Promise.resolve(store.isRevoked(tokenOrJti)).then((rev) =>
      rev ? true : store.isRevoked(twin)
    );
  }
  if (isMemRevoked(tokenOrJti)) return true;
  const twin = getEcdsaTwinToken(tokenOrJti);
  return twin ? isMemRevoked(twin) : false;
}

const pemKeyCache = new Map<string, CryptoKey>();

const pemToDer = (pem: string): ArrayBuffer => {
  const b64 = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  const buf = Buffer.from(b64, 'base64');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
};

const importPublicKey = async (keyOrPem: string | CryptoKey | BareJwk, alg: AsymmetricJwtAlgorithm): Promise<CryptoKey | null> => {
  if (typeof keyOrPem !== 'string' && !isJsonWebKey(keyOrPem)) {
    return validateCryptoKeyForAlg(keyOrPem, alg) ? keyOrPem : null;
  }
  if (isJsonWebKey(keyOrPem)) {
    const expectedCrv = getExpectedEcCurve(alg);
    if (expectedCrv && keyOrPem.crv !== expectedCrv) return null;
  }
  const cacheKey = typeof keyOrPem === 'string' ? `${alg}:${keyOrPem}` : `${alg}:jwk:${JSON.stringify(keyOrPem)}`;
  const cached = pemKeyCache.get(cacheKey);
  if (cached) return cached;
  const imported = typeof keyOrPem === 'string'
    ? await crypto.subtle.importKey('spki', pemToDer(keyOrPem), getAsymmetricAlgParams(alg) as any, false, ['verify'])
    : await crypto.subtle.importKey('jwk', keyOrPem as any, getAsymmetricAlgParams(alg) as any, false, ['verify']);
  if (!validateCryptoKeyForAlg(imported, alg)) return null;
  if (pemKeyCache.size >= 1000) {
    const oldest = pemKeyCache.keys().next().value;
    if (oldest !== undefined) pemKeyCache.delete(oldest);
  }
  pemKeyCache.set(cacheKey, imported);
  return imported;
};

/**
 * 1. BARE TOKEN AUTH (Standard JWT Middleware)
 * High-performance, constant-time JWT middleware for BareJS.
 * Supports HS256/384/512, RS256/384/512, PS256/384/512, ES256/384/512, EdDSA (Ed25519),
 * Post-Quantum ML-DSA-44/65/87 (NIST FIPS 204 via Web Crypto), PEM/JWK/CryptoKey, and JWKS with kid caching.
 */
export const bareAuth = (secretOrOpts: string | BareAuthOptions): ((ctx: any, next: Next) => Promise<any>) => {
  const opts: BareAuthOptions = secretOrOpts !== null && typeof secretOrOpts === 'object' ? secretOrOpts : { secret: secretOrOpts };
  const customRevoked = opts.isRevoked;
  const revocationStore = opts.revocationStore;
  const publicKey = opts.publicKey;
  const jwksUri = opts.jwksUri;
  const jwksCacheTtlMs = opts.jwksCacheTtlMs ?? 300_000;
  checkLimits('bareAuth()', { jwksCacheTtlMs });
  const inferredAlgs = inferDefaultAlgsFromKey(publicKey);
  const defaultAlgs: JwtAlgorithm[] = inferredAlgs
    ?? (publicKey || jwksUri ? ['RS256', 'ES256'] : ['HS256']);
  const allowedAlgs: JwtAlgorithm[] = opts.algorithms ?? defaultAlgs;
  // The secret may only be left out when no HMAC algorithm is allowed
  const secret = opts.secret === undefined && !allowedAlgs.some(isHmacAlg)
    ? ''
    : requireSecret(opts.secret, '[BareJS Auth] bareAuth()');
  const expectedIss = opts.issuer === undefined ? null : (Array.isArray(opts.issuer) ? opts.issuer : [opts.issuer]);
  const expectedAud = opts.audience === undefined ? null : (Array.isArray(opts.audience) ? opts.audience : [opts.audience]);
  const cookieName = opts.cookieName;

  const extractToken = (ctx: any): string | null => {
    const authHeader = requestOf(ctx).headers.get('Authorization');
    if (authHeader && /^bearer /i.test(authHeader)) return authHeader.slice(7);
    if (cookieName) {
      const cookies = ctx.cookies;
      if (cookies && Object.hasOwn(cookies, cookieName) && cookies[cookieName]) {
        return cookies[cookieName];
      }
    }
    return null;
  };

  const finishAuth = (ctx: any, decoded: any, next: any) => {
    ctx.set('user', decoded);
    if (Array.isArray(next)) {
      if (next.length === 0) return;
      const [current, ...rest] = next;
      return current(ctx, rest);
    }
    if (typeof next === 'function') {
      return next();
    }
    return;
  };

  const checkClaimsAndRevocation = (ctx: any, decoded: any, token: string, next: any, isEcdsa: boolean = false) => {
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return ctx.status(401).send("Invalid token payload");
    }

    const nowSec = Date.now() * 0.001;
    if (decoded.exp !== undefined) {
      if (typeof decoded.exp !== 'number' || !Number.isFinite(decoded.exp)) {
        return ctx.status(401).send("Invalid token payload");
      }
      if (nowSec >= decoded.exp) {
        return ctx.status(401).send("Token expired");
      }
    }
    if (decoded.nbf !== undefined) {
      if (typeof decoded.nbf !== 'number' || !Number.isFinite(decoded.nbf)) {
        return ctx.status(401).send("Invalid token payload");
      }
      if (nowSec < decoded.nbf) {
        return ctx.status(401).send("Token not active");
      }
    }
    if (expectedIss && (typeof decoded.iss !== 'string' || !expectedIss.includes(decoded.iss))) {
      return ctx.status(401).send("Invalid token issuer");
    }
    if (expectedAud) {
      const tokenAud = Array.isArray(decoded.aud) ? decoded.aud : (typeof decoded.aud === 'string' ? [decoded.aud] : []);
      if (!tokenAud.some((a: any) => typeof a === 'string' && expectedAud.includes(a))) {
        return ctx.status(401).send("Invalid token audience");
      }
    }

    const twin = isEcdsa && (revokedTokens.size > 0 || revocationStore || customRevoked) ? getEcdsaTwinToken(token) : null;
    if (isMemRevoked(token) || (twin && isMemRevoked(twin)) || (decoded?.jti && isMemRevoked(String(decoded.jti)))) {
      return ctx.status(401).send("Token revoked");
    }

    if (revocationStore) {
      const checkStore = async () => {
        if (await revocationStore.isRevoked(token)) return ctx.status(401).send("Token revoked");
        if (twin && await revocationStore.isRevoked(twin)) return ctx.status(401).send("Token revoked");
        if (decoded?.jti && await revocationStore.isRevoked(String(decoded.jti))) {
          return ctx.status(401).send("Token revoked");
        }
        if (customRevoked) {
          const rev = await customRevoked(decoded, token) || (twin && await customRevoked(decoded, twin));
          if (rev) return ctx.status(401).send("Token revoked");
        }
        return finishAuth(ctx, decoded, next);
      };
      return checkStore();
    }

    if (customRevoked) {
      if (twin) {
        // (r, n - s) is the same signature: a hook that looks up the token string must see both forms.
        return (async () =>
          await customRevoked(decoded, token) || await customRevoked(decoded, twin)
            ? ctx.status(401).send("Token revoked")
            : finishAuth(ctx, decoded, next)
        )();
      }
      const rev = customRevoked(decoded, token);
      if (rev && typeof (rev as Promise<boolean>).then === 'function') {
        return (rev as Promise<boolean>).then((isRev) =>
          isRev ? ctx.status(401).send("Token revoked") : finishAuth(ctx, decoded, next)
        );
      }
      if (rev) return ctx.status(401).send("Token revoked");
    }

    return finishAuth(ctx, decoded, next);
  };

  // Preserve zero-overhead synchronous HS256 fast path when no asymmetric keys/JWKS are configured
  const isSymmetricOnly =
    !publicKey &&
    !jwksUri &&
    allowedAlgs.length === 1 &&
    allowedAlgs[0] === 'HS256';

  if (isSymmetricOnly) {
    const verifySync = (ctx: any, next: any) => {
      const token = extractToken(ctx);
      if (!token) {
        return ctx.status(401).send("Bearer token required");
      }
      const firstDot = token.indexOf('.');
      const secondDot = firstDot === -1 ? -1 : token.indexOf('.', firstDot + 1);
      if (firstDot === -1 || secondDot === -1 || token.indexOf('.', secondDot + 1) !== -1) {
        return ctx.status(401).send("Malformed JWT token");
      }

      const headerB64 = token.slice(0, firstDot);
      const payloadB64 = token.slice(firstDot + 1, secondDot);
      const sigB64 = token.slice(secondDot + 1);
      if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
        return ctx.status(401).send("Invalid signature");
      }
      const data = token.slice(0, secondDot);

      let decoded: any;
      try {
        const expectedSig = createHmac('sha256', secret).update(data).digest();
        const actualSig = Buffer.from(sigB64, 'base64url');

        if (actualSig.length !== expectedSig.length || actualSig.toString('base64url') !== sigB64 || !timingSafeEqual(actualSig, expectedSig)) {
          return ctx.status(401).send("Invalid signature");
        }

        const headerObj = JSON.parse(fromBase64Url(headerB64));
        if (!headerObj || headerObj.alg !== 'HS256') {
          return ctx.status(401).send("Unsupported token algorithm");
        }
        // RFC 7515 §4.1.11: fail closed on critical header extensions
        if (headerObj.crit !== undefined) {
          return ctx.status(401).send("Unsupported critical header");
        }
        if (headerObj.kid !== undefined && typeof headerObj.kid !== 'string') {
          return ctx.status(401).send("Malformed JWT token");
        }

        const payloadStr = fromBase64Url(payloadB64);
        decoded = JSON.parse(payloadStr);
        if (
          decoded &&
          typeof decoded === 'object' &&
          (payloadStr.indexOf('__proto__') !== -1 ||
            payloadStr.indexOf('constructor') !== -1 ||
            payloadStr.indexOf('prototype') !== -1 ||
            payloadStr.indexOf('\\u') !== -1)
        ) {
          stripProtoKeys(decoded);
        }
      } catch {
        return ctx.status(401).send("Token verification failed");
      }
      return checkClaimsAndRevocation(ctx, decoded, token, next);
    };

    const mw = customRevoked || revocationStore
      ? async (ctx: any, next: any) => verifySync(ctx, next)
      : verifySync;
    (mw as any).__isBareAuth = true;
    return mw;
  }

  // Multi-algorithm (HS384/512, RS/PS/ES256-512, EdDSA, ML-DSA) and/or JWKS verification path
  let jwksFetchedAt = 0;
  let lastForceRefreshAt = 0;
  let lastJwksFailureAt = -Infinity;
  let jwksKeys: any[] = [];
  let inFlightJwks: Promise<any[]> | null = null;
  const jwkKeyCache = new Map<string, CryptoKey>();
  const JWKS_FORCE_COOLDOWN_MS = 15_000;
  // While the endpoint is down or has no keys, unauthenticated requests must not each cause a fetch.
  const JWKS_FAILURE_BACKOFF_MS = 1_000;

  const loadJwks = async (forceRefresh = false): Promise<any[]> => {
    const now = Date.now();
    if (!forceRefresh && jwksKeys.length > 0 && isWithin(jwksFetchedAt, jwksCacheTtlMs, now)) {
      return jwksKeys;
    }
    if (forceRefresh && isWithin(lastForceRefreshAt, JWKS_FORCE_COOLDOWN_MS, now) && jwksKeys.length > 0) {
      return jwksKeys;
    }
    if (inFlightJwks) return inFlightJwks;
    if (performance.now() - lastJwksFailureAt < JWKS_FAILURE_BACKOFF_MS) throw new Error('JWKS unavailable');

    if (forceRefresh) lastForceRefreshAt = now;
    inFlightJwks = (async () => {
      const res = await fetch(jwksUri!, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
      const body = (await res.json()) as { keys?: any[] };
      // Not a key set (e.g. an error body sent with 200): keep the current keys and their expiry.
      if (!Array.isArray(body?.keys)) throw new Error('JWKS response has no "keys" array');
      jwksKeys = body.keys.filter((k) => k !== null && typeof k === 'object');
      jwksFetchedAt = Date.now();
      jwkKeyCache.clear();
      if (jwksKeys.length === 0) lastJwksFailureAt = performance.now();
      return jwksKeys;
    })().catch((err) => {
      lastJwksFailureAt = performance.now();
      throw err;
    }).finally(() => {
      inFlightJwks = null;
    });
    return inFlightJwks;
  };

  const matchJwks = (keys: any[], kid: string | undefined, alg: AsymmetricJwtAlgorithm) => {
    const expectedKty = getExpectedKty(alg);
    const expectedCrv = getExpectedEcCurve(alg);
    const isUsable = (k: any) =>
      k.use !== 'enc' &&
      k.kty === expectedKty &&
      (!k.alg || k.alg === alg) &&
      (!expectedCrv || k.crv === expectedCrv) &&
      (alg !== 'EdDSA' || !k.crv || k.crv === 'Ed25519');
    return keys.filter((k) => (!kid || k.kid === kid) && isUsable(k));
  };

  const resolveJwksKey = async (kid: string | undefined, alg: AsymmetricJwtAlgorithm): Promise<CryptoKey | null> => {
    const cacheId = kid === undefined ? `${alg}\0__none__` : `${alg}\0kid:${kid}`;
    const cached = jwkKeyCache.get(cacheId);
    if (cached && isWithin(jwksFetchedAt, jwksCacheTtlMs, Date.now())) return cached;

    let keys = await loadJwks(false);
    let matches = matchJwks(keys, kid, alg);
    if (matches.length === 0 && kid) {
      keys = await loadJwks(true);
      matches = matchJwks(keys, kid, alg);
    }
    for (const jwk of matches) {
      let imported: CryptoKey;
      try {
        imported = await crypto.subtle.importKey('jwk', jwk, getAsymmetricAlgParams(alg) as any, false, ['verify']);
      } catch {
        continue; // One broken entry must not hide the good ones after it
      }
      if (!validateCryptoKeyForAlg(imported, alg)) continue;
      // A refresh may have replaced the key set during importKey: never cache a key from the old set.
      if (keys === jwksKeys) jwkKeyCache.set(cacheId, imported);
      return imported;
    }
    return null;
  };

  const mw = async (ctx: any, next: any) => {
    const token = extractToken(ctx);
    if (!token) {
      return ctx.status(401).send("Bearer token required");
    }
    const firstDot = token.indexOf('.');
    const secondDot = firstDot === -1 ? -1 : token.indexOf('.', firstDot + 1);
    if (firstDot === -1 || secondDot === -1 || token.indexOf('.', secondDot + 1) !== -1) {
      return ctx.status(401).send("Malformed JWT token");
    }

    const headerB64 = token.slice(0, firstDot);
    const payloadB64 = token.slice(firstDot + 1, secondDot);
    const sigB64 = token.slice(secondDot + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
      return ctx.status(401).send("Invalid signature");
    }
    const data = token.slice(0, secondDot);

    let decoded: any;
    let isEcdsa = false;
    try {
      const headerObj = JSON.parse(fromBase64Url(headerB64));
      if (!headerObj || typeof headerObj !== 'object') {
        return ctx.status(401).send("Malformed JWT token");
      }
      // RFC 7515 §4.1.11: fail closed on critical header extensions
      if (headerObj.crit !== undefined) {
        return ctx.status(401).send("Unsupported critical header");
      }
      if (headerObj.kid !== undefined && typeof headerObj.kid !== 'string') {
        return ctx.status(401).send("Malformed JWT token");
      }
      const alg = headerObj?.alg as JwtAlgorithm | undefined;
      if (!alg || !allowedAlgs.includes(alg)) {
        return ctx.status(401).send("Unsupported token algorithm");
      }
      isEcdsa = alg === 'ES256' || alg === 'ES384' || alg === 'ES512';

      if (isHmacAlg(alg)) {
        const expectedSig = createHmac(getNodeHmacHash(alg), secret).update(data).digest();
        const actualSig = Buffer.from(sigB64, 'base64url');
        if (actualSig.length !== expectedSig.length || actualSig.toString('base64url') !== sigB64 || !timingSafeEqual(actualSig, expectedSig)) {
          return ctx.status(401).send("Invalid signature");
        }
      } else {
        let verifyKey: CryptoKey | null = null;
        if (jwksUri) {
          verifyKey = await resolveJwksKey(headerObj.kid, alg);
        } else if (publicKey) {
          verifyKey = await importPublicKey(publicKey, alg);
        }
        if (!verifyKey) {
          return ctx.status(401).send("Invalid signature");
        }
        const sigBuf = Buffer.from(sigB64, 'base64url');
        if (sigBuf.toString('base64url') !== sigB64) {
          return ctx.status(401).send("Invalid signature");
        }
        const sigBytes = sigBuf.buffer.slice(sigBuf.byteOffset, sigBuf.byteOffset + sigBuf.byteLength);
        const valid = await crypto.subtle.verify(
          getVerifyParams(alg) as any,
          verifyKey,
          sigBytes,
          encoder.encode(data)
        );
        if (!valid) {
          return ctx.status(401).send("Invalid signature");
        }
      }

      const payloadStr = fromBase64Url(payloadB64);
      decoded = JSON.parse(payloadStr);
      if (
        decoded &&
        typeof decoded === 'object' &&
        (payloadStr.indexOf('__proto__') !== -1 ||
          payloadStr.indexOf('constructor') !== -1 ||
          payloadStr.indexOf('prototype') !== -1 ||
          payloadStr.indexOf('\\u') !== -1)
      ) {
        stripProtoKeys(decoded);
      }
    } catch {
      return ctx.status(401).send("Token verification failed");
    }
    return checkClaimsAndRevocation(ctx, decoded, token, next, isEcdsa);
  };
  (mw as any).__isBareAuth = true;
  return mw;
};

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * 2. BASIC AUTH
 * Useful for internal tools and simple admin panels
 */
export const basicAuth = (credentials: { user: string; pass: string }): ((ctx: any, next: Next) => Promise<any>) => {
  requireBasicCredentials(credentials);
  const expectedUserHash = sha256(credentials.user);
  const expectedPassHash = sha256(credentials.pass);

  const mw = async (ctx: any, next: Next) => {
    const authHeader = requestOf(ctx).headers.get('Authorization');
    if (!authHeader || !/^basic\s+/i.test(authHeader)) {
      return ctx.setHeader('WWW-Authenticate', 'Basic realm="Restricted"').status(401).json({ status: 'error', message: 'Basic Auth required' });
    }

    const token = authHeader.replace(/^basic\s+/i, '').trim();
    if (!token) {
      return ctx.setHeader('WWW-Authenticate', 'Basic realm="Restricted"').status(401).json({ status: 'error', message: 'Missing credentials' });
    }

    const decoded = Buffer.from(token, 'base64').toString('utf-8');
    const colonIdx = decoded.indexOf(':');
    if (colonIdx === -1) {
      return ctx.setHeader('WWW-Authenticate', 'Basic realm="Restricted"').status(401).json({ status: 'error', message: 'Invalid credentials' });
    }

    const user = decoded.slice(0, colonIdx);
    const pass = decoded.slice(colonIdx + 1);

    const userMatch = timingSafeEqual(sha256(user), expectedUserHash);
    const passMatch = timingSafeEqual(sha256(pass), expectedPassHash);

    if (userMatch && passMatch) {
      ctx.set('user', { user, username: user });
      return next?.();
    }

    return ctx.setHeader('WWW-Authenticate', 'Basic realm="Restricted"').status(401).json({ status: 'error', message: 'Invalid credentials' });
  };
  (mw as any).__isBasicAuth = true;
  return mw;
};

/**
 * 5. ROLE AUTHORIZATION (Bonus Max Function)
 * Ensures user has specific permissions after bareAuth
 */
export const hasRole = (role: string): ((ctx: any, next: Next) => Promise<any>) => {
  if (typeof role !== 'string' || !role) throw new TypeError('[BareJS Auth] hasRole() requires a non-empty role name');
  return async (ctx: any, next: Next) => {
    const user = ctx.get('user') ?? ctx.user;
    if (!user || user.role !== role) {
      return ctx.status(403).json({ status: 'error', message: `Required role: ${role}` });
    }
    return next?.();
  };
};