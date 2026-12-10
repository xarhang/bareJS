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

function _serializeValue(val: any): any {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'bigint') return { [BARE_TAG]: 'bigint', v: val.toString() };
  if (t !== 'object') return val;
  if (val instanceof Date) return { [BARE_TAG]: 'date', v: val.toISOString() };
  if (val instanceof Map) {
    const entries: Array<[any, any]> = [];
    for (const [k, v] of val.entries()) entries.push([_serializeValue(k), _serializeValue(v)]);
    return { [BARE_TAG]: 'map', v: entries };
  }
  if (val instanceof Set) {
    const items: any[] = [];
    for (const v of val.values()) items.push(_serializeValue(v));
    return { [BARE_TAG]: 'set', v: items };
  }
  if (val instanceof RegExp) return { [BARE_TAG]: 'regexp', v: [val.source, val.flags] };
  if (val instanceof URL) return { [BARE_TAG]: 'url', v: val.href };
  if (Array.isArray(val)) return val.map(_serializeValue);
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = _serializeValue(val[k]);
  }
  return out;
}

function _deserializeValue(val: any): any {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(_deserializeValue);
  if (Object.hasOwn(val, BARE_TAG) && typeof val[BARE_TAG] === 'string' && Object.keys(val).length === 2) {
    switch (val[BARE_TAG]) {
      case 'date': return new Date(val.v);
      case 'bigint': return BigInt(val.v);
      case 'map': return new Map((val.v as Array<[any, any]>).map(([k, v]) => [_deserializeValue(k), _deserializeValue(v)]));
      case 'set': return new Set((val.v as any[]).map(_deserializeValue));
      case 'regexp': return new RegExp(val.v[0], val.v[1]);
      case 'url': return new URL(val.v);
    }
  }
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = _deserializeValue(val[k]);
  }
  return out;
}

/** BareJS exported `bareTransformer`. */
export const bareTransformer: BareTransformer = {
  serialize: _serializeValue,
  deserialize: _deserializeValue
};
