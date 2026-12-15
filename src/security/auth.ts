import type { Next } from '../core/context';
import type { RevocationStore } from './store';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  type AsymmetricJwtAlgorithm,
  type BareAuthOptions,
  type BareJwk,
  type CreateTokenOptions,
  type HmacJwtAlgorithm,
  type JwtAlgorithm,
  getAsymmetricAlgParams,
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
  stripProtoKeys
} from './jwt-algs';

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
  if (typeof secretOrKey !== 'string' && !options?.algorithm) {
    alg = inferAlgFromCryptoKey(secretOrKey) ?? 'HS256';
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
    const key = await importKey(secretOrKey, alg);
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

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const getEs256TwinToken = (token: string): string | null => {
  const d1 = token.indexOf('.');
  if (d1 <= 0) return null;
  const d2 = token.indexOf('.', d1 + 1);
  if (d2 <= d1 + 1) return null;
  const sigB64 = token.slice(d2 + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) return null;
  const sigBuf = Buffer.from(sigB64, 'base64url');
  if (sigBuf.length !== 64) return null;
  try {
    const hdr = JSON.parse(fromBase64Url(token.slice(0, d1)));
    if (hdr?.alg !== 'ES256') return null;
  } catch {
    return null;
  }
  const s = BigInt('0x' + sigBuf.subarray(32, 64).toString('hex'));
  if (s <= 0n || s >= P256_N) return null;
  const sTwin = P256_N - s;
  const twinHex = sTwin.toString(16).padStart(64, '0');
  const twinBuf = Buffer.allocUnsafe(64);
  sigBuf.copy(twinBuf, 0, 0, 32);
  Buffer.from(twinHex, 'hex').copy(twinBuf, 32);
  return token.slice(0, d2 + 1) + twinBuf.toString('base64url');
};

const revokedTokens = new Map<string, number>();

/**
 * Revoke a JWT token or JTI for ttlMs (default: 1 hour).
 * Optionally delegates to an external RevocationStore (e.g. redisStore).
 */
export function revokeToken(tokenOrJti: string, ttlMs?: number): void;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number, store: RevocationStore): Promise<void>;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number = 3600_000, store?: RevocationStore): void | Promise<void> {
  const twin = getEs256TwinToken(tokenOrJti);
  if (store) {
    if (twin) {
      return Promise.all([store.revoke(tokenOrJti, ttlMs), store.revoke(twin, ttlMs)]).then(() => {});
    }
    return store.revoke(tokenOrJti, ttlMs);
  }
  if (revokedTokens.size >= 10_000) {
    const now = Date.now();
    for (const [k, exp] of revokedTokens) {
      if (now >= exp) revokedTokens.delete(k);
    }
    if (revokedTokens.size >= 10_000) {
      const oldest = revokedTokens.keys().next().value;
      if (oldest !== undefined) revokedTokens.delete(oldest);
    }
  }
  const exp = Date.now() + ttlMs;
  revokedTokens.set(tokenOrJti, exp);
  if (twin) revokedTokens.set(twin, exp);
}

/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string): boolean;
/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string, store: RevocationStore): Promise<boolean>;
/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string, store?: RevocationStore): boolean | Promise<boolean> {
  if (store) {
    return store.isRevoked(tokenOrJti);
  }
  const exp = revokedTokens.get(tokenOrJti);
  if (exp === undefined) return false;
  if (Date.now() >= exp) {
    revokedTokens.delete(tokenOrJti);
    return false;
  }
  return true;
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

const importPublicKey = async (keyOrPem: string | CryptoKey | BareJwk, alg: AsymmetricJwtAlgorithm): Promise<CryptoKey> => {
  if (typeof keyOrPem !== 'string' && !isJsonWebKey(keyOrPem)) return keyOrPem;
  const cacheKey = typeof keyOrPem === 'string' ? `${alg}:${keyOrPem}` : `${alg}:jwk:${JSON.stringify(keyOrPem)}`;
  const cached = pemKeyCache.get(cacheKey);
  if (cached) return cached;
  const imported = typeof keyOrPem === 'string'
    ? await crypto.subtle.importKey('spki', pemToDer(keyOrPem), getAsymmetricAlgParams(alg) as any, false, ['verify'])
    : await crypto.subtle.importKey('jwk', keyOrPem as any, getAsymmetricAlgParams(alg) as any, false, ['verify']);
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
  const opts: BareAuthOptions = typeof secretOrOpts === 'string' ? { secret: secretOrOpts } : secretOrOpts;
  const secret = opts.secret ?? '';
  const customRevoked = opts.isRevoked;
  const revocationStore = opts.revocationStore;
  const publicKey = opts.publicKey;
  const jwksUri = opts.jwksUri;
  const jwksCacheTtlMs = opts.jwksCacheTtlMs ?? 300_000;
  const inferredAlgs = inferDefaultAlgsFromKey(publicKey);
  const defaultAlgs: JwtAlgorithm[] = inferredAlgs
    ?? (publicKey || jwksUri ? ['RS256', 'ES256'] : ['HS256']);
  const allowedAlgs: JwtAlgorithm[] = opts.algorithms ?? defaultAlgs;
  const expectedIss = opts.issuer === undefined ? null : (Array.isArray(opts.issuer) ? opts.issuer : [opts.issuer]);
  const expectedAud = opts.audience === undefined ? null : (Array.isArray(opts.audience) ? opts.audience : [opts.audience]);
  const cookieName = opts.cookieName;

  const extractToken = (ctx: any): string | null => {
    const authHeader = ctx.req.headers.get('Authorization');
    if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7);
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

  const checkClaimsAndRevocation = (ctx: any, decoded: any, token: string, next: any, isEs256: boolean = false) => {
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

    const twin = isEs256 ? getEs256TwinToken(token) : null;
    if (isTokenRevoked(token) || (twin && isTokenRevoked(twin)) || (decoded?.jti && isTokenRevoked(String(decoded.jti)))) {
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
          const rev = await customRevoked(decoded, token);
          if (rev) return ctx.status(401).send("Token revoked");
        }
        return finishAuth(ctx, decoded, next);
      };
      return checkStore();
    }

    if (customRevoked) {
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
      if (!secret) {
        return ctx.status(401).send("Unsupported token algorithm");
      }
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
  let jwksKeys: any[] = [];
  let inFlightJwks: Promise<any[]> | null = null;
  const jwkKeyCache = new Map<string, CryptoKey>();
  const JWKS_FORCE_COOLDOWN_MS = 15_000;

  const loadJwks = async (forceRefresh = false): Promise<any[]> => {
    const now = Date.now();
    if (!forceRefresh && jwksKeys.length > 0 && now - jwksFetchedAt < jwksCacheTtlMs) {
      return jwksKeys;
    }
    if (forceRefresh && now - lastForceRefreshAt < JWKS_FORCE_COOLDOWN_MS && jwksKeys.length > 0) {
      return jwksKeys;
    }
    if (inFlightJwks) return inFlightJwks;

    if (forceRefresh) lastForceRefreshAt = now;
    inFlightJwks = (async () => {
      const res = await fetch(jwksUri!, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
      const body = (await res.json()) as { keys?: any[] };
      jwksKeys = Array.isArray(body?.keys) ? body.keys : [];
      jwksFetchedAt = Date.now();
      jwkKeyCache.clear();
      return jwksKeys;
    })().finally(() => {
      inFlightJwks = null;
    });
    return inFlightJwks;
  };

  const matchJwk = (keys: any[], kid: string | undefined, alg: AsymmetricJwtAlgorithm) => {
    const expectedKty = getExpectedKty(alg);
    const isUsable = (k: any) =>
      k &&
      k.use !== 'enc' &&
      (!k.kty || k.kty === expectedKty) &&
      (!k.alg || k.alg === alg) &&
      (alg !== 'EdDSA' || !k.crv || k.crv === 'Ed25519');
    return kid
      ? keys.find((k) => k.kid === kid && isUsable(k))
      : keys.find((k) => isUsable(k));
  };

  const resolveJwksKey = async (kid: string | undefined, alg: AsymmetricJwtAlgorithm): Promise<CryptoKey | null> => {
    const cacheId = `${alg}:${kid ?? '__default__'}`;
    const cached = jwkKeyCache.get(cacheId);
    if (cached && Date.now() - jwksFetchedAt < jwksCacheTtlMs) return cached;

    let keys = await loadJwks(false);
    let match = matchJwk(keys, kid, alg);
    if (!match && kid) {
      keys = await loadJwks(true);
      match = matchJwk(keys, kid, alg);
    }
    if (!match) return null;

    const imported = await crypto.subtle.importKey(
      'jwk',
      match,
      getAsymmetricAlgParams(alg) as any,
      false,
      ['verify']
    );
    jwkKeyCache.set(cacheId, imported);
    return imported;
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
    let isEs256 = false;
    try {
      const headerObj = JSON.parse(fromBase64Url(headerB64));
      if (!headerObj || typeof headerObj !== 'object') {
        return ctx.status(401).send("Malformed JWT token");
      }
      // RFC 7515 §4.1.11: fail closed on critical header extensions
      if (headerObj.crit !== undefined) {
        return ctx.status(401).send("Unsupported critical header");
      }
      const alg = headerObj?.alg as JwtAlgorithm | undefined;
      if (!alg || !allowedAlgs.includes(alg)) {
        return ctx.status(401).send("Unsupported token algorithm");
      }
      isEs256 = alg === 'ES256';

      if (isHmacAlg(alg)) {
        if (!secret) return ctx.status(401).send("Unsupported token algorithm");
        const expectedSig = createHmac(getNodeHmacHash(alg), secret).update(data).digest();
        const actualSig = Buffer.from(sigB64, 'base64url');
        if (actualSig.length !== expectedSig.length || actualSig.toString('base64url') !== sigB64 || !timingSafeEqual(actualSig, expectedSig)) {
          return ctx.status(401).send("Invalid signature");
        }
      } else {
        let verifyKey: CryptoKey | null = null;
        if (jwksUri) {
          verifyKey = await resolveJwksKey(headerObj?.kid, alg);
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
    return checkClaimsAndRevocation(ctx, decoded, token, next, isEs256);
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
  const expectedUserHash = sha256(credentials.user);
  const expectedPassHash = sha256(credentials.pass);

  const mw = async (ctx: any, next: Next) => {
    const authHeader = ctx.req.headers.get('Authorization');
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
      ctx.set('user', { user });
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
  return async (ctx: any, next: Next) => {
    const user = ctx.get('user') ?? ctx.user;
    if (!user || user.role !== role) {
      return ctx.status(403).json({ status: 'error', message: `Required role: ${role}` });
    }
    return next?.();
  };
};