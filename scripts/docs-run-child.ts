/**
 * Runs one code block of the documentation, for `verify-docs-run.ts`: starts its apps without a port, sends one request
 * to each of their routes, and prints a JSON line with the result.
 */
import { Database } from 'bun:sqlite';
import dns from 'node:dns/promises';
import { BareJS, createToken, generateOpenAPISpec } from 'barejs';
import { BareEdge } from 'barejs/edge';
import { memoryStore } from 'barejs/store';

type App = { routes: any[]; request(path: string, init?: RequestInit): any };

const apps = new Set<App>();
let listening = 0;

let inInternalGate = 0;
const createGrpcGate = (BareJS.prototype as any)._createGrpcGate;
if (typeof createGrpcGate === 'function') {
  (BareJS.prototype as any)._createGrpcGate = function (this: any, ...args: any[]) {
    inInternalGate++;
    try {
      return createGrpcGate.apply(this, args);
    } finally {
      inInternalGate--;
    }
  };
}
for (const Class of [BareJS, BareEdge] as any[]) {
  const add = Class.prototype._add;
  Class.prototype._add = function (this: any, ...args: any[]) {
    if (!inInternalGate && (this instanceof BareJS || this instanceof BareEdge)) apps.add(this as any);
    return add.apply(this, args);
  };
}
for (const name of ['listen', 'listenCluster'] as const) {
  (BareJS.prototype as any)[name] = async function (this: any) {
    listening++;
    apps.add(this);
    return { port: 3000, stop: async () => {}, workers: 1 };
  };
}
// A job that keeps the time would keep this process
(BareJS.prototype as any).cron = function () { return this; };

/** Stands for the reader's database or client: every call works, and `find()` gives a row. */
const stub = (): any => new Proxy(function () {}, {
  get: (_, key) => {
    if (key === 'then' || key === 'toJSON') return undefined;
    if (key === Symbol.toPrimitive) return () => '1';
    if (key === Symbol.iterator) return [][Symbol.iterator];
    if (key === 'find') return async () => ({ id: '1', amount: 100 });
    return stub();
  },
  apply: () => stub(),
  construct: () => stub()
});

/** SQLite in memory for `sqliteStore(db)`, and a stand-in for everything else that an example calls on `db`. */
const sqlite: any = new Database(':memory:');
const db = new Proxy(sqlite, {
  get: (_, key) => (key in sqlite ? (typeof sqlite[key] === 'function' ? sqlite[key].bind(sqlite) : sqlite[key]) : stub()[key])
});

/** The commands of Redis that the stores use, for `Bun.redis` and for Upstash. */
const redisData = new Map<string, string>();
const redis = (command: string, args: any[]): any => {
  const key = String(args[0]);
  switch (command.toUpperCase()) {
    case 'GET': return redisData.get(key) ?? null;
    case 'SET':
      if (args.includes('NX') && redisData.has(key)) return null;
      redisData.set(key, String(args[1]));
      return 'OK';
    case 'DEL': return redisData.delete(key) ? 1 : 0;
    case 'INCR': {
      const next = Number(redisData.get(key) ?? 0) + 1;
      redisData.set(key, String(next));
      return next;
    }
    case 'PTTL': return 60_000;
    case 'KEYS': return [...redisData.keys()].filter((k) => k.startsWith(key.replace(/\*$/, '')));
    case 'EVAL': return 1;
    default: return 1;
  }
};
const redisClient = { send: async (command: string, args: any[]) => redis(command, args) };
Object.getPrototypeOf(Bun.redis).send = redisClient.send; // `Bun.redis` itself cannot be replaced

const g = globalThis as any;
for (const [name, value] of Object.entries<any>({
  app: new BareJS(), db, pool: stub(), redisClient, paymentProvider: stub(), store: memoryStore(), Database,
  token: 'token', userToken: 'token', apiKey: 'key', customFetch: fetch, storedPasswordHash: '',
  verifyToken: async () => ({ sub: '1', tenantId: 't1', scopes: [] }),
  mcpAuthOptions: {
    resource: 'https://api.example.com/mcp', authorizationServers: ['https://auth.example.com'],
    verifyToken: async () => ({ sub: '1', tenantId: 't1', scopes: [] })
  },
  verifyAccessToken: async () => null, verifyJwt: async () => null, isBlockedInRedis: async () => false,
  askHuman: async () => true
})) if (!(name in g)) g[name] = value;

/** What other servers answer: a page of an MCP server, a model, or an empty object. No request leaves the machine. */
g.fetch = async (url: any, init?: RequestInit) => {
  const address = String(url?.url ?? url);
  const sent = typeof init?.body === 'string' ? init.body : '';
  if (address.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { role: 'assistant', content: 'Hello' } }] });
  if (address.endsWith('/messages')) return Response.json({ content: [{ type: 'text', text: 'Hello' }] });
  if (sent.startsWith('[')) {
    const [command, ...args] = JSON.parse(sent);
    return Response.json({ result: redis(command, args) });
  }
  if (sent.includes('"jsonrpc"')) return Response.json({ jsonrpc: '2.0', id: JSON.parse(sent).id ?? null, result: { tools: [] } });
  return Response.json({});
};

/** `sendWebhook()` looks up its host itself. The answer of a real name server can take longer than an example may. */
dns.lookup = (async (host: string) => { throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }); }) as any;

/** Signed with the secret that `verify-docs-run.ts` puts into every variable. */
const jwt = await createToken({ id: 1, sub: '1', role: 'admin', tenantId: 't1', jti: 'jti-1' }, 'x'.repeat(64), { expiresIn: 600 });

/** The smallest value that fits a JSON Schema. */
const sample = (s: any): any => {
  if (!s || typeof s !== 'object') return 'text';
  if (s.const !== undefined) return s.const;
  if (s.default !== undefined) return s.default;
  if (s.enum) return s.enum[0];
  const any = s.anyOf ?? s.oneOf;
  if (any) return sample(any[0]);
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (type === 'object' || s.properties) {
    const required: string[] = s.required ?? Object.keys(s.properties ?? {});
    return Object.fromEntries(required.map((k) => [k, sample(s.properties?.[k])]));
  }
  if (type === 'array') return Array.from({ length: Math.max(1, s.minItems ?? 0) }, () => sample(s.items));
  if (type === 'number' || type === 'integer') return Math.max(1, s.minimum ?? 1);
  if (type === 'boolean') return true;
  if (type === 'null') return null;
  if (s.format === 'email') return 'ann@example.com';
  if (s.format === 'uuid') return '3f2c1f6e-8c1d-4a7e-9b1e-2f6d5c4b3a21';
  if (s.format === 'date-time') return '2026-01-01T00:00:00Z';
  if (s.format === 'uri' || s.format === 'url') return 'https://example.com';
  return 'text'.padEnd(s.minLength ?? 0, 'x').slice(0, s.maxLength ?? undefined);
};

const replies: Array<{ route: string; status: number; body: string }> = [];
const failed = (route: string, error: unknown): void => { replies.push({ route, status: 0, body: String((error as Error)?.stack ?? error).slice(0, 600) }); };
/** What the app wrote to the console says why a reply is 500. */
let logged = '';
console.error = (...args: any[]) => { logged += args.map((a) => a?.stack ?? String(a)).join(' ').slice(0, 600) + '\n'; };
console.warn = console.log = console.info = () => {};

const file = process.argv[2]!;
let importError: string | undefined;
try {
  await import(file);
} catch (error: any) {
  importError = String(error?.message ?? error);
}

if (importError === undefined) {
  if (g.app.routes.length > 0) apps.add(g.app);
  for (const app of apps) {
    for (const route of [...app.routes]) {
      const method = route.method === 'ALL' ? 'GET' : String(route.method);
      const name = `${method} ${route.path || '/'}`;
      const spec: any = generateOpenAPISpec([route]);
      const operation: any = Object.values(Object.values(spec.paths)[0] ?? {})[0] ?? {};
      const query = new URLSearchParams();
      const headers: Record<string, string> = { authorization: `Bearer ${jwt}` };
      const params: Record<string, string> = {};
      for (const p of operation.parameters ?? []) {
        if (p.in === 'query' && p.required) query.set(p.name, String(sample(p.schema)));
        if (p.in === 'header') headers[p.name] = String(sample(p.schema));
        if (p.in === 'path') params[p.name] = String(sample(p.schema));
      }
      const path = (route.path || '/').replace(/:(\w+)(?:\{[^}]*\})?\??/g, (_: string, k: string) => (/number|integer/.test(JSON.stringify(params[k] ?? '')) ? '1' : params[k] && params[k] !== 'text' ? params[k] : '1')).replace(/\*$/, 'x');
      const init: RequestInit = { method, headers };
      if (!['GET', 'HEAD', 'DELETE', 'OPTIONS'].includes(method)) {
        const schema = operation.requestBody?.content?.['application/json']?.schema;
        init.body = JSON.stringify(schema ? sample(schema) : {});
        headers['content-type'] = 'application/json';
      }
      logged = '';
      try {
        const res: Response = await Promise.race([
          Promise.resolve(app.request(path + (query.size ? `?${query}` : ''), init)),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no reply after 5 seconds')), 5000))
        ]);
        let body = '';
        if ((res.headers.get('content-type') ?? '').includes('event-stream')) await res.body?.cancel();
        else body = (await res.text()).slice(0, 200);
        replies.push({ route: name, status: res.status, body: res.status >= 500 ? `${body} ${logged}`.trim() : body });
      } catch (error) {
        failed(name, error);
      }
    }
  }
}
process.stdout.write(`\n@@${JSON.stringify({ importError, listening, replies })}\n`);
process.exit(0);
