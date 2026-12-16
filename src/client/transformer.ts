/**
 * Zero-dependency rich type transformer for `bareTreaty` / `bareClient` & server responses.
 * Preserves `Date`, `Map`, `Set`, `BigInt`, `RegExp`, and `URL` across JSON/SSE boundaries.
 * Compatible with `superjson` (`{ serialize, deserialize }`) as well.
 */
export interface BareTransformer {
  serialize(value: any): any;
  deserialize(value: any): any;
}

const BARE_TAG = '$bare';
const MAX_TRANSFORM_DEPTH = 64;
const MAX_TRANSFORM_NODES = 10_000;
const MAX_BIGINT_DIGITS = 1000;
const MAX_REGEXP_LENGTH = 256;
const VALID_REGEXP_FLAGS_RE = /^[dgimsuvy]*$/;
const REDOS_NESTED_QUANT_RE = /([+*?]|\{\d+,\d*\})[^()]*\)\s*([+*?]|\{\d+,)/;
const BLOCKED_URL_PROTOCOLS = new Set(['javascript:', 'data:', 'vbscript:']);

function _serializeValue(
  val: any,
  depth: number,
  active: WeakSet<object>,
  budget: { count: number }
): any {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'bigint') {
    if (depth > MAX_TRANSFORM_DEPTH || ++budget.count > MAX_TRANSFORM_NODES) return undefined;
    return { [BARE_TAG]: 'bigint', v: val.toString() };
  }
  if (t !== 'object') return val;
  if (depth > MAX_TRANSFORM_DEPTH || ++budget.count > MAX_TRANSFORM_NODES) return undefined;
  if (active.has(val)) return undefined;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime())
      ? { [BARE_TAG]: 'date', v: 'Invalid Date' }
      : { [BARE_TAG]: 'date', v: val.toISOString() };
  }
  if (val instanceof RegExp) return { [BARE_TAG]: 'regexp', v: [val.source, val.flags] };
  if (val instanceof URL) return { [BARE_TAG]: 'url', v: val.href };

  active.add(val);
  try {
    if (val instanceof Map) {
      const entries: Array<[any, any]> = [];
      for (const [k, v] of val.entries()) {
        if (budget.count >= MAX_TRANSFORM_NODES) break;
        entries.push([
          _serializeValue(k, depth + 1, active, budget),
          _serializeValue(v, depth + 1, active, budget)
        ]);
      }
      return { [BARE_TAG]: 'map', v: entries };
    }
    if (val instanceof Set) {
      const items: any[] = [];
      for (const v of val.values()) {
        if (budget.count >= MAX_TRANSFORM_NODES) break;
        items.push(_serializeValue(v, depth + 1, active, budget));
      }
      return { [BARE_TAG]: 'set', v: items };
    }
    if (Array.isArray(val)) {
      const arr: any[] = [];
      for (let i = 0; i < val.length; i++) {
        if (budget.count >= MAX_TRANSFORM_NODES) break;
        arr.push(_serializeValue(val[i], depth + 1, active, budget));
      }
      return arr;
    }
    const out: Record<string, any> = {};
    for (const k of Object.keys(val)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (budget.count >= MAX_TRANSFORM_NODES) break;
      out[k] = _serializeValue(val[k], depth + 1, active, budget);
    }
    if (Object.hasOwn(out, BARE_TAG)) {
      return { [BARE_TAG]: 'escaped', v: out };
    }
    return out;
  } finally {
    active.delete(val);
  }
}

function _deserializeValue(val: any, depth: number, budget: { count: number }): any {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (depth > MAX_TRANSFORM_DEPTH || ++budget.count > MAX_TRANSFORM_NODES) return undefined;
  if (Array.isArray(val)) {
    const arr: any[] = [];
    for (let i = 0; i < val.length; i++) {
      if (budget.count >= MAX_TRANSFORM_NODES) break;
      arr.push(_deserializeValue(val[i], depth + 1, budget));
    }
    return arr;
  }
  if (
    Object.hasOwn(val, BARE_TAG) &&
    Object.hasOwn(val, 'v') &&
    typeof val[BARE_TAG] === 'string' &&
    Object.keys(val).length === 2
  ) {
    try {
      switch (val[BARE_TAG]) {
        case 'escaped': {
          if (val.v !== null && typeof val.v === 'object' && !Array.isArray(val.v)) {
            const out: Record<string, any> = {};
            for (const k of Object.keys(val.v)) {
              if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
              if (budget.count >= MAX_TRANSFORM_NODES) break;
              out[k] = _deserializeValue(val.v[k], depth + 1, budget);
            }
            return out;
          }
          break;
        }
        case 'date': {
          if (typeof val.v === 'string' || typeof val.v === 'number') {
            const d = new Date(val.v);
            if (!Number.isNaN(d.getTime())) return d;
          }
          break;
        }
        case 'bigint':
          if (
            typeof val.v === 'string' &&
            val.v.length <= MAX_BIGINT_DIGITS + 1 &&
            /^-?\d{1,1000}$/.test(val.v)
          ) {
            return BigInt(val.v);
          }
          break;
        case 'map':
          if (Array.isArray(val.v) && val.v.every((e: any) => Array.isArray(e) && e.length === 2)) {
            const entries: Array<[any, any]> = [];
            for (let i = 0; i < val.v.length; i++) {
              if (budget.count >= MAX_TRANSFORM_NODES) break;
              const pair = val.v[i] as [any, any];
              entries.push([
                _deserializeValue(pair[0], depth + 1, budget),
                _deserializeValue(pair[1], depth + 1, budget)
              ]);
            }
            return new Map(entries);
          }
          break;
        case 'set':
          if (Array.isArray(val.v)) {
            const s = new Set<any>();
            for (let i = 0; i < val.v.length; i++) {
              if (budget.count >= MAX_TRANSFORM_NODES) break;
              s.add(_deserializeValue(val.v[i], depth + 1, budget));
            }
            return s;
          }
          break;
        case 'regexp':
          if (
            Array.isArray(val.v) &&
            val.v.length === 2 &&
            typeof val.v[0] === 'string' &&
            typeof val.v[1] === 'string' &&
            val.v[0].length <= MAX_REGEXP_LENGTH &&
            val.v[1].length <= 8 &&
            VALID_REGEXP_FLAGS_RE.test(val.v[1]) &&
            !REDOS_NESTED_QUANT_RE.test(val.v[0])
          ) {
            return new RegExp(val.v[0], val.v[1]);
          }
          break;
        case 'url':
          if (typeof val.v === 'string' && val.v.length <= 8192) {
            const u = new URL(val.v);
            if (!BLOCKED_URL_PROTOCOLS.has(u.protocol.toLowerCase())) {
              return u;
            }
          }
          break;
      }
    } catch {
      // Malformed $bare tag falls through as sanitized plain object
    }
  }
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (budget.count >= MAX_TRANSFORM_NODES) break;
    out[k] = _deserializeValue(val[k], depth + 1, budget);
  }
  return out;
}

/** BareJS exported `bareTransformer`. */
export const bareTransformer: BareTransformer = {
  serialize: (v: any) => _serializeValue(v, 0, new WeakSet(), { count: 0 }),
  deserialize: (v: any) => _deserializeValue(v, 0, { count: 0 })
};
