/**
 * Pure JSON Schema / Native Validation Engine & Default Format Registry.
 * Zero external runtime dependencies.
 */
import { FormatRegistry } from '@sinclair/typebox';

/** BareJS exported `DEFAULT_FORMATS`. */
export const DEFAULT_FORMATS: Record<string, (v: string) => boolean> = {
  email: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
  uuid: (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  uri: (v) => { try { new URL(v); return true; } catch { return false; } },
  url: (v) => { try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } },
  'date-time': (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(v) && !Number.isNaN(Date.parse(v)),
  date: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)),
  time: (v) => /^\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/i.test(v),
  ipv4: (v) => /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(v),
  ipv6: (v) => /^[0-9a-f:]+$/i.test(v) && v.includes(':'),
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
  if (!schema || typeof schema !== 'object') return { ok: true };

  if (Object.hasOwn(schema, 'const') && !jsonDeepEqual(val, schema.const)) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must equal ${JSON.stringify(schema.const)}`, path } };
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e: any) => jsonDeepEqual(e, val))) {
    return { ok: false, error: { message: `Value at '${path || 'root'}' must be one of enum values`, path } };
  }
  if (schema.not && typeof schema.not === 'object' && validateJsonSchemaNode(val, schema.not, path, false).ok) {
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
    if (typeof schema.minimum === 'number' && val < schema.minimum) {
      return { ok: false, error: { message: `Field '${path}' must be >= ${schema.minimum}`, path } };
    }
    if (typeof schema.maximum === 'number' && val > schema.maximum) {
      return { ok: false, error: { message: `Field '${path}' must be <= ${schema.maximum}`, path } };
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const q = val / schema.multipleOf;
      if (Math.abs(q - Math.round(q)) > 1e-9 * Math.max(1, Math.abs(q))) {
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
      const fmtFn = FormatRegistry.Get(schema.format);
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
      for (let i = 1; i < val.length; i++) {
        for (let j = 0; j < i; j++) {
          if (jsonDeepEqual(val[i], val[j])) {
            return { ok: false, error: { message: `Field '${path}' must have unique items`, path } };
          }
        }
      }
    }
    if (Array.isArray(schema.items)) {
      const n = Math.min(val.length, schema.items.length);
      for (let i = 0; i < n; i++) {
        const r = validateJsonSchemaNode(val[i], schema.items[i], path ? `${path}[${i}]` : `[${i}]`, false);
        if (!r.ok) return r;
      }
    } else if (schema.items && typeof schema.items === 'object') {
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
  const hasCombinators = Boolean(schema?.anyOf || schema?.oneOf || schema?.allOf);
  const topRequireAll = !hasCombinators && !Array.isArray(schema?.required) && Boolean(schema?.properties);
  const topExpectsObj = !schema?.type || schema.type === 'object';
  return (val: any) => {
    if (!schema || typeof schema !== 'object') {
      return { ok: false, error: { message: 'Invalid schema definition' } };
    }
    if (topExpectsObj && (!val || typeof val !== 'object' || Array.isArray(val)) && !hasCombinators) {
      return { ok: false, error: { message: 'Invalid JSON object payload' } };
    }
    const r = validateJsonSchemaNode(val, schema, '', topRequireAll);
    return r.ok ? { ok: true, data: val } : r;
  };
};
