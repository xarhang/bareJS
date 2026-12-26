# BareJS Comprehensive Guide

> New to BareJS? Start with [Getting Started](start.md), which builds a small API step by step.

Complete examples covering project scaffolding (`create-barejs`), validation, cookies, file uploads, security middlewares, `app.derive()`, `app.macro()`, real-time APIs, OpenAPI 3.1, JSON-RPC 2.0, and production hardening.

---

## 0. Project Scaffolding ([`create-barejs`](https://github.com/xarhang/create-barejs))

Create a production-ready BareJS app (pre-configured with JSON logging, `securityHeaders()`, `healthcheck()`, and OpenAPI 3.1 `/docs`) for **Bun**, **Node.js**, **Node.js + `uWebSockets.js`**, **Deno**, **Cloudflare Workers**, **Cloudflare Pages**, **Netlify**, or **AWS Lambda**:

```bash
# Interactive prompt
bun create barejs my-app

# Or pick a runtime directly
bun create barejs my-bun-app --bun
bun create barejs my-node-app --node
bun create barejs my-uws-app --node-uws
bun create barejs my-deno-app --deno
bun create barejs my-edge-app --edge
bun create barejs my-pages-app --cloudflare-pages
bun create barejs my-netlify-app --netlify
bun create barejs my-lambda-app --aws-lambda
```

### AI Agent Skill (Claude Code, Cursor, Codex, OpenCode)

Install the official BareJS skill so your AI coding agent knows every BareJS API, subpath, and best practice:

```bash
bunx skills add xarhang/bareJS
# or: npx skills add xarhang/bareJS
```

---

## 1. Unified Route Validation & Auto-Coercion (`body`, `query`, `params`, `headers`)

Pass a schema object directly before your handler. BareJS automatically coerces numeric and boolean strings in `params` and `query`, enforces `maxBodySize` (`413 Payload Too Large`), and registers the route in OpenAPI `/docs`.

```typescript
import { BareJS, Type, Z, z, native, type Context } from 'barejs';

const app = new BareJS();

// Declarative RouteSchemas (works with TypeBox, Zod, or Native JSON Schema)
app.post('/orders/:orderId', {
  detail: { summary: 'Create Order', tags: ['Orders'] },
  params: Type.Object({ orderId: Type.Integer() }),              // "42" -> 42
  query:  Type.Object({ notify: Type.Optional(Type.Boolean()) }), // "true" -> true
  headers: Type.Object({ 'x-api-version': Type.Optional(Type.String()) }),
  body: Type.Object({
    item: Type.String({ minLength: 1 }),
    qty: Type.Integer({ minimum: 1 })
  }),
  // Response schema automatically strips undeclared secret fields (e.g. internal_cost)
  response: Type.Object({
    orderId: Type.Number(),
    notify: Type.Optional(Type.Boolean()),
    body: Type.Object({ item: Type.String(), qty: Type.Number() })
  }),
  maxBodySize: 512 * 1024 // 512 KB limit (returns 413 if exceeded)
}, (ctx: Context) => ({
  orderId: ctx.params.orderId, // number
  notify: ctx.query.notify,    // boolean | undefined
  body: ctx.body,              // validated body
  internal_cost: 9999          // automatically stripped before sending to client
}));

// Standalone middleware validators are also supported:
app.post('/zod', z(Z.object({ email: Z.string().email() })), (ctx) => ctx.body);
app.post('/native', native({
  properties: { title: { type: 'string' }, priority: { type: 'number' } },
  required: ['title'] // 'priority' is optional
}), (ctx) => ctx.body);
```

---

## 2. Cookies, HMAC Signed Cookies & Safe File Uploads

```typescript
// HMAC-SHA256 Signed Cookies (HttpOnly & SameSite=Lax by default)
app.post('/session', async (ctx) => {
  await ctx.setCookie('session_id', 'user_42', {
    secret: process.env.COOKIE_SECRET!,
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    maxAge: 3600
  });
  return { loggedIn: true };
});

app.get('/session', async (ctx) => {
  const userId = await ctx.getSignedCookie('session_id', process.env.COOKIE_SECRET!);
  if (!userId) return ctx.status(401).json({ error: 'Invalid or tampered cookie' });
  return { userId };
});

// Safe Multipart File Upload (enforces size, file count, MIME allowlist & filename sanitization)
app.post('/upload', async (ctx) => {
  const { fields, files } = await ctx.upload({
    maxFileSize: 5 * 1024 * 1024, // 5 MB -> 413 if exceeded
    maxFiles: 3,                  // -> 413 if exceeded
    allowedTypes: ['image/png', 'image/jpeg', 'application/pdf'] // -> 415 if unsupported
  });
  // Each item in `files` has `{ fieldName, filename, safeName, type, size, file }`.
  // `type` is what the client claims (Bun 1.4 takes it from the file name). Check the bytes yourself when it matters.
  return {
    fields,
    uploaded: files.map((f) => ({ safeName: f.safeName, size: f.size, type: f.type, fileName: f.file.name }))
  };
});

// True Streaming Multipart Upload (constant O(chunk) memory for large files)
app.post('/upload-stream', async (ctx) => {
  const uploaded: string[] = [];
  for await (const part of ctx.uploadStream({ maxFileSize: 500 * 1024 * 1024 })) {
    if (part.type === 'file' && part.stream) {
      await Bun.write(`./uploads/${part.safeName}`, new Response(part.stream));
      uploaded.push(part.safeName!);
    }
  }
  return { uploaded };
});
```

---

## 3. Production Security Suite, Idempotency & Singleflight

### Middleware order and `next()`

On `BareJS`, `await next()` returns **before** the handler runs, and its value is not the response. It only lets the request continue. `BareEdge` does wait and returns the response. So do not time, trace or clean up after `await next()` on `BareJS`:

- after the response: `app.onResponse((req, res, durationMs) => ...)`
- clean-up for one request: `ctx.defer(fn)`
- timing and spans: the built-in `tracing()` or `otel()`, which do wrap the handler

Your own middleware can call built-in middleware, for example to apply it under a condition. Return what it returns:

```typescript
import { BareJS, timeout } from 'barejs';

const app = new BareJS();
const limit = timeout(5000);

app.get('/report', (ctx, next) => (ctx.query.full ? next() : limit(ctx, next)), () => ({ rows: 10 }));
```

Create it once, outside the function: `idempotency()`, `circuitBreaker()` and `rateLimit()` keep state. `cache()` stores nothing for the first request to such a route. Inside a handler, `idempotency()` only sees the work that it gets as `next`: `return idem(ctx, () => pay(ctx))`.


```typescript
import {
  BareJS, securityHeaders, cors, csrf, timeout, rateLimit,
  idempotency, createSingleflight, redisStore, compress,
  bareAuth, createToken, hasRole, Hash, staticFile
} from 'barejs';

const app = new BareJS();
const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  throw new Error('JWT_SECRET (>= 32 random characters) must be configured');
}
const store = redisStore(Bun.redis, { prefix: 'myapp:' }); // Only for several machines: without it, state is in memory and shared by the workers of listenCluster()

app.use(securityHeaders());
app.use(cors({ origin: ['https://app.example.com'], credentials: true }));
app.use(csrf({ allowedOrigins: ['https://app.example.com'] }));
app.use(timeout(10_000)); // Returns 408 if handler exceeds 10s
app.use(compress({ minSize: 1024, encodings: ['zstd', 'br', 'gzip'] }));
app.use(rateLimit({ windowMs: 60_000, max: 100, store }));
// Do not let untrusted users create files or symlinks in a folder that you serve. The symlink checks are not complete
// against someone who can write there: on Bun when the path leads to a file over 64 KB, on Windows, and on Deno without permission to read /proc
// `precompressed: true` sends `app.js.br` or `app.js.gz` in place of `app.js` to a client that accepts it. Make these files in
// your build. The original has to stay, and a compressed file that is older or not smaller than it is not used.
app.use(staticFile('public', { maxAge: 3600, etag: true, precompressed: true, cacheMetadata: { maxEntries: 1024, ttlMs: 30_000 } }));

// Payment/Order Double-Charge Protection (Idempotency-Key header)
// Stored responses are limited to 10 MB each (`maxSize`); without `store`, 64 MB in total (`maxBytes`)
app.post('/payments', idempotency({ ttlMs: 86_400_000, store }), async (ctx) => {
  const body = await ctx.jsonBody();
  return { chargeId: 'ch_101', amount: body.amount, status: 'paid' };
});

// Cache-Stampede / Thundering-Herd Request Coalescing
// `sf.do(key, fn)` returns `Promise<T>`; calling `sf(key, fn)` returns `Promise<{ data: T; shared: boolean }>`.
const singleflight = createSingleflight();
app.get('/reports/daily', async () => {
  return singleflight.do('daily-report', async () => ({ revenue: 125_000, generatedAt: Date.now() }));
});

// Argon2id Password Hashing & JWT Creation
app.post('/login', async (ctx) => {
  const { password } = await ctx.jsonBody();
  // Made with `await Hash.make(password)` when the user signed up, and read from your database here
  const valid = await Hash.verify(password, storedPasswordHash);
  if (!valid) return ctx.status(401).send('Invalid credentials');

  const token = await createToken({ id: 1, role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  return { token };
});

// Protect routes with constant-time HS256 JWT or asymmetric RS256/ES256/JWKS
app.get('/admin', bareAuth({ secret: SECRET, revocationStore: store }), hasRole('admin'), (ctx) => ({
  user: ctx.user,
  requestId: ctx.requestId
}));
app.get('/sso', bareAuth({ algorithms: ['RS256', 'ES256'], jwksUri: 'https://auth.example.com/.well-known/jwks.json' }), (ctx) => ctx.user);
```

---

## 4. Type-Safe Context Derivation (`app.derive`), Plugins & Lifecycle Hooks

```typescript
// Enrich ctx with full TypeScript inference (auto-disposes Symbol.asyncDispose/Symbol.dispose on BOTH the returned object and its properties via ctx.defer() in LIFO order, after handler defers — even on error)
const appWithContext = app.derive((ctx) => ({
  requestTime: Date.now(),
  traceId: ctx.requestId
}));

appWithContext.get('/trace', (ctx) => ({
  traceId: ctx.traceId,         // typed as string
  requestTime: ctx.requestTime  // typed as number
}));

// Register a modular plugin
app.use({
  name: 'health-plugin',
  install(instance: any) {
    instance.get('/healthz', (ctx: any) => ({ ok: true, traceId: ctx.traceId }));
  }
});

// Server Lifecycle & Error Masking
app.onStart(() => console.log('Database ready'));
app.onDrain(async () => console.log('Draining in-flight requests...'));
app.onStop(async () => console.log('Cleaned up resources'));
app.onError((err, ctx) => {
  const status = err.status || 500;
  const message = status >= 500 && process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message;
  return ctx.status(status).json({ status: 'error', message, requestId: ctx.requestId });
});
```

---

## 5. Real-Time (WebSocket, SSE), OpenAPI 3.1, JSON-RPC 2.0 & Client

```typescript
import { BareJS, BareRouter, bareClient, Type } from 'barejs';

const usersRouter = new BareRouter().get('/users/:id', {
  params: Type.Object({ id: Type.Integer() }),
  query: Type.Object({ full: Type.Optional(Type.Boolean()) }),
}, (ctx) => ({ id: ctx.params.id, full: ctx.query.full }));

const app = new BareJS().route('/api', usersRouter);

// Native WebSocket with cross-runtime pub/sub (Bun, Node.js built-in RFC 6455 / uWS / ws, Deno)
// Earlier middleware also runs on the upgrade, and pages on another host must be listed in allowedOrigins
app.ws('/ws/chat', {
  allowedOrigins: ['https://app.example.com'],
  open: (ws) => { ws.subscribe('lobby'); ws.send('connected'); },
  message: (ws, msg) => { ws.publish('lobby', msg); ws.send(`echo: ${msg}`); }
});

// Server-Sent Events (SSE)
app.get('/events', (ctx) => ctx.sse(async (send) => {
  send({ step: 1, msg: 'streaming...' }, 'progress', '1');
}));

// JSON-RPC 2.0 Endpoint (single, batch & notifications)
app.rpc('/rpc', {
  add: ({ a, b }: { a: number; b: number }) => a + b
});

// Auto OpenAPI 3.1 Spec (/docs/json) + Scalar UI (/docs)
app.docs('/docs', { title: 'My BareJS API', version: '1.0.0' });

// Ergonomic in-memory test helper
const res = await app.request('/api/users/42?full=true');

// Type-Safe Client (Zero-Network In-Memory for tests/SSR OR Network URL)
const inMemoryClient = bareClient(app);
const localRes = await inMemoryClient.get('/api/users/:id', { params: { id: 42 }, query: { full: true } });

const httpClient = bareClient('http://localhost:3000');
const remoteRes = await httpClient.get('/api/users/:id', { params: { id: 42 }, query: { full: true } });
```

---

## 6. Production Observability, Hooks & Zero-Trust Hardening

```typescript
import { BareJS, healthcheck, bareAuth, revokeToken, staticFile } from 'barejs';

const app = new BareJS()
  // Trust only your internal load balancer CIDRs (prevents X-Forwarded-For spoofing)
  .trustProxy(['10.0.0.0/8', '127.0.0.1'])
  // Built-in structured JSON access logging (or pass custom onLog callback)
  .useLog({ format: 'json' })
  // Zero-overhead request/response lifecycle hooks
  .onRequest((req) => {
    console.log(`--> ${req.method} ${new URL(req.url).pathname}`);
  })
  .onResponse((req, res, durationMs) => {
    console.log(`<-- ${req.method} ${res.status} (${durationMs.toFixed(2)}ms)`);
  })
  .use(healthcheck({
    path: '/health',
    readyPath: '/ready',
    version: '1.0.0',
    checks: { db: async () => true }
  }))
  // Serve frontend SPA with automatic index.html fallback & production metadata cache
  .use(staticFile('public', { spa: true, maxAge: 3600 }))
  .use(bareAuth({
    secret: process.env.JWT_SECRET!,
    isRevoked: async (payload) => isBlockedInRedis(payload.jti)
  }));

await revokeToken('compromised-jti-123', 3600_000);

// OpenAPI 3.1 auto-detects bareAuth (bearerAuth) & basicAuth schemes automatically
app.docs({ title: 'Production API', version: '1.0.0' });

// Enforce server-level maxRequestBodySize (default: 10MB)
app.listen(3000, '0.0.0.0', true, { maxRequestBodySize: 2 * 1024 * 1024 });
```

---

## 7. Multi-Core Clustering (`listenCluster`) & Node.js `uWebSockets.js` Driver

BareJS runs natively on **Bun**, **Node.js**, and **Deno**. On Node.js, installing `uWebSockets.js` automatically enables BareJS's built-in `uWebSockets.js` driver (with streaming backpressure, native WebSocket pub/sub, and graceful `drain()`):

```typescript
import { BareJS } from 'barejs';

const app = new BareJS();

app.get('/ping', () => 'pong');

app.ws('/ws/room', {
  open(ws) { ws.subscribe('lobby'); },
  message(ws, msg) { ws.publish('lobby', msg); }
});

// A worker that dies is started again after 200 ms to 5 s (not after stop(), and not when the app never started)
// One-line multi-core clustering with optional native TLS (Bun, uWS.SSLApp, or Node https)
app.listenCluster(8443, 4, '0.0.0.0', {
  engine: 'auto', // 'auto' | 'uws' | 'http' (Node.js)
  tls: { keyFileName: '/certs/server.key', certFileName: '/certs/server.crt' }
});
```

### What the workers share

`listenCluster()` starts one process per CPU core. The built-in parts work as if they were one process, without any setting:

| Part | With several workers | To change it |
| :--- | :--- | :--- |
| `rateLimit()` | `max` holds for all workers together | `store`, or `perWorker: true` to count in each worker |
| `idempotency()` | A payment that is sent again runs once, whichever worker gets it | `store` |
| `revokeToken()` | Every worker refuses the token; `await` it to be sure that all of them know | `revocationStore` |
| `app.cron()` | One worker runs the job, and another takes over when that one dies | `store`, or `perWorker: true` to run it in every worker |
| `ws.publish()` | Reaches the subscribers in every worker | None |
| `memoryStore()`, and everything that uses it | One store, whose values must be JSON | Another store, or `perWorker: true` |
| `memoryDriver()` (`barejs/memory`) | One set of records | `storeMemoryDriver(store)`, or `perWorker: true` |
| `metrics()` | `/metrics` shows the sum; a gauge that you set gets a `worker` label | None |
| `barejs/queue` with a `store` | Each worker keeps its own jobs, and takes over those of a worker that is gone | `storeKey` |
| `devtools()` | Shows the requests of all workers | None |

The state is kept in the main process, which serves no requests. It survives a worker that dies, but not a restart of the app. For state that must survive a restart, or for several machines, pass a `store`.

- **The main process also runs your module** up to `listenCluster()`. Start work that belongs to the server, such as a timer or a queue, in `app.onStart()`, which only runs in the workers.
- **Cost:** a request through `rateLimit()` takes one message to the main process and back, and `idempotency()` takes two: about 0.05 to 0.3 ms each. Other routes and `app.listen()` do not change. For a limit on a very busy route, use `perWorker: true` and divide `max` by the number of workers.
- **When the main process does not answer** within 5 seconds, `rateLimit()`, `idempotency()` and `memoryStore()` fail with an error (`status` 503) instead of letting the request through. Other routes go on.
- **Created after the start:** a `rateLimit()`, `idempotency()`, `memoryStore()` or `memoryDriver()` that is created inside a handler needs a `name`, so that the workers know which ones belong together. Create it once and keep it.
- `cache()`, `createSingleflight()` and `circuitBreaker()` work per worker.
- `await app.listenCluster()` returns in the main process when the first worker serves, and throws when none of them could start. `SIGTERM` lets running requests finish.

---

## 8. Zero-Node Edge Runtime (`barejs/edge`)

Deploy directly to **Cloudflare Workers**, **Vercel Edge**, **Deno Deploy**, or **Fastly Compute** with zero `node:*` imports:

```typescript
import { BareJS, cors, securityHeaders, createSingleflight } from 'barejs/edge';

const sf = createSingleflight();

const app = new BareJS<{ API_KEY: string }>()
  .use(securityHeaders())
  .use(cors({ origin: '*' }))
  .get('/ping', () => 'pong')
  .get('/users/:id', (ctx) => ({
    id: ctx.params.id,
    region: ctx.req.headers.get('cf-ipcountry'),
    hasKey: Boolean(ctx.env.API_KEY)
  }))
  .get('/cached', () => sf.do('report', async () => ({ generatedAt: Date.now() })));

export default app;
```

---

## 9. Optional Modular Subpaths (`barejs/html`, `barejs/etag`, `barejs/cache`, `barejs/aws-lambda`)

Import standalone subpaths individually:

### XSS-Safe HTML Templates (`barejs/html`)
```typescript
import { BareJS } from 'barejs';
import { html, raw } from 'barejs/html';

const app = new BareJS().get('/profile', (ctx) => {
  const name = ctx.query.name || 'Guest';
  const badge = raw('<span class="verified">✓</span>');
  return html`<h1>Hello ${name}</h1>${badge}`.toResponse();
});
```

### Dynamic API ETag Middleware (`barejs/etag`)
```typescript
import { BareJS } from 'barejs';
import { etag } from 'barejs/etag';

// Weak FNV-1a 64-bit ETag by default (zero-async), or { weak: false } for strong SHA-256
const app = new BareJS()
  .use(etag())
  .get('/items', () => ({ items: [1, 2, 3] }));
```

### Edge Cache & `Cache-Control` Middleware (`barejs/cache`)
```typescript
import { BareJS } from 'barejs/edge';
import { cache } from 'barejs/cache';

// Sets Cache-Control / Vary and caches GET/HEAD via Web Cache API (caches.default)
const app = new BareJS()
  .use(cache({ cacheControl: 'public, max-age=60, stale-while-revalidate=30', vary: 'Accept-Encoding' }))
  .get('/feed', () => ({ updatedAt: Date.now() }));
```

### What `cache()` stores

`cache()` stores a `GET` response only when it cannot depend on more than the cache key, which is the URL plus the headers in `vary`.

- A request with cookies, `Authorization`, `ctx.user` or a header that BareJS does not know is not cached. Put the header in `vary` if the response depends on it, or in `ignoreHeaders` if it does not.
- A response is not stored when the handler or middleware read something that is not in the key: a request header (also a common one such as `Accept-Language`), `ctx.ip`, all headers at once, `ctx.user`, or a value that earlier middleware put on `ctx`, `ctx.store` or `ctx.req`. List values that are the same for every caller in `ignoreValues`.
- With `keyGenerator`, requests with a login can be cached, so the key must tell callers apart. What the function reads counts as part of the key.
- `cacheControl` becomes `private` on a response that depends on the caller.
- One console warning says why a response was not stored.

```typescript
import { BareJS } from 'barejs';
import { cache } from 'barejs/cache';

const app = new BareJS()
  .derive(() => ({ db: { products: () => [{ id: 1 }] } }))
  .get('/products', cache({
    vary: 'Accept-Language',
    ignoreHeaders: ['x-build-id'],  // added by our proxy, same response
    ignoreValues: ['db']            // shared by every caller
  }), (ctx) => ({ language: ctx.req.headers.get('accept-language'), items: ctx.db.products() }));
```

**Limit:** `cache()` sees what is read through `ctx`. In production it cannot see user state that you keep elsewhere, such as a module variable or `AsyncLocalStorage`. Keep such state on `ctx`, or put it in `keyGenerator`.

While `NODE_ENV` is unset or `development`, `cache()` also runs the handler again on a cache hit. It warns when the new response differs, which points to state that is missing from the key.

`compress()` and `etag()` pass a body on unchanged when it is not complete after 1 second, and stop reading it when the client leaves.

### AWS Lambda, Cloudflare Pages & Netlify Adapters
```typescript
import { BareJS } from 'barejs/edge';
import { awsLambda } from 'barejs/aws-lambda';
import { handle as cfPages } from 'barejs/cloudflare-pages';
import { handle as netlify } from 'barejs/netlify';

const app = new BareJS()
  .get('/animals/:type?', (ctx) => ({ type: ctx.params.type ?? 'all' }))
  .get('/users/:id{[0-9]+}', (ctx) => ({ id: Number(ctx.params.id) }));

export const handler = awsLambda(app);   // AWS Lambda (API Gateway v1/v2 & ALB)
export const onRequest = cfPages(app);   // Cloudflare Pages Functions
export default netlify(app);             // Netlify Functions v2
```

### JSX Streaming SSR (`barejs/jsx`) & Static Site Generation (`barejs/ssg`)
```typescript
import { BareJS } from 'barejs';
import { jsx, Suspense, streamResponse } from 'barejs/jsx';
import { toSSG } from 'barejs/ssg';

const Slow = async () => jsx('p', { children: 'Loaded asynchronously!' });

const app = new BareJS()
  .get('/', () => streamResponse(
    jsx(Suspense, { fallback: jsx('p', { children: 'Loading...' }), children: jsx(Slow, null) })
  ));

// Pre-render static GET routes to ./static at build time:
await toSSG(app, { dir: './static', routes: ['/'] });
```

---

## 10. Production Kit Subpaths (`mcp`, `devtools`, `queue`, `webhooks`, `metrics`, `ai`) & Request Cleanup

All modules below are standalone zero-dependency subpaths (0 bytes in core/edge when unused):

### Request Cleanup (`ctx.defer`, `Symbol.asyncDispose`) & RFC 9457 (`ctx.problem`)
```typescript
import { BareJS } from 'barejs';

const app = new BareJS()
  .derive(() => ({
    tx: {
      query: (sql: string) => sql,
      async [Symbol.asyncDispose]() { /* auto-closed after handler completes */ }
    }
  }))
  .get('/users/:id', (ctx) => {
    ctx.defer(() => { /* LIFO cleanup, runs even if handler throws */ });
    if (ctx.params.id === '0') {
      return ctx.problem(404, { code: 'USER_NOT_FOUND', detail: 'User does not exist' });
    }
    return { id: ctx.params.id };
  });
```

### 1-Line MCP Server (`barejs/mcp`) & Live DevTools (`barejs/devtools`)
```typescript
import { BareJS, Type } from 'barejs';
import { mcp } from 'barejs/mcp';
import { devtools } from 'barejs/devtools';

const app = new BareJS()
  .use(devtools({ path: '/__bare' })) // Auto-disabled in NODE_ENV=production
  .post('/orders', {
    body: Type.Object({ item: Type.String(), qty: Type.Integer() }),
    detail: { summary: 'Create a new order' }
  }, (ctx) => ({ created: ctx.body }))
  .use(mcp({ path: '/mcp', name: 'orders-mcp' })); // Exposes POST /orders as tool `post_orders`!
// Default tool name: `detail.operationId` or `${method}_${segments}` (`:param` -> `by_<param>`, `*` -> `wildcard`, e.g. `DELETE /orders/:id` -> `delete_orders_by_id`).
```

### MCP OAuth 2.1 (`barejs/mcp` `auth`)
Turn the MCP endpoint into a standards-compliant **OAuth 2.1 protected resource** (RFC 9728) so Claude Code, Cursor, Codex, VS Code and ChatGPT can sign users in through the browser instead of pasting API keys:
```typescript
import { BareJS } from 'barejs';
import { mcp, getMcpAuth } from 'barejs/mcp';

const app = new BareJS().use(mcp({
  path: '/mcp',
  auth: {
    resource: 'https://api.example.com/mcp',            // canonical URL of this MCP server
    authorizationServers: ['https://auth.example.com'], // your OAuth 2.1 issuer(s)
    scopesSupported: ['mcp:read', 'mcp:write'],
    requiredScopes: ['mcp:read'],                       // every request
    toolScopes: { delete_order: ['mcp:write'] },        // per tool
    verifyToken: async (token, ctx) => {                // JWT/JWKS check or token introspection
      const claims = await verifyJwt(token);
      return claims ? { sub: claims.sub, scopes: claims.scope.split(' '), tenantId: claims.org } : null;
    }
  },
  tools: [{ name: 'whoami', description: 'Current user', inputSchema: { type: 'object', properties: {} },
            handler: (_args, ctx) => ({ sub: getMcpAuth(ctx)?.sub }) }]
}));
```
- Serves `GET /.well-known/oauth-protected-resource` and the path-scoped `/.well-known/oauth-protected-resource/mcp`.
- Missing/invalid token → `401` + `WWW-Authenticate: Bearer error="invalid_token", resource_metadata="…"`; missing scope → `403` `insufficient_scope`.
- `verifyToken` throwing is treated as `invalid_token` (the error message is never sent to the client).
- Read the authenticated principal with `getMcpAuth(ctx)` (equivalent to `ctx.get('mcpAuth')`).
- Omit `auth` and nothing changes (no enforcement, no metadata routes).

### Agent Memory (`barejs/memory`) & AI Agents (`barejs/agent`)
```typescript
import { BareJS } from 'barejs';
import type { Context } from 'barejs';
import { mcp, getMcpAuth } from 'barejs/mcp';
import { createMemory, storeMemoryDriver, toMcpTools } from 'barejs/memory';
import { createAgent, openaiModel, toolsFromApp, tokenBudgetInterceptor, toolApprovalInterceptor } from 'barejs/agent';
import { sqliteStore } from 'barejs/store';

// Memory is isolated per { tenantId, userId, namespace }; swap the driver for durable storage.
const memory = createMemory({ driver: storeMemoryDriver(sqliteStore(db)) /*, embed: myEmbedFn */ });
const scopeOf = (ctx: Context) => ({ tenantId: getMcpAuth(ctx)!.tenantId!, userId: getMcpAuth(ctx)!.sub });

const app = new BareJS()
  .get('/products', () => [{ id: 1, name: 'Pen' }])
  .use(mcp({ auth: mcpAuthOptions /* the `auth` object shown above */, tools: toMcpTools(memory, scopeOf) })); // memory_save/search/get/delete/link

const agent = createAgent({
  model: openaiModel({ apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4.1-mini' }), // or anthropicModel(...)
  // The routes and the memory tools of `app`. Without MCP: tools: toAgentTools(memory, { tenantId: 't1', userId: 'u1' })
  tools: await toolsFromApp(app, { headers: { authorization: `Bearer ${userToken}` } }),
  interceptors: [
    tokenBudgetInterceptor({ maxTotalTokens: 20_000 }),
    toolApprovalInterceptor({ requireApprovalFor: ['delete_order'], approve: (call) => askHuman(call) })
  ],
  maxSteps: 8
});

const result = await agent.run('What did I say about tea?');  // { text, messages, steps, usage, stopReason }
const response = agent.stream('Summarize my orders', { format: 'vercel' }); // SSE ('sse') or Vercel Data Stream v1
const durable = agent.asWorkflow('support-agent', { store }); // every model/tool call is a crash-resumable step
```
- **Scope safety:** memory tools take the scope from your resolver / fixed scope — **never from model-supplied arguments** — so a prompt-injected model cannot read another tenant's data.
- `createMemory().search()` is multilingual Unicode BM25 powered by `Intl.Segmenter` (proper dictionary word segmentation for English, Chinese, Japanese, Thai, Lao, Vietnamese, and all Unicode scripts) with optional vector + Reciprocal Rank Fusion when you pass `embed`.
- `mcp()` accepts `application/json` only and refuses browser pages from other hosts; list web clients in `allowedOrigins`. Non-browser clients send no `Origin` and are not affected.
- `toolsFromApp(app)` requires `mcp()` on the app; calls run through `app.fetch()` so validation, auth and middleware still apply. Use `toolsFromMcp(url, { headers })` for remote MCP servers.
- Provider adapters are non-streaming; `agent.stream()` streams loop events (text per turn, tool calls/results, usage).

### Background Queue (`barejs/queue`), Signed Webhooks (`barejs/webhooks`), Prometheus (`barejs/metrics`) & AI Streaming (`barejs/ai`)
```typescript
import { BareJS } from 'barejs';
import { createQueue } from 'barejs/queue';
import { verifyWebhook, sendWebhook } from 'barejs/webhooks';
import { metrics } from 'barejs/metrics';
import { aiStream } from 'barejs/ai';

const jobs = createQueue({ concurrency: 4, retries: 3 });
jobs.process<{ email: string }>('welcome', async (p) => { /* send email */ });

const prom = metrics({ path: '/metrics', prefix: 'myapp_' });
const app = new BareJS()
  .use(prom)
  .post('/webhooks/stripe', verifyWebhook({ secret: process.env.WEBHOOK_SECRET!, toleranceSec: 300 }), (ctx) => {
    jobs.enqueue('welcome', { email: ctx.body.email });
    return { received: true };
  })
  .get('/ai/chat', () => aiStream(async (emit) => {
    emit.text('Hello from BareJS AI!');
    emit.done();
  }))
  .onStop(() => jobs.stop());
```

### Client Disconnect (`ctx.signal`), Typed SSE RPC & Rich Type Transformer (`bareTransformer`)
`bareTransformer` is **two-sided**: server handlers (both JSON and SSE routes) must wrap rich-type payloads (`Date`, `Map`, `Set`, `BigInt`, `RegExp`, `URL`) with `bareTransformer.serialize(data)`, and the client passes `{ transformer: bareTransformer }` to `bareRpc()`.

```typescript
import { BareJS, bareRpc, bareTransformer } from 'barejs';

const app = new BareJS()
  .post('/items', (ctx) => {
    // Wrap JSON responses so Date/Set/Map/BigInt survive JSON serialization:
    return bareTransformer.serialize({ name: 'Widget', createdAt: new Date(), tags: new Set(['rpc']) });
  })
  .get('/stream', (ctx) => {
    ctx.onAbort(() => console.log('Client disconnected'));
    return ctx.sse<{ step: number; at: Date }>((async function* () {
      yield bareTransformer.serialize({ step: 1, at: new Date() });
      yield bareTransformer.serialize({ step: 2, at: new Date() });
    })());
  });

const client = bareRpc<typeof app>(app, { transformer: bareTransformer });
const item = await client.items.post();
if (item.ok) {
  console.log(item.data.createdAt instanceof Date, item.data.tags instanceof Set); // true, true
}
const res = await client.stream.get();
if (res.ok) {
  for await (const chunk of res.data) {
    // chunk is compile-time typed as { step: number; at: Date }!
    console.log(chunk.step, chunk.at.toISOString());
  }
}
```

### OpenTelemetry OTLP (`barejs/otel`), Unified Store (`barejs/store`) & Durable Workflows (`barejs/workflow`)
```typescript
import { BareJS, rateLimit, idempotency } from 'barejs';
import { otel } from 'barejs/otel';
import { cache } from 'barejs/cache';
import { upstashStore, toRateLimitStore, toCacheStore, toIdempotencyStore } from 'barejs/store'; // d1Store(env.DB) on Cloudflare
import { defineWorkflow } from 'barejs/workflow';

const store = upstashStore({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!
});

const orderFlow = defineWorkflow('order-flow', async (input: { id: string }, step) => {
  const charge = await step.run('charge', () => ({ ok: true, id: input.id }));
  await step.sleep('wait', 5000);
  const approval = await step.waitForEvent<{ approvedBy: string }>('approval', 'order.approved');
  return { charge, approval };
}, { store, suspendOnSleep: true }); // start() returns at the sleep; call orderFlow.resumeDue() in a cron job

const app = new BareJS()
  .use(otel({ url: 'https://otlp.example.com/v1/traces', serviceName: 'orders-api' }))
  .use(rateLimit({ max: 100, windowMs: 60_000, store: toRateLimitStore(store) }))
  .get('/catalog', cache({ cache: toCacheStore(store, 60_000), cacheControl: 'public, max-age=60' }), () => ({ items: [] }))
  .post('/orders', idempotency({ store: toIdempotencyStore(store) }), async (ctx) => {
    const body = await ctx.jsonBody();
    return orderFlow.start({ id: String(body?.id ?? '') });
  });
```

---

## 11. Testing & Cross-Runtime Parity (`app.request`, `bareRpc`, `BareEdge`)

### Zero-Network In-Memory Testing
Use `app.request()` or `bareRpc(app)` to test HTTP routes, WebSockets (including `subscribe`/`unsubscribe`/`publish`), SSE, and auth without binding a TCP port:

```typescript
import { BareJS, bareRpc } from 'barejs';

const app = new BareJS()
  .get('/health', () => ({ ok: true }))
  .ws('/ws/room', {
    open(ws) { ws.subscribe('lobby'); },
    message(ws, msg) { ws.publish('lobby', msg); }
  });

// 1. Direct Fetch-based helper
const res = await app.request('/health');
// 2. End-to-end typed in-memory RPC & WebSocket client
const api = bareRpc(app);
const { data } = await api.health.get();
```

### Live Ephemeral-Port Testing on Node.js
When binding port `0` in tests, `await app.listen()` before reading `server.port`. It rejects when the server cannot start, for example because the port is in use:

```typescript
const server = await app.listen(0);
const res = await fetch(`http://127.0.0.1:${server.port}/health`);
await server.stop(true);
```

### `BareEdge` (`barejs/edge`) vs `BareJS` (`barejs`)
- `barejs/edge` (zero `node:*` imports, zero external deps) supports `BareEdge` (`BareJS`), `EdgeContext` (including Web Crypto `setCookie({ secret })` / `getSignedCookie()`), `group(prefix, ...mws, cb)`, `setNotFound()`, `bareAuth`, `createToken`, `basicAuth`, `hasRole`, `revokeToken`, `cors`, `csrf`, `securityHeaders`, `rateLimit`, `timeout`, `idempotency`, `circuitBreaker`, `createSingleflight`, `tracing`, `html`, `etag`, and `bareClient`/`bareRpc`.
- API differences on `BareEdge`: `onRequest(ctx)` / `onResponse(ctx, res)` receive `EdgeContext`; Node/Bun server APIs (`file()`, `staticFile()`, `app.listen()`, `app.ws()`, `app.cron()`) and server-only schema/derive/macro compilation are intentionally excluded from `barejs/edge` to keep the zero-Node edge bundle compact.

| Capability | `BareJS` (`barejs`) | `BareEdge` (`barejs/edge`) |
|---|---|---|
| Runtime | Bun, Node.js, Deno | Workers, Lambda, Pages, Netlify, any Web-standard runtime |
| `app.listen()`, `app.ws()`, `app.cron()`, `file()`/`staticFile()` | Yes | No (export `app.fetch`) |
| `group(prefix, ...mws, cb)`, `setNotFound()` | Yes | Yes (same signature) |
| JIT routing / schema / `derive` / `macro` | Yes (auto-fallback to interpreted) | No (compact, zero `node:*`) |
| `listRoutes()`, `findRouteIssues()`, `suggestRoute()`, dev 404 `hint` | Yes | Yes |
| `app.request('/relative')` for tests | Yes (relative paths only; use `app.fetch(new Request(url))` for custom Host) | Use `app.fetch(new Request(url))` |
| Security middlewares (`cors`, `csrf`, `rateLimit`, ...) | Yes | Yes |
| Generator streaming, `onError()` non-`Response`, `basicAuth()` `{ user, username }`, `barejs/mcp`, `barejs/ssg`, `barejs/devtools`, `barejs/metrics` latency | Yes | Yes |
| `bareClient` / `bareRpc` | Yes | Yes |

### Debugging routes (Development DX)
```ts
const app = new BareJS().get('/users', () => 'ok').post('/login', () => 'ok');
app.listRoutes();                 // [{ method: 'GET', path: '/users' }, { method: 'POST', path: '/login' }]
app.findRouteIssues();            // [] or ['Duplicate route "GET /a" ...', 'Param name conflict under "/u": ":id" vs ":userId" ...']
app.suggestRoute('GET', '/usres'); // 'Did you mean "GET /users"?'
```
- `app.listen()` outside production prints the route table and warns about duplicates / param-name conflicts. Run `bun index.ts --routes` (or `node --import tsx index.ts --routes`) to print the table and exit without serving (scaffolded projects have `npm run routes`).
- Hints also understand `:param` routes (`/users/5/psots` → `Did you mean "GET /users/:id/posts"?`). They work on `BareEdge` too.
- With `NODE_ENV=development` (or any non-production `listen()` on `BareJS`), the default 404 JSON gains a `hint` field (method mismatch or closest static route). Production and custom `setNotFound()` bodies are untouched.
- Trusting a reverse proxy is opt-in: `new BareJS().trustProxy(true)` (or a CIDR list). CORS exposes headers via `exposedHeaders`.





