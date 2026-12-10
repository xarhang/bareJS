export interface CloudflarePagesContext<Env = Record<string, any>> {
  request: Request;
  env: Env;
  params: Record<string, string | string[]>;
  waitUntil(promise: Promise<any>): void;
  next(input?: Request | string, init?: RequestInit): Promise<Response>;
  data: Record<string, unknown>;
}

interface FetchableEdgeApp {
  fetch(req: Request, env?: any, executionCtx?: any): Response | Promise<Response>;
}

/**
 * Cloudflare Pages Functions adapter (`onRequest`).
 * Usage: `export const onRequest = handle(app);`
 */
export const handle = <Env = Record<string, any>>(
  app: FetchableEdgeApp
): ((context: CloudflarePagesContext<Env>) => Response | Promise<Response>) => {
  return (context: CloudflarePagesContext<Env>): Response | Promise<Response> => {
    const execCtx = context?.waitUntil
      ? {
          waitUntil: (p: Promise<any>) => context.waitUntil(p),
          passThroughOnException: () => {}
        }
      : { passThroughOnException: () => {} };
    return app.fetch(context.request, context.env, execCtx);
  };
};

export const cloudflarePages = handle;
