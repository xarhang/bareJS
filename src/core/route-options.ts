/** Options with schemas that a route can have. */
export const ROUTE_SCHEMA_KEYS = new Set(['body', 'query', 'params', 'headers', 'cookies', 'response', 'stripUnknown', 'detail', 'maxBodySize']);

/** A middleware that cannot run must stop the app at startup: skipping it would leave the route open. */
export const rejectHandler = (where: string, item: unknown): never => {
  const got = Array.isArray(item) ? 'an array (spread it: ...middlewares)' : item === null ? 'null' : typeof item;
  throw new TypeError(`${where}: expected a middleware function, got ${got}`);
};
