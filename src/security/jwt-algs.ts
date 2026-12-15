/**
 * Shared Pure Web Crypto JWT Algorithm & Key Helpers
 * Used by both `src/security/auth.ts` (Node/Bun/Deno) and `src/security/edge-auth.ts` (Edge Workers).
 * Zero `node:*` imports — 100% Web Standard.
 */
import type { RevocationStore } from './store';

/** Type definition for `HmacJwtAlgorithm`. */
export type HmacJwtAlgorithm = 'HS256' | 'HS384' | 'HS512';
/** Type definition for `JwtAlgorithm`. */
export type JwtAlgorithm =
  | HmacJwtAlgorithm
  | 'RS256' | 'RS384' | 'RS512'
  | 'PS256' | 'PS384' | 'PS512'
  | 'ES256' | 'ES384' | 'ES512'
  | 'EdDSA'
  | 'ML-DSA-44' | 'ML-DSA-65' | 'ML-DSA-87';
/** Type definition for `AsymmetricJwtAlgorithm`. */
export type AsymmetricJwtAlgorithm = Exclude<JwtAlgorithm, HmacJwtAlgorithm>;

/** Type definition for `BareJwk`. */
export type BareJwk = { kty: string; alg?: string; kid?: string; use?: string; crv?: string; [key: string]: any };

/** Configuration and type contract for `CreateTokenOptions`. */
export interface CreateTokenOptions {
  /** Expiration duration in seconds (number) or shorthand string like `'30s'`, `'15m'`, `'2h'`, `'7d'`. Sets `exp` claim if not already present. */
  expiresIn?: number | string;
  /** JWT signing algorithm (defaults to `'HS256'` for string secrets, or inferred from `CryptoKey.algorithm`). Supports `HS256/384/512`, `RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA` (Ed25519), and Post-Quantum `ML-DSA-44/65/87` (NIST FIPS 204 via Web Crypto on Bun >= 1.4 / Node >= 24.7). */
  algorithm?: JwtAlgorithm;
  /** Optional JWT header `kid` (Key ID). */
  kid?: string;
}

/** Configuration and type contract for `BareAuthOptions`. */
export interface BareAuthOptions {
  secret?: string;
  algorithms?: JwtAlgorithm[];
  publicKey?: string | CryptoKey | BareJwk;
  jwksUri?: string;
  jwksCacheTtlMs?: number;
  issuer?: string | string[];
  audience?: string | string[];
  /** Optional cookie name to read JWT from when `Authorization: Bearer` header is absent. */
  cookieName?: string;
  revocationStore?: RevocationStore;
  isRevoked?: (payload: any, token: string) => boolean | Promise<boolean>;
}

/** BareJS exported `isHmacAlg`. */
export const isHmacAlg = (alg: string): alg is HmacJwtAlgorithm =>
  alg === 'HS256' || alg === 'HS384' || alg === 'HS512';

/** BareJS exported `isMlDsaAlg`. */
export const isMlDsaAlg = (alg: string): alg is 'ML-DSA-44' | 'ML-DSA-65' | 'ML-DSA-87' =>
  alg === 'ML-DSA-44' || alg === 'ML-DSA-65' || alg === 'ML-DSA-87';

/** BareJS exported `isSupportedAsymmetricAlg`. */
export const isSupportedAsymmetricAlg = (alg: unknown): alg is AsymmetricJwtAlgorithm =>
  typeof alg === 'string' && (
    alg === 'RS256' || alg === 'RS384' || alg === 'RS512' ||
    alg === 'PS256' || alg === 'PS384' || alg === 'PS512' ||
    alg === 'ES256' || alg === 'ES384' || alg === 'ES512' ||
    alg === 'EdDSA' || isMlDsaAlg(alg)
  );

/** BareJS exported `getHmacHash`. */
export const getHmacHash = (alg: HmacJwtAlgorithm): 'SHA-256' | 'SHA-384' | 'SHA-512' =>
  alg === 'HS384' ? 'SHA-384' : alg === 'HS512' ? 'SHA-512' : 'SHA-256';

/** BareJS exported `getNodeHmacHash`. */
export const getNodeHmacHash = (alg: HmacJwtAlgorithm): 'sha256' | 'sha384' | 'sha512' =>
  alg === 'HS384' ? 'sha384' : alg === 'HS512' ? 'sha512' : 'sha256';

/** BareJS exported `getAsymmetricAlgParams`. */
export const getAsymmetricAlgParams = (alg: AsymmetricJwtAlgorithm) => {
  switch (alg) {
    case 'RS256': return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
    case 'RS384': return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' } as const;
    case 'RS512': return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' } as const;
    case 'PS256': return { name: 'RSA-PSS', hash: 'SHA-256' } as const;
    case 'PS384': return { name: 'RSA-PSS', hash: 'SHA-384' } as const;
    case 'PS512': return { name: 'RSA-PSS', hash: 'SHA-512' } as const;
    case 'ES256': return { name: 'ECDSA', namedCurve: 'P-256' } as const;
    case 'ES384': return { name: 'ECDSA', namedCurve: 'P-384' } as const;
    case 'ES512': return { name: 'ECDSA', namedCurve: 'P-521' } as const;
    case 'EdDSA': return { name: 'Ed25519' } as const;
    default: return { name: alg } as const;
  }
};

/** BareJS exported `getVerifyParams`. */
export const getVerifyParams = (alg: AsymmetricJwtAlgorithm) => {
  switch (alg) {
    case 'RS256':
    case 'RS384':
    case 'RS512': return { name: 'RSASSA-PKCS1-v1_5' } as const;
    case 'PS256': return { name: 'RSA-PSS', saltLength: 32 } as const;
    case 'PS384': return { name: 'RSA-PSS', saltLength: 48 } as const;
    case 'PS512': return { name: 'RSA-PSS', saltLength: 64 } as const;
    case 'ES256': return { name: 'ECDSA', hash: 'SHA-256' } as const;
    case 'ES384': return { name: 'ECDSA', hash: 'SHA-384' } as const;
    case 'ES512': return { name: 'ECDSA', hash: 'SHA-512' } as const;
    case 'EdDSA': return { name: 'Ed25519' } as const;
    default: return { name: alg } as const;
  }
};

/** BareJS exported `getExpectedKty`. */
export const getExpectedKty = (alg: AsymmetricJwtAlgorithm): string => {
  if (alg.startsWith('RS') || alg.startsWith('PS')) return 'RSA';
  if (alg.startsWith('ES')) return 'EC';
  if (alg === 'EdDSA') return 'OKP';
  return 'AKP';
};

/** BareJS exported `isJsonWebKey`. */
export const isJsonWebKey = (val: unknown): val is BareJwk =>
  Boolean(val && typeof val === 'object' && 'kty' in val && typeof (val as any).kty === 'string');

/** BareJS exported `inferAlgFromCryptoKey`. */
export const inferAlgFromCryptoKey = (key: CryptoKey): JwtAlgorithm | undefined => {
  const a = key?.algorithm as any;
  const name = a?.name;
  if (!name) return undefined;
  if (isMlDsaAlg(name)) return name;
  if (name === 'Ed25519') return 'EdDSA';
  if (name === 'ECDSA') {
    return a.namedCurve === 'P-384' ? 'ES384' : a.namedCurve === 'P-521' ? 'ES512' : 'ES256';
  }
  const hashName = typeof a.hash === 'string' ? a.hash : a.hash?.name;
  if (name === 'RSA-PSS') {
    return hashName === 'SHA-384' ? 'PS384' : hashName === 'SHA-512' ? 'PS512' : 'PS256';
  }
  if (name === 'RSASSA-PKCS1-v1_5') {
    return hashName === 'SHA-384' ? 'RS384' : hashName === 'SHA-512' ? 'RS512' : 'RS256';
  }
  if (name === 'HMAC') {
    return hashName === 'SHA-384' ? 'HS384' : hashName === 'SHA-512' ? 'HS512' : 'HS256';
  }
  return undefined;
};

/** BareJS exported `inferDefaultAlgsFromKey`. */
export const inferDefaultAlgsFromKey = (key: string | CryptoKey | BareJwk | undefined): JwtAlgorithm[] | null => {
  if (!key || typeof key === 'string') return null;
  if (isJsonWebKey(key)) {
    if (isSupportedAsymmetricAlg(key.alg)) return [key.alg];
    if (key.kty === 'OKP' && (!key.crv || key.crv === 'Ed25519')) return ['EdDSA'];
    if (key.kty === 'EC') {
      return key.crv === 'P-384' ? ['ES384'] : key.crv === 'P-521' ? ['ES512'] : ['ES256'];
    }
    return null;
  }
  const inferred = inferAlgFromCryptoKey(key);
  return inferred ? [inferred] : null;
};

/** BareJS exported `inferJwkAlg`. */
export const inferJwkAlg = (jwk: any): AsymmetricJwtAlgorithm => {
  if (isSupportedAsymmetricAlg(jwk?.alg)) return jwk.alg;
  if (jwk?.kty === 'OKP') return 'EdDSA';
  if (jwk?.kty === 'EC') {
    return jwk.crv === 'P-384' ? 'ES384' : jwk.crv === 'P-521' ? 'ES512' : 'ES256';
  }
  return 'RS256';
};

/** BareJS exported `parseDurationSeconds`. */
export const parseDurationSeconds = (val: number | string): number => {
  if (typeof val === 'number') return val;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/i.exec(val.trim());
  if (!m) throw new Error(`[BareJS Auth] Invalid expiresIn duration: "${val}"`);
  const num = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  if (unit === 'm') return Math.floor(num * 60);
  if (unit === 'h') return Math.floor(num * 3600);
  if (unit === 'd') return Math.floor(num * 86400);
  return Math.floor(num);
};

/** BareJS exported `stripProtoKeys`. */
export const stripProtoKeys = (root: unknown): void => {
  if (!root || typeof root !== 'object') return;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) {
        if (cur[i] && typeof cur[i] === 'object') stack.push(cur[i]);
      }
    } else {
      const obj = cur as Record<string, any>;
      if (Object.hasOwn(obj, '__proto__')) delete obj['__proto__'];
      if (Object.hasOwn(obj, 'constructor')) delete obj['constructor'];
      if (Object.hasOwn(obj, 'prototype')) delete obj['prototype'];
      const vals = Object.values(obj);
      for (let i = 0; i < vals.length; i++) {
        if (vals[i] && typeof vals[i] === 'object') stack.push(vals[i]);
      }
    }
  }
};

/** BareJS exported `pemToDerWeb`. */
export const pemToDerWeb = (pem: string): ArrayBuffer => {
  const b64 = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};
