<div align="center">
<br />
<h1>Bare<span style="color: #F7DF1E;">JS</span></h1>
<p><strong>The batteries-included TypeScript web framework for Bun, Node.js, Deno, Edge &amp; AWS Lambda.</strong></p>
<p><i>JIT-compiled O(1) radix router, isolated request contexts &amp; optional <code>uWebSockets.js</code> · Unified validation (Standard Schema v1 with <code>jsonSchema.output</code> projection: Valibot, ArkType, Zod 4 · TypeBox · JSON Schema) with response secret-stripping · End-to-end <code>bareRpc</code> RPC (browser-only <code>barejs/client</code>), typed WebSockets (cross-runtime pub/sub), SSE, generator streaming, OpenAPI 3.1 &amp; JSON-RPC 2.0 · Built-in <code>bareAuth</code> (JWT/JWKS), <code>basicAuth</code>, <code>Hash</code> (Argon2id/scrypt), <code>cors</code>, <code>csrf</code>, <code>rateLimit</code>, <code>idempotency</code>, <code>circuitBreaker</code>, <code>compress</code> (zstd/br/gzip), <code>file()</code>/<code>staticFile</code>, <code>app.macro()</code>, <code>app.cron()</code>, <code>ctx.defer()</code>, RFC 9457 <code>ctx.problem()</code> &amp; W3C <code>tracing()</code> · Modular zero-dep subpaths: <code>barejs/edge</code>, <code>barejs/client</code>, <code>barejs/mcp</code> (MCP Tools, Resources, Prompts &amp; OAuth 2.1), <code>barejs/devtools</code> (Live Profiler UI), <code>barejs/queue</code>, <code>barejs/webhooks</code>, <code>barejs/metrics</code>, <code>barejs/ai</code> (SSE + Vercel Data Stream v1), <code>barejs/otel</code>, <code>barejs/store</code>, <code>barejs/workflow</code>, <code>barejs/agent</code>, <code>barejs/memory</code>, <code>barejs/html</code>, <code>barejs/etag</code>, <code>barejs/cache</code>, <code>barejs/jsx</code>, <code>barejs/ssg</code>, <code>barejs/aws-lambda</code>, <code>barejs/cloudflare-pages</code> &amp; <code>barejs/netlify</code>.</i></p>

<p>
<a href="https://www.npmjs.com/package/barejs"><img src="https://img.shields.io/npm/v/barejs?style=for-the-badge&logo=npm&color=CB3837" alt="NPM Version"></a>
<a href="https://jsr.io/@xarhang/barejs"><img src="https://jsr.io/badges/@xarhang/barejs/score" alt="JSR Score"></a>
<a href="https://github.com/xarhang/bareJS/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/xarhang/bareJS/ci.yml?branch=main&label=CI&style=for-the-badge&logo=github" alt="CI"></a>
<a href="https://xarhang.github.io/bareJS/"><img src="https://img.shields.io/badge/Docs-GitHub_Pages-f5b942?style=for-the-badge&logo=readthedocs&logoColor=black" alt="Docs"></a>
<a href="https://context7.com/xarhang/barejs"><img src="https://img.shields.io/badge/Context7-Verified_%2Fxarhang%2Fbarejs-10b981?style=for-the-badge" alt="Context7 Verified"></a>
<a href="https://github.com/xarhang/bareJS/blob/main/LICENSE"><img src="https://img.shields.io/github/license/xarhang/bareJS?style=for-the-badge&color=blue" alt="License"></a>
</p>
<p>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h1.json&style=for-the-badge" alt="HTTP Arena H/1.1"></a>
<a href="https://http-arena.com/#type=emerging,flagship,experimental&tuned=0&lang=TS"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h1-ts.json&style=for-the-badge" alt="HTTP Arena H/1.1 (TS)"></a>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h3.json&style=for-the-badge" alt="HTTP Arena H/3"></a>
</p>
</div>

---

```typescript
import { BareJS, Type, type Context } from 'barejs';
import { mcp } from 'barejs/mcp';
import { devtools } from 'barejs/devtools';

const app = new BareJS()
  .use(devtools()) // Live profiler UI at /__bare (auto-disabled in NODE_ENV=production)
  .get('/', () => ({ hello: 'world' }))
  .post('/orders/:id', {
    params: Type.Object({ id: Type.Integer() }),
    body: Type.Object({ item: Type.String({ minLength: 1 }), qty: Type.Integer({ minimum: 1 }) }),
    response: {
      200: Type.Object({ id: Type.Number(), item: Type.String(), qty: Type.Number() }),
      404: Type.Object({ error: Type.String() })
    }
  }, (ctx: Context) => ({ id: ctx.params.id, ...ctx.body, internal_cost: 9999 })) // internal_cost auto-stripped
  .docs('/docs', { title: 'Orders API', version: '1.0.0' }) // OpenAPI 3.1 + Scalar UI
  .use(mcp({ path: '/mcp', name: 'orders-mcp' }));          // Auto-exposes routes as MCP Tools for AI Agents!

app.listen(3000);
```

---

## Quick Start

```bash
# Official multi-runtime starter CLI (Bun, Node.js, Node.js + uWebSockets.js, Deno, Edge, Lambda, CF Pages, Netlify)
bun create barejs my-app

# Optional: Install the official BareJS AI Agent Skill (Claude Code, Cursor, Codex, OpenCode)
bunx skills add xarhang/bareJS
```

<details>
<summary><strong>Manual Install (npm &amp; JSR · Bun · Node.js &gt;= 20 · Deno 2 · Edge · AWS Lambda)</strong></summary>

```bash
bun add barejs                       # Bun (>= 1.4.4) via npm
npm install barejs                   # Node.js (>= 20) — optional: npm install uNetworking/uWebSockets.js#v20.72.0 ws @node-rs/argon2
deno add jsr:@xarhang/barejs         # Deno (>= 2.0) via JSR (100% JSR Score) — or: deno add npm:barejs
bunx jsr add @xarhang/barejs         # Bun via JSR
```

- **Bun:** `import { BareJS } from 'barejs'; app.listen(3000);` *(or `Bun.serve({ fetch: app.fetch })` — auto-extracts `server.requestIP(req)` for `ctx.ip` & `rateLimit()`)*
- **Node.js:** `import { BareJS } from 'barejs'; app.listen(3000);` *(auto-resolves to `barejs/node` via conditional export; auto-uses `uWebSockets.js` if installed, or native `node:http` + built-in RFC 6455 WS & `scrypt`)*
- **Deno:** `Deno.serve({ port: 3000 }, app.fetch);` *(auto-extracts `info.remoteAddr.hostname` for `ctx.ip` & `rateLimit()`)*
- **Edge Workers:** `import { BareJS } from 'barejs/edge'; export default app;` *(Cloudflare Workers, Vercel Edge, Deno Deploy — <!-- AUTO:EDGE_SIZE -->38.1 KB gz<!-- /AUTO:EDGE_SIZE -->, zero `node:*` imports)*
- **Frontend / Browser RPC:** `import { bareRpc } from 'barejs/client';` *(<!-- AUTO:CLIENT_SIZE -->6.0 KB gz<!-- /AUTO:CLIENT_SIZE -->, zero `node:*`, zero server code)*
- **AWS Lambda:** `import { awsLambda } from 'barejs/aws-lambda'; export const handler = awsLambda(app);` *(API Gateway v1/v2 & ALB)*
- **Meta Frameworks:** `const app = new BareJS({ prefix: '/api' }); export const GET = app.fetch;` *(Next.js App Router, Astro, SvelteKit, Nuxt/Nitro, Remix, SolidStart, TanStack Start — [recipes](./docs/integrations.md))*

</details>

---

## Package Exports & Modular Subpaths

Import only what you need — every optional module ships as a standalone tree-shakeable subpath (**0 runtime dependencies · 0 bytes in core when unused**). Edge and browser footprint sizes (`barejs/edge` and `barejs/client`) are auto-synced from `dist/*.js` on build.

| Import Path | Runtime / Scope | Target / Purpose |
| :--- | :---: | :--- |
| `barejs` | Bun · Deno · Node | Core engine + built-in security, resilience, OpenAPI, WebSockets, SSE, RPC, Cron |
| `barejs/node` | Node.js `>= 20` | Node.js driver (`node:http`, native RFC 6455 WS, `scrypt`, optional `uWebSockets.js` + `uWS.SSLApp`) |
| `barejs/edge` | Edge (`<!-- AUTO:EDGE_SIZE -->38.1 KB gz<!-- /AUTO:EDGE_SIZE -->`) | Zero-`node:*`, zero-external-dep Edge runtime with full Web Crypto auth/cookies/CSRF/idempotency |
| `barejs/client` | Browser (`<!-- AUTO:CLIENT_SIZE -->6.0 KB gz<!-- /AUTO:CLIENT_SIZE -->`) | Browser-only typed RPC client (`bareRpc`, `bareClient`, `bareTransformer`) — zero `node:*`, zero server code |
| `barejs/mcp` | Edge-safe · 0 deps | 1-line **MCP (Model Context Protocol 2025-03-26)** Streamable HTTP server (Tools, Resources & Prompts) with opt-in **OAuth 2.1 / RFC 9728**, `expose: 'annotated'`, and `maxDepth` recursion guard |
| `barejs/devtools` | Server · 0 deps | Live dark-mode **DevTools UI** (`/__bare`), SSE waterfall, per-route p50/p95/p99 latency, redacted headers, SSRF-safe replay |
| `barejs/workflow` | Edge-safe · 0 deps | **Durable multi-step workflows** (`defineWorkflow`, `step.run`, `step.sleep`, `step.waitForEvent`, `resumeDue()`) with distributed per-run locks & dedicated event keys |
| `barejs/agent` | Edge-safe · 0 deps | Zero-dep **AI agent runtime** (`createAgent`): tool loop, loop interceptors (token budget, human approval), OpenAI-compatible + Anthropic adapters, `toolsFromApp`/`toolsFromMcp`, SSE / Vercel stream, crash-resumable `asWorkflow()` |
| `barejs/memory` | Edge-safe · 0 deps | Tenant/user-isolated **agent memory** (`createMemory`): multilingual `Intl.Segmenter` BM25 + optional vector/RRF search, links, TTL, `memoryDriver`/`storeMemoryDriver(BareStore)`, `toMcpTools()`/`toAgentTools()` |
| `barejs/store` | Edge-safe · 0 deps | Unified **`BareStore`** (`memoryStore`, `sqliteStore`, `upstashStore`, `d1Store`, `kvStore`, `toRateLimitStore`, `toCacheStore`, `toIdempotencyStore`) |
| `barejs/jsx` | Edge-safe · 0 deps | Zero-dep JSX/TSX SSR (`jsx-runtime`, async components, streaming `<Suspense>`, `renderToReadableStream`) |
| `barejs/webhooks` | Edge-safe · 0 deps | Web Crypto HMAC-SHA256 `verifyWebhook()` (replay window + key rotation) & SSRF-hardened (DNS-pinned) retrying `sendWebhook()` dispatcher |
| `barejs/otel` | Edge-safe · 0 deps | Zero-dependency **OpenTelemetry OTLP/HTTP** trace exporter (`otel()`, `createOtlpExporter()`) for Grafana/Datadog/Honeycomb |
| `barejs/queue` | Edge-safe · 0 deps | In-process **Job Queue** (`createQueue`): concurrency limit, delayed jobs, exponential backoff retries, Dead-Letter Queue, claim-locked `restore()` |
| `barejs/metrics` | Edge-safe · 0 deps | Zero-dep **Prometheus `/metrics`** exporter (`http_requests_total`, duration histograms, auto ID/UUID path normalization) |
| `barejs/aws-lambda` | Serverless · 0 deps | AWS Lambda adapter (`awsLambda` / `handle`) for API Gateway v1, v2 & ALB |
| `barejs/cache` | Edge-safe · 0 deps | Edge-safe `cache()` middleware (`Cache-Control`, `Vary`, Web Cache API `caches.default`) |
| `barejs/etag` | Edge-safe · 0 deps | Edge-safe dynamic `etag()` middleware (`304 Not Modified`, weak `Bun.hash`/FNV-1a default / strong SHA-256) |
| `barejs/ai` | Edge-safe · 0 deps | Typed **AI/LLM SSE (`aiStream`) & Vercel Data Stream v1 (`aiDataStream`)** with `AbortSignal` + `parseOpenAISSE()` |
| `barejs/ssg` | Build-time · 0 deps | Build-time Static Site Generator (`toSSG(app, { dir, routes })`) |
| `barejs/html` | Edge-safe · 0 deps | XSS-safe `html` tagged template literal + `raw()` + `escapeHtml()` + `.toResponse()` |
| `barejs/cloudflare-pages` | Edge · 0 deps | Cloudflare Pages Functions adapter (`export const onRequest = handle(app)`) |
| `barejs/netlify` | Edge · 0 deps | Netlify Functions v2 adapter (`export default handle(app)`) |

---

## AI-Native: OAuth MCP, Agents & Memory

> **Try the zero-config Full-Stack AI Demo (no API key required):** `bun run examples/ai-fullstack-app/server.ts` — or scaffold your own with `bun create barejs my-ai-app --bun --ai`.

<p align="center">
  <a href="./examples/ai-fullstack-app/">
    <img src="./docs/assets/ai-fullstack-demo.png" alt="BareJS AI-Native Full-Stack Studio — Vercel AI Data Stream v1, Intl.Segmenter Multilingual BM25 Memory, OAuth 2.1 MCP & barejs/client" width="880" />
  </a>
</p>

```typescript
import { BareJS } from 'barejs';
import { mcp, getMcpAuth } from 'barejs/mcp';
import { createMemory, toMcpTools } from 'barejs/memory';
import { createAgent, openaiModel, toolsFromApp } from 'barejs/agent';

const memory = createMemory(); // storeMemoryDriver(sqliteStore(db)) for persistence

const app = new BareJS().use(mcp({
  auth: { resource: 'https://api.example.com/mcp', authorizationServers: ['https://auth.example.com'], verifyToken },
  tools: toMcpTools(memory, (ctx) => ({ tenantId: getMcpAuth(ctx)!.tenantId!, userId: getMcpAuth(ctx)!.sub }))
}));
// -> Claude Code / Cursor / ChatGPT sign in via OAuth 2.1 (RFC 9728 metadata served for you)

const agent = createAgent({ model: openaiModel({ apiKey, model: 'gpt-4.1-mini' }), tools: await toolsFromApp(app) });
await agent.run('Remember that I like oolong tea'); // agent.stream(..., { format: 'vercel' }) · agent.asWorkflow(...)
```

See the [guide](./docs/guide.md), [cookbook](./docs/cookbook.md) and [`examples/ai-native.ts`](./examples/ai-native.ts).

---

## Batteries Included (At a Glance)

Everything below ships in `barejs` with full TypeScript types — **0 runtime dependencies**:

| Area | Built-In APIs & Exports |
| :--- | :--- |
| **Routing & Core** | `BareJS`, `BareRouter`, `new BareJS({ prefix, name, seed })` / `app.basePath()`, optional params (`:type?`), regex params (`:id{[0-9]+}`), `*` wildcards, `app.group()`, `app.route()`, `app.use(plugin)` (with `name`/`seed` deduplication), `app.derive()` (auto `Symbol.asyncDispose`), `ctx.defer()`, RFC 9457 `ctx.problem()`, `app.macro()`, `app.onRequest()`, `app.onResponse()`, `app.onError()`, `app.setNotFound()`, `app.request()`, `app.listenCluster()`, native `tls`, `uWebSockets.js` (`engine: 'uws'`), one `Context` per request |
| **Validation & Schemas** | `RouteSchemas` (`body`, `query`, `params`, `headers`, `cookies`, `response` single or per-status `{ 200, 404 }`, `maxBodySize`, `stripUnknown`) — **Standard Schema v1** (Valibot, ArkType, Zod 4, Effect), **TypeBox** (`Type`/`t`), **Zod** (`Z`/`z`), **Native** (`native()`), auto-coercion, recursive response secret-field stripping |
| **Typed RPC, Docs & AI/MCP** | `bareRpc(app \| url)` (chained Proxy RPC + typed `.subscribe()` WebSockets), `bareClient(app \| url)` (with non-throwing `client.safe.*`), `app.docs()` (**OpenAPI 3.1** + Scalar UI), `app.rpc()` (**JSON-RPC 2.0**), `barejs/mcp` (**MCP Server**), `barejs/ai` (**LLM SSE Streaming**) |
| **Auth & Security** | `bareAuth()` (16 JWS algs: HS/RS/PS/ES256–512, EdDSA, Post-Quantum ML-DSA-44/65/87 + PEM/JWK/JWKS + `createToken`, `revokeToken`, `isTokenRevoked`), `basicAuth()`, `hasRole()`, `Hash` (Argon2id/bcrypt/scrypt), HMAC-signed `HttpOnly` cookies (`ctx.setCookie` / `ctx.getSignedCookie`), `cors()`, `csrf()`, `securityHeaders()`, `rateLimit()`, `trustProxy` CIDR allowlist, `barejs/webhooks` (HMAC-SHA256 + replay window), CRLF injection guards |
| **Resilience, Jobs & State** | `idempotency()` (`409` in-flight + `X-Idempotent-Replayed`), `createSingleflight()`, `circuitBreaker()`, `timeout()`, `redisStore()` (`Bun.redis` / `ioredis`), `app.cron()`, `barejs/queue` (background jobs + DLQ), `app.onDrain()` |
| **Real-Time, Files & HTML** | `app.ws('/ws/:room')` (middleware + origin checks on upgrade, fail-closed schemas, pub/sub), `ctx.sse()`, **Generator Streaming** (`function*` / `async function*`), `file()` 1-liner (root jail + download), `staticFile()` (ETag/`304`/Range `206`/SPA/`.br` and `.gz` files), `ctx.upload()` / `ctx.uploadStream()`, `compress()` (`zstd`/`br`/`gzip`), `html`/`raw` (`barejs/html`), `etag()` (`barejs/etag`) |
| **Observability & DevTools** | `barejs/devtools` (Live Visual Dashboard + Replay), `barejs/metrics` (Prometheus `/metrics`), W3C `tracing()` (`traceparent` + `Server-Timing`), `serverTiming()`, `logger()`, `app.useLog({ format: 'json' })`, `healthcheck()` |
| **External Interop** | Standard `Request`/`Response` works directly with **Next.js**, **Astro**, **SvelteKit**, **Nuxt**, **Remix**, **SolidStart**, **TanStack Start**, **Better-Auth**, **GraphQL Yoga**, **Auth0**, **Clerk**, **Sentry**, **OpenTelemetry** ([recipes](./docs/integrations.md)) |

---

## Feature Snippets

<details>
<summary><strong>1. End-to-End Type-Safe RPC (<code>bareRpc</code>) &amp; Composable Macros (<code>app.macro</code>)</strong></summary>

```typescript
import { BareJS, bareRpc, bareAuth } from 'barejs';

const authPlugin = new BareJS()
  .macro({
    auth: {
      beforeHandle: (ctx, role: string) => (ctx.user?.role === role ? undefined : ctx.status(403).json({ error: 'Forbidden' }))
    }
  });

const app = new BareJS()
  .use(bareAuth({ secret: process.env.JWT_SECRET! }))
  .use(authPlugin)
  .get('/users/:id', { auth: 'admin' }, (ctx) => ({ id: ctx.params.id, viewer: ctx.user }));

// Zero-network in-memory OR remote HTTP client with full compile-time inference:
const api = bareRpc(app); // or bareRpc<typeof app>('https://api.example.com')
const { data, error } = await api.users({ id: 42 }).get();
```

</details>

<details>
<summary><strong>2. Security, ETag &amp; Idempotency (<code>basicAuth</code> · <code>bareAuth</code> · <code>etag</code> · <code>idempotency</code>)</strong></summary>

```typescript
import { BareJS, basicAuth, idempotency, securityHeaders, cors } from 'barejs';
import { etag } from 'barejs/etag';

const app = new BareJS()
  .use(securityHeaders(), cors({ origin: 'https://app.example.com' }), etag())
  .get('/catalog', () => ({ items: ['a', 'b'] })) // Automatic W/"..." ETag & 304 Not Modified
  .post('/charge', idempotency({ ttlMs: 86_400_000 }), () => ({ paid: true }))
  .get('/metrics', basicAuth({ user: 'ops', pass: process.env.OPS_PASSWORD! }), () => 'ok');
```

</details>

<details>
<summary><strong>3. XSS-Safe HTML (<code>barejs/html</code>), Streaming Generators &amp; <code>file()</code></strong></summary>

```typescript
import { BareJS, file } from 'barejs';
import { html, raw } from 'barejs/html';

const app = new BareJS()
  .get('/hello', (ctx) => html`<h1>Hello ${ctx.query.name ?? 'World'}</h1>${raw('<span>✓</span>')}`.toResponse())
  .get('/download/:name', (ctx) => file(ctx.params.name, { root: './uploads', download: true }))
  .get('/stream', async function* () {
    yield 'chunk-1\n';
    yield 'chunk-2\n';
  });
```

</details>

<details>
<summary><strong>4. Edge Workers (<code>barejs/edge</code>) &amp; AWS Lambda (<code>barejs/aws-lambda</code>)</strong></summary>

```typescript
// Cloudflare Workers / Vercel Edge / Deno Deploy (zero node:* imports)
import { BareJS, cors } from 'barejs/edge';
export default new BareJS<{ API_KEY: string }>().use(cors()).get('/ping', () => 'pong');
```

```typescript
// AWS Lambda (API Gateway v1, v2 & ALB)
import { BareJS } from 'barejs/edge';
import { awsLambda } from 'barejs/aws-lambda';
export const handler = awsLambda(new BareJS().get('/hello/:name', (ctx) => ({ hi: ctx.params.name })));
```

</details>

---

## Runtime Support

| Feature | Bun (`barejs`) | Node.js >= 20 (`barejs/node`) | Deno (`app.fetch`) | Edge (`barejs/edge`) | AWS Lambda (`barejs/aws-lambda`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Router, Validation, `bareRpc`/`bareClient`, `barejs/html`, `barejs/etag`** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Security (`bareAuth`, `basicAuth`, `cors`, `csrf`, `rateLimit`, `idempotency`, `tracing`)** | ✅ | ✅ | ✅ | ✅ (Web Crypto) | ✅ |
| **Streaming (`ctx.sse`, generator streams, `ctx.uploadStream`)** | ✅ | ✅ | ✅ | ✅ | ✅ (buffered) |
| **Files (`file`, `staticFile`), Compression (`zstd`/`br`/`gzip`) & Native `tls`** | ✅ | ✅ (`uWS` / `https`) | ✅ | — (Edge CDN) | — (S3 / CloudFront) |
| **WebSockets (`app.ws` + pub/sub)** | ✅ Native | ✅ RFC 6455 · `uWS` · `ws` | ✅ Native | — | — |
| **Password Hashing (`Hash`)** | ✅ Argon2id / bcrypt | ✅ `scrypt` · Argon2id | ✅ `scrypt` | — | ✅ (Node) |

---

## Benchmarks (Bun)

<p>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h2.json&style=flat-square" alt="HTTP Arena H/2"></a>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/ws.json&style=flat-square" alt="HTTP Arena WebSocket"></a>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/db.json&style=flat-square" alt="HTTP Arena Database"></a>
<a href="https://web-frameworks-benchmark.netlify.app/result?l=javascript"><img src="https://img.shields.io/badge/Web_Frameworks-Benchmarked-10b981?style=flat-square&logo=netlify&logoColor=white" alt="Web Frameworks Benchmark"></a>
<a href="https://github.com/xarhang/bareJS/actions/workflows/bench.yml"><img src="https://img.shields.io/github/actions/workflow/status/xarhang/bareJS/bench.yml?branch=main&label=CI_Benchmarks&style=flat-square&logo=github" alt="CI Benchmarks"></a>
</p>

Measured in-process on **Bun** with [`mitata`](https://github.com/evanwash/mitata) (`benchmarks/fair-suite.ts`, `NODE_ENV=production`). Bold values indicate a **mean** latency more than 10% faster than the runner-up; differences under ~10% are treated as ties.

<!-- MARKER: MULTI_BENCH_SUMMARY_START -->

| Scenario | **BareJS** | **ElysiaJS** | **Hono** |
| :--- | :---: | :---: | :---: |
| **1. 100 Routes + Dynamic Params** | **`1.31 µs`**<br><sub>`p99: 7.16 µs`</sub> | `1.64 µs`<br><sub>`p99: 10.45 µs`</sub> | `3.36 µs`<br><sub>`p99: 13.41 µs`</sub> |
| **2. 10 Middlewares + Deep Path** | **`1.19 µs`**<br><sub>`p99: 5.92 µs`</sub> | `1.68 µs`<br><sub>`p99: 8.78 µs`</sub> | `4.41 µs`<br><sub>`p99: 14.38 µs`</sub> |
| **3. POST JSON + Schema Validation** | `7.74 µs`<br><sub>`p99: 27.56 µs`</sub> | `4.32 µs`<br><sub>`p99: 19.57 µs`</sub> | `4.29 µs`<br><sub>`p99: 14.99 µs`</sub> |
| **4. Async Handler + Query Parsing** | **`1.58 µs`**<br><sub>`p99: 8.24 µs`</sub> | `1.76 µs`<br><sub>`p99: 7.59 µs`</sub> | `2.93 µs`<br><sub>`p99: 11.27 µs`</sub> |

> Last Updated: 2026-12-26 (github action — `linux`, AMD EPYC 7763 64-Core Processor, Bun `1.5.0`, Elysia `1.4.34`, Hono `5.0.6`)

<!-- MARKER: MULTI_BENCH_SUMMARY_END -->

See **[BENCHMARKS.md](./BENCHMARKS.md)** for all 7 scenarios & reproduction steps, or view the [Continuous Benchmark Dashboard](https://xarhang.github.io/bareJS/dev/benchmarks/).

---

## Documentation & Status

- **[Documentation Site](https://xarhang.github.io/bareJS/)** — Interactive docs with `Ctrl+K` instant search, sticky TOC, and live benchmark dashboard.
- **[Comprehensive Guide](./docs/guide.md)** · **[API Reference](./docs/reference.md)** · **[Cookbook](./docs/cookbook.md)** · **[Migration](./docs/migration.md)** · **[Integrations](./docs/integrations.md)** · **[Examples](./examples/)** · **[Benchmarks](./BENCHMARKS.md)** · **[Security](./SECURITY.md)** · **[`llms.txt`](./llms.txt)** / **[`llms-full.txt`](https://xarhang.github.io/bareJS/llms-full.txt)** (AI docs) · **[Context7 (`/xarhang/barejs`)](https://context7.com/xarhang/barejs)**
- **Status:** Active **<!-- AUTO:MINOR -->0.3.x<!-- /AUTO:MINOR -->** (**<!-- AUTO:TEST_FILES -->124<!-- /AUTO:TEST_FILES --> test suites** + 5-layer autonomous bug-hunter), verified in [CI](./.github/workflows/ci.yml) across **Bun**, **Node.js 22 & 24**, and **Deno 2**.
- **License:** [MIT](./LICENSE) — Maintained by [xarhang](https://github.com/xarhang).

<sub>*Note: BareJS (`barejs`) is an independent TypeScript web framework for Bun, Node.js, Deno, Edge, and AWS Lambda. It is not affiliated with, endorsed by, or connected to Holepunch's Bare JavaScript runtime.*</sub>
