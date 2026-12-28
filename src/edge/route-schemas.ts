/**
 * Schemas on the routes of `BareEdge`. JSON Schema and TypeBox are checked by `native-schema.ts`, so the bundle holds
 * neither TypeBox nor Zod. Schemas of Zod and Standard Schema bring their own code.
 */
import { createSchemaEngine, isStandardSchema, unwrapSchema, type RouteSchemas } from '../security/schema-engine';
import { isStatusResponseMap } from '../security/response-projector';
import { findUncheckable } from '../security/native-schema';
import { rejectHandler, ROUTE_SCHEMA_KEYS } from '../core/route-options';
import { responseFilterOf } from '../core/pipeline';
import { isRawBody } from '../core/raw-body';
import { macroMiddleware } from '../core/derive';
import { isContextName, type EdgeContext, type EdgeHandler, type EdgeMiddleware } from './context';

const engine = createSchemaEngine();
const SCHEMA_PARTS = ['body', 'query', 'params', 'headers', 'cookies', 'response'] as const;

const checkSchema = (where: string, rawSchema: any): void => {
  const schema = unwrapSchema(rawSchema);
  if (!schema || typeof schema !== 'object' || '_def' in schema || isStandardSchema(schema)) return;
  if (isStatusResponseMap(schema)) {
    for (const [status, one] of Object.entries(schema)) checkSchema(`${where}.${status}`, one);
    return;
  }
  const found = findUncheckable(schema);
  if (found) throw new TypeError(`${where}: barejs/edge cannot check ${found}`);
};

/** Turns the schemas of a route into middleware, and refuses what would otherwise be ignored without a word. */
export const resolveHandlers = <Env>(where: string, items: unknown[], macros: Record<string, any>): Array<EdgeMiddleware<Env>> => {
  const out: Array<EdgeMiddleware<Env>> = [];
  for (const item of items) {
    if (item === false) continue;
    if (typeof item === 'function') {
      out.push(item as EdgeMiddleware<Env>);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) rejectHandler(where, item);
    const schemas = item as RouteSchemas;
    for (const key of Object.keys(schemas)) {
      if (!ROUTE_SCHEMA_KEYS.has(key) && !Object.hasOwn(macros, key)) {
        throw new TypeError(`${where}: unknown route option "${key}". Schemas go under body/query/params/headers/cookies/response, and a macro must be registered with app.macro() first.`);
      }
    }
    for (const part of SCHEMA_PARTS) if (schemas[part] !== undefined) checkSchema(`${where}: ${part}`, schemas[part]);
    if (Object.keys(schemas).some((key) => ROUTE_SCHEMA_KEYS.has(key))) out.push(engine.schemaValidator(schemas) as unknown as EdgeMiddleware<Env>);
    out.push(...macroMiddleware(macros, schemas, isContextName));
  }
  if (typeof items[items.length - 1] !== 'function') throw new TypeError(`${where}: a route needs a handler function`);
  return out;
};

/** Handlers of `filterReplies()` with the one that they were made from. */
const unfiltered = new WeakMap<Function, EdgeHandler<any>>();

/** Sends every reply of `handler` through the `response` schemas of `middlewares`, the last one first. */
export const filterReplies = <Env>(handler: EdgeHandler<Env>, middlewares: Array<EdgeMiddleware<Env>>): EdgeHandler<Env> => {
  const filter = responseFilterOf(middlewares);
  if (!filter) return handler;
  // `route()` adds the routes of another app again. A schema that changes values must not see its own result.
  handler = unfiltered.get(handler) ?? handler;
  const filtered: EdgeHandler<Env> = async (ctx: EdgeContext<Env>) => {
    ctx._rFilter = filter;
    let out: any;
    try {
      out = await handler(ctx);
    } finally {
      ctx._rFilter = undefined;
    }
    return out instanceof Response || isRawBody(out) ? out : filter(out, ctx._status);
  };
  unfiltered.set(filtered, handler);
  return filtered;
};
