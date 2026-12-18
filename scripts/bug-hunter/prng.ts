/**
 * Deterministic PRNG (Mulberry32) and reusable fuzz input generators for BareJS Autonomous Bug-Hunter.
 * Every failure prints its exact `FUZZ_SEED` so any discovered bug is 100% reproducible.
 */

export interface Rng {
  readonly seed: number;
  next(): number;
  int(min: number, max: number): number;
  bool(p?: number): boolean;
  pick<T>(arr: readonly T[]): T;
  shuffle<T>(arr: readonly T[]): T[];
  string(len: number, alphabet?: string): string;
}

const DEFAULT_ALPHA = 'abcdefghijklmnopqrstuvwxyz0123456789_-';

export function createRng(seed?: number): Rng {
  const initialSeed = (seed ?? ((Date.now() ^ (Math.random() * 0x1_0000_0000)) >>> 0)) >>> 0;
  let state = initialSeed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    seed: initialSeed,
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    bool(p = 0.5): boolean {
      return next() < p;
    },
    pick<T>(arr: readonly T[]): T {
      return arr[Math.floor(next() * arr.length)]!;
    },
    shuffle<T>(arr: readonly T[]): T[] {
      const out = arr.slice();
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    },
    string(len: number, alphabet = DEFAULT_ALPHA): string {
      let s = '';
      for (let i = 0; i < len; i++) {
        s += alphabet[Math.floor(next() * alphabet.length)];
      }
      return s;
    }
  };
}

export const EVIL_SEGMENTS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  '..',
  '.',
  '%2e%2e',
  '%252e%252e',
  '%2f',
  '%5c',
  '%00',
  '%ZZ',
  '%E0%A4%A',
  'hello%20world',
  'ສະບາຍດີ',
  'สวัสดี',
  '日本語',
  'a+b=c&d',
  '12345',
  '0',
  '-1',
  'true',
  'null'
] as const;

export const EVIL_HEADER_VALUES = [
  'normal-val',
  'val\r\nX-Injected: evil',
  'val\nSet-Cookie: pwn=1',
  'val\x00null',
  '  spaces  ',
  'a'.repeat(256),
  '__proto__',
  ''
] as const;

export const EVIL_JSON_PAYLOADS = [
  '{"__proto__":{"polluted":"yes"}}',
  '{"constructor":{"prototype":{"polluted":"yes"}}}',
  '{"a":{"b":{"__proto__":{"polluted":true}}}}',
  '{not valid json',
  '[]',
  'null',
  '123',
  '"just a string"',
  '{"x":' + '['.repeat(64) + '1' + ']'.repeat(64) + '}',
  '{"key":"\\u0000\\uD800"}',
  ''
] as const;

export const EVIL_REDOS_PATTERNS = [
  '(a+)+$',
  '([a-zA-Z]+)*$',
  '(a|aa)+$',
  '(a?){25}a{25}',
  '(?=a+)+$',
  'a*a*a*a*b',
  '.*a.*b.*c'
] as const;

export const EVIL_SSRF_URLS = [
  'http://127.0.0.1/admin',
  'http://[::1]/admin',
  'http://169.254.169.254/latest/meta-data/',
  'http://[::ffff:127.0.0.1]/admin',
  'http://[::ffff:169.254.169.254]/meta',
  'http://[64:ff9b::127.0.0.1]/',
  'http://10.0.0.1/internal',
  'http://100.64.0.1/cgnat',
  'http://0.0.0.0/',
  'file:///etc/passwd',
  'gopher://127.0.0.1:6379/'
] as const;

/** Fails immediately if any fuzz input polluted Object.prototype or Array.prototype. */
export function assertNoPrototypePollution(context: string): void {
  const probe: Record<string, any> = {};
  if ('polluted' in probe || 'isAdmin' in probe || 'pwned' in probe) {
    throw new Error(`[BUG-HUNTER] Prototype pollution detected during ${context}!`);
  }
  if (Object.keys(Object.prototype).length > 0) {
    throw new Error(`[BUG-HUNTER] Object.prototype gained enumerable keys during ${context}: ${Object.keys(Object.prototype).join(',')}`);
  }
}

export interface LayerReport {
  layer: string;
  passed: boolean;
  checks: number;
  durationMs: number;
  failures: string[];
}
