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
const MAX_BIGINT_DIGITS = 1000;
const MAX_REGEXP_LENGTH = 256;
const VALID_REGEXP_FLAGS_RE = /^[dgimsuvy]*$/;
const MAX_REGEXP_REPEATS = 6;
const MAX_REGEXP_UNBOUNDED = 2;
const MAX_REGEXP_REPEAT_BOUND = 100;
const MAX_REGEXP_BOUNDED_WAYS = 1000;
/** With two unbounded quantifiers, each of these ways costs as much as the cube of the text's length. */
const MAX_REGEXP_BOUNDED_WAYS_WITH_TWO = 20;

interface ParsedQuant {
  quant: boolean;
  repeat: boolean;
  variable: boolean;
  unbounded: boolean;
  invalid: boolean;
  /** Number of repeat counts to try for a bounded quantifier, e.g. 4 for `{0,3}`. */
  ways?: number;
  len: number;
}

function parseQuantifierAt(src: string, i: number): ParsedQuant {
  const c = src[i];
  if (c === '*' || c === '+') {
    const lazy = src[i + 1] === '?' ? 1 : 0;
    return { quant: true, repeat: true, variable: true, unbounded: true, invalid: false, len: 1 + lazy };
  }
  if (c === '?') {
    const lazy = src[i + 1] === '?' ? 1 : 0;
    return { quant: true, repeat: false, variable: true, unbounded: false, invalid: false, ways: 2, len: 1 + lazy };
  }
  if (c === '{') {
    const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(src.slice(i, i + 24));
    if (!m) return { quant: false, repeat: false, variable: false, unbounded: false, invalid: false, len: 0 };
    const lo = Number(m[1]);
    const hasComma = m[2] !== undefined;
    const unbounded = hasComma && m[3] === '';
    const hi = !hasComma ? lo : unbounded ? Infinity : Number(m[3]);
    if (lo > MAX_REGEXP_REPEAT_BOUND || (hi !== Infinity && hi > MAX_REGEXP_REPEAT_BOUND) || hi < lo) {
      return { quant: true, repeat: true, variable: true, unbounded, invalid: true, len: m[0].length };
    }
    const lazy = src[i + m[0].length] === '?' ? 1 : 0;
    return {
      quant: true,
      repeat: hi > 1,
      variable: hasComma && lo !== hi,
      unbounded,
      invalid: false,
      ways: unbounded ? 1 : hi - lo + 1,
      len: m[0].length + lazy
    };
  }
  return { quant: false, repeat: false, variable: false, unbounded: false, invalid: false, len: 0 };
}

/**
 * Conservative static ReDoS guard for untrusted RegExp sources.
 * Rejects backreferences, excessive repeat bounds, repeated groups containing any
 * quantifier/alternation/lookaround (e.g. `(a+)+`, `(a|aa)*`, `(a?){25}a{25}`, `(?=a+)+`),
 * adjacent repeating variable quantifiers (`a*a*`, `(?:a*)(?:a*)`), more than two
 * unbounded quantifiers (`a*a*a*a*b`, `.*a.*b.*c`), and bounded quantifiers that together
 * allow too many combinations (`a{0,99}ba{0,99}ba{0,99}`, and fewer next to two unbounded ones, as in `a{0,99}aa*ba*`).
 */
function isSafeRegexpSource(src: string): boolean {
  type Frame = {
    quant: boolean;
    alt: boolean;
    lookaround: boolean;
    prevWasRepeatVar: boolean;
    anyBranchEndsRepeatVar: boolean;
    hasAtom: boolean;
    startsWithRepeatVar: boolean;
  };
  const stack: Frame[] = [{
    quant: false,
    alt: false,
    lookaround: false,
    prevWasRepeatVar: false,
    anyBranchEndsRepeatVar: false,
    hasAtom: false,
    startsWithRepeatVar: false
  }];
  let repeatCount = 0;
  let unboundedCount = 0;
  let variableCount = 0;
  let boundedWays = 1;

  const applyQuant = (frame: Frame, q: ParsedQuant, childStartsRepeatVar = false, childEndsRepeatVar = false): boolean => {
    if (q.invalid) return false;
    const isRepeatVar = q.repeat && q.variable;
    if (frame.prevWasRepeatVar && (isRepeatVar || childStartsRepeatVar)) return false;
    if (q.quant) {
      frame.quant = true;
      if (q.repeat && ++repeatCount > MAX_REGEXP_REPEATS) return false;
      if (q.variable && ++variableCount > MAX_REGEXP_REPEATS) return false;
      if (q.unbounded && ++unboundedCount > MAX_REGEXP_UNBOUNDED) return false;
      boundedWays *= q.ways ?? 1;
      if (boundedWays > (unboundedCount < 2 ? MAX_REGEXP_BOUNDED_WAYS : MAX_REGEXP_BOUNDED_WAYS_WITH_TWO)) return false;
    }
    if (!frame.hasAtom) {
      frame.hasAtom = true;
      frame.startsWithRepeatVar = frame.startsWithRepeatVar || isRepeatVar || childStartsRepeatVar;
    }
    frame.prevWasRepeatVar = isRepeatVar || (!q.quant && childEndsRepeatVar);
    return true;
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const top = stack[stack.length - 1]!;

    if (c === '|') {
      top.alt = true;
      top.anyBranchEndsRepeatVar = top.anyBranchEndsRepeatVar || top.prevWasRepeatVar;
      top.prevWasRepeatVar = false;
      top.hasAtom = false;
      continue;
    }

    if (c === '(') {
      let lookaround = false;
      if (src[i + 1] === '?') {
        const n2 = src[i + 2];
        if (n2 === ':') {
          i += 2;
        } else if (n2 === '=' || n2 === '!') {
          lookaround = true;
          i += 2;
        } else if (n2 === '<') {
          const n3 = src[i + 3];
          if (n3 === '=' || n3 === '!') {
            lookaround = true;
            i += 3;
          } else {
            const endName = src.indexOf('>', i + 3);
            if (endName < 0) return false;
            i = endName;
          }
        } else {
          // Inline modifier group e.g. (?i:...)
          const colon = src.indexOf(':', i + 2);
          if (colon < 0) return false;
          i = colon;
        }
      }
      stack.push({
        quant: false,
        alt: false,
        lookaround,
        prevWasRepeatVar: false,
        anyBranchEndsRepeatVar: false,
        hasAtom: false,
        startsWithRepeatVar: false
      });
      continue;
    }

    if (c === ')') {
      if (stack.length < 2) return false;
      const g = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      const q = parseQuantifierAt(src, i + 1);
      if (q.invalid) return false;
      if (q.repeat && (g.quant || g.alt || g.lookaround)) return false;
      if (q.quant && g.lookaround) return false;
      if (!applyQuant(parent, q, g.startsWithRepeatVar, g.anyBranchEndsRepeatVar || g.prevWasRepeatVar)) return false;
      if (g.quant) parent.quant = true;
      if (g.alt) parent.alt = true;
      if (g.lookaround) parent.lookaround = true;
      i += q.len;
      continue;
    }

    if (c === '^' || c === '$') {
      top.prevWasRepeatVar = false;
      continue;
    }

    if (c === '\\') {
      const n = src[i + 1];
      if (n === undefined) return false;
      if ((n >= '1' && n <= '9') || n === 'k') return false;
      if (n === 'b' || n === 'B') {
        i++;
        continue;
      }
      if ((n === 'p' || n === 'P') && src[i + 2] === '{') {
        const e = src.indexOf('}', i + 3);
        if (e < 0) return false;
        i = e;
      } else {
        i++;
      }
      const q = parseQuantifierAt(src, i + 1);
      if (!applyQuant(top, q)) return false;
      i += q.len;
      continue;
    }

    if (c === '[') {
      let j = i + 1;
      while (j < src.length && src[j] !== ']') j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) return false;
      i = j;
      const q = parseQuantifierAt(src, i + 1);
      if (!applyQuant(top, q)) return false;
      i += q.len;
      continue;
    }

    if (c === '*' || c === '+' || c === '?') return false;

    const q = parseQuantifierAt(src, i + 1);
    if (!applyQuant(top, q)) return false;
    i += q.len;
  }
  return stack.length === 1;
}
const BLOCKED_URL_PROTOCOLS = new Set(['javascript:', 'data:', 'vbscript:']);

function _serializeValue(
  val: any,
  depth: number,
  seen: WeakMap<object, any>
): any {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'bigint') {
    if (depth > MAX_TRANSFORM_DEPTH) return undefined;
    return { [BARE_TAG]: 'bigint', v: val.toString() };
  }
  if (t !== 'object') return val;
  if (depth > MAX_TRANSFORM_DEPTH) return undefined;
  // `undefined` while the value is still being visited, so a cycle is dropped; a shared value is converted once
  if (seen.has(val)) return seen.get(val);
  if (val instanceof Date) {
    return Number.isNaN(val.getTime())
      ? { [BARE_TAG]: 'date', v: 'Invalid Date' }
      : { [BARE_TAG]: 'date', v: val.toISOString() };
  }
  if (val instanceof RegExp) return { [BARE_TAG]: 'regexp', v: [val.source, val.flags] };
  if (val instanceof URL) return { [BARE_TAG]: 'url', v: val.href };

  seen.set(val, undefined);
  const out = _serializeObject(val, depth, seen);
  seen.set(val, out);
  return out;
}

function _serializeObject(val: any, depth: number, seen: WeakMap<object, any>): any {
  if (val instanceof Map) {
    const entries: Array<[any, any]> = [];
    for (const [k, v] of val.entries()) {
      entries.push([
        _serializeValue(k, depth + 1, seen),
        _serializeValue(v, depth + 1, seen)
      ]);
    }
    return { [BARE_TAG]: 'map', v: entries };
  }
  if (val instanceof Set) {
    const items: any[] = [];
    for (const v of val.values()) {
      items.push(_serializeValue(v, depth + 1, seen));
    }
    return { [BARE_TAG]: 'set', v: items };
  }
  if (Array.isArray(val)) {
    const arr: any[] = [];
    for (let i = 0; i < val.length; i++) {
      arr.push(_serializeValue(val[i], depth + 1, seen));
    }
    return arr;
  }
  const out: Record<string, any> = {};
  for (const k of Object.keys(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = _serializeValue(val[k], depth + 1, seen);
  }
  if (Object.hasOwn(out, BARE_TAG)) {
    return { [BARE_TAG]: 'escaped', v: out };
  }
  return out;
}

function _deserializeValue(val: any, depth: number): any {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (depth > MAX_TRANSFORM_DEPTH) return undefined;
  if (Array.isArray(val)) {
    const arr: any[] = [];
    for (let i = 0; i < val.length; i++) {
      arr.push(_deserializeValue(val[i], depth + 1));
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
              out[k] = _deserializeValue(val.v[k], depth + 1);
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
              const pair = val.v[i] as [any, any];
              entries.push([
                _deserializeValue(pair[0], depth + 1),
                _deserializeValue(pair[1], depth + 1)
              ]);
            }
            return new Map(entries);
          }
          break;
        case 'set':
          if (Array.isArray(val.v)) {
            const s = new Set<any>();
            for (let i = 0; i < val.v.length; i++) {
              s.add(_deserializeValue(val.v[i], depth + 1));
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
            isSafeRegexpSource(val.v[0])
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
    out[k] = _deserializeValue(val[k], depth + 1);
  }
  return out;
}

/** BareJS exported `bareTransformer`. */
export const bareTransformer: BareTransformer = {
  serialize: (v: any) => _serializeValue(v, 0, new WeakMap()),
  deserialize: (v: any) => _deserializeValue(v, 0)
};
