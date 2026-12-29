/**
 * Vercel Functions & Edge Runtime adapter (`vercel` / `handle`).
 *
 * @module
 */

/** Configuration and type contract for `VercelContext`. */
export interface VercelContext {
  waitUntil?(promise: Promise<any>): void;
  [key: string]: any;
}

interface FetchableApp {
  fetch(req: Request, peerIpOrEnv?: any, executionCtx?: any): Response | Promise<Response>;
}

/**
 * Vercel Functions & Edge Runtime Web Fetch adapter.
 * Usage:
 * - `export default { fetch: handle(app) };`
 * - `export const GET = handle(app); export const POST = handle(app);`
 */
export const handle = (
  app: FetchableApp
): ((req: Request, context?: VercelContext) => Response | Promise<Response>) => {
  return (req: Request, context?: VercelContext): Response | Promise<Response> => {
    const execCtx =
      typeof context?.waitUntil === 'function'
        ? { waitUntil: (p: Promise<any>) => context.waitUntil!(p) }
        : undefined;
    const env =
      context ??
      (typeof process !== 'undefined' && process.env ? process.env : {});
    return app.fetch(req, env, execCtx);
  };
};

/** BareJS exported `vercel`. */
export const vercel = handle;
