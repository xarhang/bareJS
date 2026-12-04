import type { Context } from '../core/context';
import { generateOpenAPISpec } from './openapi';

export interface McpCustomTool {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  handler: (args: Record<string, any>, ctx: Context) => Promise<any> | any;
}

export interface McpOptions {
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
  /** Incoming HTTP headers forwarded to in-memory `app.fetch()` during `tools/call`. */
  forwardHeaders?: string[];
  /** Optional custom standalone MCP tools exposed alongside auto-discovered BareJS routes. */
  tools?: McpCustomTool[];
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
        return `by_${base}`;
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

/**
 * Zero-dependency Model Context Protocol (MCP 2025-03-26 Streamable HTTP) plugin for BareJS.
 * Automatically exposes BareJS routes & schemas (TypeBox, Zod, Standard Schema, Native) as MCP Tools
 * and executes `tools/call` in-memory through `app.fetch()` so all auth, validation, and middleware apply.
 */
export const mcp = (options: McpOptions = {}) => {
  const endpoint = ('/' + (options.path ?? '/mcp')).replace(/\/+/g, '/').replace(/\/$/, '') || '/mcp';
  const serverName = options.name ?? 'barejs-mcp';
  const serverVersion = options.version ?? '1.0.0';
  const forwardHeaders = (options.forwardHeaders ?? DEFAULT_FORWARD_HEADERS).map((h) => h.toLowerCase());
  const customTools = options.tools ?? [];

  return {
    name: 'barejs-mcp',
    seed: endpoint,
    install(app: any) {
      const fullEndpoint = (app.prefix ? `${app.prefix}${endpoint}` : endpoint).replace(/\/+/g, '/').replace(/\/$/, '') || '/mcp';
      const excludedPrefixes = [
        fullEndpoint,
        endpoint,
        '/docs',
        '/__bare',
        '/health',
        '/healthz',
        ...(options.exclude ?? [])
      ];

      let cachedTools: DiscoveredTool[] | null = null;
      let cachedRouteCount = -1;

      const buildTools = (): DiscoveredTool[] => {
        const routes: Array<{ method: string; path: string; handlers: any[] }> = Array.isArray(app.routes) ? app.routes : [];
        if (cachedTools && cachedRouteCount === routes.length) return cachedTools;

        const spec = generateOpenAPISpec(routes as any, {
          title: serverName,
          version: serverVersion,
          excludePaths: excludedPrefixes
        });

        const tools: DiscoveredTool[] = [];
        const usedNames = new Set<string>();

        for (let i = 0; i < routes.length; i++) {
          const r = routes[i]!;
          const method = r.method.toUpperCase();
          if (method === 'OPTIONS' || method === 'HEAD') continue;
          const normPath = ('/' + r.path).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
          if (excludedPrefixes.some((ex) => normPath === ex || normPath.startsWith(ex + '/'))) continue;
          if (options.include && !options.include({ method, path: normPath })) continue;

          const openApiPath = normPath.replace(/:([a-zA-Z0-9_]+)(?:\{[^}]+\})?\??/g, '{$1}').replace(/\/\*$/, '/{wildcard}');
          const op = (spec.paths as any)?.[openApiPath]?.[method.toLowerCase()];

          let toolName = op?.operationId || routeToToolName(method, normPath);
          if (usedNames.has(toolName)) {
            let n = 2;
            while (usedNames.has(`${toolName}_${n}`)) n++;
            toolName = `${toolName}_${n}`;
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
          const paramMatches = normPath.matchAll(/:([a-zA-Z0-9_]+)(?:\{[^}]+\})?(\?)?/g);
          for (const m of paramMatches) {
            const pName = m[1]!;
            const isOpt = Boolean(m[2]);
            if (!paramNames.includes(pName)) {
              paramNames.push(pName);
              properties[pName] = { type: 'string' };
              if (!isOpt && !required.includes(pName)) required.push(pName);
            }
          }

          // Request body schema
          const bodySchema = op?.requestBody?.content?.['application/json']?.schema;
          let hasBody = false;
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
            }
          } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
            hasBody = true;
          }

          const description = [op?.summary, op?.description].filter(Boolean).join(' — ') || `${method} ${normPath}`;
          tools.push({
            name: toolName,
            description,
            inputSchema: {
              type: 'object',
              properties,
              ...(required.length > 0 ? { required } : {})
            },
            kind: 'route',
            method,
            routePath: normPath,
            paramNames,
            queryKeys,
            hasBody
          });
        }

        // Append custom tools
        for (let i = 0; i < customTools.length; i++) {
          const ct = customTools[i]!;
          tools.push({
            name: ct.name,
            description: ct.description,
            inputSchema: ct.inputSchema || { type: 'object', properties: {} },
            kind: 'custom',
            customHandler: ct.handler
          });
        }

        cachedTools = tools;
        cachedRouteCount = routes.length;
        return tools;
      };

      // Discovery / info endpoint
      app.get(endpoint, () => {
        const tools = buildTools();
        return Response.json({
          protocol: 'mcp',
          protocolVersion: '2025-03-26',
          serverInfo: { name: serverName, version: serverVersion },
          toolCount: tools.length,
          tools: tools.map((t) => ({ name: t.name, description: t.description }))
        });
      });

      // Streamable HTTP JSON-RPC 2.0 MCP endpoint
      app.post(endpoint, async (ctx: Context) => {
        let rpc: any;
        try {
          const raw = await ctx.req.text();
          rpc = JSON.parse(raw);
        } catch (err: any) {
          return jsonRpcErr(null, -32700, err?.message || 'Parse error', 400);
        }
        if (!rpc || typeof rpc !== 'object' || Array.isArray(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
          return jsonRpcErr(rpc?.id ?? null, -32600, 'Invalid Request', 400);
        }

        const id = rpc.id;
        const rpcMethod = rpc.method;

        if (rpcMethod === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }

        if (rpcMethod === 'ping') {
          return jsonRpcOk(id, {});
        }

        if (rpcMethod === 'initialize') {
          return jsonRpcOk(id, {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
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
          const toolName = rpc.params?.name;
          const args: Record<string, any> = (rpc.params?.arguments && typeof rpc.params.arguments === 'object')
            ? rpc.params.arguments
            : {};
          const tools = buildTools();
          const tool = tools.find((t) => t.name === toolName);
          if (!tool) {
            return jsonRpcErr(id, -32602, `Unknown MCP tool: ${String(toolName)}`);
          }

          if (tool.kind === 'custom' && tool.customHandler) {
            try {
              const result = await tool.customHandler(args, ctx);
              const text = typeof result === 'string' ? result : JSON.stringify(result);
              return jsonRpcOk(id, { content: [{ type: 'text', text }], isError: false });
            } catch (err: any) {
              return jsonRpcOk(id, {
                content: [{ type: 'text', text: err?.message || 'Tool execution failed' }],
                isError: true
              });
            }
          }

          // Invoke the BareJS route in-memory via app.fetch()
          const paramSet = new Set(tool.paramNames ?? []);
          const querySet = new Set(tool.queryKeys ?? []);
          let resolvedPath = tool.routePath!;
          for (const pName of paramSet) {
            const rawVal = args[pName];
            const encoded = rawVal !== undefined && rawVal !== null ? encodeURIComponent(String(rawVal)) : '';
            resolvedPath = resolvedPath.replace(new RegExp(`:${pName}(?:\\{[^}]+\\})?\\??`), encoded);
          }

          const qs = new URLSearchParams();
          const bodyObj: Record<string, any> = {};
          for (const [k, v] of Object.entries(args)) {
            if (paramSet.has(k) || v === undefined) continue;
            if (querySet.has(k) || (!tool.hasBody && tool.method === 'GET')) {
              qs.set(k, String(v));
            } else {
              bodyObj[k] = v;
            }
          }

          const querySuffix = qs.toString();
          const targetUrl = `http://localhost${resolvedPath}${querySuffix ? `?${querySuffix}` : ''}`;
          const headers = new Headers();
          for (let i = 0; i < forwardHeaders.length; i++) {
            const hk = forwardHeaders[i]!;
            const hv = ctx.req.headers.get(hk);
            if (hv !== null) headers.set(hk, hv);
          }

          const init: RequestInit = { method: tool.method, headers };
          if (tool.hasBody && tool.method !== 'GET' && tool.method !== 'HEAD') {
            headers.set('content-type', 'application/json');
            const payload = 'body' in bodyObj && Object.keys(bodyObj).length === 1 ? bodyObj.body : bodyObj;
            init.body = JSON.stringify(payload);
          }

          const res: Response = await app.fetch(new Request(targetUrl, init), ctx._peerIp);
          const text = await res.text();
          return jsonRpcOk(id, {
            content: [{ type: 'text', text }],
            isError: !res.ok
          });
        }

        return jsonRpcErr(id, -32601, `Method not found: ${rpcMethod}`);
      });
    }
  };
};
