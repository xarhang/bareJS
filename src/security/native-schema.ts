/**
 * Pure JSON Schema / Native Validation Engine & Default Format Registry.
 * Zero external runtime dependencies.
 */
import { FormatRegistry } from '@sinclair/typebox';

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

const validateJsonSchemaNode = (
  val: any,
  schema: any,
  path: string,
  requireAllPropsIfOmitted: boolean
): { ok: boolean; error?: any } => {
  if (schema === false) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' is disallowed by schema`, path } };
  }
  if (!schema || typeof schema !== 'object') return { ok: true };

  if (Object.hasOwn(schema, 'const') && !jsonDeepEqual(val, schema.const)) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must equal ${JSON.stringify(schema.const)}`, path } };
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e: any) => jsonDeepEqual(e, val))) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must be one of enum values`, path } };
  }
  if (schema.not !== undefined && validateJsonSchemaNode(val, schema.not, path, false).ok) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must not match the 'not' schema`, path } };
  }
  if (Array.isArray(schema.allOf)) {
    for (let i = 0; i < schema.allOf.length; i++) {
      const r = validateJsonSchemaNode(val, schema.allOf[i], path, false);
      if (!r.ok) return r;
    }
  }
  if (Array.isArray(schema.anyOf)) {
    let matched = false;
    for (let i = 0; i < schema.anyOf.length; i++) {
      if (validateJsonSchemaNode(val, schema.anyOf[i], path, false).ok) {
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
      if (validateJsonSchemaNode(val, schema.oneOf[i], path, false).ok) count++;
    }
    if (count !== 1) {
      return { ok: false, error: { message: `Value at '${path || 'root'}' must match exactly one schema in oneOf`, path } };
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
    if (typeof schema.minimum === 'number' && val < schema.minimum) {
      return { ok: false, error: { message: `Field '${path}' must be >= ${schema.minimum}`, path } };
    }
    if (typeof schema.maximum === 'number' && val > schema.maximum) {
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
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(val)) {
          return { ok: false, error: { message: `Field '${path}' does not match pattern`, path } };
        }
      } catch { /* ignore invalid regex */ }
    }
    if (typeof schema.format === 'string') {
      const fmtFn =
        FormatRegistry.Get(schema.format) ??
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
      const seenPrimitives = new Set<string>();
      const seenObjects: any[] = [];
      for (let i = 0; i < val.length; i++) {
        const item = val[i];
        if (item === null || typeof item !== 'object') {
          if (typeof item === 'number' && Number.isNaN(item)) continue;
          const key = item === null ? 'null' : `${typeof item}:${item === 0 ? 0 : item}`;
          if (seenPrimitives.has(key)) {
            return { ok: false, error: { message: `Field '${path}' must have unique items`, path } };
          }
          seenPrimitives.add(key);
        } else {
          for (let j = 0; j < seenObjects.length; j++) {
            if (jsonDeepEqual(item, seenObjects[j])) {
              return { ok: false, error: { message: `Field '${path}' must have unique items`, path } };
            }
          }
          seenObjects.push(item);
        }
      }
    }
    if (Array.isArray(schema.items)) {
      const n = Math.min(val.length, schema.items.length);
      for (let i = 0; i < n; i++) {
        const r = validateJsonSchemaNode(val[i], schema.items[i], path ? `${path}[${i}]` : `[${i}]`, false);
        if (!r.ok) return r;
      }
    } else if (schema.items === false || (schema.items && typeof schema.items === 'object')) {
      for (let i = 0; i < val.length; i++) {
        const r = validateJsonSchemaNode(val[i], schema.items, path ? `${path}[${i}]` : `[${i}]`, false);
        if (!r.ok) return r;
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
          if (requireAllPropsIfOmitted && !reqSet) {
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
        const r = validateJsonSchemaNode(val[k], props[k], subPath, false);
        if (!r.ok) return r;
      }
    }

    const matchedPatternKeys = new Set<string>();
    if (schema.patternProperties && typeof schema.patternProperties === 'object') {
      const valKeys = Object.keys(val);
      for (const [pat, sub] of Object.entries<any>(schema.patternProperties)) {
        let re: RegExp;
        try { re = new RegExp(pat); } catch { continue; }
        for (let i = 0; i < valKeys.length; i++) {
          const vk = valKeys[i]!;
          if (!re.test(vk)) continue;
          matchedPatternKeys.add(vk);
          const r = validateJsonSchemaNode(val[vk], sub, path ? `${path}.${vk}` : vk, false);
          if (!r.ok) return r;
        }
      }
    }
    if (schema.dependentRequired && typeof schema.dependentRequired === 'object') {
      for (const [dk, deps] of Object.entries<any>(schema.dependentRequired)) {
        if (!Object.hasOwn(val, dk) || !Array.isArray(deps)) continue;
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
          const r = validateJsonSchemaNode(val[vk], schema.additionalProperties, path ? `${path}.${vk}` : vk, false);
          if (!r.ok) return r;
        }
      }
    }
  }

  return { ok: true };
};

/** BareJS exported `compileNativeCheck`. */
export const compileNativeCheck = (schema: any): ((val: any) => { ok: boolean; data?: any; error?: any }) => {
  if (schema === false) {
    return () => ({ ok: false, error: { message: 'Value is disallowed by schema' } });
  }
  const hasCombinators = Boolean(schema?.anyOf || schema?.oneOf || schema?.allOf);
  const hasValueConstraint = Boolean(
    schema && typeof schema === 'object' && (Array.isArray(schema.enum) || Object.hasOwn(schema, 'const'))
  );
  const topRequireAll = !hasCombinators && !hasValueConstraint && !Array.isArray(schema?.required) && Boolean(schema?.properties);
  const topExpectsObj = schema?.type === 'object' || (!schema?.type && !hasCombinators && !hasValueConstraint);
  return (val: any) => {
    if (!schema || typeof schema !== 'object') {
      return { ok: false, error: { message: 'Invalid schema definition' } };
    }
    if (topExpectsObj && (!val || typeof val !== 'object' || Array.isArray(val))) {
      return { ok: false, error: { message: 'Invalid JSON object payload' } };
    }
    const r = validateJsonSchemaNode(val, schema, '', topRequireAll);
    return r.ok ? { ok: true, data: val } : r;
  };
};
