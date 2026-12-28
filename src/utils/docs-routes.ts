/** The routes of `app.docs()`, for `BareJS` and `BareEdge`. */
import { encodeRoutePath } from '../core/route-path';
import { generateOpenAPISpec, renderDocsHTML, type OpenAPIOptions } from './openapi';

type Route = { method: string; path: string; handlers: any[] };
type DocsHandler = ((ctx: any) => Response) & { __mounted?: (prefix: string, middleware: any[]) => DocsHandler };

const join = (...parts: string[]): string => ('/' + parts.join('/')).replace(/\/+/g, '/').replace(/\/$/, '');

/**
 * The handler for a route that `route()` adds to another app under `prefix`, behind `middleware`. The docs of the mounted
 * app then show the paths and logins that its routes have there. Every other handler stays as it is.
 */
export const mountedHandler = <H extends Function>(handler: H, prefix: string, middleware: any[]): H =>
  (handler as any).__mounted?.(prefix, middleware) ?? handler;

const specHandler = (routes: () => Route[], options: OpenAPIOptions): DocsHandler => {
  let spec: string | undefined;
  return Object.assign(
    () => new Response(spec ??= JSON.stringify(generateOpenAPISpec(routes(), options)), { headers: { 'content-type': 'application/json' } }),
    {
      __mounted: (prefix: string, middleware: any[]) =>
        specHandler(
          () => routes().map((r) => ({ ...r, path: join(prefix, r.path), handlers: [...middleware, ...r.handlers] })),
          { ...options, excludePaths: options.excludePaths!.map((path) => join(prefix, path)) }
        )
    }
  );
};

/** Path and handler of the JSON and of the page. `prefix` is the one that the app puts before both. */
export const docsRoutes = (
  name: string,
  prefix: string,
  routes: () => Route[],
  pathOrOptions: string | OpenAPIOptions = '/docs',
  options: OpenAPIOptions = {}
): Array<[string, DocsHandler]> => {
  const opts = typeof pathOrOptions === 'string' ? options : pathOrOptions;
  const page = join(typeof pathOrOptions === 'string' ? pathOrOptions : '/docs') || '/docs';
  const json = `${page}/json`;
  const excludePaths = [...[page, json].map((path) => encodeRoutePath(join(prefix, path))), ...(opts.excludePaths ?? [])];
  const title = opts.title || `${name} API Docs`;
  return [
    [json, specHandler(routes, { title: name, ...opts, excludePaths })],
    // The address comes from the request, because another app can have this one under a prefix
    [page, (ctx) => new Response(renderDocsHTML(join(new URL(ctx.req.url).pathname, 'json'), title), {
      headers: { 'content-type': 'text/html; charset=utf-8' }
    })]
  ];
};
