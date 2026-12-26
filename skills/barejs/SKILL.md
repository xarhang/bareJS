---
name: barejs
description: Build fast, type-safe backend APIs, WebSockets, SSR, Edge Workers, and serverless apps with BareJS across Bun, Node.js (uWebSockets.js), Deno 2, Edge, AWS Lambda, Cloudflare Pages, and Netlify. Use when creating, editing, testing, or debugging BareJS applications.
---

# BareJS Agent Skill

Use this skill whenever working on a project that uses **BareJS** (`barejs`).
**Every option, default and error code, with an example for each task:** read `node_modules/barejs/llms.txt`, which fits the installed version, or https://xarhang.github.io/bareJS/llms.txt. Do not guess an option that is not there.

Verified Context7 MCP library ID: `/xarhang/barejs` (https://context7.com/xarhang/barejs).

## 1. Entrypoints & Modular Subpaths (Check Exports First)

Never install redundant third-party packages for features BareJS already ships:

| Import Path | Use For | Key Exports |
| :--- | :--- | :--- |
| `barejs` | Bun (`>= 1.4.4`), Node.js & Deno core | `BareJS`, `BareRouter`, `Context`, `Type`/`T` & `Z`/`Zod` (builders), `native`, `bareClient`, `bareRpc`, `bareTransformer`, `bareAuth`, `createToken`, `basicAuth`, `hasRole`, `revokeToken`, `Hash`, `cors`, `csrf`, `securityHeaders`, `rateLimit`, `timeout`, `idempotency`, `createSingleflight`, `circuitBreaker`, `redisStore`, `compress`, `staticFile`, `file`, `etag`, `html`, `raw`, `escapeHtml`, `tracing`, `serverTiming`, `logger`, `healthcheck` |
| `barejs/node` | Node.js `>= 20` (auto-selected on Node) | Same exports + `node:http`, native RFC 6455 WS with pub/sub, `scrypt`, auto-detected `uWebSockets.js` (`engine: 'uws'`) |
| `barejs/edge` | Edge Workers (zero `node:*`, zero external deps). No schemas on routes, `docs()`, `rpc()`, `ws()`, `derive()` or `macro()` | `BareJS`, `BareEdge`, `EdgeContext` (Web Crypto signed cookies), `bareAuth`, `createToken`, `basicAuth`, `hasRole`, `revokeToken`, `isTokenRevoked`, `cors`, `csrf`, `securityHeaders`, `rateLimit`, `timeout`, `idempotency`, `circuitBreaker`, `createSingleflight`, `redisStore`, `tracing`, `serverTiming`, `html`, `raw`, `escapeHtml`, `etag`, `bareClient`, `bareRpc`, `bareTransformer`, `healthcheck`, `logger`, `generateOpenAPISpec`, `renderDocsHTML` |
| `barejs/client` | Browser-only RPC client (zero `node:*`, zero server code) | `bareRpc`, `bareClient`, `bareTransformer` |
| `barejs/mcp` | Streamable HTTP MCP server (`2025-03-26`) | `mcp({ path?, name?, version?, include?, exclude?, forwardHeaders?, allowedOrigins?, tools?, resources?, prompts? })` |
| `barejs/devtools` | Live profiler & replay UI (`/__bare`) | `devtools({ path?, maxEntries?, redactHeaders?, showHeaders?, enabled? })` |
| `barejs/queue` | Background job queue + DLQ | `createQueue({ concurrency?, retries?, backoffMs?, store?, storeKey?, onDeadLetter? })` |
| `barejs/webhooks` | HMAC-SHA256 webhooks | `verifyWebhook`, `signWebhookPayload`, `sendWebhook` |
| `barejs/metrics` | Prometheus `/metrics` | `metrics(pathOrOpts?)` (`.incCounter()`, `.setGauge()`) |
| `barejs/ai` | AI/LLM SSE & Vercel Data Stream v1 | `aiStream`, `aiDataStream`, `parseOpenAISSE` |
| `barejs/otel` | OpenTelemetry OTLP/HTTP | `otel`, `createOtlpExporter` |
| `barejs/store` | Pluggable KV `BareStore` | `memoryStore`, `sqliteStore`, `upstashStore`, `d1Store`, `kvStore`, `toRateLimitStore`, `toCacheStore`, `toIdempotencyStore` |
| `barejs/workflow` | Durable crash-resumable workflows | `defineWorkflow` (`step.run`, `step.sleep`, `step.waitForEvent`) |
| `barejs/agent` | Zero-dep AI agent loop | `createAgent`, `openaiModel`, `anthropicModel`, `toolsFromApp`, `toolsFromMcp`, `tokenBudgetInterceptor`, `toolApprovalInterceptor` |
| `barejs/memory` | Tenant/user-isolated agent memory | `createMemory`, `memoryDriver`, `storeMemoryDriver`, `toMcpTools`, `toAgentTools` |
| `barejs/html` | XSS-safe HTML templates | `html`, `raw`, `escapeHtml` (`.toResponse()`) |
| `barejs/etag` | Dynamic API ETag + `304` | `etag({ weak?: boolean })` |
| `barejs/cache` | `Cache-Control` + Web Cache API | `cache({ cacheControl?, vary?, ignoreHeaders?, ignoreValues?, keyGenerator?, cacheName?, cache? })` |
| `barejs/jsx` | JSX/TSX SSR + streaming `<Suspense>` | `jsx`, `jsxs`, `Fragment`, `Suspense`, `renderToString`, `renderToReadableStream`, `htmlResponse`, `streamResponse` (also `barejs/jsx-runtime`) |
| `barejs/ssg` | Build-time Static Site Generator | `toSSG(app, { dir?, routes?, dirIndex? })` |
| `barejs/aws-lambda` | AWS Lambda (API GW v1/v2 & ALB) | `awsLambda(app)` / `handle(app)` |
| `barejs/cloudflare-pages` | Cloudflare Pages Functions | `handle(app)` (`export const onRequest = handle(app)`) |
| `barejs/netlify` | Netlify Functions v2 | `handle(app)` (`export default handle(app)`) |

## 2. Scaffolding & Setup

```bash
bun create barejs my-app              # Interactive (8 targets)
bun create barejs my-app --bun        # --bun | --node | --node-uws | --deno | --edge | --cloudflare-pages | --netlify | --aws-lambda
```

## 3. Routing, Validation & Secret Stripping

- Always chain route methods (`.get()`, `.post()`, `.use()`, `.derive()`, `.macro()`, `.route()`) on `new BareJS()` when you want end-to-end `bareRpc` / `bareClient` type inference.
- Supported path patterns: static (`/users`), named params (`/users/:id`), optional params (`/animals/:type?`, `/posts/:year?/:month?`), regex-constrained params (`/users/:id{[0-9]+}` with automatic fall-through to `/users/:slug`), and wildcards (`/files/*` → `ctx.params['*']`).
- Pass a `RouteSchemas` object directly before the handler. Supports **Standard Schema v1** (Valibot, ArkType, Zod 4, Effect), **TypeBox** (`Type`/`T`), **Zod** (`Z` from `'barejs'` or `z` from `'zod'`), or **Native JSON Schema** (`native()`):

```ts
import { BareJS, Type, type Context } from 'barejs';

const app = new BareJS()
  .post('/orders/:id{[0-9]+}', {
    detail: { summary: 'Create order', tags: ['Orders'] },
    params: Type.Object({ id: Type.Integer() }),
    query: Type.Object({ dryRun: Type.Optional(Type.Boolean()) }),
    cookies: Type.Object({ session: Type.Optional(Type.String()) }),
    body: Type.Object({ item: Type.String({ minLength: 1 }), qty: Type.Integer({ minimum: 1 }) }),
    response: {
      200: Type.Object({ id: Type.Number(), item: Type.String(), qty: Type.Number() }),
      404: Type.Object({ error: Type.String() })
    },
    stripUnknown: true,
    maxBodySize: 1024 * 1024
  }, (ctx: Context) => ({
    id: ctx.params.id,       // auto-coerced to number
    ...ctx.body,
    internal_cost: 9999      // automatically stripped by declared response schema!
  }))
  .docs('/docs', { title: 'Orders API', version: '1.0.0' });
```

## 4. End-to-End Type-Safe RPC (`bareRpc` & `bareClient`)

<!-- docs-check: skip calls routes of an app that is not shown -->
```ts
import { bareRpc, bareClient } from 'barejs'; // or 'barejs/client' (browser-only, zero server code)

// Zero-network in-memory (great for tests & SSR) OR remote URL:
const api = bareRpc(app); // or bareRpc<typeof app>('https://api.example.com')
const { data, error, status } = await api.orders({ id: 42 }).post({
  body: { item: 'book', qty: 2 },
  headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'req-1' }
});

// Routes whose segments match HTTP method names (e.g. GET /api/post/:id or /api/post/comments):
const comments = await api.post.comments.get();
const postById = await api.post('42').get(); // or api.$('post')({ id: 42 }).get()

// Typed WebSocket client:
const ws = api.ws.chat.subscribe();

// Non-throwing client alternative:
const client = bareClient(app);
const res = await client.safe.get('/orders/:id', { params: { id: 42 } });
```

> **Type Inference & Safety Note:** `bareRpc` preserves full compile-time types across `.get(path, handler)`, `.post(path, schemas, handler)`, and inline per-route middlewares (`.post(path, mw1, [mw2], schemas, handler)`). Both `return obj` and `return ctx.status(201).json(obj)` automatically enforce route `response` schema secret stripping (including Standard Schema v1 libraries exposing `~standard.jsonSchema.output`). Available on npm (`barejs`) and JSR (`@xarhang/barejs`, `deno add jsr:@xarhang/barejs`). On Deno/Bun, `Deno.serve(app.fetch)` and `Bun.serve({ fetch: app.fetch })` automatically extract peer IP for `ctx.ip`, `rateLimit()`, and `trustProxy`. A `Context` is never reused: read what a background task needs before you return. On `BareJS`, `await next()` in a middleware returns before the handler runs (`BareEdge` waits), so use `app.onResponse()`, `ctx.defer()` or `tracing()`. `cache()` does not store a response whose handler reads something that is not in the cache key (a header, `ctx.ip`, `ctx.user`, a `derive()` value): add it to `vary`, `keyGenerator` or `ignoreValues`.

## 5. Modular Plugins, `app.derive()` & `app.macro()`

`app.macro()` takes a **single object map** (`{ macroName: { beforeHandle?, resolve? } }`), NOT 2 arguments:

```ts
const authPlugin = new BareJS({ name: 'auth-plugin', seed: 'v1' }) // deduplicated if .use()'d multiple times
  .macro({
    auth: {
      beforeHandle: (ctx: Context, role: string) =>
        ctx.user?.role === role ? undefined : ctx.problem(403, { code: 'FORBIDDEN', detail: 'Insufficient role' })
    }
  });

const app = new BareJS()
  .use(authPlugin)
  .derive((ctx) => ({ tenant: ctx.req.headers.get('x-tenant') ?? 'public' }))
  .get('/public', (ctx) => {
    ctx.defer(() => { /* LIFO request cleanup (also auto-runs Symbol.asyncDispose on derived values) */ });
    return { ok: true };
  })
  // Scope bareAuth() to protected groups/routes so /docs and public routes stay accessible:
  .group('/admin', bareAuth({ secret: process.env.JWT_SECRET! }), (g) => {
    g.get('/me', { auth: 'admin' }, (ctx) => ({ tenant: ctx.tenant, user: ctx.user }));
  });
```

## 6. Security, Resilience & Observability

```ts
import {
  BareJS, securityHeaders, cors, csrf, rateLimit, timeout,
  idempotency, createSingleflight, circuitBreaker, compress,
  bareAuth, createToken, basicAuth, hasRole, Hash, tracing, healthcheck, redisStore
} from 'barejs';
import { etag } from 'barejs/etag';

// Sign JWT (async; supports HS/RS/PS/ES256-512, EdDSA, Post-Quantum ML-DSA-44/65/87, PEM/JWK/JWKS, fail-closed RFC 7515 crit):
const token = await createToken(
  { id: 1, role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 },
  process.env.JWT_SECRET!
);
// bareAuth({ secret }) automatically checks the built-in in-memory list populated by `await revokeToken(tokenOrJti, ttlMs?)` in all workers of listenCluster(); pass revocationStore for several machines.

const store = redisStore(Bun.redis, { prefix: 'app:' }); // optional shared Redis store
const sf = createSingleflight();

const app = new BareJS()
  // securityHeaders() includes OWASP defaults (Permissions-Policy, COOP: same-origin-allow-popups; pass false to disable) & opt-in contentSecurityPolicy: 'strict-api'
  // cors() supports string | string[] | RegExp | fn origin, methods: string | string[], and maxAge
  .use(securityHeaders(), cors({ origin: ['https://app.example.com'], credentials: true, maxAge: 600 }))
  .use(tracing(), compress(), etag())
  .use(rateLimit({ windowMs: 60_000, max: 100, store }))
  .use(healthcheck()) // healthcheck() returns a BarePlugin -> mount via .use(), NOT .get()
  // idempotency() reads `Idempotency-Key` header by default (replays cached response + X-Idempotent-Replayed: true)
  .post('/pay', idempotency({ ttlMs: 86_400_000, store }), () => ({ paid: true }))
  // createSingleflight(): sf.do(key, fn) -> Promise<T>; sf(key, fn) -> Promise<{ data: T; shared: boolean }>
  .get('/report', () => sf.do('report', async () => ({ total: 100 })))
  .get('/upstream', circuitBreaker({ failureThreshold: 3, resetTimeoutMs: 5_000 }), () => ({ ok: true }))
  // basicAuth() uses `{ user, pass }` (NOT username/password)
  .get('/metrics', basicAuth({ user: 'ops', pass: process.env.OPS_PASS! }), () => 'ok');
```

## 7. Files, Streaming, WebSockets, JSX, Edge & Meta Frameworks

- **1-line file serving (with root jail):** `app.get('/dl/:name', (ctx) => file(ctx.params.name, { root: './uploads', download: true }))`
- **Static files:** `app.use(staticFile('./public', { spa: true }))` (mount via `.use()` for SPA fallback; as a `.get('/*', ...)` handler a missing file answers `404`; dotfiles are hidden)
- **Generator streaming:** `app.get('/stream', async function* () { yield 'chunk-1\n'; yield 'chunk-2\n'; })`
- **SSE:** `app.get('/events', (ctx) => ctx.sse(async (send) => { send({ ok: true }, 'ping'); }))`
- **Typed WebSockets:** `app.ws('/ws/:room', { body: MsgSchema, open(ws) { ws.subscribe(ws.data.params.room); }, message(ws, data) { ... } })`
- **JSX Streaming SSR:** `import { jsx, Suspense, streamResponse } from 'barejs/jsx'`
- **Edge Workers:** `import { BareJS } from 'barejs/edge'; export default app;`
- **Meta Frameworks (Next.js App Router, Astro, SvelteKit, Nuxt 3, Remix):**
  - `const app = new BareJS({ prefix: '/api' }).get('/hello', () => ({ ok: true }));` (or `new BareJS().basePath('/api')`)
  - `export const GET = app.fetch; export const POST = app.fetch;` (`app.fetch` safely ignores non-string framework `context` 2nd arg)
- **AWS Lambda:** `import { awsLambda } from 'barejs/aws-lambda'; export const handler = awsLambda(app);`
- **Cloudflare Pages:** `import { handle } from 'barejs/cloudflare-pages'; export const onRequest = handle(app);`
- **Netlify:** `import { handle } from 'barejs/netlify'; export default handle(app);`
- **MCP Server (AI Agents):** `import { mcp } from 'barejs/mcp'; app.use(mcp({ path: '/mcp', name: 'my-mcp', expose?: 'all' | 'annotated', maxTools?, maxDepth?: 1 }));` — auto-exposes routes & schemas as MCP tools (supports `detail: { mcp: true | false, operationId? }` and `x-bare-mcp-depth` recursion guard; mount `.use(mcp(...))` **after** route definitions so auto-discovery sees annotated routes; default tool name is `detail.operationId` or `${method}_${segments}` with `:param` → `by_<param>` and `*` → `wildcard`, e.g. `DELETE /orders/:id` → `delete_orders_by_id`).
- **Live Visual DevTools:** `import { devtools } from 'barejs/devtools'; app.use(devtools());` — live UI at `/__bare` (auto-disabled in `NODE_ENV=production`).
- **Background Job Queue:** `import { createQueue } from 'barejs/queue'; const q = createQueue({ concurrency: 4, retries: 3, store, storeKey }); q.process('email', fn); await q.restore();` (in-process queue with claim-locked `BareStore` restart recovery — register `process()` before `restore()` for multi-job-type queues; pumping waits until the first `process()` if called earlier; the workers of `listenCluster()` separate their jobs, so scope `storeKey` per pod, or use BullMQ/QStash/SQS for multi-pod queues; drain in `app.onDrain(() => q.stop())`).
- **Signed Webhooks:** `import { verifyWebhook, sendWebhook } from 'barejs/webhooks';` — HMAC-SHA256 verification, replay window, secret rotation, and retrying dispatcher.
- **Prometheus Metrics:** `import { metrics } from 'barejs/metrics'; app.use(metrics('/metrics'));` — exports Prometheus counters & histograms with ID/UUID path normalization.
- **AI / LLM Streaming:** `import { aiStream, parseOpenAISSE } from 'barejs/ai';` — typed SSE streaming (`text`, `tool_call`, `usage`, `done`) with automatic `AbortSignal` on disconnect.
- **Client Disconnect & Typed SSE/Transformer RPC:** `ctx.signal` / `ctx.onAbort(cb)`; `bareRpc(app, { transformer: bareTransformer })` preserves `Date`/`Map`/`Set`/`BigInt`/`RegExp`/`URL` and decodes SSE as `AsyncIterable<T>` — **two-sided**: server JSON/SSE handlers must wrap rich-type payloads with `bareTransformer.serialize(data)` (and call `bareTransformer.deserialize(...)` on transformed request bodies).
- **OpenTelemetry OTLP:** `import { otel, createOtlpExporter } from 'barejs/otel';` — zero-dep OTLP/HTTP JSON trace exporter for Grafana/Datadog/Honeycomb.
- **Distributed Store:** `import { memoryStore, sqliteStore, upstashStore, d1Store, kvStore, toRateLimitStore, toCacheStore, toIdempotencyStore } from 'barejs/store';` — unified `BareStore` (`sqliteStore` for single-node disk; `upstashStore` for multi-node/serverless; `d1Store(env.DB)` on Cloudflare; `kvStore` has no locks, so only for cache and approximate rate limits).
- **Durable Workflows:** `import { defineWorkflow } from 'barejs/workflow';` — crash-resumable `step.run(id, fn)`, `step.sleep(id, ms)`, and 2-arg `step.waitForEvent(id, eventName)` with distributed per-run locks, dedicated event keys (`sendEvent(..., { bufferIfNotFound: true })`), and `resumeDue()` for cron/serverless wake-ups. `workflow.status(runId)` returns `WorkflowRunState` (`{ runId, name, status, input, output, error, waitingFor, wakeAt }` — use `.output`, not `.result`).
- **MCP OAuth 2.1:** `mcp({ auth: { resource, authorizationServers, verifyToken } })` serves RFC 9728 `/.well-known/oauth-protected-resource`, answers `401`/`403` with `WWW-Authenticate`, read the user with `getMcpAuth(ctx)`.
- **Agents:** `import { createAgent, openaiModel, toolsFromApp } from 'barejs/agent';` — `agent.run(input, { context: { req: ctx.req } })`, `agent.stream({ format: 'sse' | 'vercel' })`, `agent.asWorkflow()`; guard with `tokenBudgetInterceptor` / `toolApprovalInterceptor` and `toolsFromApp(app, { filter?, exclude?, maxTools? })`. `toolsFromApp(app)` needs `mcp()` installed.
- **Agent Memory:** `import { createMemory, toMcpTools, toAgentTools } from 'barejs/memory';` — `memory.save(scope, { content, id?, tags?, metadata?, ttlMs? })` and `memory.search(scope, query, { limit?, tags?, minScore?, includeLinked? })`; scope `{ tenantId, userId, namespace? }` always comes from the server (ctx resolver), never from tool arguments.

## 8. Cookies, Uploads, Sub-Routers, JSON-RPC 2.0, Cron & Lifecycle

- **Signed Cookies:** `await ctx.setCookie('sid', 'val', { secret, httpOnly: true, sameSite: 'Lax', maxAge: 3600 })`, `await ctx.getSignedCookie('sid', secret)`, `ctx.deleteCookie('sid')`.
- **File Uploads:**
  - Buffered: `const { fields, files } = await ctx.upload({ maxFileSize: 10e6, maxFiles: 5, allowedTypes: ['image/png'] });` — each item has `{ fieldName, filename, safeName, type, size, file }` (`file` is a Web `File`, e.g. `await Bun.write(dest, f.file)`).
  - Streaming ($O(\text{chunk})$ memory): `for await (const part of ctx.uploadStream({ maxFileSize: 100e6 })) { if (part.type === 'file') { /* part.stream */ } }`
- **Sub-Routers & Route Groups:**
  - `const v1 = new BareRouter().get('/items', () => []); const typed = app.route('/api/v1', v1);` (split 100+ routes into `BareRouter` modules for fast TS IDE performance)
  - `app.group('/admin', bareAuth({ secret }), (g) => { g.get('/stats', { auth: 'admin' }, () => ({ ok: true })); });`
- **JSON-RPC 2.0:** `app.rpc('/rpc', { add: ({ a, b }, ctx) => a + b }, { maxBatchSize: 100 })`
- **Overlap-Safe & Distributed Cron:** `app.cron('cleanup', 60_000, async () => { /* ... */ }, { store, lockTtlMs: 55_000 })` (one worker of `listenCluster()` runs it without a `store`; pass a shared `BareStore` for several machines / K8s; `perWorker: true` runs it in every worker; auto-cleared on `app.stop()`).
- **Lifecycle, Error Handling, TLS & Cluster:**
  - `app.onRequest(fn)` / `app.onResponse(fn)` / `app.onStart(fn)` / `app.onDrain(fn)` / `app.onStop(fn)` + `app.shutdownSignal` (`AbortSignal` for rolling-update SSE/WS shutdown)
  - `app.onError((err, ctx) => { const s = err.status || 500; return ctx.status(s).json({ error: s >= 500 && process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message, requestId: ctx.requestId }); })`
  - `app.setNotFound(() => ({ status: 404, message: 'Not Found' }))` (chainable)
  - Dev DX (`BareJS` & `BareEdge`): `app.listRoutes()`, `app.findRouteIssues()` (duplicate routes / param-name conflicts, strips `{regex}` constraints), `app.suggestRoute(method, path)`; `listen()` prints the route table outside production and enables 404 `hint` ("did you mean") even without `NODE_ENV=development` (on `BareEdge`, set `NODE_ENV=development`). Inspect routes without starting a server via `bun index.ts --routes` or `npm run routes`.
  - `app.trustProxy(['10.0.0.0/8', '127.0.0.1'])` (enables `ctx.ip` from `x-forwarded-for` only from trusted CIDRs)
  - `const server = app.listen(0)` returns the underlying server (for ephemeral test ports, `const server = await app.listen(0)` and then read `server.port`; it rejects when the server cannot start); `await app.stop()` cleans up server & cron timers. Automatically falls back to interpreted mode if `new Function` is disallowed by CSP/V8 flags.
  - `await app.listenCluster(8443, undefined, '0.0.0.0', { engine: 'auto', tls: { keyFileName, certFileName } })` — the workers share `rateLimit()`, `idempotency()`, `revokeToken()`, cron, `ws.publish()`, `memoryStore()` (JSON values) and `metrics()` without a store; a `store` is only needed for several machines. The main process serves no requests: start timers and queues in `app.onStart()`

## 9. Testing, Common Mistakes (Do / Don't) & Production Rules

<!-- mistakes:start (from llms.txt, by `bun run docs:sync`) -->
| Wrong | Right |
| :--- | :--- |
| `import { z } from 'barejs'; z.object(…)` | `import { Z } from 'barejs'; Z.object(…)`, or `z` from `'zod'`. In `barejs`, the small `z` and `t` are middleware. |
| `app.post('/x', schema, handler)` | `app.post('/x', { body: schema }, handler)`. A bare schema throws. |
| `app.get('/x', [mw1, mw2], handler)` | `app.get('/x', mw1, mw2, handler)`. An array or `undefined` throws. |
| `ctx.json(data, 201)` | `ctx.status(201).json(data)` |
| `await ctx.req.json()` on a route with a `body` schema | `ctx.body`, which is already checked |
| `ctx.req.param('id')`, `ctx.req.query('q')`, `c.get('user')` | `ctx.params.id`, `ctx.query.q`, `ctx.user` |
| `const start = Date.now(); await next(); log(Date.now() - start)` | `app.onResponse((req, res, durationMs) => …)` |
| `app.use('/api', middleware)` | `app.group('/api', middleware, (api) => { api.get(…) })` |
| `app.use(bareAuth(…))` before `/login` and `/docs` | `app.group('/api', bareAuth(…), (api) => { … })`, so that public routes stay open |
| `app.get('/health', healthcheck())` | `app.use(healthcheck())`. The same for `metrics()`, `devtools()` and `mcp()`: they are plugins. |
| `username` and `password` for `basicAuth()` | `basicAuth({ user, pass })` |
| `app.macro('auth', { … })` | `app.macro({ auth: { beforeHandle, resolve } })` |
| `cors({ origin: async (o) => … })` | Return a boolean. An async function throws. |
| `rateLimit({ max: Number(process.env.MAX) })` | `Number(process.env.MAX ?? 100)`. `NaN` throws. |
| `return new Response(JSON.stringify(row))` on a route with a `response` schema | `return row` or `ctx.status(201).json(row)`, which remove secret fields |
| `import { BareJS } from 'barejs'` on Cloudflare Workers | `from 'barejs/edge'` |
| `import { BareJS } from 'barejs/edge'` and then `{ body: schema }`, `app.listen()`, `app.ws()`, `app.docs()`, `app.cron()`, `derive()` or `macro()` | These are only in `'barejs'`. On the edge, check the body in the handler. |
| `setTimeout(() => log(ctx.ip), 100)` | `const ip = ctx.ip` before you return |
| `new BareJS({ poolSize })`, `normalizePoolSize()`, `bareTreaty()` | Leave the first two out; use `bareRpc()` |
| `npm install cors helmet express-rate-limit jsonwebtoken bcrypt multer ws` | `cors()`, `securityHeaders()`, `rateLimit()`, `createToken()`, `Hash`, `ctx.upload()`, `app.ws()` |
<!-- mistakes:end -->

- **TSX with `barejs/jsx`:** Set `"jsx": "react-jsx", "jsxImportSource": "barejs"` in `tsconfig.json` for `.tsx` files (`<Suspense>` and `async` components are supported).

- **ORMs & Databases (Prisma, Drizzle, Kysely, TypeORM, PostgreSQL, MySQL, Oracle `oracledb`, SQLite, MongoDB):** Inject via module scope or `app.derive()`, declare `response` schemas to strip secret columns, and always close pools in `app.onStop(async () => ...)` — see `docs/integrations.md`.
- **In-memory testing:** Use `await app.request('/path', { method: 'POST', body: JSON.stringify(...) })` or `bareRpc(app)` — no port binding needed.
- **Production mode:** Always set `NODE_ENV=production` to enable static route fast-paths, mask 500 stack traces, and enable `staticFile` metadata caching.
- **Full reference:** See `node_modules/barejs/llms.txt`, `https://xarhang.github.io/bareJS/llms.txt` or `https://xarhang.github.io/bareJS/llms-full.txt`.
