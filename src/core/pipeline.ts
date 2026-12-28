/**
 * Lets the built-in middleware work when middleware of the app calls it, as in `(ctx, next) => limit(ctx, next)`.
 *
 * In `BareJS` the pipeline goes on when a middleware returns, so `next()` returns before the handler has run. The pipeline
 * finds `timeout()`, `etag()` and others by a mark on the function and puts them around the rest. Middleware of the app has
 * no such mark: what it calls puts itself on `ctx`, and the pipeline puts that around the rest.
 */
import type { Context, Next } from './context';

// Each subpath, such as `barejs/etag`, has its own copy of this file
const PIPELINE_NEXT = Symbol.for('barejs.pipelineNext');

/** The `next` that the pipeline of `BareJS` gives to its middleware. */
export const pipelineNext: Next = Object.assign(() => undefined, { [PIPELINE_NEXT]: true });

/** True for the `next` of the pipeline, and when there is none. */
export const isPipelineNext = (next: any): boolean => !next || next[PIPELINE_NEXT] === true;

const LATER = Symbol('barejs.later');

/** What `next()` of `joinPipeline()` throws. It is not an error of the handler. */
export const isLater = (err: unknown): boolean => err === LATER;

const MARKS = [
  '__isStatic', '__compress', '__postResponse', '__wrapHandler', '__circuitBreaker', '__timeout', '__idempotencyCommit',
  '__responseFilter', '__routeSchemas', '__schema', '__isCors', '__isSecurityHeaders', '__isBareAuth', '__isBasicAuth',
  '__rateLimit', '__isDerive'
];

/** Middleware that may call built-in middleware itself. */
export const isAppMiddleware = (fn: any): boolean => !MARKS.some((mark) => fn?.[mark]);

/** For middleware that has work to do after the handler. Copies the marks of `mw`. */
export const joinPipeline = <T extends Function>(mw: T): T => {
  const add = (ctx: Context): undefined => {
    (ctx._around ??= []).push(joined);
    return undefined;
  };
  const joined: any = (ctx: Context, next?: Next, extra?: any) => {
    // `BareEdge`, a handler, or a fallback for a missing route: `next()` waits there
    if (!ctx._inPipeline) return mw(ctx, next, extra);
    if (isPipelineNext(next)) return add(ctx);
    // A function of the app. Without a result it only told the pipeline to go on.
    const check = (out: any) => {
      if (out === undefined) throw LATER;
      return out;
    };
    const own = () => {
      const out: any = next!();
      return typeof out?.then === 'function' ? out.then(check) : check(out);
    };
    const onError = (err: unknown) => {
      if (isLater(err)) return add(ctx);
      throw err;
    };
    try {
      const out = mw(ctx, own, extra);
      return typeof out?.then === 'function' ? out.then(undefined, onError) : out;
    } catch (err) {
      return onError(err);
    }
  };
  return Object.assign(joined, mw);
};

export type ResponseFilter = (data: any, status?: number) => any;

/** Several `response` schemas on one route all apply, the one closest to the handler first. */
export const joinFilters = (outer: ResponseFilter | undefined, inner: ResponseFilter): ResponseFilter =>
  outer === undefined
    ? inner
    : (data, status) => {
        const out = inner(data, status);
        return typeof out?.then === 'function' ? out.then((v: any) => outer(v, status)) : outer(out, status);
      };

/** The filter of all schemas in `pipeline`, or `undefined`. */
export const responseFilterOf = (pipeline: any[]): ResponseFilter | undefined => {
  let filter: ResponseFilter | undefined;
  for (const fn of pipeline) if (fn?.__responseFilter) filter = joinFilters(filter, fn.__responseFilter);
  return filter;
};

/** Keeps the response filter of a schema for the handler. */
export const addResponseFilter = (ctx: Context, filter: ResponseFilter): void => {
  if (ctx._schemaFilter !== filter) ctx._schemaFilter = joinFilters(ctx._schemaFilter, filter);
};
