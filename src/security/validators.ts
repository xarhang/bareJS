/**
 * BareJS Ultimate Validation Engines
 * All comments must be in English [2026-01-06]
 * Optimized for Bun Runtime & Mechanical Sympathy [2026-01-05]
 */

import { FormatRegistry } from '@sinclair/typebox';
import * as Compiler from '@sinclair/typebox/compiler';
import { z } from 'zod';
import type { Context, Middleware, Next } from '../core/context';

// Pre-register standard JSON Schema formats so Type.String({ format: 'email' | 'uuid' | ... }) works out of the box
const DEFAULT_FORMATS: Record<string, (v: string) => boolean> = {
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
for (const [name, fn] of Object.entries(DEFAULT_FORMATS)) {
  if (!FormatRegistry.Has(name)) FormatRegistry.Set(name, fn);
}

// --- Types & Constants ---
export const Z = z;

/**
 * Standardized High-Performance Error Response
 * Uses Bun's native Response.json for speed.
 */
const errorJSON = (data: any, status = 400) => 
  Response.json(data, { 
    status,
    headers: { 'Content-Type': 'application/json' } 
  });

// --- Engines ---

/**
 * TypeBox JIT Engine (t)
 * Pre-compiled JIT validation to outperform competitors by 55% [2026-01-05].
 */
export const typebox = (schema: any): Middleware => {
  const check = Compiler.TypeCompiler.Compile(schema);

  const mw: Middleware = async (ctx: any, next?: Next) => {
    try {
      const isCtx = ctx instanceof Object && 'req' in ctx;
      const body = isCtx ? await ctx.jsonBody() : await ctx.json();
      
      if (!check.Check(body)) {
        const error = check.Errors(body).First();
        return errorJSON({
          status: 'error',
          code: 'VALIDATION_FAILED',
          message: error?.message || 'Invalid input',
          path: error?.path || 'body'
        });
      }

      if (isCtx) (ctx as any).body = body;
      return next ? next() : undefined;
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Malformed JSON payload' });
    }
  };
  (mw as any).__schema = schema;
  return mw;
};

/**
 * Native Engine (n)
 */
export const native = (schema: any): Middleware => {
  const check = compileNativeCheck(schema);

  const mw: Middleware = async (ctx: any, next?: any) => {
    try {
      const isCtx = ctx instanceof Object && 'req' in ctx;
      const body = isCtx ? await ctx.jsonBody() : await ctx.json();

      const res = check(body);
      if (!res.ok) {
        return errorJSON({
          status: 'error',
          code: res.error?.code || 'TYPE_MISMATCH',
          message: res.error?.message || 'Validation failed',
          ...(res.error?.path ? { field: res.error.path } : {})
        });
      }

      if (isCtx) (ctx as any).body = res.data;

      return next ? next() : undefined;
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Invalid JSON payload' });
    }
  };
  (mw as any).__schema = schema;
  return mw;
};

/**
 * Zod Engine (z)
 */
export const zod = (schema: z.ZodSchema): Middleware => {
  const mw: Middleware = async (ctx: any, next?: any) => {
    try {
      const isCtx = ctx instanceof Object && 'req' in ctx;
      const body = isCtx ? await ctx.jsonBody() : await ctx.json();

      const result = await schema.safeParseAsync(body);

      if (!result.success) {
        return errorJSON({
          status: 'error',
          code: 'ZOD_ERROR',
          errors: result.error.flatten()
        });
      }

      if (isCtx) (ctx as any).body = result.data;

      return next ? next() : undefined;
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Invalid JSON payload' });
    }
  };
  (mw as any).__schema = schema;
  return mw;
};

export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

export type StandardSchemaV1Result<Output = unknown> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaV1Issue> };

/**
 * Standard Schema v1 interface (https://standardschema.dev)
 * Supported natively by Zod 4, Valibot, ArkType, Effect, Typia, and custom validators.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown
    ) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
    readonly types?: {
      readonly input: Input;
      readonly output: Output;
    };
  };
}

export const isStandardSchema = (schema: any): schema is StandardSchemaV1 =>
  Boolean(
    schema &&
    typeof schema === 'object' &&
    '~standard' in schema &&
    schema['~standard'] &&
    typeof schema['~standard'].validate === 'function'
  );

const formatStandardResult = (res: any): { ok: boolean; data?: any; error?: any } => {
  if (!res || typeof res !== 'object') {
    return { ok: false, error: { message: 'Invalid validator result' } };
  }
  if (Array.isArray(res.issues)) {
    return {
      ok: false,
      error: res.issues.map((iss: any) => ({
        message: iss?.message || 'Validation failed',
        ...(iss?.path ? { path: iss.path.map((p: any) => (typeof p === 'object' && p !== null && 'key' in p ? p.key : p)) } : {})
      }))
    };
  }
  if ('value' in res) {
    return { ok: true, data: res.value };
  }
  return { ok: false, error: { message: 'Invalid validator result' } };
};

/**
 * Universal Standard Schema v1 Engine (Valibot, ArkType, Zod 4, Effect, etc.)
 * Always awaits async validators and fails closed on issues or thrown errors.
 */
export const standard = (schema: StandardSchemaV1): Middleware => {
  const mw: Middleware = async (ctx: any, next?: any) => {
    try {
      const isCtx = ctx instanceof Object && 'req' in ctx;
      const body = isCtx ? await ctx.jsonBody() : await ctx.json();
      const raw = await schema['~standard'].validate(body);
      const r = formatStandardResult(raw);
      if (!r.ok) {
        return errorJSON({
          status: 'error',
          code: 'VALIDATION_FAILED',
          errors: r.error
        });
      }
      if (isCtx) (ctx as any).body = r.data;
      return next ? next() : undefined;
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Invalid JSON payload' });
    }
  };
  (mw as any).__schema = schema;
  return mw;
};

/**
 * Smart Dispatcher (v)
 */
export const validate = (rawSchema: any): Middleware => {
  const schema = unwrapSchema(rawSchema);
  if (!schema || typeof schema !== 'object') return native(schema);
  if ('_def' in schema) return zod(schema);
  if (isStandardSchema(schema)) return standard(schema);
  if (schema.kind || schema[Symbol.for('TypeBox.Kind')]) {
    return typebox(schema);
  }
  if (schema.type) {
    try {
      return typebox(schema);
    } catch {
      return native(schema);
    }
  }
  return native(schema);
};

export { typebox as t, zod as z, native as n, validate as v };

export interface RouteDetail {
  summary?: string;
  description?: string;
  tags?: string[];
}

export interface RouteSchemas {
  body?: any;
  query?: any;
  params?: any;
  headers?: any;
  cookies?: any;
  response?: any;
  /** Strip undeclared properties from validated body using JIT projector (prevents Mass Assignment) */
  stripUnknown?: boolean;
  detail?: RouteDetail;
  maxBodySize?: number;
}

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

const compileNativeCheck = (schema: any): ((val: any) => { ok: boolean; data?: any; error?: any }) => {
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

type CheckResult = { ok: boolean; data?: any; error?: any };
type SchemaChecker = (val: any) => CheckResult | Promise<CheckResult>;

export const unwrapSchema = (schema: any): any =>
  typeof schema === 'function' && '__schema' in schema ? (schema as any).__schema : schema;

export const compileSingleSchema = (rawSchema: any): SchemaChecker => {
  const schema = unwrapSchema(rawSchema);
  if (!schema || typeof schema !== 'object') {
    return () => ({ ok: false, error: { message: 'Invalid schema definition' } });
  }
  if ('_def' in schema) {
    return (val: any) => {
      const r = schema.safeParse(val);
      return r.success ? { ok: true, data: r.data } : { ok: false, error: r.error.flatten() };
    };
  }
  if (isStandardSchema(schema)) {
    const fn = schema['~standard'].validate;
    return (val: any) => {
      const raw = fn(val);
      if (raw && typeof (raw as any).then === 'function') {
        return (raw as Promise<any>).then(
          (resolved) => formatStandardResult(resolved),
          () => ({ ok: false, error: { message: 'Validation failed' } })
        );
      }
      return formatStandardResult(raw);
    };
  }
  const tbOptional = Symbol.for('TypeBox.Optional');
  const isTopOptional = schema[tbOptional] !== undefined;
  try {
    const check = Compiler.TypeCompiler.Compile(schema);
    return (val: any) => {
      if (isTopOptional && val === undefined) return { ok: true, data: undefined };
      if (check.Check(val)) return { ok: true, data: val };
      const first = check.Errors(val).First();
      return { ok: false, error: { message: first?.message || 'Invalid input', path: first?.path } };
    };
  } catch {
    return compileNativeCheck(schema);
  }
};

const buildArrayProjectorStmts = (
  itemsSchema: any,
  srcArrVar: string,
  dstAssignPrefix: string,
  depth: number,
  idx: number
): string | null => {
  if (!itemsSchema) return null;
  const arrOut = `ar_${depth}_${idx}`;
  const arrIdx = `j_${depth}_${idx}`;
  const itemVar = `ai_${depth}_${idx}`;
  if (itemsSchema.type === 'array' && itemsSchema.items) {
    const innerStmts = buildArrayProjectorStmts(itemsSchema.items, itemVar, `${arrOut}[${arrIdx}] = `, depth + 1, idx + 1);
    if (innerStmts === null) return null;
    return `if (Array.isArray(${srcArrVar})) {\n` +
      `  const ${arrOut} = new Array(${srcArrVar}.length);\n` +
      `  for (let ${arrIdx} = 0; ${arrIdx} < ${srcArrVar}.length; ${arrIdx}++) {\n` +
      `    const ${itemVar} = ${srcArrVar}[${arrIdx}];\n` +
      `    ${innerStmts}\n` +
      `  }\n` +
      `  ${dstAssignPrefix}${arrOut};\n` +
      `} else {\n  ${dstAssignPrefix}${srcArrVar};\n}`;
  }
  const itemDst = `ao_${depth}_${idx}`;
  const itemStmts = buildProjectorStatements(itemsSchema, itemVar, itemDst, depth + 1);
  if (itemStmts === null) return null;
  return `if (Array.isArray(${srcArrVar})) {\n` +
    `  const ${arrOut} = new Array(${srcArrVar}.length);\n` +
    `  for (let ${arrIdx} = 0; ${arrIdx} < ${srcArrVar}.length; ${arrIdx}++) {\n` +
    `    const ${itemVar} = ${srcArrVar}[${arrIdx}];\n` +
    `    if (${itemVar} && typeof ${itemVar} === 'object' && !Array.isArray(${itemVar})) {\n` +
    `      const ${itemDst} = {};\n${itemStmts}      ${arrOut}[${arrIdx}] = ${itemDst};\n` +
    `    } else {\n      ${arrOut}[${arrIdx}] = ${itemVar};\n    }\n` +
    `  }\n` +
    `  ${dstAssignPrefix}${arrOut};\n` +
    `} else {\n  ${dstAssignPrefix}${srcArrVar};\n}`;
};

const buildProjectorStatements = (schema: any, srcVar: string, dstVar: string, depth = 0): string | null => {
  const props = schema?.properties;
  if (!props || typeof props !== 'object') return null;
  let stmts = '';
  let idx = 0;
  for (const [k, subSchema] of Object.entries<any>(props)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const keyLit = JSON.stringify(k);
    const valVar = `v_${depth}_${idx++}`;
    const nestedDst = `d_${depth}_${idx}`;
    stmts += `const ${valVar} = Object.hasOwn(${srcVar}, ${keyLit}) ? ${srcVar}[${keyLit}] : undefined;\n`;

    if (subSchema?.type === 'array' && subSchema?.items) {
      const arrBlock = buildArrayProjectorStmts(subSchema.items, valVar, `${dstVar}[${keyLit}] = `, depth, idx);
      if (arrBlock !== null) {
        stmts += `if (${valVar} !== undefined) {\n${arrBlock}\n}\n`;
        continue;
      }
    }

    const nestedStmts = buildProjectorStatements(subSchema, valVar, nestedDst, depth + 1);
    if (nestedStmts !== null) {
      stmts += `if (${valVar} !== undefined) {\n`;
      stmts += `  if (${valVar} && typeof ${valVar} === 'object' && !Array.isArray(${valVar})) {\n`;
      stmts += `    const ${nestedDst} = {};\n${nestedStmts}    ${dstVar}[${keyLit}] = ${nestedDst};\n`;
      stmts += `  } else {\n    ${dstVar}[${keyLit}] = ${valVar};\n  }\n}\n`;
    } else {
      stmts += `if (${valVar} !== undefined) ${dstVar}[${keyLit}] = ${valVar};\n`;
    }
  }
  return stmts;
};

const schemaNeedsFallbackProjector = (schema: any): boolean => {
  if (!schema || typeof schema !== 'object') return false;
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf) || Array.isArray(schema.allOf)) return true;
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') return true;
  if (schema.patternProperties && typeof schema.patternProperties === 'object') return true;
  if (Array.isArray(schema.items)) return true;
  if (schema.type === 'array' && schema.items) return schemaNeedsFallbackProjector(schema.items);
  if (schema.properties && typeof schema.properties === 'object') {
    for (const sub of Object.values<any>(schema.properties)) {
      if (schemaNeedsFallbackProjector(sub)) return true;
    }
  }
  return false;
};

const collectAllOfObjectProps = (schema: any, outProps: Record<string, any>): boolean => {
  let hasProps = false;
  if (schema?.properties && typeof schema.properties === 'object') {
    Object.assign(outProps, schema.properties);
    hasProps = true;
  }
  if (Array.isArray(schema?.allOf)) {
    for (const sub of schema.allOf) {
      if (collectAllOfObjectProps(sub, outProps)) hasProps = true;
    }
  }
  return hasProps;
};

const _branchValidatorCache = new WeakMap<object, (val: any) => CheckResult>();
const getCachedBranchValidator = (branch: object): ((val: any) => CheckResult) => {
  let fn = _branchValidatorCache.get(branch);
  if (!fn) {
    fn = compileSingleSchema(branch) as (val: any) => CheckResult;
    _branchValidatorCache.set(branch, fn);
  }
  return fn;
};

const projectWithSchema = (val: any, schema: any): any => {
  if (!schema || typeof schema !== 'object' || val === null || typeof val !== 'object') return val;

  if (Array.isArray(val)) {
    if (Array.isArray(schema.items)) {
      return val.map((item, i) => (schema.items[i] ? projectWithSchema(item, schema.items[i]) : item));
    }
    if (schema.items && typeof schema.items === 'object') {
      return val.map((item) => projectWithSchema(item, schema.items));
    }
    return val;
  }

  const branches = schema.anyOf || schema.oneOf;
  if (Array.isArray(branches) && branches.length > 0) {
    let matchedBranch: any = null;
    for (const b of branches) {
      if (b && typeof b === 'object' && getCachedBranchValidator(b)(val).ok) {
        matchedBranch = b;
        break;
      }
    }
    if (matchedBranch) {
      if (schema.properties && typeof schema.properties === 'object') {
        const merged = { ...schema.properties, ...(matchedBranch.properties || {}) };
        const out: Record<string, any> = {};
        for (const [k, sub] of Object.entries<any>(merged)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (Object.hasOwn(val, k) && val[k] !== undefined) {
            out[k] = projectWithSchema(val[k], sub);
          }
        }
        return out;
      }
      return projectWithSchema(val, matchedBranch);
    }
    if (!schema.properties) return val;
  }

  if (Array.isArray(schema.allOf)) {
    const mergedProps: Record<string, any> = {};
    if (collectAllOfObjectProps(schema, mergedProps)) {
      const out: Record<string, any> = {};
      for (const [k, sub] of Object.entries<any>(mergedProps)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (Object.hasOwn(val, k) && val[k] !== undefined) {
          out[k] = projectWithSchema(val[k], sub);
        }
      }
      return out;
    }
  }

  const hasProps = Boolean(schema.properties && typeof schema.properties === 'object');
  const hasPatProps = Boolean(schema.patternProperties && typeof schema.patternProperties === 'object');
  const hasAddProps = Boolean(schema.additionalProperties && typeof schema.additionalProperties === 'object');
  if (hasProps || hasPatProps || hasAddProps) {
    const out: Record<string, any> = {};
    const props = hasProps ? schema.properties : null;
    if (props) {
      for (const [k, sub] of Object.entries<any>(props)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (Object.hasOwn(val, k) && val[k] !== undefined) {
          out[k] = projectWithSchema(val[k], sub);
        }
      }
    }
    if (hasPatProps || hasAddProps) {
      const patterns = hasPatProps
        ? Object.entries<any>(schema.patternProperties).map(([pat, sub]) => ({ re: new RegExp(pat), sub }))
        : [];
      for (const k of Object.keys(val)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (val[k] === undefined || (props && Object.hasOwn(props, k))) continue;
        let matched = false;
        for (let i = 0; i < patterns.length; i++) {
          if (patterns[i]!.re.test(k)) {
            out[k] = projectWithSchema(val[k], patterns[i]!.sub);
            matched = true;
            break;
          }
        }
        if (!matched && hasAddProps) {
          out[k] = projectWithSchema(val[k], schema.additionalProperties);
        }
      }
    }
    return out;
  }

  return val;
};

const compileProjector = (rawSchema: any): ((val: any) => any) | null => {
  const schema = unwrapSchema(rawSchema);
  if (!schema || typeof schema !== 'object' || '_def' in schema || isStandardSchema(schema)) return null; // Zod & Standard Schema produce validated output directly
  if (schemaNeedsFallbackProjector(schema)) {
    return (val: any) => projectWithSchema(val, schema);
  }
  if (schema.type === 'array' && schema.items) {
    if (schema.items.type === 'array') {
      return (val: any) => projectWithSchema(val, schema);
    }
    const itemStmts = buildProjectorStatements(schema.items, 'item', 'outItem');
    if (itemStmts === null) return (val: any) => projectWithSchema(val, schema);
    try {
      return new Function(
        `return function(arr) {
          if (!Array.isArray(arr)) return arr;
          const len = arr.length;
          const out = new Array(len);
          for (let i = 0; i < len; i++) {
            const item = arr[i];
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              const outItem = {};
              ${itemStmts}
              out[i] = outItem;
            } else {
              out[i] = item;
            }
          }
          return out;
        }`
      )();
    } catch {
      return (val: any) => projectWithSchema(val, schema);
    }
  }
  const objStmts = buildProjectorStatements(schema, 'o', 'out');
  if (objStmts === null) return (val: any) => projectWithSchema(val, schema);
  try {
    return new Function(
      `return function(o) {
        if (!o || typeof o !== 'object' || Array.isArray(o)) return o;
        const out = {};
        ${objStmts}
        return out;
      }`
    )();
  } catch {
    return (val: any) => projectWithSchema(val, schema);
  }
};

const STATUS_CODE_RE = /^[1-5]\d\d$/;

/**
 * Detects whether a `response` option is a per-status schema map
 * (e.g. `{ 200: UserSchema, 404: NotFoundSchema }`) rather than a single schema.
 */
export const isStatusResponseMap = (schema: any): boolean => {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  if (
    '~standard' in schema ||
    '_def' in schema ||
    typeof schema.parse === 'function' ||
    'type' in schema ||
    'properties' in schema ||
    'anyOf' in schema ||
    'oneOf' in schema ||
    'allOf' in schema ||
    '$ref' in schema ||
    Symbol.for('TypeBox.Kind') in schema
  ) {
    return false;
  }
  const keys = Object.keys(schema);
  if (keys.length === 0) return false;
  for (let i = 0; i < keys.length; i++) {
    if (!STATUS_CODE_RE.test(keys[i]!)) return false;
  }
  return true;
};

export const createResponseFilter = (rawSchema: any): ((val: any, status?: number) => any) => {
  const schema = unwrapSchema(rawSchema);
  if (isStatusResponseMap(schema)) {
    const byStatus = new Map<number, (val: any, status?: number) => any>();
    for (const [codeStr, subSchema] of Object.entries(schema)) {
      const code = Number(codeStr);
      if (Number.isInteger(code) && code >= 100 && code <= 599) {
        byStatus.set(code, createResponseFilter(subSchema));
      }
    }
    return (val: any, status?: number) => {
      const code = status ?? (val instanceof Response ? val.status : 200);
      const filter = byStatus.get(code);
      return filter ? filter(val, code) : val;
    };
  }

  const check = compileSingleSchema(schema);
  const project = compileProjector(schema);

  const finalize = (r: CheckResult) => {
    if (!r.ok) {
      return errorJSON({ status: 'error', code: 'RESPONSE_VALIDATION_FAILED', error: r.error }, 500);
    }
    return r.data;
  };

  return (val: any) => {
    if (val instanceof Response) return val;
    const filtered = project ? project(val) : val;
    const r = check(filtered);
    if (r && typeof (r as any).then === 'function') {
      return (r as Promise<CheckResult>).then(finalize);
    }
    return finalize(r as CheckResult);
  };
};

const collectPrimitiveTypes = (node: any, out: Set<string>): void => {
  if (!node || typeof node !== 'object') return;
  let cur = node;
  while (cur?._def) {
    const tn = cur._def.typeName;
    if (tn === 'ZodOptional' || tn === 'ZodDefault' || tn === 'ZodNullable') {
      cur = cur._def.innerType;
    } else if (tn === 'ZodEffects') {
      cur = cur._def.schema;
    } else if (tn === 'ZodUnion' && Array.isArray(cur._def.options)) {
      for (let i = 0; i < cur._def.options.length; i++) {
        collectPrimitiveTypes(cur._def.options[i], out);
      }
      return;
    } else {
      out.add(tn);
      return;
    }
  }
  const unions = cur.anyOf || cur.oneOf;
  if (Array.isArray(unions)) {
    for (let i = 0; i < unions.length; i++) {
      collectPrimitiveTypes(unions[i], out);
    }
  }
  if (typeof cur.type === 'string') {
    out.add(cur.type);
  } else if (Array.isArray(cur.type)) {
    for (let i = 0; i < cur.type.length; i++) {
      if (typeof cur.type[i] === 'string') out.add(cur.type[i]);
    }
  }
};

const HEADER_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const buildHeaderObject = (
  src: Headers | Record<string, string> | undefined,
  rawSchema?: any
): Record<string, string> => {
  const hdrObj: Record<string, string> = {};
  if (src) {
    if (typeof (src as Headers).forEach === 'function') {
      (src as Headers).forEach((v, k) => {
        const lower = k.toLowerCase();
        if (!HEADER_FORBIDDEN_KEYS.has(lower)) hdrObj[lower] = v;
      });
    } else {
      for (const [k, v] of Object.entries(src as Record<string, string>)) {
        const lower = k.toLowerCase();
        if (!HEADER_FORBIDDEN_KEYS.has(lower)) hdrObj[lower] = String(v);
      }
    }
  }
  let cur = unwrapSchema(rawSchema);
  while (cur?._def?.typeName === 'ZodEffects') {
    cur = cur._def.schema;
  }
  const props = cur?.properties || (cur?._def?.shape ? (typeof cur._def.shape === 'function' ? cur._def.shape() : cur._def.shape) : null);
  if (props && typeof props === 'object') {
    const toDelete: string[] = [];
    for (const dk of Object.keys(props)) {
      if (HEADER_FORBIDDEN_KEYS.has(dk)) continue;
      const lower = dk.toLowerCase();
      if (dk !== lower && Object.hasOwn(hdrObj, lower)) {
        hdrObj[dk] = hdrObj[lower]!;
        if (!Object.hasOwn(props, lower)) toDelete.push(lower);
      }
    }
    for (let i = 0; i < toDelete.length; i++) {
      delete hdrObj[toDelete[i]!];
    }
  }
  return hdrObj;
};

const NUMERIC_RE = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

export const coerceFields = (obj: Record<string, any>, rawSchema: any): Record<string, any> => {
  let cur = unwrapSchema(rawSchema);
  while (cur?._def?.typeName === 'ZodEffects') {
    cur = cur._def.schema;
  }
  const props = cur?.properties || (cur?._def?.shape ? (typeof cur._def.shape === 'function' ? cur._def.shape() : cur._def.shape) : null);
  if (!props) return obj;
  const out: Record<string, any> = { ...obj };
  for (const [k, propSchema] of Object.entries<any>(props)) {
    if (!Object.hasOwn(out, k)) continue;
    const val = out[k];
    if (typeof val !== 'string') continue;
    const types = new Set<string>();
    collectPrimitiveTypes(propSchema, types);
    if ((types.has('number') || types.has('integer') || types.has('ZodNumber')) && NUMERIC_RE.test(val)) {
      const n = Number(val);
      if (Number.isFinite(n)) {
        out[k] = n;
        continue;
      }
    }
    if (types.has('boolean') || types.has('ZodBoolean')) {
      if (val === 'true') out[k] = true;
      else if (val === 'false') out[k] = false;
    }
  }
  return out;
};

export const schemaValidator = (schemas: RouteSchemas): Middleware => {
  const bodySchema = schemas.body !== undefined ? unwrapSchema(schemas.body) : undefined;
  const querySchema = schemas.query !== undefined ? unwrapSchema(schemas.query) : undefined;
  const paramsSchema = schemas.params !== undefined ? unwrapSchema(schemas.params) : undefined;
  const headersSchema = schemas.headers !== undefined ? unwrapSchema(schemas.headers) : undefined;
  const cookiesSchema = schemas.cookies !== undefined ? unwrapSchema(schemas.cookies) : undefined;
  const responseSchema = schemas.response !== undefined ? unwrapSchema(schemas.response) : undefined;

  const bodyCheck = bodySchema !== undefined ? compileSingleSchema(bodySchema) : null;
  const queryCheck = querySchema !== undefined ? compileSingleSchema(querySchema) : null;
  const paramsCheck = paramsSchema !== undefined ? compileSingleSchema(paramsSchema) : null;
  const headersCheck = headersSchema !== undefined ? compileSingleSchema(headersSchema) : null;
  const cookiesCheck = cookiesSchema !== undefined ? compileSingleSchema(cookiesSchema) : null;
  const bodyProjector = schemas.stripUnknown && bodySchema ? compileProjector(bodySchema) : null;
  const queryProjector = schemas.stripUnknown && querySchema ? compileProjector(querySchema) : null;
  const paramsProjector = schemas.stripUnknown && paramsSchema ? compileProjector(paramsSchema) : null;
  const cookiesProjector = schemas.stripUnknown && cookiesSchema ? compileProjector(cookiesSchema) : null;
  const responseFilter = responseSchema !== undefined ? createResponseFilter(responseSchema) : null;
  const maxBodySize = schemas.maxBodySize ?? 1048576;
  const queryArrayKeys: string[] = [];
  const queryArrayNumeric = new Set<string>();
  {
    let qs: any = querySchema;
    while (qs?._def?.schema) qs = qs._def.schema;
    const qProps = qs?.properties || (qs?._def?.shape ? (typeof qs._def.shape === 'function' ? qs._def.shape() : qs._def.shape) : null);
    const unwrapZod = (node: any): any => {
      let cur = node;
      while (cur?._def) {
        const tn = cur._def.typeName;
        if (tn === 'ZodOptional' || tn === 'ZodDefault' || tn === 'ZodNullable') cur = cur._def.innerType;
        else if (tn === 'ZodEffects') cur = cur._def.schema;
        else break;
      }
      return cur;
    };
    if (qProps) {
      for (const [k, rawPs] of Object.entries<any>(qProps)) {
        const ps = unwrapZod(rawPs);
        const isArr = ps?.type === 'array' || ps?._def?.typeName === 'ZodArray';
        if (!isArr) continue;
        queryArrayKeys.push(k);
        const inner = unwrapZod(ps.items ?? ps._def?.type);
        const it = inner?.type ?? inner?._def?.typeName;
        if (it === 'number' || it === 'integer' || it === 'ZodNumber') queryArrayNumeric.add(k);
      }
    }
  }
  const hasSyncParts = Boolean(paramsCheck || queryCheck || headersCheck || cookiesCheck);

  const validateSyncParts = (ctx: Context): Response | undefined | Promise<Response | undefined> => {
    const runCookies = (): Response | undefined | Promise<Response | undefined> => {
      if (!cookiesCheck) return undefined;
      const coerced = coerceFields(ctx.cookies, cookiesSchema);
      const r = cookiesCheck(coerced);
      if (r && typeof (r as any).then === 'function') {
        return (r as Promise<CheckResult>).then((res) => {
          if (!res.ok) return errorJSON({ status: 'error', code: 'COOKIES_INVALID', error: res.error });
          ctx._cookies = cookiesProjector ? cookiesProjector(res.data) : res.data;
          return undefined;
        });
      }
      const syncR = r as CheckResult;
      if (!syncR.ok) return errorJSON({ status: 'error', code: 'COOKIES_INVALID', error: syncR.error });
      ctx._cookies = cookiesProjector ? cookiesProjector(syncR.data) : syncR.data;
      return undefined;
    };

    const runHeaders = (): Response | undefined | Promise<Response | undefined> => {
      if (!headersCheck) return runCookies();
      const hdrObj = buildHeaderObject(ctx.req.headers, headersSchema);
      const r = headersCheck(hdrObj);
      if (r && typeof (r as any).then === 'function') {
        return (r as Promise<CheckResult>).then((res) =>
          res.ok ? runCookies() : errorJSON({ status: 'error', code: 'HEADERS_INVALID', error: res.error })
        );
      }
      const syncR = r as CheckResult;
      if (!syncR.ok) return errorJSON({ status: 'error', code: 'HEADERS_INVALID', error: syncR.error });
      return runCookies();
    };

    const runQuery = (): Response | undefined | Promise<Response | undefined> => {
      if (!queryCheck) return runHeaders();
      const coerced = coerceFields(ctx.query, querySchema);
      for (const k of queryArrayKeys) {
        const all = ctx.queryAll(k);
        if (all.length > 0) coerced[k] = all.map((v) => (queryArrayNumeric.has(k) && NUMERIC_RE.test(v) ? Number(v) : v));
      }
      const r = queryCheck(coerced);
      if (r && typeof (r as any).then === 'function') {
        return (r as Promise<CheckResult>).then((res) => {
          if (!res.ok) return errorJSON({ status: 'error', code: 'QUERY_INVALID', error: res.error });
          ctx._query = queryProjector ? queryProjector(res.data) : res.data;
          return runHeaders();
        });
      }
      const syncR = r as CheckResult;
      if (!syncR.ok) return errorJSON({ status: 'error', code: 'QUERY_INVALID', error: syncR.error });
      ctx._query = queryProjector ? queryProjector(syncR.data) : syncR.data;
      return runHeaders();
    };

    if (paramsCheck) {
      const coerced = coerceFields(ctx.params, paramsSchema);
      const r = paramsCheck(coerced);
      if (r && typeof (r as any).then === 'function') {
        return (r as Promise<CheckResult>).then((res) => {
          if (!res.ok) return errorJSON({ status: 'error', code: 'PARAMS_INVALID', error: res.error });
          ctx.params = paramsProjector ? paramsProjector(res.data) : res.data;
          return runQuery();
        });
      }
      const syncR = r as CheckResult;
      if (!syncR.ok) return errorJSON({ status: 'error', code: 'PARAMS_INVALID', error: syncR.error });
      ctx.params = paramsProjector ? paramsProjector(syncR.data) : syncR.data;
    }
    return runQuery();
  };

  if (!bodyCheck) {
    const syncMw: Middleware = (ctx: Context, next?: Next) => {
      if (hasSyncParts) {
        const errRes = validateSyncParts(ctx);
        if (errRes && typeof (errRes as any).then === 'function') {
          return (errRes as Promise<Response | undefined>).then((resolved) =>
            resolved ? resolved : (next ? next() : undefined)
          );
        }
        if (errRes) return errRes as Response;
      }
      return next ? next() : undefined;
    };
    (syncMw as any).__routeSchemas = schemas;
    if (responseFilter) (syncMw as any).__responseFilter = responseFilter;
    return syncMw;
  }

  const isZodBody = Boolean(bodySchema && typeof bodySchema === 'object' && '_def' in bodySchema);
  const finishBodyResult = (ctx: Context, r: CheckResult, next?: Next) => {
    if (!r.ok) return errorJSON({ status: 'error', code: 'VALIDATION_FAILED', error: r.error });
    ctx.body = bodyProjector ? bodyProjector(r.data) : r.data;
    return next ? next() : undefined;
  };
  const finishBodyValidation = (ctx: Context, rawBody: any, next?: Next): any => {
    let body = rawBody;
    if (body === null) {
      const reqHdrs = ctx.req?.headers;
      const ct = reqHdrs?.get?.('content-type');
      const cl = reqHdrs?.get?.('content-length');
      const te = reqHdrs?.get?.('transfer-encoding');
      if (!ct && (!cl || cl === '0') && !te) {
        body = undefined;
      }
    }
    let r: CheckResult | Promise<CheckResult>;
    try {
      r = bodyCheck(body);
    } catch {
      if (isZodBody) {
        return bodySchema.safeParseAsync(body).then((zr: any) => {
          if (!zr.success) return errorJSON({ status: 'error', code: 'VALIDATION_FAILED', error: zr.error.flatten() });
          ctx.body = bodyProjector ? bodyProjector(zr.data) : zr.data;
          return next ? next() : undefined;
        });
      }
      r = { ok: false, error: { message: 'Validation failed' } };
    }
    if (r && typeof (r as any).then === 'function') {
      return (r as Promise<CheckResult>).then((resolved) => finishBodyResult(ctx, resolved, next));
    }
    return finishBodyResult(ctx, r as CheckResult, next);
  };

  const runBodyStep = (ctx: Context, next?: Next): any => {
    let bodyOrPromise: any;
    try {
      bodyOrPromise = (ctx as any).jsonBodySyncOrAsync(maxBodySize);
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Malformed JSON payload' });
    }
    if (bodyOrPromise && typeof bodyOrPromise.then === 'function') {
      return bodyOrPromise.then(
        (body: any) => finishBodyValidation(ctx, body, next),
        (e: any) => {
          if (e?.status === 413) {
            return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
          }
          return errorJSON({ status: 'error', message: 'Malformed JSON payload' });
        }
      );
    }
    return finishBodyValidation(ctx, bodyOrPromise, next);
  };

  const mw: Middleware = (ctx: Context, next?: Next) => {
    if (hasSyncParts) {
      const errRes = validateSyncParts(ctx);
      if (errRes && typeof (errRes as any).then === 'function') {
        return (errRes as Promise<Response | undefined>).then((resolved) =>
          resolved ? resolved : runBodyStep(ctx, next)
        );
      }
      if (errRes) return errRes as Response;
    }
    return runBodyStep(ctx, next);
  };
  (mw as any).__schema = bodySchema;
  (mw as any).__routeSchemas = schemas;
  if (responseFilter) (mw as any).__responseFilter = responseFilter;
  return mw;
};