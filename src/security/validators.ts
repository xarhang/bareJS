/**
 * BareJS Ultimate Validation Engines
 * All comments must be in English [2026-01-06]
 * Optimized for Bun Runtime & Mechanical Sympathy [2026-01-05]
 */

import { FormatRegistry, Type } from '@sinclair/typebox';
import * as Compiler from '@sinclair/typebox/compiler';
import { z } from 'zod';
import type { Context, Middleware, Next } from '../core/context';
import { isProdEnv } from '../core/env';
import { addResponseFilter } from '../core/pipeline';
import { requestOf } from '../core/head-request';
import { DEFAULT_FORMATS, compileNativeCheck, isNativeRefSchema } from './native-schema';
import { createProjectorEngine, isStatusResponseMap } from './response-projector';
import { objectSchemaProps, unwrapZod, zodArrayElement, zodTypeName } from './zod-compat';

export { isStatusResponseMap };

for (const [name, fn] of Object.entries(DEFAULT_FORMATS)) {
  if (!FormatRegistry.Has(name)) FormatRegistry.Set(name, fn);
}

// --- Types & Constants ---
/** BareJS exported `Z`. */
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
 * Pre-compiled JIT validation.
 */
export const typebox = (schema: any): Middleware => {
  const check = Compiler.TypeCompiler.Compile(schema);

  const mw: Middleware = async (ctx: any, next?: Next) => {
    const isCtx = ctx instanceof Object && 'req' in ctx;
    let body: any;
    try {
      body = isCtx ? await ctx.jsonBody(undefined, true) : await ctx.json();
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Malformed JSON payload' });
    }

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
    const isCtx = ctx instanceof Object && 'req' in ctx;
    let body: any;
    try {
      body = isCtx ? await ctx.jsonBody(undefined, true) : await ctx.json();
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Invalid JSON payload' });
    }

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
  };
  (mw as any).__schema = schema;
  return mw;
};

/**
 * Zod Engine (z)
 */
export const zod = (schema: z.ZodSchema): Middleware => {
  const mw: Middleware = async (ctx: any, next?: any) => {
    const isCtx = ctx instanceof Object && 'req' in ctx;
    let body: any;
    try {
      body = isCtx ? await ctx.jsonBody(undefined, true) : await ctx.json();
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Invalid JSON payload' });
    }

    let result: any;
    try {
      result = await schema.safeParseAsync(body);
    } catch {
      return errorJSON({
        status: 'error',
        code: 'ZOD_ERROR',
        message: 'Validation failed'
      });
    }

    if (!result.success) {
      return errorJSON({
        status: 'error',
        code: 'ZOD_ERROR',
        errors: result.error.flatten()
      });
    }

    if (isCtx) (ctx as any).body = result.data;

    return next ? next() : undefined;
  };
  (mw as any).__schema = schema;
  return mw;
};

/** Configuration and type contract for `StandardSchemaV1Issue`. */
export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

/** Type definition for `StandardSchemaV1Result`. */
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

/** BareJS exported `isStandardSchema`. */
export const isStandardSchema = (schema: any): schema is StandardSchemaV1 =>
  Boolean(
    schema &&
    (typeof schema === 'object' || typeof schema === 'function') && // a schema of ArkType is a function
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
    const isCtx = ctx instanceof Object && 'req' in ctx;
    let body: any;
    try {
      body = isCtx ? await ctx.jsonBody(undefined, true) : await ctx.json();
    } catch (e: any) {
      if (e?.status === 413) {
        return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
      }
      return errorJSON({ status: 'error', message: 'Invalid JSON payload' });
    }

    let raw: any;
    try {
      raw = await schema['~standard'].validate(body);
    } catch {
      return errorJSON({
        status: 'error',
        code: 'VALIDATION_FAILED',
        message: 'Validation failed'
      });
    }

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

/** Configuration and type contract for `RouteDetail`. */
export interface RouteDetail {
  summary?: string;
  description?: string;
  tags?: string[];
  /** Controls `barejs/mcp` auto-discovery: set `false` to always hide a route, or `true` to opt in under `mcp({ expose: 'annotated' })`. */
  mcp?: boolean;
}

/** Configuration and type contract for `RouteSchemas`. */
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

type CheckResult = { ok: boolean; data?: any; error?: any };
type SchemaChecker = (val: any) => CheckResult | Promise<CheckResult>;

/** BareJS exported `unwrapSchema`. */
export const unwrapSchema = (schema: any): any => {
  if (typeof schema !== 'function') return schema;
  if ('__schema' in schema) return (schema as any).__schema;
  // Everything after this expects an object
  return isStandardSchema(schema) ? { '~standard': schema['~standard'] } : schema;
};

/** BareJS exported `compileSingleSchema`. `root` is the schema that `rawSchema` is a part of, for its references. */
export const compileSingleSchema = (rawSchema: any, root?: any): SchemaChecker => {
  const schema = unwrapSchema(rawSchema);
  if (!schema || typeof schema !== 'object') {
    return () => ({ ok: false, error: { message: 'Invalid schema definition' } });
  }
  if ('_def' in schema) {
    return (val: any) => {
      try {
        const r = schema.safeParse(val);
        return r.success ? { ok: true, data: r.data } : { ok: false, error: r.error.flatten() };
      } catch {
        if (typeof schema.safeParseAsync === 'function') {
          return schema.safeParseAsync(val).then(
            (r: any) => (r.success ? { ok: true, data: r.data } : { ok: false, error: r.error.flatten() }),
            () => ({ ok: false, error: { message: 'Validation failed' } })
          );
        }
        return { ok: false, error: { message: 'Validation failed' } };
      }
    };
  }
  if (isStandardSchema(schema)) {
    const fn = schema['~standard'].validate;
    return (val: any) => {
      let raw: any;
      try {
        raw = fn(val);
      } catch {
        return { ok: false, error: { message: 'Validation failed' } };
      }
      if (raw && typeof (raw as any).then === 'function') {
        return (raw as Promise<any>).then(
          (resolved) => formatStandardResult(resolved),
          () => ({ ok: false, error: { message: 'Validation failed' } })
        );
      }
      return formatStandardResult(raw);
    };
  }
  const isTopOptional = schema[Symbol.for('TypeBox.Optional')] !== undefined;
  const compileNative = (): SchemaChecker => {
    const check = compileNativeCheck(schema, root);
    return isTopOptional ? (val) => (val === undefined ? { ok: true, data: undefined } : check(val)) : check;
  };
  if (root && isNativeRefSchema(root)) return compileNative();
  try {
    // TypeBox only knows a recursive schema (`$id`) once it has compiled it, so it goes in as a branch that never matches
    const whole = root?.$id && root !== schema ? Type.Union([schema, Type.Intersect([Type.Never(), root])]) : schema;
    const references = [root, ...Object.values<any>(root?.$defs ?? {})].filter((def) => def?.$id !== undefined);
    const check = Compiler.TypeCompiler.Compile(whole, references);
    return (val: any) => {
      if (isTopOptional && val === undefined) return { ok: true, data: undefined };
      if (check.Check(val)) return { ok: true, data: val };
      const first = check.Errors(val).First();
      return { ok: false, error: { message: first?.message || 'Invalid input', path: first?.path } };
    };
  } catch {
    return compileNative();
  }
};

const { compileProjector } = createProjectorEngine({ compileSingleSchema, unwrapSchema });

/** Projector for request data. Data that is nested too deeply to strip is refused with a 400. */
const compileInputProjector = (schema: any): ((val: any) => any) | null => {
  const project = compileProjector(schema);
  return project && ((val: any) => {
    try {
      return project(val);
    } catch (e) {
      throw e instanceof RangeError ? Object.assign(new Error('Value is nested too deeply'), { status: 400 }) : e;
    }
  });
};

/** BareJS exported `createResponseFilter`. */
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
      return errorJSON(
        isProdEnv()
          ? { status: 'error', code: 'RESPONSE_VALIDATION_FAILED', message: 'Internal Server Error' }
          : { status: 'error', code: 'RESPONSE_VALIDATION_FAILED', error: r.error },
        500
      );
    }
    return r.data;
  };

  return (val: any) => {
    if (val instanceof Response) return val;
    let filtered = val;
    if (project) {
      try {
        filtered = project(val);
      } catch (e) {
        if (e instanceof RangeError) return finalize({ ok: false, error: { message: 'Value is nested too deeply' } });
        throw e;
      }
    }
    const r = check(filtered);
    if (r && typeof (r as any).then === 'function') {
      return (r as Promise<CheckResult>).then(finalize);
    }
    return finalize(r as CheckResult);
  };
};

const collectPrimitiveTypes = (node: any, out: Set<string>): void => {
  if (!node || typeof node !== 'object') return;
  const cur = unwrapZod(node);
  if (!cur) return;
  if (cur._def) {
    const tn = zodTypeName(cur);
    if (tn === 'ZodUnion' && Array.isArray(cur._def.options)) {
      for (let i = 0; i < cur._def.options.length; i++) {
        collectPrimitiveTypes(cur._def.options[i], out);
      }
    } else if (tn) {
      out.add(tn);
    }
    return;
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

/** BareJS exported `buildHeaderObject`. */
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
  const props = objectSchemaProps(unwrapSchema(rawSchema));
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

const NUMERIC_RE = /^\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?\s*$/;
const isNumericString = (v: string): boolean => v.length <= 128 && NUMERIC_RE.test(v);

/** BareJS exported `coerceFields`. */
export const coerceFields = (obj: Record<string, any>, rawSchema: any): Record<string, any> => {
  const props = objectSchemaProps(unwrapSchema(rawSchema));
  if (!props) return obj;
  const out: Record<string, any> = { ...obj };
  for (const [k, propSchema] of Object.entries<any>(props)) {
    if (!Object.hasOwn(out, k)) continue;
    const val = out[k];
    if (typeof val !== 'string') continue;
    const types = new Set<string>();
    collectPrimitiveTypes(propSchema, types);
    if ((types.has('number') || types.has('integer') || types.has('ZodNumber')) && isNumericString(val)) {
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

const handleBodyParseError = (e: any): Response => {
  if (e?.status === 413) {
    return errorJSON({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' }, 413);
  }
  return errorJSON({ status: 'error', message: 'Malformed JSON payload' });
};

/** BareJS exported `schemaValidator`. */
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
  const bodyProjector = schemas.stripUnknown && bodySchema ? compileInputProjector(bodySchema) : null;
  const queryProjector = schemas.stripUnknown && querySchema ? compileInputProjector(querySchema) : null;
  const paramsProjector = schemas.stripUnknown && paramsSchema ? compileInputProjector(paramsSchema) : null;
  const cookiesProjector = schemas.stripUnknown && cookiesSchema ? compileInputProjector(cookiesSchema) : null;
  const responseFilter = responseSchema !== undefined ? createResponseFilter(responseSchema) : null;
  const maxBodySize = schemas.maxBodySize ?? 1048576;
  const queryArrayKeys: string[] = [];
  const queryArrayNumeric = new Set<string>();
  {
    const qProps = objectSchemaProps(querySchema);
    if (qProps) {
      for (const [k, rawPs] of Object.entries<any>(qProps)) {
        const ps = unwrapZod(rawPs);
        const isArr = ps?.type === 'array' || zodTypeName(ps) === 'ZodArray';
        if (!isArr) continue;
        queryArrayKeys.push(k);
        const inner = unwrapZod(ps.items ?? zodArrayElement(ps));
        const it = zodTypeName(inner) ?? inner?.type;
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
        if (all.length > 0) {
          coerced[k] = all.map((v) => {
            if (queryArrayNumeric.has(k) && isNumericString(v)) {
              const n = Number(v);
              return Number.isFinite(n) ? n : v;
            }
            return v;
          });
        }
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
      if (responseFilter && ctx._inPipeline) addResponseFilter(ctx, responseFilter);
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
    (syncMw as any).__responseOnly = !hasSyncParts;
    if (responseFilter) (syncMw as any).__responseFilter = responseFilter;
    return syncMw;
  }

  if (
    !hasSyncParts &&
    bodySchema !== undefined &&
    bodySchema !== null &&
    typeof bodySchema === 'object' &&
    !bodyProjector &&
    !('_def' in bodySchema) &&
    !isStandardSchema(bodySchema)
  ) {
    let tbFast: any = null;
    try {
      tbFast = Compiler.TypeCompiler.Compile(bodySchema);
    } catch {
      tbFast = null;
    }
    if (tbFast) {
      const isTopOptional = bodySchema[Symbol.for('TypeBox.Optional')] !== undefined;
      const finishTbFast = (ctx: Context, rawBody: any, next?: Next): any => {
        let body = rawBody;
        if (body === null) {
          const reqHdrs = requestOf(ctx)?.headers;
          const ct = reqHdrs?.get?.('content-type');
          const cl = reqHdrs?.get?.('content-length');
          const te = reqHdrs?.get?.('transfer-encoding');
          if (!ct && (!cl || cl === '0') && !te) {
            body = undefined;
          }
        }
        let fastOk = false;
        try {
          fastOk = (isTopOptional && body === undefined) || tbFast.Check(body);
        } catch {
          return errorJSON({
            status: 'error',
            code: 'VALIDATION_FAILED',
            error: { message: 'Invalid input' }
          });
        }
        if (fastOk) {
          ctx.body = body;
          return next ? next() : undefined;
        }
        const first = tbFast.Errors(body).First();
        return errorJSON({
          status: 'error',
          code: 'VALIDATION_FAILED',
          error: { message: first?.message || 'Invalid input', path: first?.path }
        });
      };
      const fastMw: Middleware = (ctx: Context, next?: Next) => {
        if (responseFilter && ctx._inPipeline) addResponseFilter(ctx, responseFilter);
        let bodyOrPromise: any;
        try {
          bodyOrPromise = (ctx as any).jsonBodySyncOrAsync(maxBodySize, true);
        } catch (e: any) {
          return handleBodyParseError(e);
        }
        if (bodyOrPromise && typeof bodyOrPromise.then === 'function') {
          return bodyOrPromise.then(
            (body: any) => finishTbFast(ctx, body, next),
            handleBodyParseError
          );
        }
        return finishTbFast(ctx, bodyOrPromise, next);
      };
      (fastMw as any).__schema = bodySchema;
      (fastMw as any).__bodyOnly = true;
      // For the server routes of Bun, which read the body themselves and so save the promises between these steps
      (fastMw as any).__bodySteps = { maxBodySize, onBody: finishTbFast, onUnreadable: handleBodyParseError };
      (fastMw as any).__routeSchemas = schemas;
      if (responseFilter) (fastMw as any).__responseFilter = responseFilter;
      return fastMw;
    }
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
      const reqHdrs = requestOf(ctx)?.headers;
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
      bodyOrPromise = (ctx as any).jsonBodySyncOrAsync(maxBodySize, true);
    } catch (e: any) {
      return handleBodyParseError(e);
    }
    if (bodyOrPromise && typeof bodyOrPromise.then === 'function') {
      return bodyOrPromise.then(
        (body: any) => finishBodyValidation(ctx, body, next),
        handleBodyParseError
      );
    }
    return finishBodyValidation(ctx, bodyOrPromise, next);
  };

  const mw: Middleware = (ctx: Context, next?: Next) => {
    if (responseFilter && ctx._inPipeline) addResponseFilter(ctx, responseFilter);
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
  // Only uses `ctx.jsonBodySyncOrAsync()`, `ctx.body` and `ctx.req.headers`, so the uWebSockets.js fast path can run it too
  (mw as any).__bodyOnly = !hasSyncParts;
  (mw as any).__routeSchemas = schemas;
  if (responseFilter) (mw as any).__responseFilter = responseFilter;
  return mw;
};