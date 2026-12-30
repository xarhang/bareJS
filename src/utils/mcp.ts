/**
 * Zero-dependency Model Context Protocol (MCP 2025-03-26 Streamable HTTP) server plugin with Tools, Resources, and Prompts.
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import { readLimited } from '../core/read-body';
import { isAllowedOrigin, mayBeRebound } from '../core/origin';
import type { Context } from '../core/context';
import { isRpcId } from '../core/safe-json';
import { generateOpenAPISpec } from './openapi';
import { followRef, standAlone } from './schema-refs';
import { encodeText } from '../core/encode';
import { EdgeRadixNode } from '../edge/radix';
import { PATH_PARAMS, expandOptional } from '../core/route-path';

/** Configuration and type contract for `McpCustomTool`. */
export interface McpCustomTool {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  handler: (args: Record<string, any>, ctx: Context) => Promise<any> | any;
}

/** Configuration and type contract for `McpResourceContent`. */
export interface McpResourceContent {
  uri?: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

/** Configuration and type contract for `McpResource`. */
export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  read: (ctx: Context) => Promise<string | McpResourceContent> | string | McpResourceContent;
}

/** Configuration and type contract for `McpPromptArgument`. */
export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

/** Configuration and type contract for `McpPromptMessage`. */
export interface McpPromptMessage {
  role: 'user' | 'assistant';
  content: { type: 'text'; text: string } | Record<string, any>;
}

/** Configuration and type contract for `McpPrompt`. */
export interface McpPrompt {
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
  get: (
    args: Record<string, string>,
    ctx: Context
  ) =>
    | Promise<{ description?: string; messages: McpPromptMessage[] } | McpPromptMessage[]>
    | { description?: string; messages: McpPromptMessage[] }
    | McpPromptMessage[];
}

const MCP_AUTH_KEY = 'mcpAuth';

/** Authenticated principal produced by `McpAuthOptions.verifyToken` (read it with `getMcpAuth(ctx)`). */
export interface McpAuthPrincipal {
  sub: string;
  scopes?: string[];
  tenantId?: string;
  claims?: Record<string, unknown>;
}

/** Returns the authenticated principal set by `mcp({ auth })` for this request, or `undefined`. */
export const getMcpAuth = (ctx: Context): McpAuthPrincipal | undefined => ctx.get(MCP_AUTH_KEY);

/** OAuth 2.1 resource-server options (RFC 9728 Protected Resource Metadata + Bearer challenges). */
export interface McpAuthOptions {
  /** Canonical absolute URL of this protected resource, e.g. `https://api.example.com/mcp`. */
  resource: string;
  /** Issuer URLs of the OAuth 2.1 authorization servers that can issue tokens for this resource. */
  authorizationServers: string[];
  /** Scopes advertised in the metadata document. */
  scopesSupported?: string[];
  /** Scopes every request must carry. */
  requiredScopes?: string[];
  /** Extra scopes required to call a given tool (`tools/call` only). */
  toolScopes?: Record<string, string[]>;
  /** Optional documentation URL advertised in the metadata document. */
  resourceDocumentation?: string;
  /** Also require a token for `GET <path>` discovery (default: `false`). */
  protectDiscovery?: boolean;
  /** Validates a Bearer token. Return `null`/`false` (or throw) to reject it with `401 invalid_token`. */
  verifyToken: (
    token: string,
    ctx: Context
  ) => Promise<McpAuthPrincipal | null | false> | McpAuthPrincipal | null | false;
}

/** Configuration and type contract for `McpOptions`. */
export interface McpOptions {
  /** Opt-in OAuth 2.1 protection + RFC 9728 `/.well-known/oauth-protected-resource` metadata. */
  auth?: McpAuthOptions;
  /** HTTP endpoint path for the MCP Streamable HTTP server (default: `'/mcp'`). */
  path?: string;
  /** MCP server name reported in `initialize` (default: `'barejs-mcp'`). */
  name?: string;
  /** MCP server version reported in `initialize` (default: `'1.0.0'`). */
  version?: string;
  /** Optional route filter predicate. Return `false` to hide a route from MCP tools. */
  include?: (route: { method: string; path: string }) => boolean;
  /** Path prefixes to exclude from MCP tool discovery (auto-excludes MCP path, `/docs`, `/__bare`, `/health`). */
  exclude?: string[];
  /**
   * Browser origins allowed to call the endpoint, e.g. `['https://app.example.com']` (`'*'` allows any).
   * Clients that send no `Origin` header, and pages served from the same loopback host, are always allowed.
   */
  allowedOrigins?: string[];
  /** Incoming HTTP headers forwarded to in-memory `app.fetch()` during `tools/call`. */
  forwardHeaders?: string[];
  /** Optional custom standalone MCP tools exposed alongside auto-discovered BareJS routes. */
  tools?: McpCustomTool[];
  /** Optional MCP Resources exposed via `resources/list` and `resources/read`. */
  resources?: McpResource[];
  /** Optional MCP Prompts exposed via `prompts/list` and `prompts/get`. */
  prompts?: McpPrompt[];
  /** Maximum JSON-RPC request body size in bytes (default: `1_048_576` / 1 MB). */
  maxBodyBytes?: number;
  /**
   * Maximum re-entrant `app.fetch()` recursion depth permitted for `tools/call` via the
   * `x-bare-mcp-depth` header (default: `1` — blocks MCP -> route -> MCP self-recursion loops).
   */
  maxDepth?: number;
  /**
   * Controls which BareJS routes are auto-exposed as MCP tools (default: `'all'`).
   * Set `'annotated'` to expose only routes marked with `detail: { mcp: true }` (prevents LLM context bloat on large apps).
   * Routes with `detail: { mcp: false }` are always excluded regardless of mode.
   */
  expose?: 'all' | 'annotated';
  /** Optional hard cap on the number of auto-discovered route tools exposed (custom `tools` are always kept). */
  maxTools?: number;
}

interface DiscoveredTool {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  kind: 'route' | 'custom';
  method?: string;
  routePath?: string;
  paramNames?: string[];
  queryKeys?: string[];
  hasBody?: boolean;
  wrappedBody?: boolean;
  customHandler?: (args: Record<string, any>, ctx: Context) => Promise<any> | any;
}

const DEFAULT_FORWARD_HEADERS = ['authorization', 'x-api-key', 'x-tenant', 'cookie'];

const routeToToolName = (method: string, path: string): string => {
  const clean = path
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (seg.startsWith(':')) {
        const base = seg.slice(1).replace(/\{.*\}$/, '').replace(/\?$/, '');
        return `by_${base.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      }
      if (seg === '*') return 'wildcard';
      return seg.replace(/[^a-zA-Z0-9_]/g, '_');
    })
    .join('_');
  return `${method.toLowerCase()}_${clean || 'root'}`.replace(/_+/g, '_').slice(0, 64);
};

const jsonRpcOk = (id: any, result: any): Response =>
  Response.json({ jsonrpc: '2.0', id: id ?? null, result });

const jsonRpcErr = (id: any, code: number, message: string, status = 200): Response =>
  Response.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, { status });

/** Longest route response that `tools/call` keeps in memory. */
const MAX_TOOL_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Reads a tool response as text, or `null` when it is too large. Stops when `signal` aborts. */
const readToolResponse = async (res: Response, signal: AbortSignal): Promise<string | null> => {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const stop = () => { reader.cancel().catch(() => {}); };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TOOL_RESPONSE_BYTES) {
        stop();
        return null;
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    return parts.join('') + decoder.decode();
  } finally {
    signal.removeEventListener('abort', stop);
  }
};

const isProdEnv = (): boolean => {
  const proc = (globalThis as any).process;
  return Boolean(proc && proc.env && proc.env['NODE_ENV'] === 'production');
};

/** `String(v)`, or `undefined` for a value that has no text form, e.g. `{ "toString": 1 }`. */
const argToText = (v: unknown): string | undefined => {
  try {
    return String(v);
  } catch {
    return undefined;
  }
};

/** Prompt arguments as text, or `undefined` when one of them has no text form. */
const sanitizePromptArgs = (raw: unknown): Record<string, string> | undefined => {
  const safe: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return safe;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v === undefined || v === null) continue;
    const text = argToText(v);
    if (text === undefined) return undefined;
    safe[k] = text;
  }
  return safe;
};

const sanitizeToolArgs = (raw: unknown, depth = 0): any => {
  if (depth > 16 || !raw || typeof raw !== 'object') return raw;
  if (Array.isArray(raw)) return raw.map((item) => sanitizeToolArgs(item, depth + 1));
  const safe: Record<string, any> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    safe[k] = sanitizeToolArgs(v, depth + 1);
  }
  return safe;
};

/**
 * Zero-dependency Model Context Protocol (MCP 2025-03-26 Streamable HTTP) plugin for BareJS.
 * Automatically exposes BareJS routes & schemas (TypeBox, Zod, Standard Schema, Native) as MCP Tools,
 * plus optional Resources (`resources/list`, `resources/read`) and Prompts (`prompts/list`, `prompts/get`),
 * and executes `tools/call` in-memory through `app.fetch()` so all auth, validation, and middleware apply.
 */
export const mcp = (options: McpOptions = {}): { name: string; seed: string; install(app: any): void } => {
  checkLimits('mcp()', { maxDepth: options.maxDepth, maxTools: options.maxTools, maxBodyBytes: options.maxBodyBytes });
  const endpoint = ('/' + (options.path ?? '/mcp')).replace(/\/+/g, '/').replace(/\/$/, '') || '/mcp';
  const serverName = options.name ?? 'barejs-mcp';
  const serverVersion = options.version ?? '1.0.0';
  const forwardHeaders = (options.forwardHeaders ?? DEFAULT_FORWARD_HEADERS).map((h) => h.toLowerCase());
  const customTools = options.tools ?? [];
  const maxDepth = Math.max(1, Math.floor(options.maxDepth ?? 1));
  const exposeMode = options.expose ?? 'all';
  const maxTools = options.maxTools !== undefined && Number.isFinite(options.maxTools)
    ? Math.max(0, Math.floor(options.maxTools))
    : undefined;
  const resourceMap = new Map<string, McpResource>();
  for (let i = 0; i < (options.resources?.length ?? 0); i++) {
    const r = options.resources![i]!;
    resourceMap.set(r.uri, r);
  }
  const promptMap = new Map<string, McpPrompt>();
  for (let i = 0; i < (options.prompts?.length ?? 0); i++) {
    const p = options.prompts![i]!;
    promptMap.set(p.name, p);
  }
  const resourceList = Array.from(resourceMap.values());
  const promptList = Array.from(promptMap.values());

  // ── OAuth 2.1 / RFC 9728 (opt-in) ─────────────────────────────────────────
  const auth = options.auth;
  let metadataUrl = '';
  let metadataPaths: string[] = [];
  if (auth) {
    const resUrl = new URL(auth.resource);
    const resPath = resUrl.pathname.replace(/\/+$/, '');
    metadataUrl = `${resUrl.origin}/.well-known/oauth-protected-resource${resPath}`;
    metadataPaths = ['/.well-known/oauth-protected-resource'];
    if (resPath) metadataPaths.push(`/.well-known/oauth-protected-resource${resPath}`);
  }
  const hdrSafe = (s: string): string => s.replace(/["\\\r\n]/g, '');
  const challenge = (error?: string, scope?: string[]): string =>
    'Bearer ' +
    (error ? `error="${error}", ` : '') +
    (scope && scope.length ? `scope="${hdrSafe(scope.join(' '))}", ` : '') +
    `resource_metadata="${hdrSafe(metadataUrl)}"`;
  const authFail = (status: 401 | 403, error: string | undefined, scope?: string[]): Response =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: status === 401 ? -32001 : -32003, message: status === 401 ? 'Unauthorized' : 'Forbidden' }
      }),
      {
        status,
        headers: { 'content-type': 'application/json', 'www-authenticate': challenge(error, scope) }
      }
    );
  const hasScopes = (p: McpAuthPrincipal, need: string[] | undefined): boolean =>
    !need || need.length === 0 || need.every((s) => p.scopes?.includes(s));
  /** Returns a failure `Response`, or `null` when the request is authenticated and sufficiently scoped. */
  const authenticate = async (ctx: Context): Promise<Response | null> => {
    if (!auth) return null;
    const m = /^Bearer[ \t]+([^\s]+)$/i.exec(ctx.req.headers.get('authorization')?.trim() ?? '');
    if (!m) return authFail(401, undefined);
    if (m[1]!.length > 16_384) return authFail(401, 'invalid_token');
    let principal: McpAuthPrincipal | null | false;
    try {
      principal = await auth.verifyToken(m[1]!, ctx);
    } catch {
      principal = null;
    }
    if (!principal || typeof principal.sub !== 'string' || principal.sub.trim().length === 0) {
      return authFail(401, 'invalid_token');
    }
    if (!hasScopes(principal, auth.requiredScopes)) return authFail(403, 'insufficient_scope', auth.requiredScopes);
    ctx.set(MCP_AUTH_KEY, principal);
    return null;
  };


  return {
    name: 'barejs-mcp',
    seed: endpoint,
    install(app: any) {
      const normPrefix = (p: string): string => ('/' + p).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
      const fullEndpoint = normPrefix(app.prefix ? `${app.prefix}${endpoint}` : endpoint) === '/' ? '/mcp' : normPrefix(app.prefix ? `${app.prefix}${endpoint}` : endpoint);
      const excludedPrefixes = [
        fullEndpoint,
        endpoint,
        '/docs',
        '/__bare',
        '/health',
        '/healthz',
        ...(auth ? ['/.well-known', ...(app.prefix ? [normPrefix(`${app.prefix}/.well-known`)] : [])] : []),
        ...(options.exclude ?? [])
      ].map(normPrefix);

      const getAppRoutes = (): Array<{ method: string; path: string; handlers: any[] }> => {
        if (Array.isArray(app.routes)) return app.routes;
        if (Array.isArray(app.registeredRoutes)) {
          return app.registeredRoutes.map((r: any) => ({
            method: r.method,
            path: r.path,
            handlers: [...(Array.isArray(r.middlewares) ? r.middlewares : []), ...(r.handler ? [r.handler] : [])]
          }));
        }
        if (typeof app.listRoutes === 'function') {
          return app.listRoutes().map((r: any) => ({ method: r.method, path: r.path, handlers: [] }));
        }
        return [];
      };

      const isExcludedPath = (p: string): boolean =>
        excludedPrefixes.some((ex) => p === ex || p.startsWith(ex + '/'));

      /** For each method, the routes in the order of the router, with their path as the entry. */
      let routeTrees = new Map<string, EdgeRadixNode<string>>();

      /** The path of the route that answers a request. The router itself decides, so that a tool cannot reach another one. */
      const findRoute = (method: string, path: string): string | undefined => {
        let tree = routeTrees.get(method);
        if (!tree) {
          routeTrees.set(method, tree = new EdgeRadixNode());
          for (const r of getAppRoutes()) {
            if (![method, 'ALL'].includes(String(r.method).toUpperCase())) continue;
            for (const one of expandOptional(normPrefix(r.path))) tree.insert(one, normPrefix(r.path));
          }
        }
        return tree.search(path)?.entry;
      };

      let cachedTools: DiscoveredTool[] | null = null;
      let cachedRouteCount = -1;

      const buildTools = (): DiscoveredTool[] => {
        const routes = getAppRoutes();
        if (cachedTools && cachedRouteCount === routes.length) return cachedTools;

        const spec = generateOpenAPISpec(routes as any, {
          title: serverName,
          version: serverVersion,
          excludePaths: excludedPrefixes
        });

        const tools: DiscoveredTool[] = [];
        const usedNames = new Set<string>();
        let routeToolCount = 0;

        for (let i = 0; i < routes.length; i++) {
          if (maxTools !== undefined && routeToolCount >= maxTools) break;
          const r = routes[i]!;
          const method = r.method.toUpperCase();
          if (method === 'OPTIONS' || method === 'HEAD') continue;
          const normPath = normPrefix(r.path);
          if (isExcludedPath(normPath)) continue;

          let routeMcpFlag: boolean | undefined;
          if (Array.isArray(r.handlers)) {
            for (let hi = 0; hi < r.handlers.length; hi++) {
              const rs = (r.handlers[hi] as any)?.__routeSchemas;
              if (rs?.detail && typeof rs.detail.mcp === 'boolean') {
                routeMcpFlag = rs.detail.mcp;
              }
            }
          }
          if (routeMcpFlag === false) continue;
          if (exposeMode === 'annotated' && routeMcpFlag !== true) continue;
          if (options.include && !options.include({ method, path: normPath })) continue;

          const openApiPath = normPath
            .replace(PATH_PARAMS, '$1{$2}')
            .replace(/\/\*$/, '/{wildcard}');
          const op = (spec.paths as any)?.[openApiPath]?.[method.toLowerCase()];

          let toolName = op?.operationId || routeToToolName(method, normPath);
          if (usedNames.has(toolName)) {
            let n = 2;
            // Clients refuse a tool with a name of more than 64 characters
            const numbered = (): string => `${toolName.slice(0, 63 - String(n).length)}_${n}`;
            while (usedNames.has(numbered())) n++;
            toolName = numbered();
          }
          usedNames.add(toolName);

          const properties: Record<string, any> = {};
          const required: string[] = [];
          const paramNames: string[] = [];
          const queryKeys: string[] = [];

          // Path & query params from OpenAPI spec
          const params: any[] = Array.isArray(op?.parameters) ? op.parameters : [];
          for (let p = 0; p < params.length; p++) {
            const param = params[p]!;
            if (param.in === 'path') {
              paramNames.push(param.name);
              properties[param.name] = param.schema || { type: 'string' };
              required.push(param.name);
            } else if (param.in === 'query') {
              queryKeys.push(param.name);
              properties[param.name] = param.schema || { type: 'string' };
              if (param.required) required.push(param.name);
            }
          }

          // Fallback path param extraction if OpenAPI skipped it
          for (const m of normPath.matchAll(PATH_PARAMS)) {
            const pName = m[2]!;
            const isOpt = Boolean(m[3]);
            if (!paramNames.includes(pName)) {
              paramNames.push(pName);
              properties[pName] = { type: 'string' };
              if (!isOpt && !required.includes(pName)) required.push(pName);
            }
          }
          if (normPath.endsWith('/*') && !paramNames.includes('wildcard')) {
            paramNames.push('wildcard');
            properties.wildcard = { type: 'string' };
            if (!required.includes('wildcard')) required.push('wildcard');
          }

          // Request body schema
          const shared = spec.components?.schemas ?? {};
          const bodySchema = followRef(op?.requestBody?.content?.['application/json']?.schema, shared);
          let hasBody = false;
          let wrappedBody = false;
          if (bodySchema && typeof bodySchema === 'object') {
            hasBody = true;
            if (bodySchema.properties && typeof bodySchema.properties === 'object') {
              for (const [k, v] of Object.entries(bodySchema.properties)) {
                if (!properties[k]) properties[k] = v;
              }
              if (Array.isArray(bodySchema.required)) {
                for (const rk of bodySchema.required) {
                  if (!required.includes(rk)) required.push(rk);
                }
              }
            } else {
              properties.body = bodySchema;
              required.push('body');
              wrappedBody = true;
            }
          } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
            hasBody = true;
          }

          const defs: Record<string, any> = {};
          for (const key of Object.keys(properties)) properties[key] = standAlone(properties[key], shared, defs);

          const description = [op?.summary, op?.description].filter(Boolean).join(' — ') || `${method} ${normPath}`;
          tools.push({
            name: toolName,
            description,
            inputSchema: {
              type: 'object',
              properties,
              ...(required.length > 0 ? { required } : {}),
              ...(Object.keys(defs).length > 0 ? { $defs: defs } : {})
            },
            kind: 'route',
            method,
            routePath: normPath,
            paramNames,
            queryKeys,
            hasBody,
            wrappedBody
          });
          routeToolCount++;
        }

        // Append custom tools (prefer custom tool on name collision)
        for (let i = 0; i < customTools.length; i++) {
          const ct = customTools[i]!;
          if (usedNames.has(ct.name)) {
            const existingIdx = tools.findIndex((t) => t.name === ct.name);
            if (existingIdx !== -1) tools.splice(existingIdx, 1);
          }
          usedNames.add(ct.name);
          tools.push({
            name: ct.name,
            description: ct.description,
            inputSchema: ct.inputSchema || { type: 'object', properties: {} },
            kind: 'custom',
            customHandler: ct.handler
          });
        }

        routeTrees = new Map();
        cachedTools = tools;
        cachedRouteCount = routes.length;
        return tools;
      };

      if (auth) {
        const metadataBody = JSON.stringify({
          resource: auth.resource,
          authorization_servers: auth.authorizationServers,
          bearer_methods_supported: ['header'],
          ...(auth.scopesSupported ? { scopes_supported: auth.scopesSupported } : {}),
          ...(auth.resourceDocumentation ? { resource_documentation: auth.resourceDocumentation } : {})
        });
        const hasPrefix = typeof app.prefix === 'string' && app.prefix !== '';
        const savedPrefix = app.prefix;
        try {
          if (hasPrefix) app.prefix = '';
          for (let i = 0; i < metadataPaths.length; i++) {
            app.get(
              metadataPaths[i]!,
              () =>
                new Response(metadataBody, {
                  headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' }
                })
            );
          }
        } finally {
          if (hasPrefix) app.prefix = savedPrefix;
        }
      }

      // Discovery / info endpoint
      app.get(endpoint, async (ctx: Context) => {
        if (auth?.protectDiscovery) {
          const denied = await authenticate(ctx);
          if (denied) return denied;
        }
        const about = { protocol: 'mcp', protocolVersion: '2025-03-26', serverInfo: { name: serverName, version: serverVersion } };
        // A browser sends no `Origin` with GET, so a page that points its own name at this server could read the lists
        if (!auth && mayBeRebound(ctx.req, options.allowedOrigins)) {
          return Response.json({ ...about, hint: 'Add the origin of this address to `allowedOrigins` to list the tools here.' });
        }
        const tools = buildTools();
        return Response.json({
          ...about,
          toolCount: tools.length,
          tools: tools.map((t) => ({ name: t.name, description: t.description })),
          resourceCount: resourceList.length,
          resources: resourceList.map((r) => ({ uri: r.uri, name: r.name, ...(r.description ? { description: r.description } : {}) })),
          promptCount: promptList.length,
          prompts: promptList.map((p) => ({ name: p.name, ...(p.description ? { description: p.description } : {}) }))
        });
      });

      // Streamable HTTP JSON-RPC 2.0 MCP endpoint
      const maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? 1_048_576);
      const safeRpcReviver = (k: string, v: any) =>
        k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v;

      app.post(endpoint, async (ctx: Context) => {
        if (!isAllowedOrigin(ctx.req, options.allowedOrigins, true)) {
          return jsonRpcErr(null, -32600, 'Forbidden: Origin is not allowed. Add it to `allowedOrigins`.', 403);
        }
        const denied = await authenticate(ctx);
        if (denied) return denied;
        // A cross-origin page can send other types without a CORS preflight
        const mediaType = ctx.req.headers.get('content-type')?.split(';', 1)[0]!.trim().toLowerCase();
        if (mediaType !== 'application/json') {
          return jsonRpcErr(null, -32600, 'Unsupported Media Type: Content-Type must be application/json', 415);
        }
        const clHeader = ctx.req.headers.get('content-length');
        if (clHeader !== null) {
          const cl = Number(clHeader.trim());
          if (Number.isFinite(cl) && cl > maxBodyBytes) {
            return jsonRpcErr(null, -32600, 'Payload Too Large', 413);
          }
        }
        let raw = '';
        if (ctx.req.body) {
          try {
            raw = new TextDecoder().decode(await readLimited(ctx.req.body, maxBodyBytes));
          } catch (err: any) {
            if (err?.status !== 413) throw err;
            return jsonRpcErr(null, -32600, 'Payload Too Large', 413);
          }
        } else {
          raw = await ctx.req.text();
          if (new TextEncoder().encode(raw).byteLength > maxBodyBytes) {
            return jsonRpcErr(null, -32600, 'Payload Too Large', 413);
          }
        }
        let rpc: any;
        try {
          rpc = JSON.parse(raw, safeRpcReviver);
        } catch (err: any) {
          return jsonRpcErr(null, -32700, isProdEnv() ? 'Parse error' : (err?.message || 'Parse error'), 400);
        }
        const validId = isRpcId(rpc?.id);
        if (!rpc || typeof rpc !== 'object' || Array.isArray(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' || !validId) {
          return jsonRpcErr(validId ? rpc?.id : null, -32600, 'Invalid Request', 400);
        }

        const id = rpc.id;
        const rpcMethod = rpc.method;

        if (rpcMethod === 'notifications/initialized' || (id === undefined && (rpcMethod.startsWith('notifications/') || !Object.hasOwn(rpc, 'id')))) {
          return new Response(null, { status: 202 });
        }

        if (rpcMethod === 'ping') {
          return jsonRpcOk(id, {});
        }

        if (rpcMethod === 'initialize') {
          return jsonRpcOk(id, {
            protocolVersion: '2025-03-26',
            capabilities: {
              tools: {},
              ...(resourceList.length > 0 ? { resources: {} } : {}),
              ...(promptList.length > 0 ? { prompts: {} } : {})
            },
            serverInfo: { name: serverName, version: serverVersion }
          });
        }

        if (rpcMethod === 'tools/list') {
          const tools = buildTools();
          return jsonRpcOk(id, {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema
            }))
          });
        }

        if (rpcMethod === 'tools/call') {
          const rawDepth = ctx.req.headers.get('x-bare-mcp-depth');
          let incomingDepth = 0;
          if (rawDepth !== null && rawDepth.trim() !== '') {
            const parsedDepth = Number(rawDepth.trim());
            if (!Number.isInteger(parsedDepth) || parsedDepth < 0) {
              return jsonRpcErr(id, -32600, 'Invalid x-bare-mcp-depth header');
            }
            incomingDepth = parsedDepth;
          }
          if (incomingDepth >= maxDepth) {
            return jsonRpcErr(id, -32000, `Max MCP recursion depth (${maxDepth}) exceeded`);
          }
          const toolName = rpc.params?.name;
          if (typeof toolName !== 'string' || toolName.length === 0) {
            return jsonRpcErr(id, -32602, 'Invalid tool name');
          }
          const args: Record<string, any> = (rpc.params?.arguments && typeof rpc.params.arguments === 'object' && !Array.isArray(rpc.params.arguments))
            ? sanitizeToolArgs(rpc.params.arguments)
            : {};
          const tools = buildTools();
          const tool = tools.find((t) => t.name === toolName);
          if (!tool) {
            return jsonRpcErr(id, -32602, `Unknown MCP tool: ${toolName}`);
          }
          if (auth && auth.toolScopes && Object.hasOwn(auth.toolScopes, tool.name)) {
            const needed = auth.toolScopes[tool.name];
            if (needed && needed.length > 0 && !hasScopes(getMcpAuth(ctx) as McpAuthPrincipal, needed)) {
              const combined = Array.from(new Set([...(auth.requiredScopes ?? []), ...needed]));
              return authFail(403, 'insufficient_scope', combined);
            }
          }

          if (tool.kind === 'custom' && tool.customHandler) {
            try {
              const result = await tool.customHandler(args, ctx);
              const text = typeof result === 'string' ? result : (JSON.stringify(result) ?? '');
              return jsonRpcOk(id, { content: [{ type: 'text', text }], isError: false });
            } catch (err: any) {
              const msg = isProdEnv() ? 'Tool execution failed' : (err?.message || 'Tool execution failed');
              return jsonRpcOk(id, {
                content: [{ type: 'text', text: msg }],
                isError: true
              });
            }
          }

          // Invoke the BareJS route in-memory via app.fetch()
          const paramSet = new Set(tool.paramNames ?? []);
          const querySet = new Set(tool.queryKeys ?? []);
          let resolvedPath = tool.routePath!;
          const isWildcardRoute = tool.routePath!.endsWith('/*');
          const values = new Map<string, string>();
          for (const pName of paramSet) {
            const rawVal = args[pName];
            if (isWildcardRoute && pName === 'wildcard') {
              const rawStr = rawVal !== undefined && rawVal !== null ? argToText(rawVal) : '';
              if (rawStr === undefined || /[\0\\]/.test(rawStr) || /%(?:25)*(?:2e|2f|5c)/i.test(rawStr)) {
                return jsonRpcErr(id, -32602, `Invalid path parameter: ${pName}`);
              }
              const trimmed = rawStr.replace(/^\/+/, '');
              if (trimmed.length === 0) {
                resolvedPath = resolvedPath.replace(/\/\*$/, '') || '/';
              } else {
                const segs = trimmed.split('/');
                const encodedSegs: string[] = [];
                for (let si = 0; si < segs.length; si++) {
                  const seg = segs[si]!;
                  if (seg === '' || seg === '.' || seg === '..') {
                    return jsonRpcErr(id, -32602, `Invalid path parameter: ${pName}`);
                  }
                  encodedSegs.push(encodeText(seg));
                }
                resolvedPath = resolvedPath.replace(/\/\*$/, `/${encodedSegs.join('/')}`);
              }
              continue;
            }
            if (rawVal !== undefined && rawVal !== null) {
              const rawStr = argToText(rawVal);
              if (
                rawStr === undefined ||
                rawStr === '.' ||
                rawStr === '..' ||
                /[\0/\\]/.test(rawStr) ||
                /%(?:25)*(?:2e|2f|5c)/i.test(rawStr)
              ) {
                return jsonRpcErr(id, -32602, `Invalid path parameter: ${pName}`);
              }
              values.set(pName, encodeText(rawStr));
            }
          }
          resolvedPath = resolvedPath.replace(PATH_PARAMS, (_, slash, name, optional) =>
            values.has(name) ? slash + values.get(name) : optional ? '' : slash);

          let resolvedUrlObj: URL;
          try {
            resolvedUrlObj = new URL(`http://localhost${resolvedPath}`);
          } catch {
            return jsonRpcErr(id, -32602, 'Invalid resolved path');
          }
          if (resolvedUrlObj.origin !== 'http://localhost') {
            return jsonRpcErr(id, -32602, 'Invalid resolved path');
          }
          const canonicalPath = normPrefix(resolvedUrlObj.pathname);
          if (isExcludedPath(canonicalPath)) {
            return jsonRpcErr(id, -32602, 'Resolved path targets an excluded route');
          }
          const answering = findRoute(tool.method!, canonicalPath);
          if (answering !== tool.routePath) {
            return jsonRpcErr(id, -32602, answering === undefined ? 'Resolved path does not match tool route pattern' : 'Resolved path shadows a higher-priority route');
          }

          const qs = new URLSearchParams();
          const bodyObj: Record<string, any> = {};
          for (const [k, v] of Object.entries(args)) {
            if (paramSet.has(k) || v === undefined) continue;
            if (querySet.has(k) || !tool.hasBody) {
              const text = argToText(v);
              if (text === undefined) return jsonRpcErr(id, -32602, `Invalid query parameter: ${k}`);
              qs.set(k, text);
            } else {
              bodyObj[k] = v;
            }
          }

          const querySuffix = qs.toString();
          const targetUrl = `http://localhost${canonicalPath}${querySuffix ? `?${querySuffix}` : ''}`;
          const headers = new Headers();
          for (let i = 0; i < forwardHeaders.length; i++) {
            const hk = forwardHeaders[i]!;
            const hv = ctx.req.headers.get(hk);
            if (hv !== null) headers.set(hk, hv);
          }
          headers.set('x-bare-mcp-depth', String(incomingDepth + 1));

          // Proxy headers are not forwarded, so without this the route would see the proxy as the client
          if ((ctx as any)._trustProxy) headers.set('x-forwarded-for', ctx.ip);

          // The signal lets a route that streams stop when the MCP client disconnects
          const signal = ctx.signal;
          const init: RequestInit = { method: tool.method, headers, signal };
          if (tool.hasBody && tool.method !== 'GET' && tool.method !== 'HEAD') {
            headers.set('content-type', 'application/json');
            const payload = tool.wrappedBody && 'body' in bodyObj ? bodyObj.body : bodyObj;
            init.body = JSON.stringify(payload);
          }

          const invokeReq = new Request(targetUrl, init);
          const res: Response = ((ctx as any).env !== undefined || (ctx as any).executionCtx !== undefined)
            ? await app.fetch(invokeReq, (ctx as any).env, (ctx as any).executionCtx)
            : await app.fetch(invokeReq, ctx._peerIp);
          const text = await readToolResponse(res, signal);
          return jsonRpcOk(id, {
            content: [{ type: 'text', text: text ?? 'Tool response is too large' }],
            isError: text === null || !res.ok
          });
        }

        if (rpcMethod === 'resources/list') {
          return jsonRpcOk(id, {
            resources: resourceList.map((r) => ({
              uri: r.uri,
              name: r.name,
              ...(r.description ? { description: r.description } : {}),
              ...(r.mimeType ? { mimeType: r.mimeType } : {})
            }))
          });
        }

        if (rpcMethod === 'resources/read') {
          const uri = rpc.params?.uri;
          if (typeof uri !== 'string' || uri.length === 0) {
            return jsonRpcErr(id, -32602, 'Invalid resource URI');
          }
          const resource = resourceMap.get(uri);
          if (!resource) {
            return jsonRpcErr(id, -32602, `Unknown MCP resource: ${uri}`);
          }
          try {
            const val = await resource.read(ctx);
            if (typeof val === 'string') {
              return jsonRpcOk(id, {
                contents: [
                  {
                    uri: resource.uri,
                    ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
                    text: val
                  }
                ]
              });
            }
            const resolvedMime = val?.mimeType ?? resource.mimeType;
            return jsonRpcOk(id, {
              contents: [
                {
                  uri: val?.uri ?? resource.uri,
                  ...(resolvedMime ? { mimeType: resolvedMime } : {}),
                  ...(val?.text !== undefined ? { text: val.text } : {}),
                  ...(val?.blob !== undefined ? { blob: val.blob } : {})
                }
              ]
            });
          } catch (err: any) {
            const msg = isProdEnv() ? 'Resource read failed' : (err?.message || 'Resource read failed');
            return jsonRpcErr(id, -32603, msg);
          }
        }

        if (rpcMethod === 'prompts/list') {
          return jsonRpcOk(id, {
            prompts: promptList.map((p) => ({
              name: p.name,
              ...(p.description ? { description: p.description } : {}),
              ...(p.arguments ? { arguments: p.arguments } : {})
            }))
          });
        }

        if (rpcMethod === 'prompts/get') {
          const name = rpc.params?.name;
          if (typeof name !== 'string' || name.length === 0) {
            return jsonRpcErr(id, -32602, 'Invalid prompt name');
          }
          const prompt = promptMap.get(name);
          if (!prompt) {
            return jsonRpcErr(id, -32602, `Unknown MCP prompt: ${name}`);
          }
          const safeArgs = sanitizePromptArgs(rpc.params?.arguments);
          if (!safeArgs) return jsonRpcErr(id, -32602, 'Invalid prompt arguments');
          if (Array.isArray(prompt.arguments)) {
            for (let i = 0; i < prompt.arguments.length; i++) {
              const argDef = prompt.arguments[i]!;
              if (argDef.required && !Object.hasOwn(safeArgs, argDef.name)) {
                return jsonRpcErr(id, -32602, `Missing required prompt argument: ${argDef.name}`);
              }
            }
          }
          try {
            const out = await prompt.get(safeArgs, ctx);
            if (Array.isArray(out)) {
              return jsonRpcOk(id, {
                ...(prompt.description ? { description: prompt.description } : {}),
                messages: out
              });
            }
            const desc = out?.description ?? prompt.description;
            return jsonRpcOk(id, {
              ...(desc ? { description: desc } : {}),
              messages: out?.messages ?? []
            });
          } catch (err: any) {
            const msg = isProdEnv() ? 'Prompt execution failed' : (err?.message || 'Prompt execution failed');
            return jsonRpcErr(id, -32603, msg);
          }
        }

        return jsonRpcErr(id, -32601, `Method not found: ${rpcMethod}`);
      });
    }
  };
};
