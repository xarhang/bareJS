<div align="center">
<br />
<h1>Bare<span style="color: #F7DF1E;">JS</span></h1>
<p><strong>The batteries-included web framework for Bun, Node.js, Deno, and Edge, engineered for minimal overhead.</strong></p>
<p><i>Built-in Standard Schema v1 (Valibot, ArkType, Zod 4), TypeBox, Zod &amp; JSON Schema validation, end-to-end <code>bareTreaty</code> RPC &amp; typed WebSocket client, OpenAPI 3.1, WebSockets, SSE, Streaming Uploads, JSON-RPC 2.0, Native TLS, Cron, Resilience, and Zero-Trust Security — powered by a JIT-compiled O(1) radix router and LIFO context pooling.</i></p>

<p>
<a href="https://www.npmjs.com/package/barejs"><img src="https://img.shields.io/npm/v/barejs?style=for-the-badge&logo=npm&color=CB3837" alt="NPM Version"></a>
<a href="https://github.com/xarhang/bareJS/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/xarhang/bareJS/ci.yml?branch=main&label=CI&style=for-the-badge&logo=github" alt="CI"></a>
<a href="https://xarhang.github.io/bareJS/"><img src="https://img.shields.io/badge/Docs-GitHub_Pages-f5b942?style=for-the-badge&logo=readthedocs&logoColor=black" alt="Docs"></a>
<a href="https://github.com/xarhang/bareJS/blob/main/LICENSE"><img src="https://img.shields.io/github/license/xarhang/bareJS?style=for-the-badge&color=blue" alt="License"></a>
</p>
<p>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h1.json&style=for-the-badge" alt="HTTP Arena H/1.1"></a>
<a href="https://http-arena.com/#type=emerging,flagship&tuned=0&lang=TS"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h1-ts.json&style=for-the-badge" alt="HTTP Arena H/1.1 (TS)"></a>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h3.json&style=for-the-badge" alt="HTTP Arena H/3"></a>
</p>
</div>

---

```typescript
import { BareJS, Type, type Context } from 'barejs';

const app = new BareJS();

app.get('/', () => ({ hello: 'world' }));

app.post('/orders/:id', {
  params: Type.Object({ id: Type.Integer() }),
  body: Type.Object({ item: Type.String({ minLength: 1 }), qty: Type.Integer({ minimum: 1 }) }),
  response: Type.Object({ id: Type.Number(), item: Type.String(), qty: Type.Number() })
}, (ctx: Context) => ({ id: ctx.params.id, ...ctx.body, internal_cost: 9999 })); // internal_cost is stripped

app.listen(3000);
```

---

## Why BareJS?

- **O(1) JIT Router, Bun Native Routes & Pooling:** Compiles static routes into an inline `switch` fast-path and dynamic routes into a radix jump-table (`:params`, `*` wildcards, `BareRouter` sub-app mounting) with a lazy LIFO `Context` pool (`0..65536`) and dev-mode Use-After-Free Proxy guard. On Bun, `app.listen()` also offloads eligible middleware-free routes to `Bun.serve({ routes })` (with pure-static `Response` and `isTrulyZeroArg` fast-paths in `NODE_ENV=production`) while keeping full `fetch()` fallback parity.
- **Unified Schema Validation:** Declarative `body`, `query`, `params`, `headers`, and `response` schemas with **Standard Schema v1** (Valibot, ArkType, Zod 4, Effect — sync & async fail-closed), **TypeBox**, **Zod**, or **Native JSON Schema** — including auto-coercion, `stripUnknown` Mass-Assignment protection, `413` `maxBodySize` guards, and automatic secret-field stripping.
- **End-to-End Type Safety:** `bareClient(app)` (with non-throwing `client.safe.*` and typed `client.ws()`) and chained Proxy **`bareTreaty(app | url)`** (`api.users({ id: 42 }).get()` & `.subscribe()`) provide compile-time route, param, query, body, and response inference over HTTP/WS or zero-network in-memory calls.
- **Batteries Included:** Auto-generated **OpenAPI 3.1** (with automatic `bearerAuth`/`basicAuth` security schemes) + Scalar UI (`app.docs`), **JSON-RPC 2.0** (`app.rpc`), **WebSockets** (`app.ws`), **SSE** (`ctx.sse`), **Streaming Uploads** (`ctx.upload` / `ctx.uploadStream`), **Compression** (`compress` — `zstd`/`br`/`gzip`), **Static Files** (`staticFile` with ETag/`304`/Range `206`/`spa: true`), `app.derive`, `app.cron`, `app.useLog({ format: 'json' })`, `onRequest`/`onResponse` hooks, native `tls`, `app.listenCluster()`, and `healthcheck`.
- **Zero-Trust Security & Resilience:** Built-in `bareAuth` (HS256/RS256/ES256/JWKS + `revokeToken`), `basicAuth`, `hasRole`, `Hash` (Argon2id/bcrypt/scrypt), HMAC-signed cookies, CRLF header/cookie/redirect injection protection, `trustProxy` CIDR/IP allowlist, `cors`, `csrf`, `rateLimit`, `idempotency`, `circuitBreaker`, `createSingleflight`, `timeout`, `redisStore`, and `app.onDrain`.
- **Multi-Runtime & Edge Interop:** Zero-dep native drivers for **Bun** (`Bun.serve({ routes })`), **Node.js >= 20** (`barejs/node` with built-in RFC 6455 WebSockets & `scrypt`, plus optional `uWebSockets.js` auto-detection with streaming backpressure, `uWS.SSLApp` TLS & WS pub/sub), **Deno >= 2.0** (`Deno.upgradeWebSocket`), and **Edge Workers** (`barejs/edge` — zero `node:*` imports for Cloudflare Workers, Vercel Edge & Deno Deploy). Standard `Request`/`Response` (`ctx.req`) works directly with **Better-Auth**, **Auth0**, **Clerk**, **GraphQL Yoga**, **Sentry**, and **OpenTelemetry**.

---

## Installation & Quick Start

### Official Starter CLI ([`create-barejs`](https://github.com/xarhang/create-barejs))

Scaffold a production-ready project (with JSON logging, `securityHeaders()`, `healthcheck()`, and OpenAPI 3.1 + Scalar `/docs`) in one command:

```bash
# Interactive (prompts for Bun, Node.js, Node.js + uWebSockets.js, or Deno)
bun create barejs my-app

# Or choose a runtime directly:
bun create barejs my-bun-app --bun
bun create barejs my-node-app --node
bun create barejs my-uws-app --node-uws
bun create barejs my-deno-app --deno
```

### Manual Installation

<details open>
<summary><strong>Bun (&gt;= 1.1.0)</strong></summary>

```bash
bun add barejs
```

```typescript
import { BareJS } from 'barejs';

const app = new BareJS();
app.get('/', () => ({ runtime: 'bun' }));
app.listen(3000);
```

</details>

<details>
<summary><strong>Node.js (&gt;= 20.0.0)</strong></summary>

```bash
npm install barejs
# Zero-dep native WebSockets (RFC 6455) & scrypt hashing work out of the box!
# Optional peer dependencies only if you prefer `ws` or Argon2id:
npm install ws @node-rs/argon2
```

```typescript
import { BareJS } from 'barejs/node';

const app = new BareJS();
app.get('/', () => ({ runtime: 'node' }));
app.listen(3000);
```

</details>

<details>
<summary><strong>Deno (&gt;= 2.0)</strong></summary>

```bash
deno add npm:barejs
```

```typescript
import { BareJS } from 'barejs';

const app = new BareJS();
app.get('/', () => ({ runtime: 'deno' }));
Deno.serve({ port: 3000 }, (req, info) => app.fetch(req, info.remoteAddr.hostname));
```

</details>

<details>
<summary><strong>Edge Workers (Cloudflare Workers / Vercel Edge / Deno Deploy)</strong></summary>

```typescript
import { BareJS, cors, securityHeaders } from 'barejs/edge';

// Zero node:* imports (~50 KB bundle)
const app = new BareJS<{ API_KEY: string }>()
  .use(securityHeaders())
  .use(cors({ origin: '*' }))
  .get('/ping', () => 'pong')
  .get('/users/:id', (ctx) => ({ id: ctx.params.id, hasKey: Boolean(ctx.env.API_KEY) }));

export default app;
```

</details>

---

## Runtime Support

| Feature | Bun (`barejs`) | Node.js >= 20 (`barejs/node`) | Deno (`app.fetch`) | Edge (`barejs/edge`) |
| :--- | :---: | :---: | :---: | :---: |
| **Router, Validation (Standard Schema / TypeBox / Zod), `bareClient`/`bareTreaty`** | ✅ | ✅ | ✅ | ✅ |
| **Security Middlewares (`cors`, `csrf`, `rateLimit`, `bareAuth`, `idempotency`)** | ✅ | ✅ | ✅ | ✅ (Web Crypto) |
| **Streaming (`ctx.sse`, `ctx.upload`, `ctx.uploadStream`)** | ✅ | ✅ | ✅ | ✅ (`ctx.sse`) |
| **Static Files (`staticFile`) & Native `tls`** | ✅ | ✅ (`uWS.SSLApp` / `https`) | ✅ | — (Edge CDN) |
| **Compression (`compress` — `gzip` / `br` / `zstd`)** | ✅ | ✅ (`gzip` / `br`, + `zstd` on Node >= 22.15) | ✅ (`gzip` / `br`) | — (Edge CDN) |
| **WebSockets (`app.ws`)** | ✅ Native | ✅ Native (RFC 6455) · `uWS` · Optional `ws` | ✅ Native (`Deno.upgradeWebSocket`) | — |
| **Password Hashing (`Hash`)** | ✅ Native (`Argon2id` / `bcrypt`) | ✅ Native (`scrypt`) · Optional `Argon2id` | ✅ Native (`scrypt`) · Optional `Argon2id` | — |

---

## Benchmarks (Bun)

<p>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/h2.json&style=flat-square" alt="HTTP Arena H/2"></a>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/ws.json&style=flat-square" alt="HTTP Arena WebSocket"></a>
<a href="https://http-arena.com/frameworks/barejs/"><img src="https://img.shields.io/endpoint?url=https://http-arena.com/badge/barejs/db.json&style=flat-square" alt="HTTP Arena Database"></a>
<a href="https://web-frameworks-benchmark.vercel.app/result?l=javascript"><img src="https://img.shields.io/badge/Web_Frameworks-Benchmarked-10b981?style=flat-square&logo=vercel&logoColor=white" alt="Web Frameworks Benchmark"></a>
<a href="https://github.com/xarhang/bareJS/actions/workflows/bench.yml"><img src="https://img.shields.io/github/actions/workflow/status/xarhang/bareJS/bench.yml?branch=main&label=CI_Benchmarks&style=flat-square&logo=github" alt="CI Benchmarks"></a>
</p>

Measured in-process on **Bun** with [`mitata`](https://github.com/evanwash/mitata) (`benchmarks/fair-suite.ts`). Bold values indicate a **mean** latency more than 10% faster than the runner-up; differences under ~10% vary between GitHub Actions runs and are left unbolded (treated as ties). These micro-benchmarks measure framework overhead rather than end-to-end network HTTP throughput, and do not represent Node.js or Deno latency.

<!-- MARKER: MULTI_BENCH_SUMMARY_START -->

| Scenario | **BareJS** | **ElysiaJS** | **Hono** |
| :--- | :---: | :---: | :---: |
| **1. 100 Routes + Dynamic Params** | **`1.31 µs`**<br><sub>`p99: 8.02 µs`</sub> | `1.82 µs`<br><sub>`p99: 8.54 µs`</sub> | `4.16 µs`<br><sub>`p99: 15.57 µs`</sub> |
| **2. 10 Middlewares + Deep Path** | **`1.13 µs`**<br><sub>`p99: 6.53 µs`</sub> | `2.02 µs`<br><sub>`p99: 9.29 µs`</sub> | `4.07 µs`<br><sub>`p99: 15.11 µs`</sub> |
| **3. POST JSON + Schema Validation** | **`3.54 µs`**<br><sub>`p99: 12.30 µs`</sub> | `4.53 µs`<br><sub>`p99: 14.47 µs`</sub> | `4.89 µs`<br><sub>`p99: 15.93 µs`</sub> |
| **4. Async Handler + Query Parsing** | **`2.11 µs`**<br><sub>`p99: 9.87 µs`</sub> | `2.44 µs`<br><sub>`p99: 10.52 µs`</sub> | `3.17 µs`<br><sub>`p99: 12.50 µs`</sub> |

> Last Updated: 2026-11-30 (github action — `linux`, AMD EPYC 7763 64-Core Processor, Bun `1.4.5`, Elysia `1.4.21`, Hono `4.11.4`)

<!-- MARKER: MULTI_BENCH_SUMMARY_END -->

See **[BENCHMARKS.md](./BENCHMARKS.md)** for all 7 scenarios (including the SQLite Report scenario where Elysia is slightly faster, plus SQLite Write and response secret stripping), methodology, notes, and local reproduction steps, or view the [Continuous Benchmark Dashboard](https://xarhang.github.io/bareJS/dev/benchmarks/).

---

## Full Capabilities & Built-In Modules

BareJS is a complete, zero-boilerplate backend platform—every module below ships in the core package with TypeScript types:

| Category | Built-In Capabilities |
| :--- | :--- |
| **Core & Routing** | $O(1)$ static `switch` + radix jump-table + $O(1)$ grouped sibling dispatch (`:params`, `*` wildcards), Bun native `routes` fast-path, optional Node.js **`uWebSockets.js`** driver (`engine: 'uws'`), native **`tls`** option (Bun, `uWS.SSLApp`, Node `https`), zero-Node **`barejs/edge`** entrypoint (`50 KB` bundle for Cloudflare Workers, Vercel Edge, Deno Deploy), `app.listenCluster()`, composable `app.use(plugin)` carrying routes + **`app.macro()`**, lazy bounded LIFO `Context` pool (`0..65536`), `app.onRequest()`/`app.onResponse()` hooks, `app.request()` test helper |
| **Validation & Serialization** | Unified `RouteSchemas` (`body`, `query`, `params`, `headers`, **`cookies`**, single or **per-status `response: { 200, 404 }`**, `maxBodySize`) supporting **Standard Schema v1** (Valibot, ArkType, Zod 4, Effect — async fail-closed), **TypeBox** (`Type`/`t`), **Zod** (`Z`/`z`), and **Native JSON Schema** (`native()`), automatic coercion, `413` streaming body limit, `stripUnknown` Mass-Assignment protection, recursive response secret-field stripping |
| **Type-Safe RPC & Docs** | `bareClient(app \| url)` (with non-throwing `client.safe` Result union & typed `client.ws()`), strict compile-time **`bareTreaty(app \| url)`** (`api.users({ id: 42 }).get()` & `.subscribe()` WebSocket in-memory or network with typed `data`/`error` unions), automatic **OpenAPI 3.1** spec (`/docs/json`, per-status responses & cookie params) + Scalar UI (`/docs`), **JSON-RPC 2.0** (`app.rpc()`) |
| **Zero-Trust Security** | `bareAuth()` (constant-time HS256 JWT + asymmetric RS256/ES256/JWKS + `revokeToken()`/`isRevoked`), `basicAuth()`, `hasRole()`, `Hash` (Argon2id/bcrypt on Bun; zero-dep `scrypt` fallback on Node/Deno), HMAC-SHA256 signed `HttpOnly` cookies, CRLF header/cookie/redirect guards, `cors()`, `csrf()`, `securityHeaders()`, `rateLimit()` (flood-resistant), `trustProxy(boolean \| string[])` CIDR allowlist |
| **Resilience & State** | `idempotency()` (`409 IDEMPOTENT_IN_FLIGHT` + `X-Idempotent-Replayed`, caller-scoped), `createSingleflight()` cache-stampede coalescing, `circuitBreaker()` (`503 Retry-After`), `timeout()` (`408`), pluggable `redisStore()` (`Bun.redis` / `ioredis`), overlap-safe `app.cron()` |
| **Real-Time, Files & Ops** | Parameterized WebSockets (`app.ws('/ws/:room')` with fail-closed `body`/`query`/`headers` schemas & pub/sub on Bun / `uWebSockets.js`), **Generator Streaming** (`function*` / `async function*`), Server-Sent Events (`ctx.sse()`), **`file()` 1-liner** (root jail + download), `ctx.upload()` & $O(\text{chunk})$ streaming `ctx.uploadStream()`, `staticFile()` (ETag, `304`, Range `206`, SPA fallback, LRU cache), `compress()` (`zstd`/`br`/`gzip`), zero-dep W3C **`tracing()` / `serverTiming()`**, `useLog({ format: 'json' })`, `healthcheck()`, `app.onDrain()` + IPC `DRAIN_REQUEST` |
| **External Integrations** | Web Standard `ctx.req`/`Response` works out of the box with **Better-Auth**, **GraphQL Yoga**, **Auth0** (JWKS), **Clerk**, **Sentry**, and **OpenTelemetry** — see [docs/integrations.md](./docs/integrations.md) |

---

## Documentation

- **[Documentation Site](https://xarhang.github.io/bareJS/)** — Interactive docs with `Ctrl+K` instant search, sticky TOC, code examples, and live CI benchmark dashboard.
- **[`create-barejs` Starter CLI](https://github.com/xarhang/create-barejs)** — Official multi-runtime project scaffolding (`bun create barejs my-app --bun|--node|--node-uws|--deno`).
- **[Comprehensive Guide](./docs/guide.md)** — Scaffolding, validation & auto-coercion, cookies & uploads, `file()`, generator streaming, security suite, `app.derive()`, `app.macro()`, WebSockets, SSE, JSON-RPC 2.0, OpenAPI 3.1, `tracing()`/`serverTiming()`, `listenCluster()`, `uWebSockets.js`, native `tls`, `barejs/edge`, and `bareClient`/`bareTreaty`.
- **[External Integrations](./docs/integrations.md)** — Ready-to-use recipes for Better-Auth, GraphQL Yoga, Auth0, Clerk, Sentry, and OpenTelemetry.
- **[API & Configuration Reference](./docs/reference.md)** — Complete `Context` (`ctx`) & `BareJS` API tables, `poolSize`, `bare.config.ts`, and `NODE_ENV` settings.
- **[Benchmarks](./BENCHMARKS.md)** — Full 7-scenario results and reproduction instructions.
- **[Security Policy](./SECURITY.md)** — Vulnerability reporting and security hardening guidelines.
- **[Changelog](./CHANGELOG.md)** — Release history and migration notes.
- **[`llms.txt`](./llms.txt)** — Token-efficient API reference for AI coding assistants (Cursor, Copilot, Claude, Windsurf).

---

## Status, Contributing & License

- **Status:** Active `0.2.x` development (**493 tests across 35 files**). Verified in [CI](./.github/workflows/ci.yml) across **Bun** (`bun test`), **Node.js 20 & 22** (`vitest run` + `tests/node-smoke.mjs`; Node 20 skips `production-db.test.ts` which requires `node:sqlite`), and **Deno 2** (`deno test` + `tests/deno-smoke.ts`; skips `playwright.test.ts` and `production-db.test.ts`).
- **Security:** See [SECURITY.md](./SECURITY.md) for reporting vulnerabilities.
- **Contributing:** See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup and release workflows.
- **License:** [MIT](./LICENSE) — Maintained by [xarhang](https://github.com/xarhang).
