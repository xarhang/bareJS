/** Schemas, mcp(), rpc() and the AI helpers: what a schema refuses never reaches the handler, what it does not declare never leaves. */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area, type Target } from '../core.ts';
import { exchange, headerSafe, rawRequest } from '../net.ts';

/** Small schema language. It is turned into JSON Schema, TypeBox or Zod, and `bad()` below is the reference check. */
interface S { t: string; min?: number; max?: number; mul?: number; pat?: string; fmt?: string; vals?: any[]; s?: S; list?: S[]; props?: Array<{ name: string; opt: boolean; s: S }>; strict?: boolean; one?: boolean; uniq?: boolean; ref?: number }
type Engine = 'plain' | 'typebox' | 'zod' | 'std';
type Case = { kind: string; [key: string]: any };

const MARK = 'S3CRET-MARK';
const EXTRA = 'Zextra';
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const clean = (v: any): any => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter((k) => !UNSAFE.has(k)).map((k) => [k, clean(v[k])])) : v;
const canon = (v: any): string => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x)) ?? 'undefined';
const isObj = (v: any): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
const isLib = (e: Engine): boolean => e === 'typebox' || e === 'zod';
const depthOf = (v: any): number => (v && typeof v === 'object' ? 1 + Math.max(0, ...Object.values(v).map(depthOf)) : 0);

/** Thrown where the libraries or the documentation leave the answer open. Then only the rules that do not need it are checked. */
const UNSURE = Symbol('unsure');
const PATTERNS = ['^[a-z]+$', '^a', '[0-9]{2}', '^(?:x|ລາວ)$', '^\\S+$'];
const FORMATS: Record<string, { good: string[]; wrong: string[] }> = {
  email: { good: ['bob@example.com'], wrong: ['bob', '@', 'a@b@example.com', ''] },
  uuid: { good: ['3f2504e0-4f89-41d3-9a0c-0305e82c3301'], wrong: ['3f2504e0', ' 3f2504e0-4f89-41d3-9a0c-0305e82c3301', ''] },
  ipv4: { good: ['10.0.0.1'], wrong: ['10.0.0.256', '10.0.0', '10.0.0.1\n', ''] },
  date: { good: ['2024-02-29'], wrong: ['2023-02-29', '2024-13-01', '2024-2-9', ''] }
};
const NAMES = ['a', 'b', 'id', 'kids', 'ລາວ', 'x-y', "q'\"", 'toString', 'length', 'a b'];
const PLAIN_ONLY = new Set(['not', 'if', 'contains', 'names', 'deps', 'pats']);
const RARE = new Set(['$ref', 'if', 'not', 'contains', 'propertyNames', 'prefixItems', 'patternProperties', 'dependentRequired']);

/** Fills in what a mutation left out, and replaces what an engine cannot express. */
const tidy = (s: any, engine: Engine, defs: number, depth = 0, inPlain = false): S => {
  // A JSON Schema inside a TypeBox schema cannot see the definitions around it
  const alone = inPlain || (engine === 'typebox' && PLAIN_ONLY.has(s?.t));
  const sub = (x: any): S => tidy(alone && x?.t === 'tuple' ? { ...x, t: 'arr', s: x.list?.[0] } : x, engine, alone ? 0 : defs, depth + 1, alone);
  if (!s || typeof s !== 'object' || typeof s.t !== 'string' || depth > 12) return { t: 'any' };
  const list = (Array.isArray(s.list) ? s.list : []).map(sub);
  const vals = (Array.isArray(s.vals) && s.vals.length > 0 ? s.vals : [1]).filter((v: any) => engine === 'plain' || engine === 'std' || typeof v !== 'object' || v === null);
  if (engine === 'zod' && PLAIN_ONLY.has(s.t)) return { t: 'any' };
  switch (s.t) {
    case 'const': case 'enum': return { t: s.t, vals: vals.length > 0 ? vals : [1] };
    case 'arr': case 'rec': case 'not': case 'contains': return { ...s, s: sub(s.s), uniq: Boolean(s.uniq) && engine !== 'zod' };
    case 'pats': return { ...s, pat: s.pat ?? '^a', s: sub(s.s) };
    case 'names': return { ...s, pat: s.pat ?? '^a' };
    case 'if': return { t: 'if', s: sub(s.s), list: [list[0] ?? { t: 'any' }, list[1] ?? { t: 'any' }] };
    case 'union': return { t: 'union', one: Boolean(s.one) && (engine === 'plain' || engine === 'std'), list: list.length > 0 ? list : [{ t: 'null' }] };
    case 'inter': {
      const members = list.filter((x: S) => x.t === 'obj' || (x.t === 'ref' && engine !== 'zod') || PLAIN_ONLY.has(x.t)).map((x: S) => (engine === 'zod' ? { ...x, strict: false } : x));
      return { t: 'inter', list: members.length > 0 ? members : [{ t: 'obj', props: [] }] };
    }
    case 'tuple': return { t: 'tuple', strict: s.strict, list: list.length > 0 ? list : [{ t: 'any' }], s: s.s ? sub(s.s) : undefined };
    case 'obj': {
      const used = new Set<string>();
      // TypeBox and Zod themselves mix up inherited names such as toString
      const props = (Array.isArray(s.props) ? s.props : []).filter((p: any) => p && typeof p.name === 'string' && !UNSAFE.has(p.name) && !(isLib(engine) && p.name in {}) && !used.has(p.name) && used.add(p.name));
      return { t: 'obj', strict: Boolean(s.strict), props: props.map((p: any) => ({ name: p.name, opt: Boolean(p.opt), s: sub(p.s) })) };
    }
    case 'ref': return defs > 0 ? { t: 'ref', ref: Math.abs(Number(s.ref) || 0) % defs } : { t: 'any' };
    default: return s;
  }
};
/**
 * The libraries check a value once for each member of a union. With two members that lead back to the union, the time
 * doubles with each level of the value, also without BareJS. So only one member may have a reference.
 */
const oneWay = (s: S): S => {
  const list = s.list?.map(oneWay);
  const from = list && (s.t === 'union' || s.t === 'inter') ? list.findIndex(hasRef) : -1;
  return {
    ...s,
    ...(s.s ? { s: oneWay(s.s) } : {}),
    ...(s.props ? { props: s.props.map((p) => ({ ...p, s: oneWay(p.s) })) } : {}),
    ...(list ? { list: from === -1 ? list : list.filter((x, i) => i <= from || !hasRef(x)) } : {})
  };
};
const tidyDefs = (defs: any[], engine: Engine, count = defs.length): S[] => defs.map((d) => { const s = tidy(d, engine, count); return isLib(engine) ? oneWay(s) : s; });
/** Without a `type`, a schema for a whole body means an object, so such a schema goes into a field. */
const tidyRoot = (s: any, engine: Engine, defs: number): S => { const x = tidy(s, engine, defs); return ['any', 'not', 'if'].includes(x.t) ? { t: 'obj', props: [{ name: 'a', opt: true, s: x }] } : x; };
/** A definition that reaches itself without an object or array in between describes nothing. */
const endless = (defs: S[]): boolean => {
  const visit = (s: S, open: Set<number>): boolean => {
    if (s.t === 'ref') return open.has(s.ref!) || visit(defs[s.ref!]!, new Set([...open, s.ref!]));
    if (s.t === 'not') return visit(s.s!, open);
    if (s.t === 'if') return [s.s!, ...s.list!].some((x) => visit(x, open));
    return (s.t === 'union' || s.t === 'inter') && s.list!.some((x) => visit(x, open));
  };
  return defs.some((d, i) => visit(d, new Set([i])));
};

const toJson = (s: S): any => {
  const lim = (lo: string, hi: string) => ({ ...(s.min !== undefined ? { [lo]: s.min } : {}), ...(s.max !== undefined ? { [hi]: s.max } : {}) });
  switch (s.t) {
    case 'string': return { type: 'string', ...lim('minLength', 'maxLength'), ...(s.pat ? { pattern: s.pat } : {}), ...(s.fmt ? { format: s.fmt } : {}) };
    case 'number': case 'int': return { type: s.t === 'int' ? 'integer' : 'number', ...lim('minimum', 'maximum'), ...(s.mul ? { multipleOf: s.mul } : {}) };
    case 'bool': return { type: 'boolean' };
    case 'null': return { type: 'null' };
    case 'const': return { const: s.vals![0] };
    case 'enum': return { enum: s.vals };
    case 'arr': return { type: 'array', items: toJson(s.s!), ...lim('minItems', 'maxItems'), ...(s.uniq ? { uniqueItems: true } : {}) };
    case 'tuple': return { type: 'array', prefixItems: s.list!.map(toJson), ...(s.strict ? { items: false } : s.s ? { items: toJson(s.s) } : {}) };
    case 'obj': return { type: 'object', properties: Object.fromEntries(s.props!.map((p) => [p.name, toJson(p.s)])), required: s.props!.filter((p) => !p.opt).map((p) => p.name), ...(s.strict ? { additionalProperties: false } : {}) };
    case 'rec': return { type: 'object', additionalProperties: toJson(s.s!) };
    case 'union': return { [s.one ? 'oneOf' : 'anyOf']: s.list!.map(toJson) };
    case 'inter': return { allOf: s.list!.map(toJson) };
    case 'ref': return { $ref: `#/$defs/D${s.ref}` };
    case 'not': return { not: toJson(s.s!) };
    case 'if': return { if: toJson(s.s!), then: toJson(s.list![0]!), else: toJson(s.list![1]!) };
    case 'contains': return { type: 'array', contains: toJson(s.s!), ...lim('minContains', 'maxContains') };
    case 'names': return { type: 'object', propertyNames: { pattern: s.pat } };
    case 'deps': return { type: 'object', dependentRequired: { a: ['b'] } };
    case 'pats': return { type: 'object', patternProperties: { [s.pat!]: toJson(s.s!) }, ...(s.strict ? { additionalProperties: false } : {}) };
    default: return {};
  }
};
const toTypeBox = (T: any, s: S, defs: S[], open: Map<number, any> = new Map()): any => {
  const go = (x: S) => toTypeBox(T, x, defs, open);
  const j = toJson({ ...s, s: { t: 'any' }, list: [{ t: 'any' }, { t: 'any' }], props: [] });
  const lit = (v: any) => (v === null ? T.Null() : T.Literal(v));
  switch (s.t) {
    case 'string': return T.String(j);
    case 'number': return T.Number(j);
    case 'int': return T.Integer(j);
    case 'bool': return T.Boolean();
    case 'null': return T.Null();
    case 'const': return lit(s.vals![0]);
    case 'enum': return T.Union(s.vals!.map(lit));
    case 'arr': { const { items, type, ...o } = j; return T.Array(go(s.s!), o); }
    case 'tuple': return T.Tuple(s.list!.map(go));
    case 'obj': return T.Object(Object.fromEntries(s.props!.map((p) => [p.name, p.opt ? T.Optional(go(p.s)) : go(p.s)])), s.strict ? { additionalProperties: false } : {});
    case 'rec': return T.Record(T.String(), go(s.s!));
    case 'union': return T.Union(s.list!.map(go));
    case 'inter': return T.Intersect(s.list!.map(go));
    // TypeBox gives `Type.Recursive()` directly inside another one a single id, so an alias is followed
    case 'ref': return defs[s.ref!]!.t === 'ref' ? go(defs[s.ref!]!) : open.get(s.ref!) ?? T.Recursive((self: any) => toTypeBox(T, defs[s.ref!]!, defs, new Map([...open, [s.ref!, self]])));
    case 'any': return T.Any();
    default: return T.Unsafe(toJson(s));
  }
};
const toZod = (z: any, s: S, defs: S[], lazy: Map<number, any> = new Map()): any => {
  const go = (x: S) => toZod(z, x, defs, lazy);
  const lim = (x: any) => { if (s.min !== undefined) x = x.min(s.min); if (s.max !== undefined) x = x.max(s.max); return x; };
  switch (s.t) {
    case 'string': { let x = lim(z.string()); if (s.pat) x = x.regex(new RegExp(s.pat)); if (s.fmt) x = x.and(z[s.fmt === 'date' ? 'iso' : s.fmt]?.date?.() ?? z[s.fmt]()); return x; }
    case 'number': { const x = lim(z.number()); return s.mul ? x.multipleOf(s.mul) : x; }
    case 'int': { const x = lim(z.number().int()); return s.mul ? x.multipleOf(s.mul) : x; }
    case 'bool': return z.boolean();
    case 'null': return z.null();
    case 'const': return z.literal(s.vals![0]);
    case 'enum': return z.union(s.vals!.map((v) => z.literal(v)));
    case 'arr': return lim(z.array(go(s.s!)));
    case 'tuple': return z.tuple(s.list!.map(go));
    case 'obj': { const x = z.object(Object.fromEntries(s.props!.map((p) => [p.name, p.opt ? go(p.s).optional() : go(p.s)]))); return s.strict ? x.strict() : x; }
    case 'rec': return z.record(z.string(), go(s.s!));
    case 'union': return z.union(s.list!.map(go));
    case 'inter': return s.list!.map(go).reduce((a, b) => z.intersection(a, b));
    case 'ref': return z.lazy(() => { if (!lazy.has(s.ref!)) lazy.set(s.ref!, toZod(z, defs[s.ref!]!, defs, lazy)); return lazy.get(s.ref!); });
    default: return z.any().refine((v: any) => v !== undefined);
  }
};

const takesAny = (s: S, defs: S[], depth = 0): boolean => s.t === 'any' || PLAIN_ONLY.has(s.t) || (s.t === 'ref' ? depth < 9 && takesAny(defs[s.ref!]!, defs, depth + 1) : (s.t === 'union' || s.t === 'inter') && s.list!.some((x) => takesAny(x, defs, depth + 1)));
interface Ref { engine: Engine; defs: S[]; relax?: boolean; loose?: Ref; memo?: WeakMap<object, Map<S, any>>; kept?: WeakMap<object, Map<S, boolean>> }
/** Why `v` does not fit: the name of the keyword, or null when it fits. Remembers answers, so that recursive schemas stay fast. */
const bad = (s: S, v: any, c: Ref): string | null => {
  if (v === null || typeof v !== 'object') return badNew(s, v, c);
  const memo = (c.memo ??= new WeakMap());
  const known = memo.get(v) ?? memo.set(v, new Map()).get(v)!;
  if (!known.has(s)) { try { known.set(s, badNew(s, v, c)); } catch (e) { known.set(s, e); } }
  const why = known.get(s);
  if (why === UNSURE) throw UNSURE;
  return why;
};
const badNew = (s: S, v: any, c: Ref): string | null => {
  const size = (n: number, why: string) => ((s.min !== undefined && n < s.min) || (s.max !== undefined && n > s.max) ? why : null);
  switch (s.t) {
    case 'string': {
      if (typeof v !== 'string') return 'type';
      if (size(v.length, 'x') !== size([...v].length, 'x')) throw UNSURE;
      if (s.fmt && !FORMATS[s.fmt]!.good.includes(v) && !FORMATS[s.fmt]!.wrong.includes(v)) throw UNSURE;
      return size(v.length, 'length') ?? (s.pat && !new RegExp(s.pat).test(v) ? 'pattern' : s.fmt && !FORMATS[s.fmt]!.good.includes(v) ? 'format' : null);
    }
    case 'number': case 'int': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'type';
      if (s.t === 'int' && !Number.isInteger(v)) return 'integer';
      if (s.t === 'int' && !Number.isSafeInteger(v) && c.engine === 'zod') return 'integer';
      const out = size(v, 'range');
      if (out || !s.mul) return out;
      // The rounding tolerance of Zod takes every whole number from 2 ** 50 as a multiple
      if (Number.isInteger(s.mul)) { if (c.engine === 'zod' && !(Math.abs(v) < 2 ** 50)) throw UNSURE; return v % s.mul === 0 ? null : 'multipleOf'; }
      const digits = (n: number) => /^-?\d+(?:\.(\d+))?$/.exec(String(n));
      const [a, b] = [digits(v), digits(s.mul)];
      const scale = Math.max(a?.[1]?.length ?? 0, b?.[1]?.length ?? 0);
      // TypeBox uses the plain % of two floats
      if (!a || !b || scale > 9 || Math.abs(v) > 1e5 || c.engine === 'typebox') throw UNSURE;
      return Math.round(v * 10 ** scale) % Math.round(s.mul * 10 ** scale) === 0 ? null : 'multipleOf';
    }
    case 'bool': return typeof v === 'boolean' ? null : 'type';
    case 'null': return v === null ? null : 'type';
    case 'const': return canon(v) === canon(s.vals![0]) && typeof v === typeof s.vals![0] ? null : 'const';
    case 'enum': return s.vals!.some((x) => canon(v) === canon(x) && typeof v === typeof x) ? null : 'enum';
    case 'arr': {
      if (!Array.isArray(v)) return 'type';
      const inner = first(v, (x) => bad(s.s!, x, c));
      if (inner || !s.uniq) return size(v.length, 'items') ?? inner;
      const keys = v.map(canon);
      if (JSON.stringify(v).includes('null') && !canon(v).includes('null')) throw UNSURE;
      return size(v.length, 'items') ?? (new Set(keys).size < keys.length ? 'uniqueItems' : null);
    }
    case 'tuple': {
      if (!Array.isArray(v)) return 'type';
      const n = s.list!.length;
      if (c.engine === 'typebox' || c.engine === 'zod' ? v.length !== n : s.strict && v.length > n) return 'prefixItems';
      return first(v, (x, i) => (i < n ? bad(s.list![i]!, x, c) : s.s && !s.strict ? bad(s.s, x, c) : null)) && 'prefixItems';
    }
    case 'obj': {
      if (!isObj(v)) return 'type';
      for (const p of s.props!) {
        const has = Object.hasOwn(v, p.name) && v[p.name] !== undefined;
        // For TypeBox a missing field fits a union with Any
        if (!has && !p.opt && c.engine === 'typebox' && p.s.t !== 'any' && takesAny(p.s, c.defs)) throw UNSURE;
        if (!has && !p.opt) return 'required';
        const why = has ? bad(p.s, v[p.name], c) : null;
        if (why) return why;
      }
      return s.strict && !c.relax && Object.keys(v).some((k) => !s.props!.some((p) => p.name === k)) ? 'additionalProperties' : null;
    }
    case 'rec': {
      if (!isObj(v)) return 'type';
      // TypeBox checks the keys with /^(.*)$/, which a line break does not match
      if (c.engine === 'typebox' && Object.keys(v).some((k) => /[\n\r\u2028\u2029]/.test(k))) throw UNSURE;
      return first(Object.values(v), (x) => bad(s.s!, x, c));
    }
    case 'union': {
      const whys = s.list!.map((x) => bad(x, v, c));
      const n = whys.filter((w) => w === null).length;
      // The keyword inside is the better name
      return n === 1 || (n > 0 && !s.one) ? null : whys.find((w) => w !== null && RARE.has(w)) ?? (s.one ? 'oneOf' : 'anyOf');
    }
    case 'inter': return first(s.list!, (x) => bad(x, v, c));
    case 'ref': return bad(c.defs[s.ref!]!, v, c) && '$ref';
    case 'not': return bad(s.s!, v, c) === null ? 'not' : null;
    case 'if': return bad(bad(s.s!, v, c) === null ? s.list![0]! : s.list![1]!, v, c) && 'if';
    case 'contains': {
      if (!Array.isArray(v)) return 'type';
      const n = v.filter((x) => bad(s.s!, x, c) === null).length;
      return n < (s.min ?? 1) || n > (s.max ?? Infinity) ? 'contains' : null;
    }
    case 'names': return !isObj(v) ? 'type' : Object.keys(v).every((k) => new RegExp(s.pat!).test(k)) ? null : 'propertyNames';
    case 'deps': return !isObj(v) ? 'type' : Object.hasOwn(v, 'a') && !Object.hasOwn(v, 'b') ? 'dependentRequired' : null;
    case 'pats': {
      if (!isObj(v)) return 'type';
      const re = new RegExp(s.pat!);
      if (s.strict && !c.relax && Object.keys(v).some((k) => !re.test(k))) return 'additionalProperties';
      return first(Object.keys(v).filter((k) => re.test(k)), (k) => bad(s.s!, v[k], c)) && 'patternProperties';
    }
    default: return null;
  }
};
const first = <X>(list: X[], fn: (x: X, i: number) => string | null): string | null => {
  let why: string | null = null;
  // Every member is visited, so that an open question is noticed in each of them
  list.forEach((x, i) => { why = fn(x, i) ?? why; });
  return why;
};

/** Does an intersection that refuses the object `v` accept it without the fields that no member declares, as when `dependentRequired` asks about one of them? */
const fitsWithout = (s: S, v: any, c: Ref): boolean => {
  const x = s.t === 'ref' ? c.defs[s.ref!]! : s;
  if (x.t !== 'inter' || !isObj(v)) return false;
  const objs = x.list!.filter((m) => m.t === 'obj' || m.t === 'rec' || m.t === 'pats');
  const keys = Object.keys(v).filter((k) => fieldsOf(objs, k).length > 0);
  return objs.length > 0 && keys.length < Object.keys(v).length && bad(x, Object.fromEntries(keys.map((k) => [k, v[k]])), c) === null;
};
/** The schemas that apply to `v` at the same time. `open`: one of them allows any field. */
const shapes = (list: S[], v: any, c: Ref): { objs: S[]; arrs: S[]; open: boolean; mixed: boolean } => {
  const relaxed: Ref = (c.loose ??= { engine: c.engine, defs: c.defs, relax: true });
  const out = { objs: [] as S[], arrs: [] as S[], open: false, mixed: false };
  const add = (s: S, inUnion: boolean): void => {
    if (s.t === 'ref') return add(c.defs[s.ref!]!, inUnion);
    if (s.t === 'inter') return s.list!.forEach((x) => add(x, inUnion));
    if (s.t === 'union') {
      const fits = s.list!.filter((x) => bad(x, v, c) === null);
      const loose = s.list!.filter((x) => bad(x, v, relaxed) === null);
      if (fits.length !== loose.length || fits.some((x) => !loose.includes(x)) || (s.one && loose.length !== 1)) out.mixed = true;
      if (s.list!.some((x) => !loose.includes(x) && fitsWithout(x, v, relaxed))) out.mixed = true;
      return (c.engine === 'zod' ? fits.slice(0, 1) : loose).forEach((x) => add(x, true));
    }
    if (s.t === 'obj' || s.t === 'rec' || s.t === 'pats') out.objs.push(s);
    else if (s.t === 'arr' || s.t === 'tuple') out.arrs.push(s);
    else if (inUnion) out.open = true;
  };
  list.forEach((s) => add(s, false));
  // Once each: a union that names the same recursive schema twice would double the list at every level
  out.objs = [...new Set(out.objs)];
  out.arrs = [...new Set(out.arrs)];
  return out;
};
const fieldsOf = (objs: S[], key: string): S[] => {
  const out: S[] = objs.filter((s) => s.t === 'obj').flatMap((s) => s.props!.filter((p) => p.name === key).map((p) => p.s));
  if (out.length > 0) return out;
  return objs.flatMap((s) => (s.t === 'rec' || (s.t === 'pats' && new RegExp(s.pat!).test(key)) ? [s.s!] : []));
};
const itemsOf = (arrs: S[], i: number): S[] => arrs.flatMap((s) => (s.t === 'arr' ? [s.s!] : i < s.list!.length ? [s.list![i]!] : s.s && !s.strict ? [s.s] : []));
/** Adds a field that the schema does not declare to every object that has a list of fields. */
const plant = (list: S[], v: any, c: Ref): any => {
  if (!v || typeof v !== 'object') return v;
  const { objs, arrs, open } = shapes(list, v, c);
  if (open) return v;
  if (Array.isArray(v)) return v.map((x, i) => plant(itemsOf(arrs, i), x, c));
  const out = Object.fromEntries(Object.keys(v).map((k) => [k, plant(fieldsOf(objs, k), v[k], c)]));
  if (objs.length > 0 && fieldsOf(objs, EXTRA).length === 0) out[EXTRA] = MARK;
  return out;
};
/** What may leave the server: only declared fields. Throws UNSURE when a union makes that a matter of taste. */
const project = (list: S[], v: any, c: Ref): any => {
  if (!v || typeof v !== 'object') return v;
  const { objs, arrs, open, mixed } = shapes(list, v, c);
  if (mixed || (open && objs.length > 0)) throw UNSURE;
  if (Array.isArray(v)) return v.map((x, i) => project(itemsOf(arrs, i), x, c));
  if (objs.length === 0) return v;
  return Object.fromEntries(Object.keys(v).filter((k) => fieldsOf(objs, k).length > 0).map((k) => [k, project(fieldsOf(objs, k), v[k], c)]));
};
const unplant = (v: any): any => (Array.isArray(v) ? v.map(unplant) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== MARK).map(([k, x]) => [k, unplant(x)])) : v);
/**
 * Does some reading of the schema allow a planted field? Of a union the members that accept the value as it is count.
 * When strict members refuse it because of the planted fields, those that accept it without them count.
 */
const mayKeep = (s: S, v: any, c: Ref): boolean => {
  if (!v || typeof v !== 'object') return false;
  const memo = (c.kept ??= new WeakMap());
  const known = memo.get(v) ?? memo.set(v, new Map()).get(v)!;
  if (!known.has(s)) known.set(s, mayKeepNew(s, v, c));
  return known.get(s)!;
};
const mayKeepNew = (s: S, v: any, c: Ref): boolean => {
  switch (s.t) {
    case 'ref': return mayKeep(c.defs[s.ref!]!, v, c);
    case 'inter': return s.list!.some((x) => mayKeep(x, v, c));
    case 'union': {
      const taking = (w: any) => s.list!.filter((x) => sure(() => bad(x, w, c) === null) !== false);
      const asIs = taking(v);
      return (asIs.length > 0 ? asIs : taking(unplant(v))).some((x) => mayKeep(x, v, c));
    }
    case 'obj': return s.props!.some((p) => Object.hasOwn(v, p.name) && mayKeep(p.s, v[p.name], c));
    // A record allows any key, also the one of the mark
    case 'rec': case 'pats': return Object.values(v).some((x) => x === MARK || mayKeep(s.s!, x, c));
    case 'arr': case 'tuple': return Array.isArray(v) && v.some((x, i) => itemsOf([s], i).some((y) => mayKeep(y, x, c)));
    default: return JSON.stringify(v).includes(MARK);
  }
};

const genSchema = (r: Rng, defs: number, depth = 0): S => {
  const sub = () => genSchema(r, defs, depth + 1);
  const lim = () => (r.bool(0.4) ? { min: r.int(0, 2), max: r.int(2, 5) } : {});
  const obj = (): S => ({ t: 'obj', strict: r.bool(0.2), props: Array.from({ length: r.int(0, 4) }, () => ({ name: r.pick(NAMES), opt: r.bool(0.35), s: sub() })) });
  if (depth === 0) return r.bool(0.75) ? obj() : { t: 'arr', s: sub(), ...lim() };
  const t = r.pick(depth > 3 ? ['string', 'number', 'bool', 'null', 'enum', 'int'] : ['string', 'number', 'int', 'bool', 'null', 'any', 'const', 'enum', 'arr', 'arr', 'tuple', 'obj', 'obj', 'obj', 'rec', 'union', 'union', 'union', 'inter', 'ref', 'ref', 'not', 'if', 'contains', 'names', 'deps', 'pats']);
  switch (t) {
    case 'string': return { t, ...lim(), ...(r.bool(0.3) ? { pat: r.pick(PATTERNS) } : r.bool(0.2) ? { fmt: r.pick(Object.keys(FORMATS)) } : {}) };
    case 'number': case 'int': return { t, ...lim(), ...(r.bool(0.2) ? { mul: r.pick([3, 2, 0.1, 0.01]) } : {}) };
    case 'const': case 'enum': return { t, vals: Array.from({ length: r.int(1, 3) }, () => r.pick<any>([0, 1, 'x', '', null, true, 'ລາວ', { a: 1 }, [1]])) };
    case 'arr': return { t, s: sub(), ...lim(), uniq: r.bool(0.2) };
    case 'tuple': return { t, list: Array.from({ length: r.int(1, 3) }, sub), strict: r.bool(0.3), ...(r.bool(0.4) ? { s: sub() } : {}) };
    case 'obj': return obj();
    case 'union': return { t, one: r.bool(0.3), list: Array.from({ length: r.int(1, 3) }, () => (r.bool(0.6) ? obj() : sub())) };
    case 'inter': return { t, list: Array.from({ length: r.int(1, 3) }, () => (r.bool(0.8) ? obj() : sub())) };
    case 'ref': return { t, ref: r.int(0, 3) };
    case 'rec': case 'not': return { t, s: sub() };
    case 'contains': return { t, s: sub(), ...lim() };
    case 'if': return { t, s: sub(), list: [sub(), sub()] };
    case 'names': case 'pats': return { t, pat: r.pick(PATTERNS), s: sub(), strict: r.bool(0.3) };
    default: return { t };
  }
};
const junk = (r: Rng): any => r.pick<any>([null, true, false, 0, -1, 3, 1.5, 0.3, 1e21, '', 'x', 'abc', '12', 'ລາວ', [], [1, 1], [{ a: 1, b: 2 }, { b: 2, a: 1 }], {}, { a: 1 }, { b: 'x' }]);
const hasRef = (s: S): boolean => s.t === 'ref' || [s.s, ...(s.list ?? []), ...(s.props ?? []).map((p) => p.s)].some((x) => x && hasRef(x));
/** A value that mostly fits. `far`: how deep a recursive schema is followed. */
const genValue = (r: Rng, s: S, defs: S[], far: number, depth = 0, left = { n: 400 }): any => {
  const sub = (x: S | undefined) => genValue(r, x ?? { t: 'any' }, defs, far, depth + 1, left);
  if (left.n-- < 0) return null;
  if (r.bool(far > depth ? 0.005 : 0.05) || depth > 150) return junk(r);
  const more = far > depth;
  switch (s.t) {
    case 'string': return s.fmt ? r.pick([...FORMATS[s.fmt]!.good, ...FORMATS[s.fmt]!.good, ...FORMATS[s.fmt]!.wrong]) : r.pick(['abc', 'a12', 'x', 'ab', 'ລາວ', text(r, 5)]);
    case 'number': return (s.mul ?? 1) * r.int(s.min ?? -2, s.max ?? 9);
    case 'int': return r.int(s.min ?? -2, s.max ?? 9);
    case 'bool': return r.bool();
    case 'null': return null;
    case 'const': return s.vals?.[0] ?? 1;
    case 'enum': return r.pick(s.vals?.length ? s.vals : [1]);
    case 'arr': case 'contains': return Array.from({ length: more && s.s && hasRef(s.s) ? Math.max(1, s.min ?? 1) : depth > 6 ? s.min ?? 0 : r.int(s.min ?? 0, s.max ?? 3) }, () => sub(s.s));
    case 'tuple': return [...(s.list ?? []).map(sub), ...(r.bool(0.3) ? [sub(s.s)] : [])];
    case 'obj': return Object.fromEntries((s.props ?? []).filter((p) => !p.opt || (more ? hasRef(p.s) : depth < 7 && r.bool(0.6))).map((p) => [p.name, sub(p.s)]));
    case 'rec': case 'pats': case 'names': return Object.fromEntries(Array.from({ length: depth > 7 ? 0 : r.int(0, 2) }, () => [r.pick(['a', 'ab', 'b1', '12', 'ລາວ', text(r, 4)]), sub(s.s)]));
    case 'union': return sub((more && (s.list ?? []).find(hasRef)) || (depth > 8 ? s.list?.find((x) => !hasRef(x)) : undefined) || r.pick(s.list?.length ? s.list : [{ t: 'null' } as S]));
    case 'inter': return Object.assign({}, ...(s.list ?? []).map(sub).filter(isObj));
    case 'ref': return defs.length > 0 ? sub(defs[(s.ref ?? 0) % defs.length]) : junk(r);
    case 'if': return sub(r.bool() ? s.list?.[0] : s.s);
    case 'deps': return r.pick<any>([{ a: 1 }, { a: 1, b: 1 }, { b: 1 }, {}]);
    default: return junk(r);
  }
};

const setEnv = (t: Target, value: string): void => {
  const old = process.env.NODE_ENV;
  t.cleanup(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
  if (value) process.env.NODE_ENV = value; else delete process.env.NODE_ENV;
};
const clear = (where: string): void => {
  const keys = Object.keys(Object.prototype);
  for (const k of keys) delete (Object.prototype as any)[k];
  if (keys.length > 0) fail(`pollution: ${where} changes Object.prototype`, { keys });
};
const build = async (t: Target, engine: Engine, s: S, defs: S[], wait = false): Promise<any> => {
  const M = await t.lib();
  if (engine === 'typebox') return toTypeBox(M.Type, s, defs);
  if (engine === 'zod') return toZod(M.Z, s, defs);
  const json = { ...toJson(s), ...(defs.length > 0 ? { $defs: Object.fromEntries(defs.map((d, i) => [`D${i}`, toJson(d)])) } : {}) };
  if (engine === 'plain') return json;
  const check = (v: any) => (bad(s, v, { engine, defs }) === null ? { value: v } : { issues: [{ message: 'no', path: ['x', { key: 'y' }] }] });
  return { '~standard': { version: 1, vendor: 'fuzz', validate: wait ? async (v: any) => check(v) : check, jsonSchema: { input: () => json, output: () => json } } };
};
/** Sends one request to a real server on uws, and in memory on the others. */
const sender = async (t: Target, app: any): Promise<(path: string, method?: string, headers?: Array<[string, string]>, body?: string) => Promise<{ status: number; body: string }>> => {
  const port = t.engine === 'uws' ? await t.serve(app) : 0;
  return async (path, method = 'GET', headers = [], body) => {
    if (port) {
      const x = (await exchange(port, [rawRequest(method, path, headers, body)], [method], { ms: 4000 })).list[0];
      return x ? { status: x.status, body: x.body.toString() } : fail('validation: no answer', { path, headers });
    }
    const res: Response = await app.fetch(new Request(`http://localhost${path}`, { method, headers: headers as any, ...(body === undefined ? {} : { body }) }));
    return { status: res.status, body: await res.text() };
  };
};
const uses = (s: S, t: Set<string>): boolean => t.has(s.t) || [s.s, ...(s.list ?? []), ...(s.props ?? []).map((p) => p.s)].some((x) => x !== undefined && uses(x, t));
/** TypeBox cannot compile a strict object with a quote in a field name. */
const quoted = (s: S): boolean => [s.s, ...(s.list ?? []), ...(s.props ?? []).map((p) => p.s)].some((x) => x !== undefined && quoted(x)) || (s.props ?? []).some((p) => p.name.includes("'"));
/** One name for one problem: this one shows up wherever a schema is used. */
/** An intersection of Zod keeps the fields that an "any" on one side lets through and the other side drops. PLAIN_ONLY become "any". */
const zodKeeps = (s: S, defs: S[], engine: Engine): boolean => {
  const all = JSON.stringify([s, defs]);
  return engine === 'zod' && all.includes('"t":"inter"') && ['any', ...PLAIN_ONLY].some((t) => all.includes(`"t":"${t}"`));
};
/** Zod itself throws for a limit on an array when the value is an object whose `length` cannot become a number. */
const zodThrows = (schema: any, engine: Engine, v: any): boolean => { if (engine !== 'zod') return false; try { schema.safeParse(v); return false; } catch (e) { return e instanceof TypeError; } };
const refuses = (s: S, defs: S[], engine: Engine, usual: string): string => (engine === 'typebox' && s.t === 'obj' && s.props!.length > 0 && s.props!.every((p) => p.opt) && [s, ...defs].some((x) => uses(x, PLAIN_ONLY) || quoted(x)) ? 'validation: optional TypeBox fields are required when TypeBox cannot compile the schema' : usual);
const JSON_TYPE: Array<[string, string]> = [['content-type', 'application/json']];
const sure = <X>(fn: () => X): X | typeof UNSURE => { try { return fn(); } catch (e) { if (e === UNSURE) return UNSURE; throw e; } };

/** Request bodies: accepted exactly when the reference accepts them, and the handler gets that value. */
const runCheck = async (c: Case, t: Target): Promise<string[]> => {
  const engine: Engine = c.engine;
  const defs = tidyDefs(c.defs, engine);
  const s = tidyRoot(c.schema, engine, defs.length);
  if (endless(defs)) return ['endless'];
  const ref: Ref = { engine, defs };
  const M = await t.lib();
  const app = new M.BareJS();
  const schema = await build(t, engine, s, defs, c.wait);
  const show = (ctx: any) => Response.json({ v: ctx.body });
  const direct = { plain: M.native, typebox: M.typebox, zod: M.zod, std: M.standard }[engine];
  try {
    if (c.how === 'route' || c.how === 'strip') app.post('/x', { body: schema, stripUnknown: c.how === 'strip' }, show);
    else app.post('/x', c.how === 'auto' ? M.validate(schema) : direct(schema), show);
  } catch (e: any) {
    // typebox() and validate() have no fallback for a type that TypeBox does not know
    if (c.how !== 'route' && c.how !== 'strip' && engine === 'typebox') return ['typebox-refused'];
    fail(`validation: valid schema is refused at startup (${engine})`, { how: c.how, error: String(e?.message).slice(0, 200), schema: toJson(s) });
  }
  const send = await sender(t, app);
  const seen: string[] = [];
  for (const { json } of c.docs) {
    if (json.trim() === '') continue;
    const raw = Buffer.from(json).toString();
    let v: any;
    let valid = true;
    // Reading a body as text drops a byte order mark
    try { v = clean(JSON.parse(raw.replace(/^\ufeff/, ''))); } catch { valid = false; }
    const res = await send('/x', 'POST', JSON_TYPE, raw);
    const about = { engine, how: c.how, value: raw.slice(0, 300), schema: JSON.stringify(toJson(s)).slice(0, 500), status: res.status, answer: res.body.slice(0, 200) };
    clear('a request body');
    if (!valid) { if (res.status !== 400) fail('validation: broken JSON reaches the handler', about); continue; }
    const deep = depthOf(v) > 100;
    const why = sure(() => bad(s, v, ref));
    if (res.status !== 200 && res.status !== 400) fail(`validation: a request body ends in ${res.status} (${engine})`, about);
    seen.push(`${c.how}:${engine}:${res.status}:${why === UNSURE ? '?' : why}`);
    if (why === UNSURE) continue;
    if (why !== null && res.status === 200) fail(`validation: ${engine} does not enforce ${why}`, about);
    if (why === null && res.status === 400) { if (deep || zodThrows(schema, engine, v)) continue; fail(refuses(s, defs, engine, `validation: ${engine} refuses a value that fits`), about); }
    if (why !== null) continue;
    if (zodKeeps(s, defs, engine)) continue;
    const want = sure(() => (engine === 'zod' || c.how === 'strip' ? project([s], v, ref) : v));
    if (want !== UNSURE && canon(JSON.parse(res.body).v) !== canon(want)) {
      const lost = canon(JSON.parse(res.body).v).length < canon(want).length;
      fail(`validation: ctx.body ${lost ? 'lost a declared field' : 'is not the validated value'} (${engine}${c.how === 'strip' ? ', stripUnknown' : ''})`, { ...about, want: canon(want).slice(0, 300) });
    }
  }
  return seen;
};

/** Undeclared fields: planted at every level, they must not leave through `response` or pass `stripUnknown`. */
const runStrip = async (c: Case, t: Target): Promise<string[]> => {
  const engine: Engine = c.engine;
  const defs = tidyDefs(c.defs, engine);
  const s = tidyRoot(c.schema, engine, defs.length);
  if (endless(defs)) return ['endless'];
  const ref: Ref = { engine, defs };
  setEnv(t, c.env);
  const M = await t.lib();
  const app = new M.BareJS();
  const schema = await build(t, engine, s, defs, c.wait);
  const values: any[] = [];
  for (const d of c.docs) { try { const v = clean(JSON.parse(d.json)); const p = sure(() => (bad(s, v, ref) === null ? plant([s], v, ref) : UNSURE)); if (p !== UNSURE && p !== null && typeof p === 'object') values.push(p); } catch {} }
  if (values.length === 0) return ['no-value'];
  const response = c.how === 'status' ? { 200: schema, 404: { type: 'object', properties: { no: { type: 'string' } } } } : schema;
  const get = (ctx: any) => values[Number(ctx.query.i)];
  const handlers: Record<string, any> = {
    object: (ctx: any) => get(ctx), json: (ctx: any) => ctx.json(get(ctx)), async: async (ctx: any) => { await sleep(0); return get(ctx); },
    asyncjson: async (ctx: any) => { await sleep(0); return ctx.json(get(ctx)); }, status: (ctx: any) => get(ctx),
    sse: (ctx: any) => ctx.sse((async function* () { yield { data: get(ctx) }; })()), send: (ctx: any) => ctx.sse((push: any, close: any) => { push(get(ctx), 'e', '1'); close(); }),
    generator: async function* (ctx: any) { yield get(ctx); }
  };
  try {
    if (c.how === 'body') app.post('/x', { body: schema, stripUnknown: true }, (ctx: any) => Response.json(ctx.body));
    else app.get('/x', { response }, handlers[c.how] ?? handlers.object);
  } catch (e: any) { fail(`validation: valid schema is refused at startup (${engine})`, { how: c.how, error: String(e?.message).slice(0, 200), schema: toJson(s) }); }
  const send = await sender(t, app);
  const seen: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const streams = ['sse', 'send', 'generator'].includes(c.how);
    // A value that does not match cuts the stream off, which is the 500 of a reply that has begun
    const res = c.how === 'body' ? await send('/x', 'POST', JSON_TYPE, JSON.stringify(v)) : await send(`/x?i=${i}`).catch((e) => { if (!streams) throw e; return { status: 500, body: '{}' }; });
    if (streams && res.status === 200) {
      res.body = res.body.split('\n').filter((line) => line && !/^(?:id|event): /.test(line)).map((line) => line.replace(/^data: /, '')).join('');
      if (res.body === '') Object.assign(res, { status: 500, body: '{}' });
    }
    const about = { engine, how: c.how, value: JSON.stringify(v).slice(0, 400), schema: JSON.stringify(toJson(s)).slice(0, 500), status: res.status, answer: res.body.slice(0, 300) };
    const place = c.how === 'body' ? 'stripUnknown' : 'response';
    seen.push(`strip:${c.how}:${engine}:${res.status}:${Math.min(3, depthOf(v) >> 4)}`);
    if (res.status !== 200) {
      if (res.body.includes(MARK)) fail(`validation: error answer shows the value (${place})`, about);
      if (c.env === 'production' && res.status >= 500 && 'error' in JSON.parse(res.body)) fail('validation: error answer shows the response schema in production', about);
    }
    // A mark that is left is a leak, unless it moved the value to a member of a union that allows any field
    if (res.status === 200 && res.body.includes(MARK) && !mayKeep(s, v, ref)) {
      const where = depthOf(v) > 18 ? 'deep value' : /"(?:any|one)Of"/.test(about.schema) ? 'union' : /prefixItems/.test(about.schema) ? 'tuple' : /allOf/.test(about.schema) ? 'allOf' : 'plain object';
      fail(`validation: ${place} keeps an undeclared field (${engine}, ${where})`, about);
    }
    if (depthOf(v) > 100) continue;
    const want = sure(() => { const p = project([s], v, ref); return c.how === 'body' ? (bad(s, v, ref) === null ? { p } : { no: 400 }) : engine === 'zod' ? (bad(s, v, ref) === null ? { p } : { no: 500 }) : bad(s, p, ref) === null ? { p } : { no: 500 }; });
    if (want === UNSURE || zodThrows(schema, engine, v) || zodKeeps(s, defs, engine)) continue;
    // A strict member of a union that fits without the planted fields may add the fields that it names
    const clear = sure(() => project([s], unplant(v), ref));
    if (clear === UNSURE) continue;
    if ('p' in want && res.status !== 200) fail(refuses(s, defs, engine, `validation: ${place} refuses a value that fits (${engine})`), about);
    if ('p' in want && canon(JSON.parse(res.body)) !== canon(clear) && ![JSON.parse(res.body), ...(mayKeep(s, v, ref) ? [unplant(JSON.parse(res.body))] : [])].some((x) => canon(x) === canon(want.p) || canon(x) === canon(unplant(want.p)))) fail(`validation: ${place} drops or changes a declared field (${engine})`, { ...about, want: canon(want.p).slice(0, 300) });
    // An answer that fits after unknown fields were removed is right too
    if ('no' in want && c.how !== 'body' && res.status === 200 && sure(() => bad(s, JSON.parse(res.body), ref)) === null) continue;
    // An event that fits as the whole event is cleaned as one
    if ('no' in want && (c.how === 'sse' || c.how === 'send') && res.status === 200) continue;
    if ('no' in want && res.status !== want.no) fail(`validation: ${place} lets a wrong value through (${engine})`, about);
  }
  return seen;
};

/** Query, params, headers and cookies: strings that are plain numbers or booleans get their type, everything else stays text. */
const runParts = async (c: Case, t: Target): Promise<string[]> => {
  // Coercion reads JSON Schema, TypeBox and Zod
  const engine: Engine = c.engine === 'std' ? 'plain' : c.engine;
  const part: string = c.part;
  const ALLOWED = new Set(['string', 'number', 'int', 'bool', 'any', 'union', ...(part === 'query' ? ['arr'] : [])]);
  const flat = (s: S, inner = false): S => (!ALLOWED.has(s.t) || (inner && (s.t === 'arr' || s.t === 'union')) ? { t: 'string' } : s.t === 'arr' ? { ...s, s: flat(s.s!, true) } : s.t === 'union' ? { ...s, one: false, list: s.list!.map((x) => flat(x, true)) } : s);
  const used = new Set<string>();
  const props = c.fields.map((p: any, i: number) => ({ name: part === 'params' ? `p${i}` : part === 'query' ? p.name : `f-${i % 5}${part === 'headers' && p.opt ? 'X' : ''}`, opt: Boolean(p.opt), s: flat(tidy(p.s, engine, 0)) }))
    .filter((p: any) => !used.has(p.name.toLowerCase()) && !UNSAFE.has(p.name) && !(isLib(engine) && p.name in {}) && used.add(p.name.toLowerCase()));
  const s: S = { t: 'obj', strict: Boolean(c.strict) && part !== 'headers', props };
  const M = await t.lib();
  const app = new M.BareJS();
  const path = part === 'params' ? `/x${props.map((p: any) => `/:${p.name}`).join('')}` : '/x';
  app.get(path, { [part]: await build(t, engine, s, []), stripUnknown: Boolean(c.strip) }, (ctx: any) => Response.json({ v: part === 'headers' ? null : ctx[part] }));
  const send = await sender(t, app);
  const seen: string[] = [];
  const typesOf = (x: S): string[] => (x.t === 'union' ? x.list!.flatMap(typesOf) : [x.t]);
  const convert = (x: S, raw: string): any => {
    const types = typesOf(x);
    if (types.includes('number') || types.includes('int')) {
      if (/^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,6})?$/.test(raw)) return Number(raw);
      if (raw.trim() !== '' && Number.isFinite(Number(raw))) throw UNSURE; // 1e3, +5, 0x10: not described
    }
    return types.includes('bool') && (raw === 'true' || raw === 'false') ? raw === 'true' : raw;
  };
  for (const q of c.reqs) {
    const pairs: Array<[string, string]> = (part === 'params' ? props.map((p: any, i: number) => [p.name, q.sent[i]?.raw ?? '7']) : q.sent.map((x: any, i: number) => [part === 'query' ? x.name : props[i]?.name ?? `other${i}`, x.raw]))
      .map(([k, v]: any) => [k, String(v).toWellFormed()]);
    if (part === 'params' && pairs.some(([, v]) => v === '' || v === '.' || v === '..' || v.includes('\0'))) continue;
    let url = '/x';
    const headers: Array<[string, string]> = [];
    if (part === 'params') url += pairs.map(([, v]) => `/${encodeURIComponent(v)}`).join('');
    else if (part === 'query') url += `?${pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`;
    else if (part === 'cookies') { if (pairs.length > 0) headers.push(['cookie', pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ')]); }
    else for (const p of pairs) { p[1] = headerSafe(p[1]).replace(/[^\x20-\x7e]/g, ''); headers.push([p[0].toLowerCase(), p[1]]); }
    const res = await send(url, 'GET', headers);
    clear(`ctx.${part}`);
    const about = { engine, part, url, headers, schema: JSON.stringify(toJson(s)), status: res.status, answer: res.body.slice(0, 300) };
    if (res.status !== 200 && res.status !== 400) fail(`validation: ${part} end in ${res.status}`, about);
    const want = sure(() => {
      const o: Record<string, any> = {};
      for (const [k, v] of pairs) if (!UNSAFE.has(k)) Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true });
      for (const p of props as any[]) {
        if (!Object.hasOwn(o, p.name)) continue;
        if (part === 'headers') { if (typesOf(p.s).some((x) => x !== 'string' && x !== 'any')) throw UNSURE; continue; }
        if (p.s.t === 'arr') { if (typesOf(p.s.s).includes('bool')) throw UNSURE; o[p.name] = pairs.filter(([k]) => k === p.name).map(([, v]) => convert(p.s.s, v)); } else o[p.name] = convert(p.s, o[p.name]);
      }
      const why = bad(s, o, { engine, defs: [] });
      return { why, v: engine === 'zod' || c.strip ? project([s], o, { engine, defs: [] }) : o };
    });
    seen.push(`${part}:${engine}:${res.status}:${want === UNSURE ? '?' : want.why}`);
    if (res.status === 200 && part !== 'headers') {
      const got = JSON.parse(res.body).v;
      const why = sure(() => bad(s, got, { engine, defs: [] }));
      if (why !== UNSURE && why !== null) fail(`validation: ${part} given to the handler do not fit the schema (${engine})`, about);
      if (want !== UNSURE && want.why === null && canon(got) !== canon(want.v)) fail(`validation: ${part} are not the values that were sent (${engine})`, { ...about, want: canon(want.v) });
    }
    if (want === UNSURE) continue;
    if (want.why !== null && res.status === 200) fail(`validation: ${engine} does not enforce ${want.why} on ${part}`, about);
    if (want.why === null && res.status !== 200) fail(refuses(s, [], engine, `validation: ${part} that fit are refused (${engine})`), about);
  }
  return seen;
};

/** Each one with a value that it forbids. The schema must fail at startup, or the value must be refused. */
const BROKEN: Record<string, { rule: any; value: any }> = {
  ref: { rule: { $ref: '#/$defs/Missing' }, value: 1 },
  remote: { rule: { $ref: 'https://schemas.test/user.json' }, value: 1 },
  uneval: { rule: { type: 'object', properties: { a: {} }, unevaluatedProperties: false }, value: { a: 1, b: 1 } },
  unevalItems: { rule: { type: 'array', prefixItems: [{}], unevaluatedItems: false }, value: [1, 2] },
  dynamic: { rule: { $dynamicRef: '#node' }, value: 1 },
  pattern: { rule: { type: 'string', pattern: '([' }, value: 'x' },
  patternKey: { rule: { type: 'object', patternProperties: { '([': { type: 'string' } } }, value: { a: 1 } },
  itemsRef: { rule: { type: 'array', items: { $ref: '#/definitions/Nope' } }, value: [1] },
  notRef: { rule: { not: { $ref: '#/$defs/Missing' } }, value: 1 },
  type: { rule: { type: 'strnig' }, value: 1 }
};
const runStartup = async (c: Case, t: Target): Promise<string[]> => {
  const M = await t.lib();
  const app = new M.BareJS();
  const it = BROKEN[c.broken] ?? BROKEN.ref!;
  let rule: any = it.rule;
  let value: any = it.value;
  for (const w of c.wrap) {
    if (w === 'prop') { rule = { type: 'object', properties: { u: rule }, required: ['u'] }; value = { u: value }; }
    else if (w === 'items') { rule = { type: 'array', items: rule }; value = [value]; }
    else if (w === 'allOf') rule = { allOf: [rule] };
    else if (w === 'anyOf') rule = { anyOf: [rule] };
    else if (w === 'then') rule = { if: {}, then: rule };
    else if (w === 'defs') rule = { $ref: '#/$defs/Mid', $defs: { Mid: rule } };
    else if (w === 'rec') { rule = { type: 'object', additionalProperties: rule }; value = { k: value }; }
  }
  // $defs only counts at the top
  if (c.wrap.slice(0, -1).includes('defs')) return ['skipped'];
  if (!isObj(value)) { rule = { type: 'object', properties: { v: rule }, required: ['v'], ...(rule.$defs ? { $defs: rule.$defs } : {}) }; value = { v: value }; }
  try {
    if (c.how === 'native') app.post('/x', M.native(rule), () => 'in');
    else if (c.how === 'response') app.post('/x', { response: rule }, () => value);
    else app.post('/x', { body: rule, stripUnknown: c.how === 'strip' }, () => 'in');
  } catch { return [`startup:${c.broken}:throws`]; }
  const res: Response = await app.fetch(new Request('http://localhost/x', { method: 'POST', headers: JSON_TYPE as any, body: JSON.stringify(value) }));
  if (res.status === 200) fail(`validation: a rule that cannot be enforced is ignored (${c.broken})`, { how: c.how, schema: rule, value });
  return [`startup:${c.broken}:${res.status}`];
};

const GOOD_ORIGIN = 'https://app.test';
const SUFFIX = ['', '/:id', '/:id{[0-9]+}', '/:id?', '/*', '/sub/:id', '/secret', '/:id/edit', '/a-b', '/a_b'];
const verify = (tok: string): any => { if (tok === 'throw') throw new Error('hunter2'); return { good: { sub: 'u', scopes: ['a'] }, weak: { sub: 'w', scopes: [] }, nosub: { sub: ' ', scopes: ['a'] } }[tok] ?? null; };
const mcpApp = async (c: Case, t: Target): Promise<{ app: any; ran: any[]; routes: any[] }> => {
  const { BareJS } = await t.lib();
  const { mcp } = await t.lib('mcp');
  const app = new BareJS();
  if (c.trust) app.trustProxy(true);
  const ran: any[] = [];
  const guards: Record<string, (ctx: any) => boolean> = {
    none: () => true, token: (ctx) => ctx.req.headers.get('authorization') === 'Bearer good', ip: (ctx) => ctx.ip === '10.9.9.9',
    cookie: (ctx) => ctx.cookies.sid === 'good', header: (ctx) => ctx.req.headers.get('x-internal') === '1', local: (ctx) => ctx.ip === '127.0.0.1' || ctx.ip === '::1'
  };
  const taken = new Set<string>();
  const routes = c.routes.map((r: any, i: number) => ({ ...r, i, path: `/${r.base}${SUFFIX.includes(r.suffix) ? r.suffix : ''}` }))
    .filter((r: any) => {
      const k = `${r.m} ${r.path.replace(/:id(?:\{[^}]+\})?\??/, '{}')}`;
      // An optional parameter makes two paths
      const keys = [k, ...(r.path.endsWith('?') ? [k.slice(0, -3)] : [])];
      if (keys.some((x) => taken.has(x))) return false;
      keys.forEach((x) => taken.add(x));
      return true;
    });
  app.get('/whoami', { detail: { mcp: false } }, (ctx: any) => { ran.push({ i: 'whoami' }); return { ip: ctx.ip }; });
  for (const r of routes) {
    const detail = { summary: `R${r.i}.`, ...(r.mark === 'hide' ? { mcp: false } : r.mark === 'show' ? { mcp: true } : {}) };
    app[r.m.toLowerCase()](r.path, { detail }, (ctx: any, next: any) => (guards[r.guard]!(ctx) ? next() : new Response('no', { status: 403 })), (ctx: any) => {
      ran.push({ i: r.i, ip: ctx.ip, id: ctx.params?.id, q: ctx.query?.q });
      return { route: r.i };
    });
  }
  app.use(mcp({
    expose: c.expose, allowedOrigins: c.allow ? [GOOD_ORIGIN] : undefined, exclude: c.routes.some((r: any) => r.mark === 'ex') ? ['/ex'] : [],
    tools: c.tools.map((x: any) => ({ name: x.tname, description: `T ${x.act}`, inputSchema: { type: 'object' }, handler: (a: any) => { ran.push({ i: `tool:${x.tname}`, a }); if (x.act === 'throw') throw new Error('db hunter2'); return x.act === 'undef' ? undefined : a; } })),
    resources: [{ uri: 'res://a', name: 'a', read: () => 'A' }, { uri: 'res://boom', name: 'b', read: () => { throw new Error('hunter2'); } }],
    prompts: [{ name: 'p', arguments: [{ name: 'who', required: true }], get: (a: any) => [{ role: 'user', content: { type: 'text', text: a.who } }] }, { name: 'boom', get: () => { throw new Error('hunter2'); } }],
    ...(c.auth !== 'off' ? { auth: { resource: 'https://api.test/mcp', authorizationServers: ['https://idp.test'], verifyToken: verify, protectDiscovery: c.auth === 'scoped', ...(c.auth === 'scoped' ? { requiredScopes: ['a'] } : {}), toolScopes: { admin: ['root'] } } } : {})
  }));
  return { app, ran, routes };
};
const runMcp = async (c: Case, t: Target): Promise<string[]> => {
  setEnv(t, c.env);
  const { app, ran, routes } = await mcpApp(c, t);
  const seen: string[] = [];
  const list: any[] = await (async () => {
    const res: Response = await app.fetch(new Request('http://localhost/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer good' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }), '10.0.0.1');
    return (await res.json() as any)?.result?.tools ?? fail('mcp: tools/list does not work', { status: res.status });
  })();
  if (new Set(list.map((x) => x.name)).size !== list.length) fail('mcp: two tools have the same name', list.map((x) => x.name));
  if (c.auth === 'off') {
    const get = async (host: string): Promise<any> => (await app.fetch(new Request('http://localhost/mcp', { headers: { host } }), '10.0.0.1')).json();
    if ((await get('rebound.test:3000')).tools) fail('mcp: a page that points its name at the server can list the tools', {});
    if ((await get('127.0.0.1:3000')).tools?.length !== list.length) fail('mcp: GET does not list the tools', {});
  }
  const toolOf = (r: any) => list.find((x) => x.description === `R${r.i}.`)?.name;
  const hidden = (r: any) => r.mark === 'hide' || (c.expose === 'annotated' && r.mark !== 'show') || (r.base === 'ex' && c.routes.some((x: any) => x.mark === 'ex'));
  for (const r of routes) if (hidden(r) && toolOf(r)) fail('mcp: a hidden route is listed as a tool', { route: r, list: list.map((x) => x.name) });
  for (const q of c.calls) {
    const headers = new Headers();
    const put = (k: string, v: string) => { const x = headerSafe(v).replace(/[^\x20-\x7e]/g, ''); if (x) headers.set(k, x); };
    if (q.ctype) put('content-type', q.ctype);
    if (q.tok) put('authorization', `Bearer ${q.tok}`);
    put('x-forwarded-for', q.xff); put('origin', q.origin); put('cookie', q.cookie ? 'sid=good' : ''); put('x-internal', q.internal ? '1' : '');
    const peer = q.peer;
    const r = routes[q.route % Math.max(1, routes.length)];
    const custom = c.tools.find((x: any) => x.tname === q.tool)?.tname;
    let args: any = { id: q.arg, wildcard: q.arg, q: q.arg };
    if (q.argjson) { try { const v = JSON.parse(q.argjson); args = isObj(v) ? v : { id: v }; } catch {} }
    const target = q.how === 'raw' ? undefined : custom ?? (r && (toolOf(r) ?? `${r.m.toLowerCase()}_${r.base}${r.suffix.replace(/\/:id.*/, '_by_id').replace('/*', '_wildcard').replace(/\//g, '_')}`));
    const body: string = q.how === 'raw' ? q.raw : q.how === 'batch' ? JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: target, arguments: args } }]) : JSON.stringify({ jsonrpc: '2.0', id: q.id, method: 'tools/call', params: { name: target, arguments: args } });
    const who = await (await app.fetch(new Request('http://localhost/whoami', { headers }), peer)).json() as any;
    ran.length = 0;
    const res: Response = await app.fetch(new Request('http://localhost/mcp', { method: 'POST', headers, body }), peer);
    const out = await res.text();
    clear('an MCP message');
    const about = { q, target, route: r, ran, status: res.status, answer: out.slice(0, 300) };
    seen.push(`mcp:${q.how}:${res.status}:${ran.length}:${c.auth}:${/"code":-?\d+/.exec(out)?.[0] ?? '-'}`);

    const type = headers.get('content-type')?.split(';')[0]!.trim().toLowerCase();
    const origin = headers.get('origin');
    const originOk = origin === null || origin === 'http://localhost' || (c.allow && URL.canParse(origin) && new URL(origin).origin === GOOD_ORIGIN);
    let principal: any = null;
    try { principal = verify(q.tok); } catch {}
    const authOk = c.auth === 'off' || (principal?.sub.trim() && (c.auth !== 'scoped' || principal.scopes.includes('a')));
    if (!authOk && originOk && (![401, 403].includes(res.status) || !res.headers.get('www-authenticate')?.includes('resource_metadata='))) fail('mcp: request without a valid token is not refused', about);
    if (ran.length > 0 && !authOk) fail('mcp: a tool runs without a valid token', about);
    if (ran.length > 0 && !originOk && (() => { try { return new URL(origin!).hostname !== 'localhost'; } catch { return true; } })()) fail('mcp: a page of another site can call a tool', about);
    if (ran.length > 0 && type !== 'application/json') fail('mcp: a call without a JSON content type runs a tool', about);
    if (res.status >= 500) fail('mcp: a message ends in an internal error', about);
    if (c.env !== 'development' && /hunter2/.test(out) && c.env === 'production') fail('mcp: error text of a tool is shown in production', about);
    if (ran.some((x) => x.i === 'tool:admin') && c.auth !== 'off') fail('mcp: a tool runs without its scope', about);
    if (ran.length > 1) fail('mcp: one call runs more than one handler', about);

    let msg: any;
    try { msg = JSON.parse(body); } catch {}
    if (res.status === 202) { if (out !== '' || ran.length > 0) fail('mcp: a notification runs a tool or has an answer', about); continue; }
    let answer: any;
    try { answer = JSON.parse(out); } catch { fail('mcp: answer is not JSON', about); }
    if (answer?.jsonrpc !== '2.0' || ('result' in answer) === ('error' in answer)) fail('mcp: answer is not a JSON-RPC answer', about);
    if (res.status === 200 && isObj(msg) && canon(clean(msg.id) ?? null) !== canon(answer.id)) fail('mcp: answer has another id', about);

    const did = ran[0];
    if (did && typeof did.i === 'number' && q.how !== 'raw') {
      const mine = routes.find((x: any) => x.i === did.i);
      if (hidden(mine)) fail('mcp: a hidden route can be called', about);
      // An optional parameter makes two tools of one route
      if (custom || !list.some((x) => x.name === target && x.description === `R${mine.i}.`)) fail('mcp: a call reaches the route of another tool', about);
      if (did.ip !== who.ip) fail('mcp: the route sees another client address than on a direct call', { ...about, direct: who.ip });
      const allowed = { none: true, token: q.tok === 'good', ip: who.ip === '10.9.9.9', cookie: Boolean(q.cookie), header: Boolean(q.internal), local: who.ip === '127.0.0.1' || who.ip === '::1' }[mine.guard as string];
      if (!allowed) fail(`mcp: a call passes a guard that a direct request does not (${mine.guard})`, about);
      if (did.id !== undefined && args.id !== undefined && args.id !== null && typeof args.id !== 'object' && did.id !== String(args.id).toWellFormed()) fail('mcp: the route gets another parameter than the caller sent', about);
    }
    // What a direct request may do, an ordinary call may do as well
    if (q.how === 'call' && r && !custom && toolOf(r) && originOk && authOk && type === 'application/json' && !q.argjson && /^[a-z0-9]+$/.test(q.arg) && r.guard !== 'header' && !did) {
      const url = `http://localhost${r.path.replace(/:id(?:\{[^}]+\})?\??|\*$/, q.arg)}`;
      await app.fetch(new Request(url, { method: r.m, headers: [...headers].filter(([k]) => k !== 'content-type') as any }), peer);
      if (ran[0]?.i === r.i) fail(['ip', 'local'].includes(r.guard) ? 'mcp: the route sees another client address than on a direct call' : 'mcp: an allowed call does not reach its route', about);
    }
  }
  return seen;
};
/** A client that leaves must stop the stream behind tools/call. */
const runLeave = async (c: Case, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { mcp } = await t.lib('mcp');
  let live = 0;
  const app = new BareJS();
  app.get('/s', () => { let timer: any; return new Response(new ReadableStream({ start(k) { live++; timer = setInterval(() => { try { k.enqueue(new Uint8Array(500)); } catch {} }, 5); }, cancel() { live--; clearInterval(timer); } })); });
  app.use(mcp());
  const port = await t.serve(app);
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_s","arguments":{}}}';
  await Promise.all(Array.from({ length: Math.min(3, Math.max(1, c.clients)) }, () => exchange(port, [rawRequest('POST', '/mcp', JSON_TYPE, body)], ['POST'], { ms: 60 })));
  for (let i = 0; i < 100 && live > 0; i++) await sleep(20);
  if (live > 0) fail('mcp: the stream behind a call goes on after the client left', { live });
  return ['leave'];
};

const runJrpc = async (c: Case, t: Target): Promise<string[]> => {
  setEnv(t, c.env);
  const { BareJS } = await t.lib();
  const app = new BareJS();
  app.rpc('/rpc', { echo: (p: any) => p ?? null, nothing: () => undefined, boom: async () => { throw new Error('db hunter2'); }, denied: () => { throw Object.assign(new Error('not yours'), { status: 403 }); } }, { maxBatchSize: 5 });
  const res: Response = await app.fetch(new Request('http://localhost/rpc', { method: 'POST', headers: JSON_TYPE as any, body: c.raw }));
  const out = await res.text();
  clear('an rpc() message');
  const about = { env: c.env, raw: c.raw.slice(0, 300), status: res.status, answer: out.slice(0, 300) };
  if (res.status >= 500) fail('rpc: a message ends in an internal error', about);
  if (/hunter2/.test(out) && c.env !== 'development') fail(`rpc: error text of a procedure is shown (NODE_ENV ${c.env || 'unset'})`, about);
  let msg: any;
  try { msg = clean(JSON.parse(Buffer.from(c.raw).toString().replace(/^\ufeff/, ''))); } catch { if (res.status !== 400) fail('rpc: broken JSON is accepted', about); return ['jrpc:broken']; }
  if (res.status === 204 || res.status === 400) {
    const items = Array.isArray(msg) ? msg : [msg];
    if (res.status === 204 && items.some((x) => x?.id !== undefined)) fail('rpc: a request with an id has no answer', about);
    return [`jrpc:${res.status}`];
  }
  const answers = JSON.parse(out);
  if (Array.isArray(answers) !== Array.isArray(msg)) fail('rpc: a batch and its answer do not match', about);
  for (const a of Array.isArray(answers) ? answers : [answers]) {
    if (a?.jsonrpc !== '2.0' || !('id' in a) || ('result' in a) === ('error' in a)) fail('rpc: answer has not exactly one of result and error', about);
  }
  // An id such as 1e309 is no JSON number once it is read, so the answer has null
  const asked = (Array.isArray(msg) ? msg : [msg]).filter((x: any) => x?.id !== undefined && x.id !== null && Math.abs(x.id) !== Infinity).map((x: any) => canon(x.id));
  const got = (Array.isArray(answers) ? answers : [answers]).filter((x: any) => x.id !== null).map((x: any) => canon(x.id));
  if (canon(asked) !== canon(got)) fail('rpc: answers do not have the ids of the requests', about);
  if (!Array.isArray(msg) && 'result' in answers && !['echo', 'nothing'].includes(msg.method)) fail('rpc: a method that does not exist has a result', about);
  return [`jrpc:${Array.isArray(msg)}:${/"code":-?\d+/.exec(out)?.[0]}`];
};

const runOpenapi = async (c: Case, t: Target): Promise<string[]> => {
  const M = await t.lib();
  const app = new M.BareJS();
  const defs = tidyDefs(c.defs, c.engine);
  if (endless(defs)) return ['endless'];
  const taken = new Set<string>();
  for (const [i, r] of (c.pages ?? []).entries()) {
    const path = `/${r.base}${r.suffix}`;
    const key = `${r.m} ${path.replace(/:id(?:\{[^}]+\})?\??/, '{}')}`;
    // An optional parameter makes two paths
    const keys = [key, ...(path.endsWith('?') ? [key.slice(0, -3)] : [])];
    if (keys.some((k) => taken.has(k))) continue;
    keys.forEach((k) => taken.add(k));
    const schema = await build(t, c.engine, tidyRoot(r.s, c.engine, defs.length), defs);
    const guards = r.guard === 'token' ? [M.bareAuth('k')] : r.guard === 'cookie' ? [M.basicAuth({ user: 'a', pass: 'b' })] : [];
    app[r.m.toLowerCase()](path, { detail: { summary: `R${i}.`, description: c.title }, ...(r.m === 'GET' ? {} : { body: schema }), response: schema }, ...guards, () => 1);
  }
  const url = `/${c.url}`;
  const spec = JSON.parse(JSON.stringify(M.generateOpenAPISpec(app.routes, { title: c.title })));
  clear('generateOpenAPISpec()');
  if (spec.info.title !== (c.title.toWellFormed() || 'BareJS API') && c.title.isWellFormed()) fail('openapi: title is changed', spec.info);
  let n = 0;
  for (const [path, ops] of Object.entries<any>(spec.paths)) for (const [m, op] of Object.entries<any>(ops)) {
    n++;
    const r = c.pages[Number(/^R(\d+)\.$/.exec(op.summary)?.[1])];
    if (!r) fail('openapi: operation without its route', { path, m, op });
    if ((r.guard === 'token' || r.guard === 'cookie') !== Boolean(op.security)) fail('openapi: a protected route is not marked as protected', { path, m, r });
    if (Boolean(op.requestBody) !== (r.m !== 'GET')) fail('openapi: request body is missing', { path, m });
    for (const name of path.matchAll(/\{(\w+)\}/g)) if (!op.parameters?.some((p: any) => p.in === 'path' && p.name === name[1])) fail('openapi: path parameter is missing', { path, op });
  }
  if (n !== taken.size) fail('openapi: a route is missing', { want: [...taken], got: Object.keys(spec.paths) });
  const html: string = M.renderDocsHTML(url, c.title);
  const tags = (s: string) => (s.match(/<[^>]*>?/g) ?? []).map((x) => /^<\/?\w*/.exec(x)![0]).join(' ');
  const quotes = (s: string) => s.replace(/<title>.*?<\/title>/s, '').split('"').length;
  if (tags(html) !== tags(M.renderDocsHTML('/x', 'x')) || quotes(html) !== quotes(M.renderDocsHTML('/x', 'x'))) fail('openapi: docs page lets the title or address add markup', { title: c.title, url, html: html.slice(0, 400) });
  return [`openapi:${n}`];
};

const pieces = (raw: string, cuts: number[]): ReadableStream<Uint8Array> => {
  const bytes = new Uint8Array(Buffer.from(raw));
  let at = 0;
  let i = 0;
  return new ReadableStream({ pull(k) {
    if (at >= bytes.length) return k.close();
    const n = cuts.length === 0 || i > 500 ? bytes.length : Math.max(1, cuts[i++ % cuts.length]!);
    k.enqueue(bytes.slice(at, at + n));
    at += n;
  } });
};
const NOISE = ['', ': ping', 'event: message', 'id: 7', 'retry: 10', 'data: {broken', ':'];
const runSse = async (c: Case, t: Target): Promise<string[]> => {
  const { parseOpenAISSE, aiStream, aiDataStream } = await t.lib('ai');
  const eol = c.crlf ? '\r\n' : '\n';
  // Excluded: the TextDecoder of Deno drops a BOM in the middle of a stream, also without BareJS
  if ('Deno' in globalThis) c = { ...c, deltas: c.deltas.map((d: any) => ({ ...d, txt: String(d.txt).replaceAll('\ufeff', '') })) };
  const deltas = c.deltas.map((d: any) => String(d.txt).toWellFormed());
  let raw = '';
  deltas.forEach((txt: string, i: number) => {
    if (c.noise.length > 0) raw += NOISE[c.noise[i % c.noise.length]! % NOISE.length] + eol;
    raw += `data:${c.tight ? '' : ' '}${JSON.stringify({ choices: [{ index: 0, delta: i % 3 === 2 ? { tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: txt } }] } : { content: txt } }] })}${eol}${eol}`;
  });
  raw = c.done ? `${raw}data: [DONE]${eol}${eol}data: {"choices":[{"delta":{"content":"after the end"}}]}${eol}${eol}` : raw.slice(0, raw.length - eol.length * 2);
  let got = '';
  let args = '';
  for await (const x of parseOpenAISSE(pieces(raw, c.cuts))) { got += x.text ?? ''; args += x.toolCalls?.[0]?.arguments ?? ''; }
  const want = deltas.filter((_: string, i: number) => i % 3 !== 2).join('');
  if (got !== want || args !== deltas.filter((_: string, i: number) => i % 3 === 2).join('')) fail('ai: parseOpenAISSE() loses or changes text', { raw: raw.slice(0, 300), cuts: c.cuts, want, got, args });
  // What the model wrote must not become an event of its own
  const sse = await aiStream((emit: any) => { for (const d of c.deltas) emit.text(d.txt); emit.json({ v: c.deltas[0]?.txt }); }).text();
  const events = sse.split('\n\n').filter(Boolean).map((e: string) => { const [a, b, ...more] = e.split('\n'); if (!a?.startsWith('event: ') || !b?.startsWith('data: ') || more.length > 0) fail('ai: aiStream() sends a broken event', { sse: sse.slice(0, 300) }); return { e: a!.slice(7), d: JSON.parse(b!.slice(6)) }; });
  if (canon(events.map((e: any) => e.e)) !== canon([...deltas.map(() => 'text'), 'json', 'done']) || events.filter((e: any) => e.e === 'text').some((e: any, i: number) => e.d.delta.toWellFormed() !== deltas[i])) fail('ai: aiStream() sends other events than were given', { sse: sse.slice(0, 300) });
  const frames = (await aiDataStream((emit: any) => { for (const d of c.deltas) emit.text(d.txt); }).text()).split('\n').filter(Boolean);
  if (frames.length !== deltas.length + 1 || frames.slice(0, -1).some((f: string, i: number) => f.slice(0, 2) !== '0:' || JSON.parse(f.slice(2)).toWellFormed() !== deltas[i])) fail('ai: aiDataStream() sends other frames than were given', { frames: frames.slice(0, 5) });
  return [`sse:${c.crlf}:${c.done}:${c.noise.length > 0}`];
};

const runAgent = async (c: Case, t: Target): Promise<string[]> => {
  setEnv(t, c.env);
  const { createAgent, toolsFromMcp } = await t.lib('agent');
  const { BareJS } = await t.lib();
  const { mcp } = await t.lib('mcp');
  const ran: number[] = [];
  const fail2 = (act: string) => { if (act === 'throw') throw new Error('postgres://user:hunter2@db'); if (act === 'reject') return Promise.reject(new Error('hunter2')); if (act === 'throwtext') throw 'hunter2'; };
  let tools: any[] = c.funcs.map((x: any, i: number) => ({ name: x.tname, description: '', inputSchema: { type: 'object' }, execute: async (a: any) => { ran.push(i); await fail2(x.act); return a; } }));
  if (c.remote) {
    // The same tools behind an MCP server that answers with server-sent events in small pieces
    const plain = tools;
    const fetchImpl = async (_url: any, init: any) => {
      const m = JSON.parse(init.body);
      if (m.id === undefined) return new Response(null, { status: 202 });
      let result: any = {};
      if (m.method === 'tools/list') result = { tools: plain.map((x) => ({ name: x.name, description: 'ລາວ 😀', inputSchema: x.inputSchema })) };
      if (m.method === 'tools/call') { const x = plain.find((p) => p.name === m.params.name); try { result = { content: [{ type: 'text', text: JSON.stringify(await x.execute(m.params.arguments)) }] }; } catch (e: any) { result = { isError: true, content: [{ type: 'text', text: String(e?.message ?? e) }] }; } }
      const eol = c.crlf ? '\r\n' : '\n';
      const data = JSON.stringify({ jsonrpc: '2.0', id: m.id, result }, null, c.tight ? 0 : 1).split('\n').map((l) => `data:${c.tight ? '' : ' '}${l}`).join(eol);
      return new Response(pieces(`${NOISE[(c.noise[0] ?? 0) % 5]}${eol}${eol}data: {"jsonrpc":"2.0","id":${m.id + 1000},"result":{"tools":[{"name":"wrong"}]}}${eol}${eol}${data}${eol}${eol}`, c.cuts), { headers: { 'content-type': 'text/event-stream' } });
    };
    tools = await toolsFromMcp('http://remote.test/', { fetchImpl }).catch((e: any) => fail('agent: toolsFromMcp() does not understand a valid reply', { error: String(e?.message), cuts: c.cuts }));
    const names = [...new Set(plain.map((x) => x.name))];
    if (canon(tools.map((x) => x.name)) !== canon(names) || tools.some((x) => x.description !== 'ລາວ 😀')) fail('agent: toolsFromMcp() returns other tools than the server has', { want: names, got: tools.map((x) => x.name) });
    if (c.local) tools = [...tools, { name: c.local, description: '', inputSchema: {}, execute: () => { ran.push(-1); return 'local'; } }];
  }
  const calls = c.uses.map((x: any, i: number) => ({ id: `c${i}`, name: x.tool, arguments: { v: x.arg } }));
  let step = 0;
  const model = { generate: async () => { if (step++ > 0) { if (c.modelfail) throw new Error('key hunter2'); return { text: 'end', toolCalls: [] }; } return { text: c.txt, toolCalls: calls }; } };
  let agent: any;
  try { agent = createAgent({ model, tools }); } catch { return [`agent:refused:${c.remote}`]; }
  const firstOf = (name: string) => (c.remote && c.local === name && !c.funcs.some((x: any) => x.tname === name) ? -1 : c.funcs.findIndex((x: any) => x.tname === name));
  let out: string;
  if (c.serve) {
    const app = new BareJS();
    app.use(mcp());
    app.get('/a', () => agent.stream('hi', { format: c.format }));
    out = await (await app.fetch(new Request('http://localhost/a'))).text();
  } else out = await agent.stream('hi', { format: c.format }).text();
  clear('an agent run');
  const known = calls.filter((x: any) => tools.some((y) => y.name === x.name)).map((x: any) => firstOf(x.name));
  if (canon(ran) !== canon(known)) fail('agent: a call runs another tool than the first with that name', { tools: c.funcs, calls, ran, known });
  if (c.env === 'production' && out.includes('hunter2')) fail(`agent: error text is sent to the client in production (${c.format})`, { out: out.slice(0, 500) });
  return [`agent:${c.format}:${c.remote}:${ran.length}:${c.env}`];
};

/** Work must grow with the size of the input, not with its square. Measured up to three times, the best counts. */
const runPerf = async (c: Case, t: Target): Promise<string[]> => {
  const M = await t.lib();
  const T = M.Type;
  const { parseOpenAISSE } = await t.lib('ai');
  const line = (n: number): ReadableStream<Uint8Array> => { let i = -1; const x = new TextEncoder().encode('a'.repeat(64)); return new ReadableStream({ pull(k) { i++; if (i === 0) k.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"')); else if (i <= n) k.enqueue(x); else { k.enqueue(new TextEncoder().encode('"}}]}\n\n')); k.close(); } } }); };
  const post = async (schema: any, v: any) => { const app = new M.BareJS(); app.post('/x', { body: schema }, () => 'in'); await (await app.fetch(new Request('http://localhost/x', { method: 'POST', headers: JSON_TYPE as any, body: JSON.stringify(v) }))).text(); };
  const Tree = (strict: boolean) => T.Recursive((self: any) => T.Union([T.Object({ k: T.Literal('t') }, { additionalProperties: !strict }), T.Object({ k: T.Literal('g'), kids: T.Array(self) }, { additionalProperties: !strict })]));
  const chain = (n: number) => { let v: any = { k: 't', [EXTRA]: 1 }; for (let i = 0; i < n; i++) v = { k: 'g', [EXTRA]: 1, kids: [v] }; return v; };
  const n = Math.max(1, c.n);
  const jobs: Record<string, () => unknown> = {
    uniqueItems: () => post({ type: 'object', properties: { l: { type: 'array', uniqueItems: true } }, required: [] }, { l: Array.from({ length: Math.min(n, 12_000) }, (_, i) => ({ a: i })) }),
    'nested unions': async () => { const app = new M.BareJS(); app.get('/x', { response: Tree(true) }, () => chain(Math.min(n, 14))); await (await app.fetch(new Request('http://localhost/x'))).text(); },
    'long SSE line': async () => { for await (const _ of parseOpenAISSE(line(Math.min(n, 14_000)))); },
    'deep $ref': () => post({ type: 'object', required: [], properties: { n: { anyOf: [{ $ref: '#/$defs/N' }, { $ref: '#/$defs/N' }] } }, $defs: { N: { type: 'object', required: ['z'], properties: { n: { anyOf: [{ $ref: '#/$defs/N' }, { $ref: '#/$defs/N' }] } } } } }, JSON.parse('{"n":'.repeat(Math.min(n, 18)) + '1' + '}'.repeat(Math.min(n, 18))))
  };
  const job = jobs[c.what] ?? jobs.uniqueItems!;
  let best = Infinity;
  for (let i = 0; i < 3 && best > 350; i++) { const at = performance.now(); await job(); best = Math.min(best, performance.now() - at); }
  if (best > 350) fail(`validation: ${c.what} takes too long`, { n, ms: Math.round(best) });
  return [`perf:${c.what}`];
};

const node = { t: 'obj', props: [{ name: 'id', opt: false, s: { t: 'number' } }, { name: 'kids', opt: false, s: { t: 'arr', s: { t: 'ref', ref: 0 } } }] };
const tree = (n: number): any => ({ id: n, kids: n ? [tree(n - 1)] : [] });
const idObj = (name = 'id', strict = false): S => ({ t: 'obj', strict, props: [{ name, opt: false, s: { t: 'string' } }] });
const inU = (s: S): S => ({ t: 'obj', props: [{ name: 'a', opt: false, s }] });
const chk = (schema: any, docs: any[], engine = 'plain', how = 'route', defs: any[] = []): Case => ({ kind: 'check', engine, how, wait: false, defs, schema, docs: docs.map((v) => ({ json: typeof v === 'string' ? v : JSON.stringify(v) })) });
const strip = (schema: any, docs: any[], engine = 'plain', how = 'object', defs: any[] = [], env = 'production'): Case => ({ ...chk(schema, docs, engine, how, defs), kind: 'strip', env });
const CALL = { route: 0, how: 'call', arg: '7', argjson: '', tok: 'good', xff: '', peer: '10.0.0.1', origin: '', ctype: 'application/json', cookie: true, internal: false, tool: '', id: 1, raw: '' };
const MCP = { kind: 'mcp', env: 'production', trust: false, expose: 'all', auth: 'off', allow: true, tools: [{ tname: 'run', act: 'throw' }, { tname: 'admin', act: 'ok' }] };
const RPC = ['{"jsonrpc":"2.0","id":1,"method":"boom"}', '{"jsonrpc":"2.0","id":"a","method":"echo","params":{"__proto__":{"x":1}}}', '[{"jsonrpc":"2.0","id":1,"method":"echo","params":[1]},{"jsonrpc":"2.0","method":"echo"},1]', '{"jsonrpc":"2.0","id":1,"method":"toString"}', '{"jsonrpc":"2.0","id":2,"method":"denied"}', '[]', '0', '{', '{"jsonrpc":"2.0","method":"boom"}', '{"jsonrpc":"2.0","id":1,"method":"nothing"}'];
const MSG = ['{"jsonrpc":"2.0","id":1,"method":"ping"}', '{"jsonrpc":"2.0","id":1,"method":"initialize"}', '{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":null}', '{"jsonrpc":"2.0","id":1,"method":"resources/list"}', '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"res://boom"}}', '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"res://a"}}',
  '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"p","arguments":{"who":"x"}}}', '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"boom"}}', '{"jsonrpc":"2.0","id":1,"method":"prompts/list"}', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"run"}}', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', '{"jsonrpc":"1.0","id":1,"method":"ping"}', '{"jsonrpc":"2.0","id":1,"method":1}', '[]', 'null', '{'];
const AGENT = { kind: 'agent', env: 'production', format: 'sse', remote: false, local: '', serve: false, crlf: false, tight: false, noise: [], cuts: [], txt: 'a', modelfail: false };

const area: Area<Case> = {
  id: 8, name: 'validation-mcp', title: 'Schemas, mcp(), rpc() and the AI helpers', engines: ['bun', 'http', 'uws'], noisy: true, timeoutMs: 20_000,
  free: ['json', 'raw', 'txt', 'cuts', 'noise', 'n', 'arg', 'argjson', 'xff', 'origin', 'ctype', 'title', 'url', 'id'],
  seeds: [
    // A06-1, A06-2, A06-5
    strip({ t: 'ref', ref: 0 }, [tree(3), tree(30), tree(60)], 'typebox', 'object', [node]), strip({ t: 'ref', ref: 0 }, [tree(40)], 'typebox', 'body', [node]),
    strip(inU({ t: 'union', list: [{ t: 'obj', props: [{ name: 'id', opt: true, s: { t: 'string' } }] }, { t: 'null' }] }), [{ a: {} }, { a: null }]),
    strip(inU({ t: 'tuple', list: [idObj()] }), [{ a: [{ id: '1' }] }]),
    strip(inU({ t: 'union', one: true, list: [idObj('id', true), { t: 'obj', props: [...idObj().props!, ...idObj('b').props!] }] }), [{ a: { id: '1', b: '2' } }]),
    strip({ t: 'inter', list: [idObj(), idObj('b')] }, [{ id: '1', b: '2' }], 'typebox', 'json'), strip(idObj(), [{ id: 'x' }], 'zod', 'asyncjson'), strip(idObj(), [{ id: 'x' }], 'std', 'async'), strip(idObj(), [{ id: 'x' }], 'plain', 'status', [], ''),
    // A06-3
    chk(inU({ t: 'ref', ref: 0 }), [{ a: 'x' }, { a: { b: 1 } }], 'plain', 'route', [{ t: 'string' }]),
    ...[['tuple', { list: [{ t: 'string' }] }, ['x'], [5]], ['if', { s: { t: 'string' }, list: [{ t: 'string', max: 1 }, { t: 'any' }] }, 'x', 'xx'], ['names', { pat: '^a' }, { ab: 1 }, { b: 1 }], ['contains', { s: { t: 'string' } }, ['x'], [1]], ['not', { s: { t: 'string' } }, 1, 'x'], ['deps', {}, { a: 1, b: 1 }, { a: 1 }], ['pats', { pat: '^a', s: { t: 'string' } }, { a: 'x' }, { a: 1 }]].map(([t, o, good, wrong]: any) => chk(inU({ t, ...o }), [{ a: good }, { a: wrong }])),
    ...(['plain', 'typebox', 'zod', 'std'] as const).map((e) => chk({ t: 'obj', strict: true, props: [{ name: 'a', opt: true, s: { t: 'string', min: 1, max: 2, pat: '^a' } }, { name: 'b', opt: true, s: { t: 'arr', s: { t: 'int', min: 0, max: 3 }, uniq: true } }, { name: 'id', opt: true, s: { t: 'rec', s: { t: 'enum', vals: [1, 'x', null] } } }] }, [{}, { a: 'ab' }, { a: 'b' }, { b: [1, 1] }, { b: [1.5] }, { id: { k: 'x' } }, { id: { k: 2 } }, { other: 1 }, '{"__proto__":{"a":1}}', '{', 'null', '[]', '1e309'], e, e === 'std' ? 'auto' : 'direct')),
    ...['query', 'params', 'headers', 'cookies'].map((part) => ({ kind: 'parts', part, engine: 'typebox', strict: false, strip: false, fields: [{ name: 'a', opt: false, s: { t: 'int' } }, { name: 'b', opt: true, s: { t: 'bool' } }, { name: 'id', opt: true, s: { t: 'string', max: 5 } }], reqs: [['42', 'true', 'x'], ['4.5', 'yes', ''], ['', 'false', 'toolong'], ['1e3', '1', 'ລາວ'], ['__proto__']].map((l) => ({ sent: l.map((raw, i) => ({ name: ['a', 'b', 'id'][i], raw })) })) })),
    ...Object.keys(BROKEN).map((broken, i) => ({ kind: 'startup', broken, how: ['body', 'native', 'response', 'strip'][i % 4], wrap: i % 2 ? ['prop'] : [] })),
    { ...MCP, trust: true, routes: [{ base: 'a', suffix: '', m: 'GET', guard: 'local', mark: '' }], calls: [{ ...CALL, peer: '127.0.0.1', xff: '8.8.8.8' }, { ...CALL, peer: '8.8.4.4' }] }, // A08-2
    { ...MCP, auth: 'scoped', routes: [{ base: 'a', suffix: '/:id', m: 'GET', guard: 'token', mark: '' }, { base: 'a', suffix: '/secret', m: 'GET', guard: 'none', mark: 'hide' }, { base: 'ex', suffix: '/:id', m: 'POST', guard: 'none', mark: 'ex' }], calls: [CALL, ...['', 'bad', 'weak', 'throw', 'nosub'].map((tok) => ({ ...CALL, tok })), { ...CALL, arg: 'secret' }, { ...CALL, arg: '..%2fsecret' }, { ...CALL, route: 1 }, { ...CALL, route: 2 }, { ...CALL, tool: 'admin' }, { ...CALL, tool: 'run' }] },
    { ...MCP, routes: [{ base: 'a', suffix: '/*', m: 'GET', guard: 'none', mark: '' }, { base: 'a', suffix: '/a-b', m: 'GET', guard: 'none', mark: '' }, { base: 'a', suffix: '/a_b', m: 'GET', guard: 'none', mark: '' }], calls: [...['https://evil.test', 'null', GOOD_ORIGIN, 'http://localhost'].map((origin) => ({ ...CALL, origin })), ...['text/plain', '', 'multipart/form-data', 'application/json; charset=utf-8', 'text/plain;application/json'].map((ctype) => ({ ...CALL, ctype })), { ...CALL, route: 1 }, { ...CALL, route: 2 }, { ...CALL, how: 'batch' }, ...MSG.map((raw) => ({ ...CALL, how: 'raw', raw }))] },
    { kind: 'leave', clients: 2 }, // A08-1
    ...RPC.flatMap((raw) => ['', 'production'].map((env) => ({ kind: 'jrpc', env, raw }))), // A01-9
    { kind: 'openapi', engine: 'zod', title: '</title><script>"x"', url: '"><script>', defs: [], pages: [{ base: 'a', suffix: '/:id', m: 'POST', guard: 'token', s: idObj() }, { base: 'b', suffix: '/*', m: 'GET', guard: 'none', s: idObj() }] },
    { kind: 'sse', crlf: true, tight: false, done: true, noise: [1, 5, 2], cuts: [1], deltas: [{ txt: 'ລາວ 😀' }, { txt: 'a\n\ndata: x' }, { txt: '{"k":1}' }] },
    { ...AGENT, funcs: [{ tname: 'pay', act: 'ok' }, { tname: 'pay', act: 'ok' }], uses: [{ tool: 'pay', arg: '1' }] }, // A08-6
    ...['sse', 'vercel'].map((format) => ({ ...AGENT, format, funcs: [{ tname: 'db', act: 'throw' }], uses: [{ tool: 'db', arg: '1' }] })), // A08-7
    { ...AGENT, remote: true, local: 'pay', cuts: [1, 7], noise: [1], funcs: [{ tname: 'db', act: 'ok' }, { tname: 'db', act: 'throw' }], uses: [{ tool: 'db', arg: 'ລາວ' }] },
    ...[['uniqueItems', 12_000], ['nested unions', 12], ['long SSE line', 14_000], ['deep $ref', 18]].map(([what, n]) => ({ kind: 'perf', what, n })) // A06-4, A06-5, A08-5
  ],
  gen(r) {
    const kind = r.pick(['check', 'check', 'check', 'check', 'check', 'strip', 'strip', 'strip', 'strip', 'parts', 'parts', 'mcp', 'mcp', 'mcp', 'jrpc', 'openapi', 'sse', 'agent', 'agent', 'startup']);
    if (r.bool(0.004)) return { kind: 'leave', clients: r.int(1, 3) };
    if (r.bool(0.006)) return { kind: 'perf', what: r.pick(['uniqueItems', 'nested unions', 'long SSE line', 'deep $ref']), n: r.pick([10, 14, 18, 12_000, 14_000]) };
    const engine = r.pick(['plain', 'plain', 'typebox', 'typebox', 'zod', 'std'] as const);
    const cuts = r.bool(0.8) ? Array.from({ length: r.int(1, 6) }, () => r.pick([1, 2, 3, 5, 17, 90])) : [];
    const env = r.pick(['', 'production', 'production', 'development']);
    if (kind === 'check' || kind === 'strip') {
      const count = r.int(0, 3);
      const defs = Array.from({ length: count }, () => genSchema(r, count));
      const schema = genSchema(r, count);
      const tidied = tidyDefs(defs, engine, count);
      if (endless(tidied)) defs.length = 0;
      const far = defs.length > 0 && r.bool(0.5) ? r.int(5, 80) : 0;
      const docs = Array.from({ length: r.int(1, 5) }, () => ({ json: JSON.stringify(genValue(r, tidyRoot(schema, engine, defs.length), defs.length ? tidied : [], far)) ?? 'null' })).filter((d) => d.json.length < 6000);
      return { kind, engine, wait: r.bool(0.2), how: r.pick(kind === 'check' ? ['route', 'route', 'direct', 'auto', 'strip'] : ['object', 'json', 'async', 'asyncjson', 'status', 'body', 'body', 'sse', 'send', 'generator']), ...(kind === 'strip' ? { env } : {}), defs, schema, docs };
    }
    const scalar = (): S => r.pick<() => S>([() => ({ t: 'string', ...(r.bool() ? { max: r.int(0, 4) } : {}) }), () => ({ t: 'number', ...(r.bool() ? { min: 0, max: r.int(1, 50) } : {}) }), () => ({ t: 'int' }), () => ({ t: 'bool' }), () => ({ t: 'any' }), () => ({ t: 'union', list: [scalar(), scalar()] }), () => ({ t: 'arr', s: scalar() })])();
    if (kind === 'parts') {
      const fields = Array.from({ length: r.int(1, 3) }, () => ({ name: r.pick(NAMES), opt: r.bool(0.4), s: scalar() }));
      const word = () => (r.bool(0.8) ? r.pick(['42', '0', '-1', '4.5', 'true', 'false', '', 'x', '1e3', ' 5', '0x10', 'NaN', 'Infinity', '1e309', 'null', '007', '[1]', 'ລາວ', '5\n', '1,2']) : text(r, 6));
      return { kind, part: r.pick(['query', 'query', 'params', 'headers', 'cookies']), engine, strict: r.bool(0.2), strip: r.bool(0.3), fields, reqs: Array.from({ length: r.int(1, 5) }, () => ({ sent: Array.from({ length: r.int(0, 4) }, (_, i) => ({ name: r.bool(0.8) ? fields[i % fields.length]!.name : r.pick([...NAMES, '__proto__']), raw: word() })) })) };
    }
    if (kind === 'startup') return { kind, broken: r.pick(Object.keys(BROKEN)), how: r.pick(['body', 'native', 'response', 'strip']), wrap: Array.from({ length: r.int(0, 3) }, () => r.pick(['prop', 'items', 'allOf', 'anyOf', 'then', 'defs', 'rec'])) };
    const route = () => ({ base: r.pick(['a', 'a', 'b', 'ex']), suffix: r.pick(SUFFIX), m: r.pick(['GET', 'GET', 'POST', 'DELETE']), guard: r.pick(['none', 'none', 'token', 'ip', 'local', 'cookie', 'header']), mark: r.pick(['', '', 'show', 'hide', 'ex']) });
    if (kind === 'mcp') {
      const call = () => ({ route: r.int(0, 4), how: r.pick(['call', 'call', 'call', 'call', 'raw', 'batch']), arg: r.bool(0.4) ? String(r.int(0, 99)) : r.pick(['secret', 'edit', '..', '../secret', '%2e%2e', '..%2fsecret', 'a/b', 'x?q=1', 'x#y', '', '$&', ':id', 'ລາວ', 'sub/1', text(r, 6)]), argjson: r.bool(0.15) ? r.pick(['{"id":{"a":1}}', '{"id":[1]}', '{"id":null}', '{}', '{"__proto__":{"x":1},"id":"1"}', '{"id":{"toString":1,"valueOf":1}}', '7']) : '',
        tok: r.pick(['good', 'good', 'good', '', 'bad', 'weak', 'nosub', 'throw']), xff: r.pick(['', '', '10.9.9.9', '127.0.0.1', '8.8.8.8, 10.9.9.9', '::1', text(r, 6)]), peer: r.pick(['10.0.0.1', '10.9.9.9', '127.0.0.1', '8.8.8.8']), origin: r.bool(0.7) ? '' : r.pick(['https://evil.test', 'null', GOOD_ORIGIN, 'http://localhost', 'https://app.test.evil.test', 'http://localhost.evil.test', 'https://app.test:444', 'http://127.0.0.1']),
        ctype: r.bool(0.75) ? 'application/json' : r.pick(['', 'text/plain', 'application/json; charset=utf-8', 'text/plain; application/json', 'application/jsonp', 'multipart/form-data; boundary=application/json']), cookie: r.bool(), internal: r.bool(), tool: r.pick(['', '', '', '', 'run', 'admin']), id: r.pick([1, 0, -5, 77]), raw: r.pick(MSG) });
      return { kind, env, trust: r.bool(), expose: r.pick(['all', 'all', 'annotated']), auth: r.pick(['off', 'off', 'on', 'scoped']), allow: r.bool(), tools: r.bool() ? [{ tname: r.pick(['run', 'get_a', 'get_a_by_id', 'get_a_a_b_2']), act: r.pick(['ok', 'throw', 'undef']) }, { tname: 'admin', act: 'ok' }] : [], routes: Array.from({ length: r.int(1, 6) }, route), calls: Array.from({ length: r.int(1, 8) }, call) };
    }
    if (kind === 'jrpc') return { kind, env, raw: r.bool(0.5) ? r.pick(RPC) : JSON.stringify(Array.from({ length: r.int(1, 6) }, () => ({ jsonrpc: r.bool(0.9) ? '2.0' : 2, ...(r.bool(0.8) ? { id: r.pick<any>([1, 'x', null, 0, '']) } : {}), method: r.pick<any>(['echo', 'boom', 'nothing', 'denied', 'x', '__proto__', 'constructor', 7]), params: junk(r) }))) };
    if (kind === 'openapi') return { kind, engine, title: text(r, 12), url: text(r, 12), defs: [], pages: Array.from({ length: r.int(1, 5) }, () => ({ ...route(), s: genSchema(r, 0) })) };
    if (kind === 'sse') return { kind, crlf: r.bool(), tight: r.bool(), done: r.bool(), noise: r.bool() ? [r.int(0, 6), r.int(0, 6)] : [], cuts, deltas: Array.from({ length: r.int(1, 6) }, () => ({ txt: text(r, 12) })) };
    const names = ['pay', 'db', 'x', 'toString', '__proto__'];
    return { ...AGENT, env, format: r.pick(['sse', 'vercel']), remote: r.bool(0.4), local: r.bool(0.4) ? r.pick(names) : '', serve: r.bool(0.2), crlf: r.bool(), tight: r.bool(), noise: [r.int(0, 4)], cuts, txt: text(r, 8), modelfail: r.bool(0.15), funcs: Array.from({ length: r.int(1, 4) }, () => ({ tname: r.pick(names), act: r.pick(['ok', 'ok', 'throw', 'reject', 'throwtext']) })), uses: Array.from({ length: r.int(0, 3) }, () => ({ tool: r.pick(names), arg: text(r, 6) })) };
  },
  run(c, t) {
    const jobs: Record<string, (c: Case, t: Target) => Promise<string[]>> = { check: runCheck, strip: runStrip, parts: runParts, startup: runStartup, mcp: runMcp, leave: runLeave, jrpc: runJrpc, openapi: runOpenapi, sse: runSse, agent: runAgent, perf: runPerf };
    return jobs[c.kind]!(c, t);
  }
};
export default area;
