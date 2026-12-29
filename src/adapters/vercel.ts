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

/** `process.env`, copied once: it is slow to read on Node.js. */
let processEnv: Record<string, any> | undefined;

/** Vercel overwrites these headers with the address that connected to it, so a client cannot set them. */
const clientIp = (req: Request): string | undefined =>
  req.headers.get('x-real-ip')?.trim() || req.headers.get('x-forwarded-for')?.split(',', 1)[0]!.trim() || undefined;

/**
 * Vercel Functions & Edge Runtime Web Fetch adapter.
 * Usage:
 * - `export default { fetch: handle(app) };`
 * - `export const GET = handle(app); export const POST = handle(app);`
 *
 * `ctx.ip` is the address that Vercel reports. `ctx.env` holds `process.env` and the fields of the Vercel context.
 * Use it only on Vercel: elsewhere, a client could set the headers that hold the address.
 */
export const handle = (
  app: FetchableApp
): ((req: Request, context?: VercelContext) => Response | Promise<Response>) => {
  return (req: Request, context?: VercelContext): Response | Promise<Response> => {
    const execCtx =
      typeof context?.waitUntil === 'function'
        ? { waitUntil: (p: Promise<any>) => context.waitUntil!(p) }
        : undefined;
    processEnv ??= typeof process !== 'undefined' && process.env ? { ...process.env } : {};
    const env = { ...processEnv, ...context, ip: clientIp(req) ?? context?.ip };
    return app.fetch(req, env, execCtx);
  };
};

/** BareJS exported `vercel`. */
export const vercel = handle;
