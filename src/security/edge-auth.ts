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
  getHmacHash,
  getVerifyParams,
  inferAlgFromCryptoKey,
  inferDefaultAlgsFromKey,
  inferJwkAlg,
  isHmacAlg,
  isJsonWebKey,
  isMlDsaAlg,
  parseDurationSeconds,
  pemToDerWeb,
  stripProtoKeys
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
  if (typeof secretOrKey !== 'string' && !options?.algorithm) {
    alg = inferAlgFromCryptoKey(secretOrKey) ?? 'HS256';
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

const revokedTokens = new Map<string, number>();

/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs?: number): void;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number, store: RevocationStore): Promise<void>;
/** BareJS `revokeToken` helper function. */
export function revokeToken(tokenOrJti: string, ttlMs: number = 3600_000, store?: RevocationStore): void | Promise<void> {
  if (store) return store.revoke(tokenOrJti, ttlMs);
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
  revokedTokens.set(tokenOrJti, Date.now() + ttlMs);
}

/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string): boolean;
/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string, store: RevocationStore): Promise<boolean>;
/** BareJS `isTokenRevoked` helper function. */
export function isTokenRevoked(tokenOrJti: string, store?: RevocationStore): boolean | Promise<boolean> {
  if (store) return store.isRevoked(tokenOrJti);
  const exp = revokedTokens.get(tokenOrJti);
  if (exp === undefined) return false;
  if (Date.now() >= exp) {
    revokedTokens.delete(tokenOrJti);
    return false;
  }
  return true;
}

const pemKeyCache = new Map<string, CryptoKey>();

const importPublicKey = async (keyOrPem: string | CryptoKey | BareJwk, alg: AsymmetricJwtAlgorithm): Promise<CryptoKey> => {
  if (typeof keyOrPem !== 'string' && !isJsonWebKey(keyOrPem)) return keyOrPem;
  const cacheKey = typeof keyOrPem === 'string' ? `${alg}:${keyOrPem}` : `${alg}:jwk:${JSON.stringify(keyOrPem)}`;
  const cached = pemKeyCache.get(cacheKey);
  if (cached) return cached;
  const imported = typeof keyOrPem === 'string'
    ? await crypto.subtle.importKey('spki', pemToDerWeb(keyOrPem), getAsymmetricAlgParams(alg) as any, false, ['verify'])
    : await crypto.subtle.importKey('jwk', keyOrPem as any, getAsymmetricAlgParams(alg) as any, false, ['verify']);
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

  let jwksCache: { expiresAt: number; keys: Map<string, CryptoKey> } | null = null;
  let lastForceRefreshAt = 0;
  let inFlightJwks: Promise<Map<string, CryptoKey> | null> | null = null;
  const JWKS_FORCE_COOLDOWN_MS = 15_000;

  const loadJwks = async (forceRefresh = false): Promise<Map<string, CryptoKey> | null> => {
    const now = Date.now();
    if (!forceRefresh && jwksCache && now < jwksCache.expiresAt) return jwksCache.keys;
    if (forceRefresh && now - lastForceRefreshAt < JWKS_FORCE_COOLDOWN_MS && jwksCache) {
      return jwksCache.keys;
    }
    if (inFlightJwks) return inFlightJwks;
    if (forceRefresh) lastForceRefreshAt = now;
    inFlightJwks = (async () => {
      const fetchInit: RequestInit = typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function'
        ? { signal: (AbortSignal as any).timeout(5000) }
        : {};
      const res = await fetch(jwksUri!, fetchInit);
      if (!res.ok) return null;
      const body = (await res.json()) as { keys?: any[] };
      const map = new Map<string, CryptoKey>();
      for (const jwk of body.keys ?? []) {
        if (!jwk || jwk.use === 'enc') continue;
        const kAlg = inferJwkAlg(jwk);
        try {
          const imported = await crypto.subtle.importKey('jwk', jwk, getAsymmetricAlgParams(kAlg) as any, false, ['verify']);
          map.set(`${kAlg}:${jwk.kid ?? ''}`, imported);
        } catch {}
      }
      jwksCache = { expiresAt: Date.now() + jwksCacheTtlMs, keys: map };
      return map;
    })().finally(() => {
      inFlightJwks = null;
    });
    return inFlightJwks;
  };

  const resolveJwksKey = async (kid: string | undefined, alg: AsymmetricJwtAlgorithm): Promise<CryptoKey | null> => {
    if (!jwksUri) return null;
    let keys = await loadJwks(false);
    let match = keys ? (keys.get(`${alg}:${kid ?? ''}`) ?? (kid ? undefined : keys.get(`${alg}:`))) : undefined;
    if (!match && kid) {
      keys = await loadJwks(true);
      match = keys?.get(`${alg}:${kid}`);
    }
    return match ?? null;
  };

  return async (ctx: any, next?: any) => {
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
        const key = publicKey
          ? await importPublicKey(publicKey, alg)
          : await resolveJwksKey(typeof hdr.kid === 'string' ? hdr.kid : undefined, alg);
        if (key) {
          const sigBytes = base64UrlDecode(sigPart);
          verified = await crypto.subtle.verify(getVerifyParams(alg) as any, key, sigBytes as any, _enc.encode(signingInput));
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

    if (isTokenRevoked(token) || (decoded.jti && isTokenRevoked(String(decoded.jti)))) {
      return ctx.status(401).json({ status: 'error', message: 'Token revoked' });
    }
    if (revocationStore) {
      if (await revocationStore.isRevoked(token)) return ctx.status(401).json({ status: 'error', message: 'Token revoked' });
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
  return async (ctx: any, next?: any) => {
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
    const userObj = { username: u };
    ctx.set('user', userObj);
    ctx.user = userObj;
    return typeof next === 'function' ? next() : undefined;
  };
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
