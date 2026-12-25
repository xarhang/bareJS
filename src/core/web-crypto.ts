/**
 * Pure Web Crypto & Base64URL utilities — zero `node:*` imports.
 * Works identically across Bun, Node.js >= 20, Deno, Cloudflare Workers, Vercel Edge, and browsers.
 */
import type { CryptoKey } from './crypto-key';

const _enc = new TextEncoder();
const _dec = new TextDecoder();

/** BareJS exported `base64UrlEncode`. */
export const base64UrlEncode = (input: Uint8Array | string): string => {
  const bytes = typeof input === 'string' ? _enc.encode(input) : input;
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** BareJS exported `base64UrlDecode`. */
export const base64UrlDecode = (b64url: string): Uint8Array => {
  if (typeof b64url !== 'string' || b64url.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(b64url)) {
    throw new Error('Invalid Base64URL string');
  }
  const pad = b64url.length % 4 === 0 ? '' : '='.repeat(4 - (b64url.length % 4));
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** BareJS exported `base64UrlDecodeText`. */
export const base64UrlDecodeText = (b64url: string): string => _dec.decode(base64UrlDecode(b64url));

/** BareJS exported `timingSafeEqualBytes`. */
export const timingSafeEqualBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
};

/** BareJS exported `timingSafeEqualStr`. */
export const timingSafeEqualStr = (a: string, b: string): boolean => {
  const ab = _enc.encode(a);
  const bb = _enc.encode(b);
  return timingSafeEqualBytes(ab, bb);
};

/** BareJS exported `sha256Hex`. */
export const sha256Hex = async (input: string | Uint8Array): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', (typeof input === 'string' ? _enc.encode(input) : input) as any));
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i]!.toString(16).padStart(2, '0');
  }
  return hex;
};

/**
 * Returns `secret` if it is a non-empty string and throws otherwise. `TextEncoder` turns everything else into text, so a
 * secret that was not awaited would become the key `"[object Promise]"`, which anyone can sign with.
 */
export const requireSecret = (secret: unknown, what: string, expected = 'a string'): string => {
  if (typeof secret !== 'string') {
    const got = secret === undefined ? 'undefined (is the environment variable set?)' : Object.prototype.toString.call(secret).slice(8, -1);
    throw new TypeError(`${what} secret must be ${expected}, got ${got}`);
  }
  if (secret === '') throw new Error(`${what} secret must not be empty`);
  return secret;
};

const _hmacKeyCache = new Map<string, CryptoKey>();

/** BareJS exported `importHmacKey`. */
export const importHmacKey = async (secret: string): Promise<CryptoKey> => {
  const cached = _hmacKeyCache.get(secret);
  if (cached) return cached;
  const key = await crypto.subtle.importKey(
    'raw',
    _enc.encode(requireSecret(secret, 'HMAC')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
  if (_hmacKeyCache.size >= 500) {
    const oldest = _hmacKeyCache.keys().next().value;
    if (oldest !== undefined) _hmacKeyCache.delete(oldest);
  }
  _hmacKeyCache.set(secret, key);
  return key;
};

/** BareJS exported `hmacSha256Base64Url`. */
export const hmacSha256Base64Url = async (secret: string, data: string): Promise<string> => {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, _enc.encode(data));
  return base64UrlEncode(new Uint8Array(sig));
};

/** BareJS exported `hmacSha256VerifyBase64Url`. */
export const hmacSha256VerifyBase64Url = async (
  secret: string,
  data: string,
  sigB64Url: string
): Promise<boolean> => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(sigB64Url)) return false;
  const expected = await hmacSha256Base64Url(secret, data);
  return timingSafeEqualStr(expected, sigB64Url);
};
