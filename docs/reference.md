# BareJS API & Configuration Reference

## 1. `Context` (`ctx`) Reference

Every route handler and middleware receives its own `Context` (or `EdgeContext` in `barejs/edge`).

| Method / Property | Signature / Default | Description |
| :--- | :--- | :--- |
| `ctx.req` | `Request` | Raw incoming Web Standard `Request`. |
| `ctx.params` | `Record<string, string>` | Route parameters (`:id`, `:id{[0-9]+}`, `:type?`, or `ctx.params['*']`). Inferred automatically at compile time from the route path literal. |
| `ctx.query` | `Record<string, string>` | Lazy, prototype-pollution-safe parsed query parameters. |
| `ctx.getQuery(k)` / `ctx.queryAll(k)` | `string \| undefined` / `string[]` | Safe single-key lookup or all repeated query values in order. |
| `ctx.body` | `any` (typed when schema present) | Validated & parsed request body (when route schema is attached). |
| `await ctx.jsonBody(maxBytes?)` | `default: 1_048_576` (1 MB) | Parses & caches JSON body; enforces `413 Payload Too Large` on oversized payloads. |
| `await ctx.upload(opts?)` | `{ maxFileSize?, maxFiles?, allowedTypes? }` | Safe `multipart/form-data` upload parser (default 5 MB/file, 10 files); returns `{ fields, files }` where each file has `{ fieldName, filename, safeName, type, size, file }`. |
| `ctx.uploadStream(opts?)` | `AsyncGenerator<UploadStreamPart>` | Streaming `multipart/form-data` parser (`ReadableStream` per file part, memory use does not grow with the file). |
| `ctx.cookies` | `Record<string, string>` | Lazy parsed request cookies (null-prototype object). |
| `await ctx.setCookie(k, v, opts?)` | `HttpOnly; SameSite=Lax` default | Sets a cookie; optional `{ secret, maxAge, expires, path, domain, secure, httpOnly, sameSite }` (HMAC-SHA256 `secret` signing works on both `Context` and `EdgeContext`). Sync (`this`) on `Context`; returns `Promise<this>` on `EdgeContext` when `secret` is set (Web Crypto), so `await` is safe everywhere. |
| `await ctx.getSignedCookie(k, secret)` | `Promise<string \| null>` | Constant-time HMAC-SHA256 signed cookie verification (supported on both `Context` and `EdgeContext`). |
| `ctx.deleteCookie(k, opts?)` | `this` | Expires a cookie immediately (`Max-Age=0`). |
| `ctx.user` | `AuthUser \| undefined` | Authenticated user payload attached by `bareAuth` or `basicAuth`. |
| `ctx.requestId` | `string` | Incoming `x-request-id` header or generated UUIDv4. |
| `ctx.ip` | `string` | Client IP from forwarded headers (when `trustProxy` is enabled) or socket peer IP. `0.0.0.0` when the peer address is not known. |
| `ctx.signal` | `AbortSignal` | Lazy `AbortSignal` that fires when the client disconnects or aborts (0 ns overhead when unused). |
| `ctx.onAbort(cb)` | `() => void` | Registers a client-disconnect listener; returns an unsubscribe function. |
| `ctx.defer(fn)` | `this` | Registers a request-scoped LIFO cleanup callback executed after the handler completes (even on thrown errors). |
| `ctx.detach()` | `this` | Keeps `ctx.ip`, `ctx.params` and `ctx.signal` usable in a background task after the reply. |
| `ctx.status(code)` | `this` | Sets HTTP response status code (chainable). |
| `ctx.getHeader(name)`, `ctx.header(name)` | `string \| undefined` | Reads a request header. `undefined` when it is missing or empty. |
| `ctx.setHeader(name, value)` | `this` | Sets response header (chainable, CRLF-guarded, copy-on-write safe). |
| `ctx.json(data)` | `Response` | Returns `application/json` response (automatically strips undeclared secret fields when the route defines a `response` schema). |
| `ctx.problem(status, detailOrOpts?)` | `Response` | RFC 9457 `application/problem+json` response with auto `title`, `instance`, extension members, and CORS/cookie preservation. |
| `ctx.send(msg, extra?)` | `Response` | Returns standardized `{ status, msg, ...extra }` JSON response. |
| `ctx.html(html, status?)` | `Response` | Returns `text/html; charset=utf-8` response. |
| `ctx.text(text, status?)` | `Response` | Returns `text/plain; charset=utf-8` response. |
| `ctx.bytes(data, contentType?, status?)` | `Response` | Returns a binary response (`Uint8Array \| ArrayBuffer`, default `'application/octet-stream'`); writes directly via `res.end(buf)` on the uWS Tier-1 fast path. Handlers may also return `Uint8Array`, `ArrayBuffer`, `Blob` or `ReadableStream` directly. |
| `ctx.rawBytes(maxBytes?)` | `Uint8Array \| Promise<Uint8Array>` | Reads raw request body bytes with a size limit (default `10 MiB`, throws `413`); synchronous on uWS Tier-1 with owned-buffer copy (0 UAF). |
| `ctx.rawText(maxBytes?)` | `string \| Promise<string>` | Reads raw request body as UTF-8 with a size limit (default `10 MiB`, throws `413`); synchronous on uWS Tier-1. Can be called again in the same request. |
| `ctx.redirect(url, status?)` | `Response` | Returns HTTP redirect response (default `302`). |
| `ctx.sse<T>(source)` | `SseResponse<T>` | Streams Server-Sent Events (`text/event-stream`); typed as `AsyncIterable<T>` in `bareRpc`. |
| `ctx.set(k, v)` / `ctx.get(k)` | `void` / `any` | Per-request key-value storage (belongs to one request). |

---

## 2. `BareJS` Application & Routing Methods

| Method | Options / Signature | Description |
| :--- | :--- | :--- |
| `new BareJS(opts?)` | `{ prefix?: string, name?: string, seed?: unknown }` | Creates an app with optional base path prefix (e.g. `'/api'`), and plugin deduplication `name`/`seed`. |
| `app.basePath(prefix)` | `this` | Fluent alias for setting a route prefix (also supported on `BareEdge`). |
| `app.get / post / put / patch / delete / options / head / all` | `(path, [schemas \| ...mws], handler)` | Registers typed HTTP routes; supports static, `:param`, `:param?`, `:id{[0-9]+}`, and `*` wildcards. |
| `app.group(prefix, ...mws, cb)` | `this` | Groups routes under a shared prefix and middleware stack (supported on both `BareJS` and `BareEdge`; inherits macros & merges `.ws()` routes on `BareJS`). |
| `app.route(prefix, router)` / `app.use(plugin)` | `this` | Mounts sub-routers or plugins with automatic `name` + `seed` deduplication. |
| `app.derive(fn)` | `BareJS<Derived & Out>` | Injects per-request derived properties into `ctx`; auto-disposes `Symbol.asyncDispose` / `Symbol.dispose` values after response. |
| `app.macro({ [name]: { beforeHandle?, resolve? } })` | `BareJS<..., Macros>` | Registers declarative per-route macros inherited across plugins and groups. |
| `app.ws(path, handlers)` | `{ body?, query?, headers?, allowedOrigins?, open?, message?, close?, drain? }` | Native WebSocket route with fail-closed validation and pub/sub (`subscribe`, `unsubscribe`, `publish`), also between the workers of `listenCluster()`. Middleware registered before the route runs on the upgrade; `ws.data` carries `params`, `user` and `store`. Browser origins on another host need `allowedOrigins`. |
| `app.docs(path?, opts?)` | `{ title?, version?, description?, excludePaths? }` | Mounts the OpenAPI 3.1 JSON at `<path>/json` and the Scalar UI at `<path>` (auto-detects auth schemes & per-status responses). |
| `app.rpc(path, procedures)` | `this` | Mounts a JSON-RPC 2.0 endpoint supporting single and batch calls. |
| `app.cron(name, intervalMs, fn, opts?)` | `this` | Registers an overlap-locked scheduled task (`{ store?, lockTtlMs?, runOnStart?, perWorker?, onError? }`). One worker of `listenCluster()` runs it, or every worker with `perWorker: true`. Pass a shared `BareStore` to run it once across several machines. Auto-stopped on `app.stop()`. |
| `app.onRequest(fn)` / `app.onResponse(fn)` | `this` | Global request/response lifecycle hooks (0 ns overhead when unused). On `BareJS`: `(req, peerIp?)` / `(req, res, durationMs)`; on `BareEdge`: `(ctx)` / `(ctx, res)`. |
| `app.onError(fn)` / `app.setNotFound(fn)` | `this` | Custom error handler and 404 handler (both chainable; supported on both `BareJS` and `BareEdge`). |
| `app.onStart(fn)` / `app.onDrain(fn)` / `app.onStop(fn)` | `this` | Server startup, graceful in-flight drain, and shutdown hooks. `app.shutdownSignal` (`AbortSignal`) aborts before `onDrain` for clean SSE/WebSocket shutdown. |
| `app.trustProxy(val)` | `boolean \| string[]` | Enables forwarded IP resolution; accepts CIDR/IP allowlist (e.g. `['10.0.0.0/8', '127.0.0.1']`). |
| `app.useLog(opts)` | `boolean \| { format?: 'pretty' \| 'json', onLog? }` | Built-in request logger. |
| `app.listen(port?, host?, reusePort?, opts?)` | `{ engine?: 'auto' \| 'uws' \| 'http', tls?, maxRequestBodySize?, trustProxy?, http2?, http3?, idleTimeout?, wsMaxPayloadLength? }` | Starts the HTTP/WebSocket server (`await` it to catch a port that is in use) on Bun (supports `http2`/`http3`/`idleTimeout` on Bun 1.5+), Node.js (`uWebSockets.js` with `wsMaxPayloadLength` default `16 MiB` / `node:http`), or Deno. Automatically falls back to interpreted routing/projection if `new Function` is blocked (e.g. `--disallow-code-generation-from-strings`). |
| `app.listenCluster(port?, workers?, host?, opts?)` | Same as `listen()` + `drainTimeoutMs?` | Spawns multi-core workers (`reusePort` on Bun or `node:cluster` on Node.js) with TLS support. The main process serves no requests; it keeps the state that the workers share ([list](guide.md#what-the-workers-share)). Resolves to `{ stop(), workers }` when the first worker serves, and rejects when none could start. |
| `app.fetch(req, peerIp?)` / `app.request(path, init?)` | `Promise<Response>` | Web Standard Fetch handler (for Next.js/Astro/Workers/Lambda) and in-memory test helper. |

---

## 3. Built-In Security & Resilience Middleware Options

### `bareAuth(options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `secret` | `string` | — | HMAC secret for `HS256` (sync fast-path), `HS384`, or `HS512` tokens (min 32 chars recommended). |
| `algorithms` | `JwtAlgorithm[]` | Auto-inferred (`['HS256']` or key alg or `['RS256', 'ES256']`) | Explicit algorithm allowlist: `HS256/384/512`, `RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA` (Ed25519), or Post-Quantum `ML-DSA-44/65/87` (NIST FIPS 204 via Web Crypto on Bun `>= 1.4` & Node.js `>= 24.7`). |
| `publicKey` / `jwksUri` | `string \| CryptoKey \| BareJwk` / `string` | — | SPKI PEM string, `CryptoKey`, JWK object (`BareJwk`), or remote JWKS endpoint (`kty: RSA \| EC \| OKP \| AKP`) with `kid` caching and 15s refresh cooldown. Rejects `alg: none`, `crit` headers (RFC 7515 §4.1.11 fail-closed), and non-canonical signatures. |
| `issuer` / `audience` | `string \| string[]` | — | Optional `iss` and `aud` claim validation. |
| `cookieName` | `string` | — | Also read JWT from an `HttpOnly` cookie if `Authorization` header is absent. |
| `revocationStore` | `RevocationStore` | in-memory list | Optional shared store (`isRevoked(jti)`) for revocation across several machines; `bareAuth({ secret })` automatically checks the built-in in-memory list, which `revokeToken(tokenOrJti, ttlMs?)` fills in every worker of `listenCluster()`. In a worker, `await revokeToken()` resolves when all workers have it. The list holds 1,000,000 unexpired tokens; after that `revokeToken()` throws, and forgets none. |

> **Need JWE (encrypted JWTs) or custom RFC 7515 `crit` extensions?** Pair BareJS with [`jose`](https://github.com/panva/jose) in a 10-line middleware — see [`docs/cookbook.md`](cookbook.md#11-asymmetric-jwt-eddsa-ps256-ml-dsa-jwks--external-jose-jwe).

### `cors(options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `origin` | `string \| string[] \| RegExp \| (origin: string) => boolean` | `'*'` | Allowed origin(s); automatically appends `Vary: Origin` for non-wildcard origins. |
| `methods` | `string \| string[]` | `'GET,POST,PUT,PATCH,DELETE,OPTIONS'` | Allowed HTTP methods (comma-separated string or array). |
| `credentials` | `boolean` | `false` | Sets `Access-Control-Allow-Credentials: true` (blocked when `origin: '*'`). |
| `allowedHeaders` | `string \| string[]` | `'Content-Type, Authorization'` | Allowed request headers in preflight responses. |
| `exposedHeaders` | `string \| string[]` | — | Headers exposed to browser JavaScript via `Access-Control-Expose-Headers`. |
| `maxAge` | `number` | — | Optional preflight cache duration in seconds (`Access-Control-Max-Age`). |

### `securityHeaders(options)`
Sets OWASP-recommended security headers with safe defaults that **never break OAuth popups, cross-origin assets, or Scalar `/docs`**, while supporting strict opt-in hardening for security audits (OWASP ZAP / Open Suite):

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `noSniff` | `boolean` | `true` | Sets `X-Content-Type-Options: nosniff`. |
| `frameOptions` | `'DENY' \| 'SAMEORIGIN' \| false` | `'DENY'` | Sets `X-Frame-Options` (clickjacking protection). |
| `hsts` | `string \| false` | `'max-age=31536000; includeSubDomains'` | Sets `Strict-Transport-Security`. |
| `referrerPolicy` | `string \| false` | `'strict-origin-when-cross-origin'` | Sets `Referrer-Policy`. |
| `permissionsPolicy` | `string \| false` | `'geolocation=(), microphone=(), camera=()'` | Sets `Permissions-Policy` (disables unused browser sensors). |
| `crossOriginOpenerPolicy` | `'same-origin' \| 'same-origin-allow-popups' \| 'unsafe-none' \| false` | `'same-origin-allow-popups'` | Protects against tabnabbing **without breaking OAuth/payment popups**. Pass `'same-origin'` for strict isolation. |
| `crossOriginResourcePolicy` | `'same-origin' \| 'same-site' \| 'cross-origin' \| false` | *(opt-in)* | Omitted by default so cross-origin `<img>`/CDN assets are never unexpectedly blocked (`ERR_BLOCKED_BY_RESPONSE`). |
| `contentSecurityPolicy` | `string \| 'strict-api' \| false` | *(opt-in)* | Omitted by default so HTML/JSX pages and `/docs` Scalar UI work out of the box. Pass `'strict-api'` for pure JSON APIs (`default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`). |

```typescript
// Strict OWASP preset for pure JSON APIs (no HTML/docs on the same origin):
app.use(securityHeaders({
  contentSecurityPolicy: 'strict-api',
  crossOriginOpenerPolicy: 'same-origin',
  crossOriginResourcePolicy: 'same-origin'
}));
```

### `rateLimit(options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `max` | `number` | `100` | Maximum requests per window. |
| `windowMs` | `number` | `60_000` | Window size in milliseconds. |
| `keyGenerator` | `(ctx: Context) => string` | `(ctx) => ctx.ip` | Custom bucket key (e.g. API key, user ID, route). |
| `maxEntries` | `number` | `100_000` | Clients counted in memory (about 200 bytes each). When it is full, a new client takes the place of one that has used little of its limit, never of one that is being limited. |
| `store` | `RateLimitStore` | in-memory, shared by the workers of `listenCluster()` | Distributed store for several machines (use `toRateLimitStore(store)` from `barejs/store` or `redisStore()`). |
| `perWorker` | `boolean` | `false` | Count in each worker of `listenCluster()` on its own. Faster, but `max` then holds per worker. |
| `name` | `string` | — | Only for a limit that is created after the start: limits with the same name share their counts between workers. |

### `idempotency(options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `headerName` | `string` | `'idempotency-key'` | Header carrying the caller's idempotency key. |
| `ttlMs` | `number` | `300_000` | Replay cache TTL in ms (5 minutes). |
| `maxKeys` | `number` | `10_000` | Replies kept in memory without `store`. A retry after an older one gets `409`. |
| `maxKnownKeys` | `number` | `1_000_000` | Keys that are known until `ttlMs` ends, without `store` (about 300 bytes each). When they are full, new keys get `503 IDEMPOTENCY_STORE_FULL`. One caller, and one address (`ctx.ip`), can use at most half of them, so set `trustProxy` behind a proxy. |
| `maxBytes` | `number` | `64 * 1024 * 1024` | Memory for stored responses without `store`. The oldest are dropped, and a retry of those gets `409`. |
| `maxSize` | `number` | `10 * 1024 * 1024` | Largest stored response. A retry after a larger one gets `409 IDEMPOTENT_RESULT_NOT_KEPT`. With your own `store`, it gets `409 IDEMPOTENT_IN_FLIGHT` until `ttlMs` is over, and plain objects and strings are stored at any size. |
| `ignoreHeaders` | `string[]` | — | Headers that may differ between retries, because they do not identify the caller. |
| `store` | `IdempotencyStore` | in-memory, shared by the workers of `listenCluster()` | Distributed store for several machines (use `toIdempotencyStore(store)` from `barejs/store` or `redisStore()`). |
| `name` | `string` | — | Only for an instance that is created after the start: instances with the same name share their results between workers. |
| `scopeCookies` | `string[]` | — | Names of the cookies that identify the caller (e.g. `['session']`). Other cookies may then change between retries. |
| `keyScope` | `(ctx: Context) => string \| undefined` | SHA-256 of `Authorization` + `scopeCookies` | Isolates keys per caller. Use a stable user id (e.g. `(ctx) => ctx.user?.id`) when tokens or session cookies rotate. |

A repeated key never runs the handler twice within `ttlMs`: the same request replays the first response, a different body returns `422 IDEMPOTENCY_KEY_REUSED`, and (without `scopeCookies` or `keyScope`) different cookies or other headers that may identify the caller return `409 IDEMPOTENCY_SCOPE_MISMATCH`. A request whose response was not kept returns `409 IDEMPOTENT_RESULT_NOT_KEPT`. New keys never push out an old one: when there is no room, they are refused with `503` and `Retry-After`. With `timeout()`, the key stays locked until the handler has ended. Multipart bodies are not compared. Custom stores must keep the `cookieTag` and `bodyHash` fields of each entry.

### `csrf(options)` & `circuitBreaker(options)` & `compress(options)`
- **`csrf({ allowedOrigins?, ignoreMethods?, cookieName?, headerName?, requireToken?, allowMissingOrigin? })`**: Origin/Fetch-Metadata CSRF guard for state-changing requests (`POST`/`PUT`/`PATCH`/`DELETE`). Defaults: `cookieName: 'csrf_token'`, `headerName: 'x-csrf-token'`. With `requireToken: true`, the middleware validates the double-submit cookie/header; your app sets the CSRF token cookie (e.g. on `GET /auth/csrf` or login).
- **`circuitBreaker({ failureThreshold?: 5, resetTimeoutMs?: 30_000 })`**: `CLOSED → OPEN → HALF_OPEN` resilience guard returning `503` when open.
- **`staticFile(root, { precompressed?: false })`**: With `true`, sends `file.br` or `file.gz` from the same folder to a client that accepts it, with the `Content-Type` of the original, its own `ETag` and `Vary: Accept-Encoding`. The original is sent when there is no such file, or when it is older or not smaller. `compress()` leaves these replies as they are.
- **`compress({ minSize?: 1024 })`**: Compresses text/JSON responses with `zstd`, `br`, or `gzip`; sends a body as it is when it is not complete after 1 second; skips binary MIME types (`image/*`, `video/*`, `audio/*`, `font/*`, `application/zip`, `application/pdf`) and SSE streams.

---

## 4. `bareRpc` & `bareClient` Reference

```typescript
import { BareJS, bareRpc, bareClient, bareTransformer } from 'barejs';

// Server routes MUST wrap rich-type JSON/SSE payloads with bareTransformer.serialize(...)
// (and call bareTransformer.deserialize(...) on transformed request bodies).
const app = new BareJS()
  .post('/items', (ctx) =>
    bareTransformer.serialize({ createdAt: new Date(), tags: new Set(['rpc']) })
  );

const api = bareRpc<typeof app>('https://api.example.com', {
  headers: { authorization: 'Bearer ...' },
  transformer: bareTransformer, // preserves Date, Map, Set, BigInt, RegExp, URL (or pass superjson)
  fetch: customFetch
});
```

| Feature | Usage |
| :--- | :--- |
| **Discriminated Result** | `const res = await api.users({ id: 42 }).get(); if (res.ok) res.data; else res.error;` |
| **Abort / Timeout** | `await api.reports.get({ signal: AbortSignal.timeout(5000) })` |
| **Typed SSE Streaming** | Routes returning `ctx.sse<T>(...)` unwrap to `AsyncIterable<T>` (`for await (const chunk of res.data)`). |
| **Typed WebSockets** | `const ws = api.chat.subscribe({ query: { room: 'general' } }); ws.onMessage((m) => ...);` |
| **In-Memory Testing** | `bareRpc<typeof app>(app)` executes requests in-memory via `app.fetch()` with zero network sockets. |

---

## 5. Optional Modular Subpaths (0 Runtime Dependencies · 0 Bytes in Core When Unused)

| Subpath | Runtime / Scope | Exports & Key Options |
| :--- | :---: | :--- |
| `barejs/edge` | Edge (<!-- AUTO:EDGE_SIZE -->38.1 KB gz<!-- /AUTO:EDGE_SIZE -->) | `BareEdge` (`BareJS`), `EdgeContext` (with Web Crypto signed cookies), `bareAuth`, `createToken`, `basicAuth`, `hasRole`, `revokeToken`, `isTokenRevoked`, `bareClient`, `bareRpc`, `bareTransformer`, `cors`, `csrf`, `securityHeaders`, `rateLimit`, `timeout`, `idempotency`, `circuitBreaker`, `createSingleflight`, `redisStore`, `type SecurityStore`, `healthcheck`, `logger`, `tracing`, `serverTiming`, `html`, `etag` (use `barejs/cache` for `cache()`). Zero `node:*` imports. |
| `barejs/client` | Browser (<!-- AUTO:CLIENT_SIZE -->6.0 KB gz<!-- /AUTO:CLIENT_SIZE -->) | Browser-only typed RPC client (`bareRpc`, `bareClient`, `bareTransformer`) — zero `node:*`, zero server code; supports HTTP-method path segments (`rpc.api.post.comments.get()`, `rpc.api.post('42').get()`, `rpc.api.$('post')({ id: 42 }).get()`). Also published on JSR (`@xarhang/barejs`). |
| `barejs/mcp` | Edge-safe · 0 deps | `mcp({ path?: '/mcp', name?, version?, expose?: 'all' \| 'annotated', maxTools?, maxDepth?: 1, include?, exclude?, forwardHeaders?, allowedOrigins?, tools?, resources?, prompts?, auth?: { resource, authorizationServers, verifyToken, scopesSupported?, requiredScopes?, toolScopes?, resourceDocumentation?, protectDiscovery? } })` + `getMcpAuth(ctx)` (OAuth 2.1 / RFC 9728) — Auto-discovers routes & schemas as MCP `2025-03-26` tools (supports `detail: { mcp: true \| false, operationId? }`, `x-bare-mcp-depth` recursion guard; mount `.use(mcp(...))` **after** route definitions so auto-discovery sees all annotated routes; default tool name is `detail.operationId` or `${method}_${segments}` with `:param` → `by_<param>` and `*` → `wildcard`, e.g. `DELETE /orders/:id` → `delete_orders_by_id`) plus optional Resources & Prompts. |
| `barejs/devtools` | Server · 0 deps | `devtools({ path?: '/__bare', maxEntries?: 200, redactHeaders?, showHeaders?, enabled? })` — Dark-mode Request Inspector, SSE waterfall, p50/p95/p99 latency profiler, SSRF-safe replay; auto-disabled in `NODE_ENV=production`. |
| `barejs/workflow` | Edge-safe · 0 deps | `defineWorkflow(name, async (input, step) => ..., { store?, ttlMs?, suspendOnSleep?, lockTtlMs?, lockRetryMs?, lockTimeoutMs? })` — `step.run(id, fn)`, `step.sleep(id, ms)`, 2-arg `step.waitForEvent(id, eventName)`, `start()`, `resume()`, `resumeDue()`, `sendEvent(runId, evt, payload, { bufferIfNotFound? })`, `status(runId)` (returns `WorkflowRunState`: `{ runId, name, status, input, output, error, waitingFor, wakeAt }` — `.output`, not `.result`) with distributed per-run locks and dedicated event keys. |
| `barejs/agent` | Edge-safe · 0 deps | `createAgent({ model, tools?, system?, interceptors?, maxSteps?, maxToolResultChars? })` → `.run(input, { signal?, context?, history?, onEvent? })`, `.stream(input, { format?: 'sse' \| 'vercel' })`, `.asWorkflow(name, workflowOptions?)`; adapters `openaiModel`, `anthropicModel`; bridges `toolsFromApp(app, { path?, headers?, filter?, exclude?, maxTools? })`, `toolsFromMcp(url, { headers?, filter?, exclude?, maxTools? })`; `tokenBudgetInterceptor`, `toolApprovalInterceptor` |
| `barejs/memory` | Edge-safe · 0 deps | `createMemory({ driver?, embed?, maxContentLength?, defaultTtlMs? })` → `save(scope, { content, id?, tags?, metadata?, ttlMs? })`, `get(scope, id)`, `update(scope, id, patch)`, `delete(scope, id)`, `link(scope, fromId, toId)`, `list(scope, opts?)`, `search(scope, query, { limit?, tags?, minScore?, includeLinked? })` (returns `{ record, score }[]`) with `scope = { tenantId, userId, namespace? }`; `memoryDriver({ maxRecordsPerScope?, perWorker?, name? })` (shared by the workers of `listenCluster()`), `storeMemoryDriver(BareStore, { prefix?, lock? })` (writes to one scope are serialized across processes), `toMcpTools(memory, resolveScope)`, `toAgentTools(memory, scope)` |
| `barejs/store` | Edge-safe · 0 deps | `memoryStore({ maxEntries?, maxKnownKeys?, perWorker?, name? })` (one store for all workers of `listenCluster()`, with JSON values; `perWorker: true` for a store per worker; at `maxEntries` it drops the least recently used entry, but never an unexpired lock or unfinished workflow: when `maxEntries` of those are held, new ones throw. `idempotency()` with it has the same limits as without a store), `sqliteStore(db, { tableName? })` (single-node disk), `upstashStore({ url, token, prefix? })` (multi-node/serverless), `d1Store(env.DB, { tableName? })` (Cloudflare Workers; atomic), `kvStore(binding, { prefix? })` (eventually consistent and not atomic: for `cache()` and approximate rate limits; features that need a lock throw) + bridges. Custom stores may add atomic `lock(key, token, ttlMs)` / `unlock(key, token)`. Bridges: `toRateLimitStore()`, `toCacheStore(store, defaultTtlMs = 60_000, maxSize = 10 MB)`, `toIdempotencyStore()`. |
| `barejs/jsx` | Edge-safe · 0 deps | `jsx`, `jsxs`, `Fragment`, `Suspense`, `renderToString`, `renderToReadableStream`, `htmlResponse`, `streamResponse` (auto-merges `class` + `className`). |
| `barejs/webhooks` | Edge-safe · 0 deps | `verifyWebhook({ secret: string \| string[], header?: 'x-bare-signature', format?: 'timestamped' \| 'hex' \| 'sha256-prefix', toleranceSec?: 300, maxBytes?: 1_048_576 })`, `signWebhookPayload(payload, secret)` (returns `{ timestamp, signature, header }` — send `header` as `x-bare-signature`), `sendWebhook(url, payload, { secret, retries?, backoffMs? })`. |
| `barejs/otel` | Edge-safe · 0 deps | `otel({ url, serviceName?, serviceVersion?, headers?, batchSize?: 32, flushIntervalMs?: 5000 })`, `createOtlpExporter(opts)` — OTLP/HTTP JSON (`v1/traces`) exporter for Grafana/Datadog/Honeycomb/Jaeger. |
| `barejs/queue` | Edge-safe · 0 deps | `createQueue<JobMap>({ concurrency?: 4, retries?: 3, backoffMs?: 100, maxBackoffMs?: 30_000, maxQueueSize?: 10_000, store?, storeKey?, onDeadLetter?: (job: DeadLetterJob) => void })` — In-process typed background queue with delayed jobs, DLQ, optional `BareStore` restart persistence + claim-locked `await q.restore({ claimLockMs? })` (at-least-once: a job that was running when the process stopped runs again, so make handlers idempotent), `drain()`, `stop()` (the workers of `listenCluster()` separate their jobs under one `storeKey`; scope it per pod, or use BullMQ/QStash/SQS for multi-pod queues). |
| `barejs/metrics` | Edge-safe · 0 deps | `const prom = metrics(pathOrOpts?: string \| { path?: '/metrics', prefix?: 'barejs_', buckets?, maxRoutes? })` — Prometheus exporter (`http_requests_total`, `http_request_duration_seconds`, `http_requests_in_flight`); call `prom.incCounter(name, help, labels?, value?)` and `prom.setGauge(name, help, value, labels?)` on the returned plugin instance. With `listenCluster()`, the page shows the sum of all workers, and gauges get a `worker` label. |
| `barejs/aws-lambda` | Serverless · 0 deps | `awsLambda(app)` / `handle(app)` — API Gateway v1/v2 & ALB, cookies, binary base64. |
| `barejs/cache` | Edge-safe · 0 deps | `cache({ cacheControl?, vary?, ignoreHeaders?, ignoreValues?, cacheName?, cache?, keyGenerator?, wait?, cacheableStatuses? })` — see [what `cache()` stores](guide.md#what-cache-stores). |
| `barejs/etag` | Edge-safe · 0 deps | `etag({ weak?: true })` — Weak (`Bun.hash`/FNV-1a) or strong (SHA-256) ETag + `304 Not Modified`. |
| `barejs/ai` | Edge-safe · 0 deps | `aiStream(async (emit) => { ... })` (SSE), `aiDataStream(async (emit) => { ... })` (Vercel AI SDK Data Stream Protocol v1, `x-vercel-ai-data-stream: v1`), and `parseOpenAISSE(stream)` with client-disconnect `AbortSignal`. `AiUsage` uses `{ promptTokens?, completionTokens?, totalTokens? }`. |
| `barejs/ssg` | Build-time · 0 deps | `toSSG(app, { dir?, routes?, dirIndex?, fs?, origin? })` — Build-time Static Site Generator with fail-closed path-traversal guard. |
| `barejs/html` | Edge-safe · 0 deps | `` html`...` ``, `raw(str)`, `escapeHtml(str)`, `.toResponse()`. |
| `barejs/cloudflare-pages` | Edge · 0 deps | `cloudflarePages(app)` / `handle(app)` — Cloudflare Pages Functions `onRequest` adapter. |
| `barejs/netlify` | Edge · 0 deps | `netlify(app)` / `handle(app)` — Netlify Functions v2 adapter. |

---

## 6. Performance & Environment Configuration

| Variable / File | Default | Description |
| :--- | :--- | :--- |
| `bare.config.ts` | Optional | Centralized config for `port` and Argon2id/scrypt `hash` parameters. |
| `NODE_ENV` | `development` | Set to `production` to mask 500 stack traces, disable the startup banner, enable `staticFile` metadata caching and auto-disable `barejs/devtools`. |
