# Migration Guide — Express, Hono & ElysiaJS to BareJS

This guide shows 1-to-1 equivalents for migrating existing **Express**, **Hono**, or **ElysiaJS** applications to **BareJS**.

---

## 1. Migrating from Express.js

| Concept | Express.js | BareJS |
| :--- | :--- | :--- |
| App creation | `const app = express()` | `const app = new BareJS()` |
| JSON body parsing | `app.use(express.json())` | Built-in (`ctx.body` with schema, or `await ctx.jsonBody()`) |
| Route params | `req.params.id` | `ctx.params.id` (compile-time typed!) |
| Query params | `req.query.page` | `ctx.query.page` / `ctx.getQuery('page')` |
| Send JSON | `res.status(201).json(data)` | `ctx.status(201).json(data)` or return `{ ... }` directly |
| Error response | `res.status(404).json({ error })` | `ctx.problem(404, 'User not found')` (RFC 9457) |
| Middleware | `(req, res, next) => { ... next(); }` | `async (ctx, next) => { ... return next(); }` |
| Router / Prefix | `app.use('/api', router)` | `app.route('/api', router)` or `app.group('/api', (r) => ...)` |
| Security headers | `helmet()` | `securityHeaders()` (built-in) |
| Rate limiting | `express-rate-limit` | `rateLimit({ max: 100, windowMs: 60_000 })` (built-in) |
| Error middleware | `app.use((err, req, res, next) => ...)` | `app.onError((err, ctx) => { const s = err.status || 500; return ctx.problem(s, s >= 500 && process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message); })` |
| Start server | `app.listen(3000)` | `app.listen(3000)` (or `app.listenCluster(3000)` for multi-core) |

### Express → BareJS Example
```typescript
import { BareJS, cors, securityHeaders, rateLimit, Type } from 'barejs';

const app = new BareJS()
  .use(securityHeaders(), cors({ origin: 'https://app.example.com' }), rateLimit({ max: 100 }))
  .get('/users/:id', (ctx) => ({ id: ctx.params.id }))
  .post('/users', {
    body: Type.Object({ name: Type.String(), email: Type.String({ format: 'email' }) })
  }, (ctx) => ctx.status(201).json({ created: ctx.body }))
  .onError((err, ctx) => {
    const status = err.status || 500;
    const message = status >= 500 && process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message;
    return ctx.problem(status, message);
  });

app.listen(3000);
```

---

## 2. Migrating from Hono

| Concept | Hono | BareJS |
| :--- | :--- | :--- |
| Node / Bun / Deno app | `new Hono()` | `new BareJS()` |
| Edge Worker app | `new Hono()` | `import { BareJS } from 'barejs/edge'; new BareJS()` (zero `node:*`, zero deps) |
| Base path | `app.basePath('/api')` | `app.basePath('/api')` or `new BareJS({ prefix: '/api' })` |
| JSON response | `c.json({ ok: true }, 201)` | `ctx.status(201).json({ ok: true })` |
| Validation | `@hono/zod-validator` | Built-in Standard Schema v1 (Zod, Valibot, ArkType), TypeBox & JSON Schema |
| OpenAPI / Swagger | `@hono/zod-openapi` + `@scalar/hono-api-reference` | Built-in `app.docs('/docs')` |
| Typed RPC | `hc<typeof app>(url)` | `bareRpc<typeof app>(url)` (with typed SSE `AsyncIterable<T>` & `bareTransformer`) |
| HTML templates | `hono/html` | `barejs/html` (zero deps) |
| JSX SSR & Suspense | `hono/jsx` | `barejs/jsx` (zero deps) |
| ETag / Cache | `hono/etag`, `hono/cache` | `barejs/etag`, `barejs/cache` (zero deps) |
| SSG | `hono/ssg` | `barejs/ssg` (zero deps) |
| AWS Lambda / CF Pages / Netlify | `hono/aws-lambda`, etc. | `barejs/aws-lambda`, `barejs/cloudflare-pages`, `barejs/netlify` |
| Client disconnect | Manual `c.req.raw.signal` | `ctx.signal` / `ctx.onAbort(cb)` |
| Response validation & secret stripping | Not built-in | Built-in `response` schema strips unknown/secret fields automatically |

### Hono → BareJS Example
```typescript
import { BareJS, bareRpc, bareTransformer } from 'barejs';
import { z } from 'zod';

const app = new BareJS({ prefix: '/api' })
  .post('/tasks', {
    body: z.object({ title: z.string().min(1) }),
    response: z.object({ id: z.string(), title: z.string() }) // strips any extra fields!
  }, (ctx) => ({ id: crypto.randomUUID(), title: ctx.body.title, internalNote: 'stripped!' }))
  .docs('/docs');

// End-to-end typed client (works in-memory for tests or over HTTP).
// For Date/Map/Set/BigInt/RegExp/URL, wrap server responses with bareTransformer.serialize(data).
const client = bareRpc<typeof app>(app, { transformer: bareTransformer });
const res = await client.api.tasks.post({ body: { title: 'Ship v1' } });
```

---

## 3. Migrating from ElysiaJS

| Concept | ElysiaJS | BareJS |
| :--- | :--- | :--- |
| App & Schema | `new Elysia().post('/x', handler, { body: t.Object(...) })` | `new BareJS().post('/x', { body: Type.Object(...) }, handler)` |
| Handler argument | `({ params, body, query, status }) => ...` | `(ctx) => ...` (`ctx.params`, `ctx.body`, `ctx.query`, `ctx.status()`) |
| Derive / Resolve | `app.derive(...)` | `app.derive(...)` (plus automatic `Symbol.asyncDispose` cleanup!) |
| Macros | `app.macro({ auth: ... })` | `app.macro({ auth: { beforeHandle, resolve } })` |
| Plugin deduplication | `new Elysia({ name, seed })` | `new BareJS({ name, seed })` or `{ name, seed, install(app) {} }` |
| OpenAPI UI | `@elysiajs/openapi` | Built-in `app.docs('/docs')` |
| Typed RPC | `@elysiajs/eden` (`treaty<App>(url)`) | Built-in `bareRpc<typeof app>(url)` |
| Node.js acceleration | `@elysiajs/node` | Built-in `uWebSockets.js` auto-detection (`engine: 'auto'`) + `node:http` fallback |
| Edge / Cloudflare Workers | Adapter required | Native `barejs/edge` (zero `node:*` imports, zero deps) |
| MCP Server | Community plugin | Built-in `barejs/mcp` (zero deps) |
| OpenTelemetry | `@elysiajs/opentelemetry` | Built-in `barejs/otel` (zero deps) |
| Request cleanup | Manual `try/finally` | `ctx.defer(fn)` + `Symbol.asyncDispose` |

### ElysiaJS → BareJS Example
```typescript
import { BareJS, bareAuth, Type } from 'barejs';

const app = new BareJS()
  .macro({
    auth: {
      beforeHandle: (ctx) => {
        if (!ctx.user) return ctx.problem(401, 'Unauthorized');
      },
      resolve: (ctx) => ({ userId: ctx.user!.sub as string })
    }
  })
  .use(bareAuth({ secret: process.env.JWT_SECRET! }))
  .get('/me', { auth: true }, (ctx) => ({ userId: ctx.userId }));
```

---

## 4. Stability Status, Known Caveats, Breaking Changes & Deprecations

### Pre-1.0 Stability Status (`0.3.x`)

BareJS is currently in **active pre-1.0 (`0.3.x`)** development (production-capable core, evolving public surface):

- **Patch releases (`0.3.x`):** Bug fixes, security hardening, and performance improvements. A fix can change behaviour before `v1.0.0`; such changes are listed under "Breaking Changes" or "Security" in `CHANGELOG.md`. `0.3.11` is one of these: see [Upgrading to 0.3.11](#upgrading-to-0311).
- **Minor releases (`0.x.0`):** May introduce breaking changes or remove previously `@deprecated` aliases, always documented with migration steps in `CHANGELOG.md` and this guide.
- **Full SemVer stability guarantee:** Begins at `v1.0.0`.
- **Verification baseline:** Every release is verified by **1,046 automated tests across 82 test suites** (plus a 5-layer autonomous bug-hunter and clean-consumer tarball E2E) on **Bun**, **Node.js 22 & 24**, and **Deno 2.x**.

### Known Caveats & Production Trade-Offs

- **LIFO Context Pooling (`ctx.detach()`):** Core `Context` objects are recycled across requests to minimize GC overhead. If you pass `ctx` into a detached background task (`setTimeout`, `queueMicrotask`, fire-and-forget job), call `ctx.detach()` synchronously inside the handler so `ctx` is never recycled while still in use (this also materializes `ctx.ip` and clones `ctx.params`).
- **In-Process Defaults vs Multi-Pod Deployments:** Default stores for `rateLimit()`, `idempotency()`, `memoryStore()`, and `barejs/queue` are **in-process**. For multi-instance / Kubernetes deployments, configure a shared store (`redisStore()` from `'barejs'`, `upstashStore()` or `d1Store(env.DB)` from `'barejs/store'`, or an external queue such as BullMQ / SQS).
- **`uWebSockets.js` Accelerator (`barejs/node`):** Optional acceleration requires Node.js `>= 22` and `uWebSockets.js` installed. `UwsContext.text()` sets `content-type: text/plain; charset=utf-8` by default, and handlers referencing unsupported `Context` APIs (e.g., cookies, `defer`, `sse`, `upload`) automatically fall back to Tier-2 `app.fetch()`.
- **WebSocket clients behind auth middleware:** Middleware registered before `app.ws()` runs on the upgrade request, and browsers cannot set `Authorization` on a WebSocket. Authenticate sockets with a cookie or a query token, or register public sockets before the auth middleware.
- **Edge & Serverless (`barejs/edge`):** Ships zero `node:*` imports (28.7 KB gz). Node-only features (`Hash` Argon2id/scrypt, `file()`, `staticFile()`, native `tls`, WebSocket server) are unavailable on Edge runtimes. On `EdgeContext`, `ctx.setCookie(name, value, { secret })` returns a `Promise` when signing via Web Crypto — always `await ctx.setCookie(...)` in Edge/cross-runtime code.
- **Synthetic `app.fetch(new Request(...))` vs Live HTTP Framing:** When calling `app.fetch(new Request(...))` directly (tests, micro-benchmarks, Edge), BareJS enforces streaming byte-limit checking via `readBodyWithLimit()` to guard against forged `Content-Length` OOM DoS. Over real HTTP drivers (`Bun.serve`, `nodeDriver`, `uWebSockets.js`), BareJS enables its internal `TRUSTED_FRAMING` fast-path for `Content-Length <= maxBodySize` without `Transfer-Encoding`.

### Upgrading to 0.3.11

`0.3.11` fixes security problems in WebSocket upgrades and `mcp()`, so upgrade even if some of these changes affect you. `^0.3.10` picks it up automatically.

| If you use | What changed | What to do |
| :--- | :--- | :--- |
| `app.ws()` after `app.use(auth)` | Middleware and `onRequest` hooks now run on the upgrade | Let browsers authenticate with a cookie or query token, or register public sockets before the auth middleware |
| `app.ws()` from a page on another host | The upgrade answers `403 WS_ORIGIN_FORBIDDEN` | List the page's origin in the route's `allowedOrigins` |
| `mcp()` | Requires `Content-Type: application/json`; browser origins other than loopback are refused | List browser origins in `allowedOrigins` |
| `staticFile()` with dotfiles | Dotfiles answer `404`, except under `/.well-known` | Serve such a file with its own route |
| `staticFile()` as a route handler | A missing file answers `404` instead of `200 null` | Nothing |
| `rateLimit()` with IPv6 clients | Clients are grouped by `/64` | Pass `keyGenerator` for another grouping |
| `sendWebhook()` through `HTTP_PROXY` on Bun | Requests go straight to the checked address | Pass `fetchImpl: fetch` to use the proxy; the address is then not pinned |
| `idempotency()` with cookie sessions | A key reused with different cookies answers `409`, with a different body `422` | Set `scopeCookies: ['session']` or `keyScope` |
| A custom idempotency store | Entries have two new fields | Store and return `cookieTag` and `bodyHash` |
| `kvStore()` for idempotency, workflows, memory, cron or queue restore | Throws, because KV cannot hold a lock | Use `d1Store(env.DB)` |
| `barejs/queue` with a `store` | `restore()` also re-runs jobs that were running when the process stopped | Make job handlers idempotent |
| Handlers that return bytes, a `Blob` or a stream | The bytes are sent as they are instead of as JSON | Set the content type with `ctx.setHeader()` if `application/octet-stream` is wrong |
| `uWebSockets.js` with inline PEM in `tls` | Throws | Pass file paths, or use `engine: 'http'` |

### Deprecated Aliases & Migration Guide

#### 1. `bareTreaty` → `bareRpc`

The typed proxy RPC client `bareTreaty` (re-exported from both `'barejs'` and `'barejs/client'`) has been renamed to `bareRpc` for a clearer, framework-agnostic API. `bareTreaty` remains exported as a `@deprecated` compatibility alias during `0.3.x` and is scheduled for removal in **`v1.0.0`**.

```typescript
// Before (deprecated)
import { bareTreaty } from 'barejs';
// or: import { bareTreaty } from 'barejs/client';

const api = bareTreaty<typeof app>('https://api.example.com');
const { data } = await api.users({ id: 42 }).get();

// After (recommended)
import { bareRpc } from 'barejs';
// or: import { bareRpc } from 'barejs/client';

const api = bareRpc<typeof app>('https://api.example.com');
const { data } = await api.users({ id: 42 }).get();
```

#### 2. Root `type BareStore` (`'barejs'`) → `type SecurityStore` (`'barejs'`) or `type BareStore` (`'barejs/store'`)

The root package export `type BareStore` from `'barejs'` collided in name with the generic KV `BareStore` interface exported from `'barejs/store'`. Root `BareStore` is now a `@deprecated` alias for `SecurityStore` (`RateLimitStore & IdempotencyStore & RevocationStore`) and is scheduled for removal in **`v1.0.0`**.

- Use **`SecurityStore` from `'barejs'`** when typing `redisStore()`, `rateLimit()`, `idempotency()`, or JWT revocation stores.
- Use **`BareStore` from `'barejs/store'`** when typing the generic KV store interface (`memoryStore()`, `sqliteStore()`, `upstashStore()`, `d1Store()`, `kvStore()`) and its adapters (`toRateLimitStore()`, `toIdempotencyStore()`, `toCacheStore()`).

```typescript
// Before (deprecated root alias)
import { redisStore, type BareStore } from 'barejs';
const store: BareStore = redisStore(redisClient);

// After — security store contract (rate limit, idempotency, revocation)
import { redisStore, type SecurityStore } from 'barejs';
const store: SecurityStore = redisStore(redisClient);

// After — generic KV store contract
import { memoryStore, toRateLimitStore, type BareStore } from 'barejs/store';
const kv: BareStore = memoryStore();
const rlStore = toRateLimitStore(kv);
```

### Notable Breaking Changes (`0.1.x` → `0.3.x`)

- **Fail-Closed `bareAuth()` JWT/JWKS Verification:** Empty/weak secrets are rejected, `alg: 'none'` is blocked, and non-canonical Base64URL trailing-bit mutations on asymmetric signatures are rejected. Always pass a cryptographically random secret (`>= 32` bytes) or valid `CryptoKey`/JWKS configuration and fail fast at startup if the secret env var is missing.
- **Strict `csrf()` Origin/Host Validation & `trustProxy` CIDR Allowlisting:** `csrf()` strictly validates `Origin`/`Referer`/`Host` and rejects spoofed forwarded hosts unless the peer IP matches an explicit `trustProxy` CIDR allowlist. `trustProxy: true` should only be used behind a trusted reverse proxy that strips client-supplied `X-Forwarded-*` headers.
- **`app.setNotFound()` Zero-Argument Signature:** Custom not-found handlers use `app.setNotFound(() => ({ status: 404, message: 'Not Found' }))` (zero arguments) to preserve fast-path compilation and response typing.
- **Validator Middleware Exports vs Schema Builders:** Lowercase `z` and `t` exported from `'barejs'` are **validator middlewares** (`z(zodSchema)`, `t(typeboxSchema)`), not schema builders. Use `import { Z, Type } from 'barejs'` or `import { z } from 'zod'` / `import { Type } from '@sinclair/typebox'` when constructing schemas.
- **Single-Object `app.macro()` & `basicAuth()` Options:** `app.macro()` accepts a single object map (`app.macro({ auth: { beforeHandle, resolve } })`), not a 2-arg `(name, def)` signature. `basicAuth()` uses `{ user, pass }`, not `{ username, password }`.
- **Single-Argument `ctx.json()`:** Use `ctx.status(201).json(data)` (single argument to `ctx.json`), or `ctx.status(201); return data;` so response-schema secret stripping runs.

