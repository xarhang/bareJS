/**
 * Pure JSON Schema / Native Validation Engine & Default Format Registry.
 * Zero external runtime dependencies.
 */

const EMAIL_LOCAL_RE = /^[^\s@]+$/;
const EMAIL_DOMAIN_RE = /^[^\s@.]+(?:\.[^\s@.]+)+$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[zZ]|[+-](\d{2}):(\d{2}))?$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[tT](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[zZ]|[+-](\d{2}):(\d{2}))$/;

const isValidCalendarDate = (year: number, month: number, day: number): boolean => {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
};

const isValidTimeParts = (h: number, m: number, s: number, tzH?: number, tzM?: number): boolean => {
  if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) return false;
  if (tzH !== undefined && (tzH < 0 || tzH > 23)) return false;
  if (tzM !== undefined && (tzM < 0 || tzM > 59)) return false;
  return true;
};

const isValidIpv6 = (v: string): boolean => {
  if (v.length < 2 || v.length > 45) return false;
  const doubleColonIdx = v.indexOf('::');
  if (doubleColonIdx !== -1 && v.indexOf('::', doubleColonIdx + 2) !== -1) return false;
  if (v.includes(':::')) return false;
  const hasDouble = doubleColonIdx !== -1;
  const leftStr = hasDouble ? v.slice(0, doubleColonIdx) : v;
  const rightStr = hasDouble ? v.slice(doubleColonIdx + 2) : '';
  if (!hasDouble && (v.startsWith(':') || v.endsWith(':'))) return false;
  if (hasDouble && (leftStr.startsWith(':') || leftStr.endsWith(':') || rightStr.startsWith(':') || rightStr.endsWith(':'))) {
    return false;
  }

  const left = leftStr === '' ? [] : leftStr.split(':');
  const right = rightStr === '' ? [] : rightStr.split(':');

  let ipv4Units = 0;
  const tail = hasDouble ? right : left;
  if (tail.length > 0 && tail[tail.length - 1]!.includes('.')) {
    const last = tail.pop()!;
    if (!IPV4_RE.test(last)) return false;
    ipv4Units = 2;
  }

  for (let i = 0; i < left.length; i++) {
    if (!IPV6_GROUP_RE.test(left[i]!)) return false;
  }
  for (let i = 0; i < right.length; i++) {
    if (!IPV6_GROUP_RE.test(right[i]!)) return false;
  }

  const totalGroups = left.length + right.length + ipv4Units;
  return hasDouble ? totalGroups < 8 : totalGroups === 8;
};

const decimalsOf = (s: string): number => {
  const eIdx = s.search(/[eE]/);
  let exp = 0;
  let mantissa = s;
  if (eIdx !== -1) {
    exp = Number(s.slice(eIdx + 1));
    mantissa = s.slice(0, eIdx);
  }
  const dot = mantissa.indexOf('.');
  const fracLen = dot === -1 ? 0 : mantissa.length - dot - 1;
  return Math.max(0, fracLen - exp);
};

const isMultipleOf = (val: number, mul: number): boolean => {
  if (!Number.isFinite(val) || !Number.isFinite(mul) || mul <= 0) return false;
  if (Number.isInteger(mul)) {
    return val % mul === 0;
  }
  const dec = Math.max(decimalsOf(String(mul)), decimalsOf(String(val)));
  if (dec <= 12) {
    const factor = 10 ** dec;
    const scaledVal = Math.round(val * factor);
    const scaledMul = Math.round(mul * factor);
    if (
      scaledMul > 0 &&
      Number.isSafeInteger(scaledVal) &&
      Number.isSafeInteger(scaledMul) &&
      Math.abs(scaledVal - val * factor) < 1e-6 &&
      Math.abs(scaledMul - mul * factor) < 1e-6
    ) {
      return scaledVal % scaledMul === 0;
    }
  }
  const q = val / mul;
  if (!Number.isFinite(q)) return false;
  return Math.abs(val - Math.round(q) * mul) <= 1e-9 * Math.max(1, Math.abs(val));
};

let ownFormat: (name: string) => ((v: string) => boolean) | undefined = () => undefined;
/** @internal Lets formats of the app, from the `FormatRegistry` of TypeBox, win over the ones below. */
export const setFormatLookup = (lookup: typeof ownFormat): void => { ownFormat = lookup; };

/** BareJS exported `DEFAULT_FORMATS`. */
export const DEFAULT_FORMATS: Record<string, (v: string) => boolean> = {
  email: (v) => {
    if (v.length === 0 || v.length > 320) return false;
    const at = v.indexOf('@');
    if (at <= 0 || at !== v.lastIndexOf('@')) return false;
    const local = v.slice(0, at);
    const domain = v.slice(at + 1);
    if (local.length > 64 || domain.length > 255) return false;
    return EMAIL_LOCAL_RE.test(local) && EMAIL_DOMAIN_RE.test(domain);
  },
  uuid: (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  uri: (v) => { try { new URL(v); return true; } catch { return false; } },
  url: (v) => { try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } },
  'date-time': (v) => {
    const m = DATE_TIME_RE.exec(v);
    if (!m) return false;
    if (!isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
    return isValidTimeParts(
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
      m[7] !== undefined ? Number(m[7]) : undefined,
      m[8] !== undefined ? Number(m[8]) : undefined
    );
  },
  date: (v) => {
    const m = DATE_RE.exec(v);
    if (!m) return false;
    return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
  },
  time: (v) => {
    const m = TIME_RE.exec(v);
    if (!m) return false;
    return isValidTimeParts(
      Number(m[1]),
      Number(m[2]),
      Number(m[3]),
      m[4] !== undefined ? Number(m[4]) : undefined,
      m[5] !== undefined ? Number(m[5]) : undefined
    );
  },
  ipv4: (v) => IPV4_RE.test(v),
  ipv6: isValidIpv6,
  hostname: (v) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(v) && v.length <= 253,
};

const matchesJsonType = (val: any, expected: string | string[] | undefined): boolean => {
  if (expected === undefined) return true;
  if (Array.isArray(expected)) return expected.some((t) => matchesJsonType(val, t));
  if (expected === 'array') return Array.isArray(val);
  if (expected === 'integer') return typeof val === 'number' && Number.isInteger(val);
  if (expected === 'number') return typeof val === 'number' && Number.isFinite(val);
  if (expected === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
  if (expected === 'null') return val === null;
  if (expected === 'void') return val === undefined;
  return typeof val === expected;
};

const jsonDeepEqual = (a: any, b: any): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonDeepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i]!;
    if (!Object.hasOwn(b, k) || !jsonDeepEqual(a[k], b[k])) return false;
  }
  return true;
};

/** Per-value caches of one check. Each value is visited once per schema, however deep recursive schemas nest it. */
export interface NativeCheckMemo {
  /** Results of `$ref` targets. */
  refs: WeakMap<object, Map<any, { ok: boolean; error?: any }>> | null;
  /** `uniqueItems`: one token for all JSON values that are equal. */
  tokens: { known: WeakMap<object, string>; interned: Map<string, string> } | null;
}

export const createNativeMemo = (): NativeCheckMemo => ({ refs: null, tokens: null });

/** Two values get the same token only if they are equal as JSON. Keys are built from child tokens, so the cost stays linear. */
const jsonToken = (v: any, memo: NativeCheckMemo): string => {
  if (v === null || typeof v !== 'object') {
    return typeof v === 'string' ? JSON.stringify(v) : `${typeof v}:${v === 0 ? 0 : String(v)}`;
  }
  const { known, interned } = (memo.tokens ??= { known: new WeakMap(), interned: new Map() });
  let token = known.get(v);
  if (token !== undefined) return token;
  const key = Array.isArray(v)
    ? `[${v.map((x) => jsonToken(x, memo)).join(',')}]`
    : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${jsonToken(v[k], memo)}`).join(',')}}`;
  token = interned.get(key);
  if (token === undefined) interned.set(key, (token = `#${interned.size}`));
  known.set(v, token);
  return token;
};

const isObj = (v: any): boolean => v !== null && typeof v === 'object';

/** Splits an array schema into its per-index schemas and the schema of the remaining items (2020-12 and draft-07 forms). */
export const tupleParts = (schema: any): { prefix: any[]; rest: any } => {
  if (Array.isArray(schema.prefixItems)) {
    return { prefix: schema.prefixItems, rest: Array.isArray(schema.items) ? undefined : schema.items };
  }
  if (Array.isArray(schema.items)) return { prefix: schema.items, rest: schema.additionalItems };
  return { prefix: [], rest: schema.items };
};

const findSchemaByName = (node: any, name: string, seen: Set<object>): any => {
  if (!isObj(node) || seen.has(node)) return undefined;
  seen.add(node);
  if (node.$id === name || (typeof node.$anchor === 'string' && `#${node.$anchor}` === name)) return node;
  for (const k of Object.keys(node)) {
    if (k === 'const' || k === 'enum' || k === 'default' || k === 'examples') continue;
    const found = findSchemaByName(node[k], name, seen);
    if (found) return found;
  }
  return undefined;
};

/** Finds the schema a `$ref` points to inside `root`. Never fetches remote schemas. */
export const resolveRef = (ref: string, root: any): any => {
  if (!isObj(root) || typeof ref !== 'string') return undefined;
  if (typeof root.$id === 'string' && ref.startsWith(`${root.$id}#`)) ref = ref.slice(root.$id.length);
  if (ref === '#') return root;
  if (ref.startsWith('#/')) {
    let cur: any = root;
    for (const raw of ref.slice(2).split('/')) {
      let part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      if (part.includes('%') && isObj(cur) && !Object.hasOwn(cur, part)) {
        try { part = decodeURIComponent(part); } catch { return undefined; }
      }
      if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
      if (!isObj(cur) || !Object.hasOwn(cur, part)) return undefined;
      cur = cur[part];
    }
    return cur;
  }
  for (const defs of [root.$defs, root.definitions]) {
    if (isObj(defs) && Object.hasOwn(defs, ref)) return defs[ref];
  }
  return findSchemaByName(root, ref, new Set());
};

const JSON_KINDS = new Set([
  'Any', 'Array', 'Boolean', 'Import', 'Integer', 'Intersect', 'Literal', 'Never', 'Not', 'Null', 'Number', 'Object', 'Record',
  'Ref', 'String', 'TemplateLiteral', 'This', 'Tuple', 'Union', 'Unknown'
]);
const TYPEBOX_KIND = Symbol.for('TypeBox.Kind');
const TYPEBOX_OPTIONAL = Symbol.for('TypeBox.Optional');
const TYPEBOX_TRANSFORM = Symbol.for('TypeBox.Transform');

/** Whether `schema` has references and only types that the native engine checks exactly like TypeBox. */
export const isNativeRefSchema = (schema: any): boolean => {
  let hasRef = false;
  const seen = new Set<object>();
  const visit = (node: any): boolean => {
    if (!isObj(node) || seen.has(node)) return true;
    seen.add(node);
    const kind = node[TYPEBOX_KIND];
    if ((kind !== undefined && !JSON_KINDS.has(kind)) || node[TYPEBOX_TRANSFORM]) return false;
    if (typeof node.$ref === 'string') hasRef = true;
    for (const k of UNSUPPORTED_KEYWORDS) if (node[k] !== undefined && node[k] !== true) return false;
    for (const k of Object.keys(node)) {
      if (k !== 'const' && k !== 'enum' && k !== 'default' && k !== 'examples' && !visit(node[k])) return false;
    }
    return true;
  };
  return visit(schema) && hasRef;
};

/** @internal What a TypeBox schema uses that this engine cannot check, or `undefined`. `Void` is a reply without a body. */
export const findUncheckable = (schema: any): string | undefined => {
  if (isObj(schema) && (schema[TYPEBOX_KIND] === 'Void' || schema[TYPEBOX_KIND] === 'Undefined')) return undefined;
  const seen = new Set<object>();
  const visit = (node: any): string | undefined => {
    if (!isObj(node) || seen.has(node)) return undefined;
    seen.add(node);
    const kind = node[TYPEBOX_KIND];
    if (kind !== undefined && kind !== 'Unsafe' && !JSON_KINDS.has(kind)) return `Type.${kind}()`;
    if (kind === 'String' && node.format !== undefined && !ownFormat(node.format) && !Object.hasOwn(DEFAULT_FORMATS, node.format)) {
      return `the format '${node.format}'`;
    }
    for (const k of Object.keys(node)) {
      if (k === 'const' || k === 'enum' || k === 'default' || k === 'examples') continue;
      const found = visit(node[k]);
      if (found) return found;
    }
    return undefined;
  };
  return visit(schema);
};

interface NativeCheckState {
  regexps: Map<string, RegExp>;
  refs: Map<string, any>;
  memo: NativeCheckMemo | null;
  /** The schema uses one of `RARE_KEYWORDS`. Without them, no time goes into looking for them. */
  rare: boolean;
}

const MAX_NATIVE_DEPTH = 1000;
const UNSUPPORTED_KEYWORDS = ['unevaluatedProperties', 'unevaluatedItems', '$dynamicRef', '$recursiveRef'];
const DEPENDENCY_KEYWORDS = ['dependentRequired', 'dependentSchemas', 'dependencies'];
const RARE_KEYWORDS = ['$ref', 'if', 'contains', 'propertyNames', ...DEPENDENCY_KEYWORDS];
const SCHEMA_KEYWORDS = ['not', 'if', 'then', 'else', 'contains', 'propertyNames', 'items', 'additionalItems', 'additionalProperties'];
const SCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'items', 'prefixItems'];
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies'];

/** Compiles patterns and resolves references once; throws on a rule that could not be enforced. */
const prepareSchema = (node: any, root: any, state: NativeCheckState, seen: Set<object>): void => {
  if (!isObj(node) || Array.isArray(node) || seen.has(node)) return;
  seen.add(node);
  for (const k of UNSUPPORTED_KEYWORDS) {
    if (node[k] !== undefined && node[k] !== true) throw new Error(`JSON Schema keyword '${k}' is not supported`);
  }
  if (RARE_KEYWORDS.some((k) => node[k] !== undefined)) state.rare = true;
  if (typeof node.pattern === 'string') state.regexps.set(node.pattern, new RegExp(node.pattern));
  if (isObj(node.patternProperties)) {
    for (const p of Object.keys(node.patternProperties)) state.regexps.set(p, new RegExp(p));
  }
  if (typeof node.$ref === 'string' && !state.refs.has(node.$ref)) {
    const target = resolveRef(node.$ref, root);
    if (target === undefined) throw new Error(`JSON Schema $ref '${node.$ref}' cannot be resolved`);
    state.refs.set(node.$ref, target);
    prepareSchema(target, root, state, seen);
  }
  for (const k of SCHEMA_KEYWORDS) prepareSchema(node[k], root, state, seen);
  for (const k of SCHEMA_LIST_KEYWORDS) {
    if (Array.isArray(node[k])) for (const sub of node[k]) prepareSchema(sub, root, state, seen);
  }
  for (const k of SCHEMA_MAP_KEYWORDS) {
    if (isObj(node[k])) for (const sub of Object.values(node[k])) prepareSchema(sub, root, state, seen);
  }
};

const validateJsonSchemaNode = (
  val: any,
  schema: any,
  path: string,
  requireAllPropsIfOmitted: boolean,
  state: NativeCheckState,
  depth: number
): { ok: boolean; error?: any } => {
  if (schema === false) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' is disallowed by schema`, path } };
  }
  if (!schema || typeof schema !== 'object') return { ok: true };
  // Thrown, not returned: a refusal inside `not` or `oneOf` could turn into an accept
  if (depth > MAX_NATIVE_DEPTH) throw new RangeError('Value is nested too deeply');

  if (state.rare && typeof schema.$ref === 'string') {
    const target = state.refs.get(schema.$ref);
    let r: { ok: boolean; error?: any } | undefined;
    if (isObj(val)) {
      const refs = ((state.memo ??= createNativeMemo()).refs ??= new WeakMap());
      let results = refs.get(val);
      if (!results) refs.set(val, (results = new Map()));
      r = results.get(target);
      if (!r) results.set(target, (r = validateJsonSchemaNode(val, target, path, false, state, depth + 1)));
    } else {
      r = validateJsonSchemaNode(val, target, path, false, state, depth + 1);
    }
    if (!r.ok) return r;
  }
  if (Object.hasOwn(schema, 'const') && !jsonDeepEqual(val, schema.const)) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must equal ${JSON.stringify(schema.const)}`, path } };
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e: any) => jsonDeepEqual(e, val))) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must be one of enum values`, path } };
  }
  if (schema.not !== undefined && validateJsonSchemaNode(val, schema.not, path, false, state, depth + 1).ok) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must not match the 'not' schema`, path } };
  }
  if (Array.isArray(schema.allOf)) {
    for (let i = 0; i < schema.allOf.length; i++) {
      const r = validateJsonSchemaNode(val, schema.allOf[i], path, false, state, depth + 1);
      if (!r.ok) return r;
    }
  }
  if (Array.isArray(schema.anyOf)) {
    let matched = false;
    for (let i = 0; i < schema.anyOf.length; i++) {
      if (validateJsonSchemaNode(val, schema.anyOf[i], path, false, state, depth + 1).ok) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { ok: false, error: { message: `Value at '${path || 'root'}' failed anyOf constraint`, path } };
    }
  }
  if (Array.isArray(schema.oneOf)) {
    let count = 0;
    for (let i = 0; i < schema.oneOf.length; i++) {
      if (validateJsonSchemaNode(val, schema.oneOf[i], path, false, state, depth + 1).ok) count++;
    }
    if (count !== 1) {
      return { ok: false, error: { message: `Value at '${path || 'root'}' must match exactly one schema in oneOf`, path } };
    }
  }

  if (state.rare && schema.if !== undefined) {
    const branch = validateJsonSchemaNode(val, schema.if, path, false, state, depth + 1).ok ? schema.then : schema.else;
    if (branch !== undefined) {
      const r = validateJsonSchemaNode(val, branch, path, false, state, depth + 1);
      if (!r.ok) return r;
    }
  }

  if (!matchesJsonType(val, schema.type)) {
    return { ok: false, error: { message: path ? `Field '${path}' must be of type ${schema.type}` : `Expected type ${schema.type}`, path } };
  }

  if (typeof val === 'number') {
    const hasNumericConstraint =
      typeof schema.minimum === 'number' ||
      typeof schema.maximum === 'number' ||
      typeof schema.multipleOf === 'number' ||
      typeof schema.exclusiveMinimum === 'number' ||
      typeof schema.exclusiveMaximum === 'number';
    if (hasNumericConstraint && !Number.isFinite(val)) {
      return { ok: false, error: { message: `Field '${path}' must be a finite number`, path } };
    }
    if (typeof schema.minimum === 'number' && (val < schema.minimum || (schema.exclusiveMinimum === true && val === schema.minimum))) {
      return { ok: false, error: { message: `Field '${path}' must be >= ${schema.minimum}`, path } };
    }
    if (typeof schema.maximum === 'number' && (val > schema.maximum || (schema.exclusiveMaximum === true && val === schema.maximum))) {
      return { ok: false, error: { message: `Field '${path}' must be <= ${schema.maximum}`, path } };
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      if (!isMultipleOf(val, schema.multipleOf)) {
        return { ok: false, error: { message: `Field '${path}' must be a multiple of ${schema.multipleOf}`, path } };
      }
    }
    if (typeof schema.exclusiveMinimum === 'number' && val <= schema.exclusiveMinimum) {
      return { ok: false, error: { message: `Field '${path}' must be > ${schema.exclusiveMinimum}`, path } };
    }
    if (typeof schema.exclusiveMaximum === 'number' && val >= schema.exclusiveMaximum) {
      return { ok: false, error: { message: `Field '${path}' must be < ${schema.exclusiveMaximum}`, path } };
    }
  }

  if (typeof val === 'string') {
    if (typeof schema.minLength === 'number' && val.length < schema.minLength) {
      return { ok: false, error: { message: `Field '${path}' length must be >= ${schema.minLength}`, path } };
    }
    if (typeof schema.maxLength === 'number' && val.length > schema.maxLength) {
      return { ok: false, error: { message: `Field '${path}' length must be <= ${schema.maxLength}`, path } };
    }
    if (typeof schema.pattern === 'string' && !state.regexps.get(schema.pattern)!.test(val)) {
      return { ok: false, error: { message: `Field '${path}' does not match pattern`, path } };
    }
    if (typeof schema.format === 'string') {
      const fmtFn =
        ownFormat(schema.format) ??
        (Object.hasOwn(DEFAULT_FORMATS, schema.format) ? DEFAULT_FORMATS[schema.format] : undefined);
      if (fmtFn && !fmtFn(val)) {
        return { ok: false, error: { message: `Field '${path}' must match format '${schema.format}'`, path } };
      }
    }
  }

  if (Array.isArray(val)) {
    if (typeof schema.minItems === 'number' && val.length < schema.minItems) {
      return { ok: false, error: { message: `Field '${path}' must have at least ${schema.minItems} items`, path } };
    }
    if (typeof schema.maxItems === 'number' && val.length > schema.maxItems) {
      return { ok: false, error: { message: `Field '${path}' must have at most ${schema.maxItems} items`, path } };
    }
    if (schema.uniqueItems === true) {
      const seenItems = new Set<string>();
      for (let i = 0; i < val.length; i++) {
        const key = jsonToken(val[i], (state.memo ??= createNativeMemo()));
        if (seenItems.has(key)) {
          return { ok: false, error: { message: `Field '${path}' must have unique items`, path } };
        }
        seenItems.add(key);
      }
    }
    const { prefix, rest } = tupleParts(schema);
    if (prefix.length > 0 || rest === false || isObj(rest)) {
      for (let i = 0; i < val.length; i++) {
        const sub = i < prefix.length ? prefix[i] : rest;
        const r = validateJsonSchemaNode(val[i], sub, path ? `${path}[${i}]` : `[${i}]`, false, state, depth + 1);
        if (!r.ok) return r;
      }
    }
    if (state.rare && schema.contains !== undefined) {
      const min = typeof schema.minContains === 'number' ? schema.minContains : 1;
      const max = typeof schema.maxContains === 'number' ? schema.maxContains : Infinity;
      let n = 0;
      for (let i = 0; i < val.length; i++) {
        if (validateJsonSchemaNode(val[i], schema.contains, path, false, state, depth + 1).ok) n++;
      }
      if (n < min || n > max) {
        return { ok: false, error: { message: `Field '${path}' failed contains constraint`, path } };
      }
    }
  }

  if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    const reqList = Array.isArray(schema.required) ? schema.required : null;
    const reqSet = reqList ? new Set<string>(reqList) : null;

    if (typeof schema.minProperties === 'number' || typeof schema.maxProperties === 'number') {
      const n = Object.keys(val).length;
      if (typeof schema.minProperties === 'number' && n < schema.minProperties) {
        return { ok: false, error: { message: `Object at '${path || 'root'}' must have at least ${schema.minProperties} properties`, path } };
      }
      if (typeof schema.maxProperties === 'number' && n > schema.maxProperties) {
        return { ok: false, error: { message: `Object at '${path || 'root'}' must have at most ${schema.maxProperties} properties`, path } };
      }
    }

    if (reqList) {
      for (let i = 0; i < reqList.length; i++) {
        const rk = reqList[i]!;
        if (!Object.hasOwn(val, rk) || val[rk] === undefined) {
          const expectedType = props?.[rk]?.type;
          return {
            ok: false,
            error: {
              message: expectedType ? `Field '${rk}' must be of type ${expectedType}` : `Missing required field '${rk}'`,
              path: path ? `${path}.${rk}` : rk
            }
          };
        }
      }
    }

    if (props) {
      const pKeys = Object.keys(props);
      for (let i = 0; i < pKeys.length; i++) {
        const k = pKeys[i]!;
        const hasKey = Object.hasOwn(val, k) && val[k] !== undefined;
        if (!hasKey) {
          // TypeBox leaves `required` out when every property is `Type.Optional()`
          if (requireAllPropsIfOmitted && !reqSet && props[k]?.[TYPEBOX_OPTIONAL] === undefined) {
            return {
              ok: false,
              error: {
                message: `Field '${k}' must be of type ${props[k]?.type}`,
                path: path ? `${path}.${k}` : k
              }
            };
          }
          continue;
        }
        const subPath = path ? `${path}.${k}` : k;
        const r = validateJsonSchemaNode(val[k], props[k], subPath, false, state, depth + 1);
        if (!r.ok) return r;
      }
    }

    const matchedPatternKeys = new Set<string>();
    if (schema.patternProperties && typeof schema.patternProperties === 'object') {
      const valKeys = Object.keys(val);
      for (const [pat, sub] of Object.entries<any>(schema.patternProperties)) {
        const re = state.regexps.get(pat)!;
        for (let i = 0; i < valKeys.length; i++) {
          const vk = valKeys[i]!;
          if (!re.test(vk)) continue;
          matchedPatternKeys.add(vk);
          const r = validateJsonSchemaNode(val[vk], sub, path ? `${path}.${vk}` : vk, false, state, depth + 1);
          if (!r.ok) return r;
        }
      }
    }
    if (state.rare && schema.propertyNames !== undefined) {
      for (const vk of Object.keys(val)) {
        const r = validateJsonSchemaNode(vk, schema.propertyNames, path ? `${path}.${vk}` : vk, false, state, depth + 1);
        if (!r.ok) return r;
      }
    }
    if (state.rare) for (const keyword of DEPENDENCY_KEYWORDS) {
      const group = schema[keyword];
      if (!isObj(group)) continue;
      for (const [dk, deps] of Object.entries<any>(group)) {
        if (!Object.hasOwn(val, dk)) continue;
        if (!Array.isArray(deps)) {
          const r = validateJsonSchemaNode(val, deps, path, false, state, depth + 1);
          if (!r.ok) return r;
          continue;
        }
        for (const d of deps) {
          if (!Object.hasOwn(val, d)) {
            return { ok: false, error: { message: `Field '${d}' is required when '${dk}' is present`, path: path ? `${path}.${d}` : d } };
          }
        }
      }
    }

    if (schema.additionalProperties === false) {
      const valKeys = Object.keys(val);
      for (let i = 0; i < valKeys.length; i++) {
        const vk = valKeys[i]!;
        if ((!props || !Object.hasOwn(props, vk)) && !matchedPatternKeys.has(vk)) {
          return {
            ok: false,
            error: {
              code: 'ADDITIONAL_PROPERTIES',
              message: `Unknown field '${vk}' is not allowed`,
              path: path ? `${path}.${vk}` : vk
            }
          };
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      const valKeys = Object.keys(val);
      for (let i = 0; i < valKeys.length; i++) {
        const vk = valKeys[i]!;
        if ((!props || !Object.hasOwn(props, vk)) && !matchedPatternKeys.has(vk)) {
          const r = validateJsonSchemaNode(val[vk], schema.additionalProperties, path ? `${path}.${vk}` : vk, false, state, depth + 1);
          if (!r.ok) return r;
        }
      }
    }
  }

  return { ok: true };
};

/**
 * BareJS exported `compileNativeCheck`.
 * With `root`, `schema` is a part of that schema: references resolve in `root` and the top-level body rules do not apply.
 * Checks that get the same `memo` share their results; they throw a `RangeError` for a value that is nested too deeply.
 */
export const compileNativeCheck = (schema: any, root?: any): ((val: any, memo?: NativeCheckMemo) => { ok: boolean; data?: any; error?: any }) => {
  if (schema === false) {
    return () => ({ ok: false, error: { message: 'Value is disallowed by schema' } });
  }
  const hasCombinators = Boolean(root || schema?.anyOf || schema?.oneOf || schema?.allOf || schema?.$ref);
  const hasValueConstraint = Boolean(
    schema && typeof schema === 'object' && (Array.isArray(schema.enum) || Object.hasOwn(schema, 'const'))
  );
  const topRequireAll = !hasCombinators && !hasValueConstraint && !Array.isArray(schema?.required) && Boolean(schema?.properties);
  const isCondition = Boolean(schema && typeof schema === 'object' && !schema.properties && (Object.hasOwn(schema, 'not') || Object.hasOwn(schema, 'if')));
  // `Type.Any()` has no `type` either, but it does say that anything goes
  const isTypeBox = isObj(schema) && schema[TYPEBOX_KIND] !== undefined;
  const topExpectsObj = (schema?.type === 'object' && !root) || (!schema?.type && !isTypeBox && !hasCombinators && !hasValueConstraint && !isCondition);
  const state: NativeCheckState = { regexps: new Map(), refs: new Map(), memo: null, rare: false };
  prepareSchema(schema, root ?? schema, state, new Set());
  return (val: any, memo?: NativeCheckMemo) => {
    if (!schema || typeof schema !== 'object') {
      return { ok: false, error: { message: 'Invalid schema definition' } };
    }
    if (topExpectsObj && (!val || typeof val !== 'object' || Array.isArray(val))) {
      return { ok: false, error: { message: 'Invalid JSON object payload' } };
    }
    state.memo = memo ?? null;
    try {
      const r = validateJsonSchemaNode(val, schema, '', topRequireAll, state, 0);
      return r.ok ? { ok: true, data: val } : r;
    } catch (e) {
      if (e instanceof RangeError && !memo) return { ok: false, error: { message: 'Value is nested too deeply' } };
      throw e;
    } finally {
      state.memo = null;
    }
  };
};
