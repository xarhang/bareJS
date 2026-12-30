/**
 * BareJS Ultimate Validation Engines
 * All comments must be in English [2026-01-06]
 * Optimized for Bun Runtime & Mechanical Sympathy [2026-01-05]
 */

import { FormatRegistry, Type } from '@sinclair/typebox';
import * as Compiler from '@sinclair/typebox/compiler';
import { z } from 'zod';
import type { Middleware, Next } from '../core/context';
import { DEFAULT_FORMATS, compileNativeCheck, setFormatLookup } from './native-schema';
import { isStatusResponseMap } from './response-projector';
import {
  buildHeaderObject,
  coerceFields,
  createSchemaEngine,
  errorJSON,
  flattenZodError,
  formatStandardResult,
  isStandardSchema,
  unwrapSchema,
  type CompiledSchema,
  type RouteDetail,
  type RouteSchemas,
  type SchemaEngine,
  type StandardSchemaV1,
  type StandardSchemaV1Issue,
  type StandardSchemaV1Result
} from './schema-engine';

export {
  buildHeaderObject,
  coerceFields,
  isStandardSchema,
  isStatusResponseMap,
  unwrapSchema,
  type RouteDetail,
  type RouteSchemas,
  type StandardSchemaV1,
  type StandardSchemaV1Issue,
  type StandardSchemaV1Result
};

for (const [name, fn] of Object.entries(DEFAULT_FORMATS)) {
  if (!FormatRegistry.Has(name)) FormatRegistry.Set(name, fn);
}
setFormatLookup((name) => FormatRegistry.Get(name));

// --- Types & Constants ---
/** BareJS exported `Z`. */
export const Z = z;

// TypeBox only knows a recursive schema (`$id`) once it has compiled it, so it goes in as a branch that never matches
const engine: SchemaEngine = createSchemaEngine((schema, root) => {
  const whole = root?.$id && root !== schema ? Type.Union([schema, Type.Intersect([Type.Never(), root])]) : schema;
  const references = [root, ...Object.values<any>(root?.$defs ?? {})].filter((def) => def?.$id !== undefined);
  return Compiler.TypeCompiler.Compile(whole, references) as CompiledSchema;
});

/** BareJS exported `compileSingleSchema`. `root` is the schema that `rawSchema` is a part of, for its references. */
export const compileSingleSchema: SchemaEngine['compileSingleSchema'] = engine.compileSingleSchema;
/** BareJS exported `createResponseFilter`. */
export const createResponseFilter: SchemaEngine['createResponseFilter'] = engine.createResponseFilter;
/** BareJS exported `schemaValidator`. */
export const schemaValidator: SchemaEngine['schemaValidator'] = engine.schemaValidator;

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
        errors: flattenZodError(result.error)
      });
    }

    if (isCtx) (ctx as any).body = result.data;

    return next ? next() : undefined;
  };
  (mw as any).__schema = schema;
  return mw;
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
