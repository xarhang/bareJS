/**
 * Netlify Functions v2 adapter (`netlify` / `handle`).
 *
 * @module
 */

/** Configuration and type contract for `NetlifyContext`. */
export interface NetlifyContext {
  ip?: string;
  requestId?: string;
  site?: { id?: string; name?: string; url?: string };
  geo?: { city?: string; country?: { code?: string; name?: string }; timezone?: string };
  cookies?: { get(name: string): string | undefined };
  waitUntil?(promise: Promise<any>): void;
  [key: string]: any;
}

interface FetchableApp {
  fetch(req: Request, peerIpOrEnv?: any, executionCtx?: any): Response | Promise<Response>;
}

/**
 * Netlify Functions v2 adapter.
 * Usage: `export default handle(app);`
 */
export const handle = (
  app: FetchableApp
): ((req: Request, context?: NetlifyContext) => Response | Promise<Response>) => {
  return (req: Request, context?: NetlifyContext): Response | Promise<Response> => {
    const execCtx = context?.waitUntil
      ? { waitUntil: (p: Promise<any>) => context.waitUntil!(p) }
      : undefined;
    return app.fetch(req, context ?? {}, execCtx);
  };
};

/** BareJS exported `netlify`. */
export const netlify = handle;
