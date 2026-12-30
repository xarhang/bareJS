/**
 * Route schemas without a schema library: Zod and Standard Schema objects bring their own checks, and JSON Schema is
 * checked by the engine that is passed in, or by `native-schema.ts`. `barejs/edge` uses this file alone, so it must not
 * import TypeBox or Zod.
 */

import type { Context, Middleware, Next } from '../core/context';
import { checkLimits } from '../core/check-limit';
import { isProdEnv } from '../core/env';
import { addResponseFilter } from '../core/pipeline';
import { requestOf } from '../core/head-request';
import { compileNativeCheck, isNativeRefSchema } from './native-schema';
import { createProjectorEngine, isStatusResponseMap } from './response-projector';
import { objectSchemaProps, unwrapZod, zodArrayElement, zodTypeName } from './zod-compat';

/** JSON error response of the validators. */
export const errorJSON = (data: any, status = 400): Response =>
  Response.json(data, {
    status,
    headers: { 'Content-Type': 'application/json' }
  });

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

/** What an answer lists of the errors of a body: a small body can have a very large number of them, each with a long path. */
const MAX_ISSUES = 1000;
const MAX_ISSUE_CHARS = 100_000;

/** The issues that fit in an answer, always the first one. */
const listedIssues = (issues: any[]): Array<{ message: string; path?: any[] }> => {
  const out: Array<{ message: string; path?: any[] }> = [];
  let chars = 0;
  for (let i = 0; i < issues.length && i < MAX_ISSUES; i++) {
    const iss = issues[i];
    const message = iss?.message || 'Validation failed';
    const path = iss?.path ? iss.path.map((p: any) => (typeof p === 'object' && p !== null && 'key' in p ? p.key : p)) : undefined;
    chars += String(message).length;
    if (path) for (const p of path) chars += String(p).length + 1;
    if (i > 0 && chars > MAX_ISSUE_CHARS) break;
    out.push(path ? { message, path } : { message });
  }
  return out;
};

/** `error.flatten()` of Zod, for the issues that fit in an answer. Zod's own fails on a field such as `toString`. */
export const flattenZodError = (error: any): { formErrors: string[]; fieldErrors: Record<string, string[]> } => {
  const formErrors: string[] = [];
  const fields = new Map<string, string[]>();
  for (const { message, path } of listedIssues(error.issues)) {
    if (!path?.length) {
      formErrors.push(message);
      continue;
    }
    const name = String(path[0]);
    const list = fields.get(name);
    if (list) list.push(message);
    else fields.set(name, [message]);
  }
  return { formErrors, fieldErrors: Object.fromEntries(fields) };
};

export const formatStandardResult = (res: any): { ok: boolean; data?: any; error?: any } => {
  if (!res || typeof res !== 'object') {
    return { ok: false, error: { message: 'Invalid validator result' } };
  }
  if (Array.isArray(res.issues)) {
    return {
      ok: false,
      error: listedIssues(res.issues)
    };
  }
  if ('value' in res) {
    return { ok: true, data: res.value };
  }
  return { ok: false, error: { message: 'Invalid validator result' } };
};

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

export type CheckResult = { ok: boolean; data?: any; error?: any };
/** Checks a reply, and leaves out what its schema does not name. `_chunk` does it for a part of a stream, and throws when it does not fit. */
interface ResponseFilter {
  (val: any, status?: number): any;
  _chunk?: (val: any, status: number, event?: Record<string, unknown>) => any;
}

/** Whether a part of a stream can have fields. Text, numbers, dates and bytes are sent as they are. */
const hasFields = (val: unknown): boolean =>
  val !== null && typeof val === 'object' && !(val instanceof Date || val instanceof URL || val instanceof ArrayBuffer || val instanceof Blob || ArrayBuffer.isView(val));

/** The iterator that a handler returned, with every part of it through `filter`. */
const filteredParts = (parts: any, filter: (val: any) => any): any => ({
  async next() {
    const step = await parts.next();
    if (step.done) return step;
    try {
      return { done: false, value: await filter(step.value) };
    } catch (e) {
      await parts.return?.();
      throw e;
    }
  },
  return: (val: any) => Promise.resolve(parts.return?.(val)).then(() => ({ done: true, value: val })),
  [Symbol.asyncIterator]() { return this; }
});

export type SchemaChecker = (val: any) => CheckResult | Promise<CheckResult>;

/** BareJS exported `unwrapSchema`. */
export const unwrapSchema = (schema: any): any => {
  if (typeof schema !== 'function') return schema;
  if ('__schema' in schema) return (schema as any).__schema;
  // Everything after this expects an object
  return isStandardSchema(schema) ? { '~standard': schema['~standard'] } : schema;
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
): Record<string, any> => {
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
  // Headers are text, as the query is: `X-Count: 5` fits a number
  return coerceFields(hdrObj, rawSchema);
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

/** A checker that a schema library has compiled, in the shape of TypeBox. */
export interface CompiledSchema {
  Check(value: unknown): boolean;
  Errors(value: unknown): { First(): { message: string; path: string } | undefined };
}

/** Compiles a JSON Schema, or throws when it cannot. `root` is the schema that `schema` is a part of, for its references. */
export type SchemaCompiler = (schema: any, root?: any) => CompiledSchema;

/** The functions that need a way to check JSON Schema. */
export interface SchemaEngine {
  compileSingleSchema(rawSchema: any, root?: any): SchemaChecker;
  createResponseFilter(rawSchema: any): (val: any, status?: number) => any;
  schemaValidator(schemas: RouteSchemas): Middleware;
}

/** Without `compile`, and for what it cannot compile, `native-schema.ts` checks JSON Schema. */
export const createSchemaEngine = (compile?: SchemaCompiler): SchemaEngine => {
  /** `root` is the schema that `rawSchema` is a part of, for its references. */
  const compileSingleSchema = (rawSchema: any, root?: any): SchemaChecker => {
    const schema = unwrapSchema(rawSchema);
    if (!schema || typeof schema !== 'object') {
      return () => ({ ok: false, error: { message: 'Invalid schema definition' } });
    }
    if ('_def' in schema) {
      return (val: any) => {
        try {
          const r = schema.safeParse(val);
          return r.success ? { ok: true, data: r.data } : { ok: false, error: flattenZodError(r.error) };
        } catch {
          if (typeof schema.safeParseAsync === 'function') {
            return schema.safeParseAsync(val).then(
              (r: any) => (r.success ? { ok: true, data: r.data } : { ok: false, error: flattenZodError(r.error) }),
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
    if (!compile || (root && isNativeRefSchema(root))) return compileNative();
    try {
      const check = compile(schema, root);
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

  const createResponseFilter = (rawSchema: any): ResponseFilter => {
    const schema = unwrapSchema(rawSchema);
    if (isStatusResponseMap(schema)) {
      const byStatus = new Map<number, ResponseFilter>();
      for (const [codeStr, subSchema] of Object.entries(schema)) {
        const code = Number(codeStr);
        if (Number.isInteger(code) && code >= 100 && code <= 599) {
          byStatus.set(code, createResponseFilter(subSchema));
        }
      }
      const pick: ResponseFilter = (val: any, status?: number) => {
        const code = status ?? (val instanceof Response ? val.status : 200);
        const filter = byStatus.get(code);
        return filter ? filter(val, code) : val;
      };
      pick._chunk = (val, status, event) => {
        const filter = byStatus.get(status);
        return filter ? filter._chunk!(val, status, event) : val;
      };
      return pick;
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

    const stripped = (val: any): CheckResult | Promise<CheckResult> => {
      let filtered = val;
      if (project) {
        try {
          filtered = project(val);
        } catch (e) {
          if (e instanceof RangeError) return { ok: false, error: { message: 'Value is nested too deeply' } };
          throw e;
        }
      }
      return check(filtered);
    };
    const isLater = (r: any): r is Promise<CheckResult> => typeof r?.then === 'function';

    const chunk = (val: any, _status: number, event?: Record<string, unknown>): any => {
      if (!hasFields(val)) return val;
      const refuse = (r: CheckResult): never => {
        throw new Error(`A part of a streamed reply does not match the response schema: ${JSON.stringify(r.error)}`);
      };
      const first = stripped(val);
      // The schema names the data of an event, or the whole event: `{ data }`
      const asEvent = (r: CheckResult): any => {
        if (r.ok) return r.data;
        if (!event) return refuse(r);
        const whole = stripped({ ...event, data: val });
        const pick = (w: CheckResult): any => (w.ok && w.data?.data !== undefined ? w.data.data : refuse(r));
        return isLater(whole) ? whole.then(pick) : pick(whole);
      };
      return isLater(first) ? first.then(asEvent) : asEvent(first);
    };

    const filter: ResponseFilter = (val: any) => {
      if (val instanceof Response) return val;
      if (val !== null && typeof val === 'object' && typeof val.next === 'function') return filteredParts(val, (part) => chunk(part, 200));
      const r = stripped(val);
      return isLater(r) ? r.then(finalize) : finalize(r);
    };
    filter._chunk = chunk;
    return filter;
  };

  const schemaValidator = (schemas: RouteSchemas): Middleware => {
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
    checkLimits('A route', { maxBodySize });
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
        tbFast = compile?.(bodySchema) ?? null;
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
            if (!zr.success) return errorJSON({ status: 'error', code: 'VALIDATION_FAILED', error: flattenZodError(zr.error) });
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

  return { compileSingleSchema, createResponseFilter, schemaValidator };
};
