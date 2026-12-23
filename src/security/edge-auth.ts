/**
 * Pure Web Crypto JWT / Basic Auth / RBAC / Revocation for `barejs/edge` — zero `node:*` imports.
 */
import type { RevocationStore } from './store';
import {
  base64UrlDecode,
  base64UrlDecodeText,
  base64UrlEncode,
  hmacSha256Base64Url,
  hmacSha256VerifyBase64Url,
  timingSafeEqualStr
} from '../core/web-crypto';
import {
  type AsymmetricJwtAlgorithm,
  type BareAuthOptions,
  type BareJwk,
  type CreateTokenOptions,
  type HmacJwtAlgorithm,
  type JwtAlgorithm,
  getAsymmetricAlgParams,
  getEcdsaTwinToken,
  getExpectedEcCurve,
  getExpectedKty,
  getHmacHash,
  getVerifyParams,
  inferAlgFromCryptoKey,
  inferDefaultAlgsFromKey,
  isHmacAlg,
  isJsonWebKey,
  isMlDsaAlg,
  parseDurationSeconds,
  pemToDerWeb,
  stripProtoKeys,
  validateCryptoKeyForAlg
} from './jwt-algs';

export type { BareAuthOptions, BareJwk, CreateTokenOptions, HmacJwtAlgorithm, JwtAlgorithm };

const _enc = new TextEncoder();

const hmacSignEdge = async (secret: string, alg: HmacJwtAlgorithm, data: string): Promise<string> => {
  if (alg === 'HS256') return hmacSha256Base64Url(secret, data);
  const key = await crypto.subtle.importKey('raw', _enc.encode(secret), { name: 'HMAC', hash: getHmacHash(alg) }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, _enc.encode(data));
  return base64UrlEncode(new Uint8Array(sig));
};

const hmacVerifyEdge = async (secret: string, alg: HmacJwtAlgorithm, data: string, sigPart: string): Promise<boolean> => {
  if (alg === 'HS256') return hmacSha256VerifyBase64Url(secret, data, sigPart);
  const expected = await hmacSignEdge(secret, alg, data);
  return timingSafeEqualStr(expected, sigPart);
};

/** BareJS exported `createToken`. */
export const createToken = async (
  payload: object,
  secretOrKey: string | CryptoKey,
  options?: CreateTokenOptions
): Promise<string> => {
  let alg: JwtAlgorithm = options?.algorithm ?? 'HS256';
  if (typeof secretOrKey !== 'string') {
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
  const hdrObj: Record<string, any> = { alg, typ: 'JWT' };
  if (options?.kid) hdrObj.kid = options.kid;
  const finalPayload: Record<string, any> =
    options?.expiresIn !== undefined && (payload as any).exp === undefined
      ? { ...payload, exp: Math.floor(Date.now() / 1000) + parseDurationSeconds(options.expiresIn) }
      : (payload as Record<string, any>);
  const data = `${base64UrlEncode(JSON.stringify(hdrObj))}.${base64UrlEncode(JSON.stringify(finalPayload))}`;
  let sig: string;
  if (typeof secretOrKey === 'string') {
    if (!isHmacAlg(alg)) {
      throw new Error(`[BareJS Auth] Algorithm "${alg}" requires a CryptoKey private key, not a string secret`);
    }
    sig = await hmacSignEdge(secretOrKey, alg, data);
  } else {
    const signParams = isHmacAlg(alg) ? 'HMAC' : getVerifyParams(alg);
    try {
      const rawSig = await crypto.subtle.sign(signParams as any, secretOrKey, _enc.encode(data));
      sig = base64UrlEncode(new Uint8Array(rawSig));
    } catch (err: any) {
      if (isMlDsaAlg(alg)) {
        throw new Error(`[BareJS Auth] ${alg} requires Bun >= 1.4 or Node.js >= 24.7 (Web Crypto FIPS 204): ${err?.message || err}`);
      }
      throw err;
    }
  }
  return `${data}.${sig}`;
};

const MAX_REVOKED_TOKENS = 10_000;
const REVOKED_SWEEP_INTERVAL_MS = 10_000;
let lastRevokedSweepAt = 0;
const revokedTokens = new Map<string, number>();

const setRevokedEntry = (key: string, exp: number, now: number): void => {
  if (revokedTokens.has(key)) {
    revokedTokens.delete(key);
  } else if (revokedTokens.size >= MAX_REVOKED_TOKENS) {
    if (now - lastRevokedSweepAt >= REVOKED_SWEEP_INTERVAL_MS) {
      lastRevokedSweepAt = now;
      for (const [k, e] of revokedTokens) {
        if (now >= e) revokedTokens.delete(k);
      }
    }
    while (revokedTokens.size >= MAX_REVOKED_TOKENS) {
      const oldest = revokedTokens.keys().next().value;
      if (oldest === undefined) break;
      revokedTokens.delete(oldest);
    }
  }
  revokedTokens.set(key, exp);
};

const isMemRevoked = (key: string): boolean => {
  const exp = revokedTokens.get(key);
  if (exp === undefined) return false;
  if (Date.now() >= exp) {
    revokedTokens.delete(key);
    return false;
  }
  return true;
};

/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs?: number): void;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number, store: RevocationStore): Promise<void>;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number = 3600_000, store?: RevocationStore): void | Promise<void> {
  const twin = getEcdsaTwinToken(tokenOrJti);
  if (store) {
    if (twin) {
      return Promise.all([store.revoke(tokenOrJti, ttlMs), store.revoke(twin, ttlMs)]).then(() => {});
    }
    return store.revoke(tokenOrJti, ttlMs);
  }
  const now = Date.now();
  const exp = now + ttlMs;
  setRevokedEntry(tokenOrJti, exp, now);
  if (twin) setRevokedEntry(twin, exp, now);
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
    ? await crypto.subtle.importKey('spki', pemToDerWeb(keyOrPem), getAsymmetricAlgParams(alg) as any, false, ['verify'])
    : await crypto.subtle.importKey('jwk', keyOrPem as any, getAsymmetricAlgParams(alg) as any, false, ['verify']);
  if (!validateCryptoKeyForAlg(imported, alg)) return null;
  if (pemKeyCache.size >= 500) {
    const oldest = pemKeyCache.keys().next().value;
    if (oldest !== undefined) pemKeyCache.delete(oldest);
  }
  pemKeyCache.set(cacheKey, imported);
  return imported;
};

/** BareJS exported `bareAuth`. */
export const bareAuth = (secretOrOpts: string | BareAuthOptions): ((ctx: any, next?: any) => Promise<any>) => {
  const opts: BareAuthOptions = typeof secretOrOpts === 'string' ? { secret: secretOrOpts } : secretOrOpts;
  const secret = opts.secret ?? '';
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
  const revocationStore = opts.revocationStore;
  const customRevoked = opts.isRevoked;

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
      const fetchInit: RequestInit = typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function'
        ? { signal: (AbortSignal as any).timeout(5000) }
        : {};
      const res = await fetch(jwksUri!, fetchInit);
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

  const matchJwk = (keys: any[], kid: string | undefined, alg: AsymmetricJwtAlgorithm): any => {
    const expectedKty = getExpectedKty(alg);
    const expectedCrv = getExpectedEcCurve(alg);
    const isUsable = (k: any) =>
      k &&
      k.use !== 'enc' &&
      (!k.kty || k.kty === expectedKty) &&
      (!k.alg || k.alg === alg) &&
      (!expectedCrv || k.crv === expectedCrv) &&
      (alg !== 'EdDSA' || !k.crv || k.crv === 'Ed25519');
    return kid
      ? keys.find((k) => k.kid === kid && isUsable(k))
      : keys.find((k) => isUsable(k));
  };

  const resolveJwksKey = async (kid: string | undefined, alg: AsymmetricJwtAlgorithm): Promise<CryptoKey | null> => {
    if (!jwksUri) return null;
    const cacheId = kid === undefined ? `${alg}\0__none__` : `${alg}\0kid:${kid}`;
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
    if (!validateCryptoKeyForAlg(imported, alg)) return null;
    jwkKeyCache.set(cacheId, imported);
    return imported;
  };

  const mw = async (ctx: any, next?: any) => {
    let token: string | null = null;
    const authHeader = ctx.req.headers.get('Authorization');
    if (authHeader?.startsWith('Bearer ')) token = authHeader.slice(7);
    else if (cookieName) {
      const c = ctx.cookies;
      if (c && Object.hasOwn(c, cookieName) && c[cookieName]) token = c[cookieName];
    }
    if (!token) return ctx.status(401).json({ status: 'error', message: 'Missing or invalid authorization token' });

    const d1 = token.indexOf('.');
    const d2 = d1 > 0 ? token.indexOf('.', d1 + 1) : -1;
    if (d1 <= 0 || d2 <= d1 + 1 || token.indexOf('.', d2 + 1) !== -1) {
      return ctx.status(401).json({ status: 'error', message: 'Malformed token' });
    }

    const signingInput = token.slice(0, d2);
    const sigPart = token.slice(d2 + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(sigPart)) {
      return ctx.status(401).json({ status: 'error', message: 'Invalid token signature' });
    }

    let hdr: any;
    let decoded: any;
    try {
      hdr = JSON.parse(base64UrlDecodeText(token.slice(0, d1)));
      decoded = JSON.parse(base64UrlDecodeText(token.slice(d1 + 1, d2)));
      stripProtoKeys(decoded);
    } catch {
      return ctx.status(401).json({ status: 'error', message: 'Invalid token encoding' });
    }

    // RFC 7515 §4.1.11: fail closed on critical header extensions
    if (hdr?.crit !== undefined) {
      return ctx.status(401).json({ status: 'error', message: 'Unsupported critical header' });
    }
    if (hdr?.kid !== undefined && typeof hdr.kid !== 'string') {
      return ctx.status(401).json({ status: 'error', message: 'Invalid token header' });
    }

    const alg = hdr?.alg as JwtAlgorithm;
    if (!alg || !allowedAlgs.includes(alg)) {
      return ctx.status(401).json({ status: 'error', message: 'Unsupported token algorithm' });
    }

    let verified = false;

    if (isHmacAlg(alg)) {
      if (!secret) return ctx.status(401).json({ status: 'error', message: 'Invalid token signature' });
      verified = await hmacVerifyEdge(secret, alg, signingInput, sigPart);
    } else {
      try {
        const key = jwksUri
          ? await resolveJwksKey(hdr.kid, alg)
          : (publicKey ? await importPublicKey(publicKey, alg) : null);
        if (key) {
          const sigBytes = base64UrlDecode(sigPart);
          if (base64UrlEncode(sigBytes) === sigPart) {
            verified = await crypto.subtle.verify(getVerifyParams(alg) as any, key, sigBytes as any, _enc.encode(signingInput));
          }
        }
      } catch {
        verified = false;
      }
    }

    if (!verified) return ctx.status(401).json({ status: 'error', message: 'Invalid token signature' });
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return ctx.status(401).json({ status: 'error', message: 'Invalid token payload' });
    }

    const nowSec = Date.now() * 0.001;
    if (decoded.exp !== undefined) {
      if (typeof decoded.exp !== 'number' || !Number.isFinite(decoded.exp)) {
        return ctx.status(401).json({ status: 'error', message: 'Invalid token payload' });
      }
      if (nowSec >= decoded.exp) {
        return ctx.status(401).json({ status: 'error', message: 'Token expired' });
      }
    }
    if (decoded.nbf !== undefined) {
      if (typeof decoded.nbf !== 'number' || !Number.isFinite(decoded.nbf)) {
        return ctx.status(401).json({ status: 'error', message: 'Invalid token payload' });
      }
      if (nowSec < decoded.nbf) {
        return ctx.status(401).json({ status: 'error', message: 'Token not active' });
      }
    }
    if (expectedIss && (typeof decoded.iss !== 'string' || !expectedIss.includes(decoded.iss))) {
      return ctx.status(401).json({ status: 'error', message: 'Invalid token issuer' });
    }
    if (expectedAud) {
      const auds = Array.isArray(decoded.aud) ? decoded.aud : (typeof decoded.aud === 'string' ? [decoded.aud] : []);
      if (!auds.some((a: any) => typeof a === 'string' && expectedAud.includes(a))) {
        return ctx.status(401).json({ status: 'error', message: 'Invalid token audience' });
      }
    }

    const isEcdsa = alg === 'ES256' || alg === 'ES384' || alg === 'ES512';
    const twin = isEcdsa ? getEcdsaTwinToken(token) : null;
    if (isMemRevoked(token) || (twin && isMemRevoked(twin)) || (decoded.jti && isMemRevoked(String(decoded.jti)))) {
      return ctx.status(401).json({ status: 'error', message: 'Token revoked' });
    }
    if (revocationStore) {
      if (await revocationStore.isRevoked(token)) return ctx.status(401).json({ status: 'error', message: 'Token revoked' });
      if (twin && await revocationStore.isRevoked(twin)) return ctx.status(401).json({ status: 'error', message: 'Token revoked' });
      if (decoded.jti && await revocationStore.isRevoked(String(decoded.jti))) {
        return ctx.status(401).json({ status: 'error', message: 'Token revoked' });
      }
    }
    if (customRevoked && await customRevoked(decoded, token)) {
      return ctx.status(401).json({ status: 'error', message: 'Token revoked' });
    }

    ctx.set('user', decoded);
    ctx.user = decoded;
    return typeof next === 'function' ? next() : undefined;
  };
  (mw as any).__isBareAuth = true;
  return mw;
};

const sha256Edge = async (val: string): Promise<Uint8Array> => {
  const buf = await crypto.subtle.digest('SHA-256', _enc.encode(val));
  return new Uint8Array(buf);
};

const timingSafeEqualBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
};

/** BareJS exported `basicAuth`. */
export const basicAuth = (credentials: { user: string; pass: string }): ((ctx: any, next?: any) => Promise<any>) => {
  const expectedUserHashP = sha256Edge(credentials.user);
  const expectedPassHashP = sha256Edge(credentials.pass);
  const utf8Decoder = new TextDecoder();
  const mw = async (ctx: any, next?: any) => {
    const authHeader = ctx.req.headers.get('Authorization');
    if (!authHeader || !/^basic\s+/i.test(authHeader)) {
      ctx.setHeader('WWW-Authenticate', 'Basic realm="BareJS"');
      return ctx.status(401).json({ status: 'error', message: 'Basic authentication required' });
    }
    let decoded = '';
    try {
      const b64 = authHeader.replace(/^basic\s+/i, '').trim();
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      decoded = utf8Decoder.decode(bytes);
    } catch {
      ctx.setHeader('WWW-Authenticate', 'Basic realm="BareJS"');
      return ctx.status(401).json({ status: 'error', message: 'Invalid credentials' });
    }
    const colon = decoded.indexOf(':');
    if (colon === -1) {
      ctx.setHeader('WWW-Authenticate', 'Basic realm="BareJS"');
      return ctx.status(401).json({ status: 'error', message: 'Invalid credentials' });
    }
    const u = decoded.slice(0, colon);
    const p = decoded.slice(colon + 1);
    const [expectedUserHash, expectedPassHash, uHash, pHash] = await Promise.all([
      expectedUserHashP,
      expectedPassHashP,
      sha256Edge(u),
      sha256Edge(p)
    ]);
    const uOk = timingSafeEqualBytes(uHash, expectedUserHash);
    const pOk = timingSafeEqualBytes(pHash, expectedPassHash);
    if (!uOk || !pOk) {
      ctx.setHeader('WWW-Authenticate', 'Basic realm="BareJS"');
      return ctx.status(401).json({ status: 'error', message: 'Invalid credentials' });
    }
    const userObj = { user: u, username: u };
    ctx.set('user', userObj);
    ctx.user = userObj;
    return typeof next === 'function' ? next() : undefined;
  };
  (mw as any).__isBasicAuth = true;
  return mw;
};

/** BareJS exported `hasRole`. */
export const hasRole = (role: string): ((ctx: any, next?: any) => any) => {
  return (ctx: any, next?: any) => {
    const user = ctx.user ?? ctx.get?.('user');
    if (!user || user.role !== role) {
      return ctx.status(403).json({ status: 'error', message: 'Forbidden: Insufficient permissions' });
    }
    return typeof next === 'function' ? next() : undefined;
  };
};
