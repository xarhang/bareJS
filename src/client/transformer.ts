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

function _serializeValue(val: any, depth = 0): any {
  if (depth > MAX_TRANSFORM_DEPTH || val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'bigint') return { [BARE_TAG]: 'bigint', v: val.toString() };
  if (t !== 'object') return val;
  if (val instanceof Date) return { [BARE_TAG]: 'date', v: val.toISOString() };
  if (val instanceof Map) {
    const entries: Array<[any, any]> = [];
    for (const [k, v] of val.entries()) entries.push([_serializeValue(k, depth + 1), _serializeValue(v, depth + 1)]);
    return { [BARE_TAG]: 'map', v: entries };
  }
  if (val instanceof Set) {
    const items: any[] = [];
    for (const v of val.values()) items.push(_serializeValue(v, depth + 1));
    return { [BARE_TAG]: 'set', v: items };
  }
  if (val instanceof RegExp) return { [BARE_TAG]: 'regexp', v: [val.source, val.flags] };
  if (val instanceof URL) return { [BARE_TAG]: 'url', v: val.href };
  if (Array.isArray(val)) return val.map((item) => _serializeValue(item, depth + 1));
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = _serializeValue(val[k], depth + 1);
  }
  return out;
}

function _deserializeValue(val: any, depth = 0): any {
  if (depth > MAX_TRANSFORM_DEPTH || val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => _deserializeValue(item, depth + 1));
  if (
    Object.hasOwn(val, BARE_TAG) &&
    Object.hasOwn(val, 'v') &&
    typeof val[BARE_TAG] === 'string' &&
    Object.keys(val).length === 2
  ) {
    try {
      switch (val[BARE_TAG]) {
        case 'date': {
          if (typeof val.v === 'string' || typeof val.v === 'number') {
            const d = new Date(val.v);
            if (!Number.isNaN(d.getTime())) return d;
          }
          break;
        }
        case 'bigint':
          if (typeof val.v === 'string' && /^-?\d+$/.test(val.v)) return BigInt(val.v);
          break;
        case 'map':
          if (Array.isArray(val.v) && val.v.every((e: any) => Array.isArray(e) && e.length === 2)) {
            return new Map(
              (val.v as Array<[any, any]>).map(([k, v]) => [_deserializeValue(k, depth + 1), _deserializeValue(v, depth + 1)])
            );
          }
          break;
        case 'set':
          if (Array.isArray(val.v)) return new Set((val.v as any[]).map((x) => _deserializeValue(x, depth + 1)));
          break;
        case 'regexp':
          if (Array.isArray(val.v) && typeof val.v[0] === 'string' && typeof val.v[1] === 'string') {
            return new RegExp(val.v[0], val.v[1]);
          }
          break;
        case 'url':
          if (typeof val.v === 'string') return new URL(val.v);
          break;
      }
    } catch {
      // Malformed $bare tag falls through as sanitized plain object
    }
  }
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = _deserializeValue(val[k], depth + 1);
  }
  return out;
}

/** BareJS exported `bareTransformer`. */
export const bareTransformer: BareTransformer = {
  serialize: (v: any) => _serializeValue(v, 0),
  deserialize: (v: any) => _deserializeValue(v, 0)
};
