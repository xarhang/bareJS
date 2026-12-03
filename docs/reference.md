# BareJS API & Configuration Reference

## `Context` (`ctx`) Reference

| Method / Property | Description |
| :--- | :--- |
| `ctx.req` | Raw incoming Web Standard `Request` object. |
| `ctx.params` | Route parameters (`:id` or `ctx.params['*']` for wildcard routes). |
| `ctx.query` / `ctx.getQuery(k)` / `ctx.queryAll(k)` | Lazy, prototype-pollution-safe parsed query parameters. |
| `await ctx.jsonBody(maxBytes?)` | Parses & caches JSON body (enforces `413` limit, default 1MB). |
| `await ctx.upload(options?)` | Safe `multipart/form-data` upload parser (`maxFileSize`, `maxFiles`, `allowedTypes`). |
| `ctx.uploadStream(options?)` | Streaming `multipart/form-data` async generator (`ReadableStream` per file part, $O(\text{chunk})$ memory). |
| `ctx.cookies` | Lazy parsed request cookies (`Record<string, string>`). |
| `await ctx.setCookie(k, v, opts?)` | Sets a cookie (`HttpOnly; SameSite=Lax` default, optional HMAC `secret`). |
| `await ctx.getSignedCookie(k, s)` | Verifies HMAC-SHA256 signed cookie in constant time. |
| `ctx.deleteCookie(k, opts?)` | Expires a cookie immediately. |
| `ctx.user` | Authenticated user payload from `bareAuth` or `basicAuth`. |
| `ctx.requestId` | Incoming `x-request-id` header or generated UUIDv4. |
| `ctx.ip` | Client IP from `x-forwarded-for`, `x-real-ip`, or `cf-connecting-ip` (when `trustProxy` is enabled), else peer IP. |
| `ctx.status(code)` | Sets HTTP response status code (chainable). |
| `ctx.setHeader(name, value)` | Sets response header (chainable, copy-on-write safe). |
| `ctx.json(data)` | Returns `application/json` response. |
| `ctx.send(msg, extra?)` | Returns standardized `{ status, msg, ...extra }` JSON response. |
| `ctx.html(html, status?)` | Returns `text/html; charset=utf-8` response. |
| `ctx.text(text, status?)` | Returns `text/plain; charset=utf-8` response. |
| `ctx.redirect(url, status?)` | Returns HTTP redirect response (default `302`). |
| `ctx.sse(source)` | Streams Server-Sent Events (`text/event-stream`). |
| `ctx.set(k, v)` / `ctx.get(k)` | Per-request key-value storage (cleared on pool release). |

---

## `BareJS` Application Methods

| Method | Description |
| :--- | :--- |
| `new BareJS({ prefix?, poolSize? })` / `app.basePath(path)` | Sets a base path prefix (e.g. `'/api'` for Next.js / Astro / SvelteKit) and optional Context pool size (`0..65536`, default `1024`). Also available on `BareEdge`. |
| `app.listen(port?, host?, reusePort?, opts?)` | Starts the HTTP/WebSocket server (`maxRequestBodySize`, `trustProxy`, `engine: 'auto' \| 'uws' \| 'http'`, `tls: { key, cert, keyFileName, certFileName, passphrase, ca }`). |
| `app.listenCluster(port?, workers?, host?, opts?)` | Spawns multi-core workers automatically (Bun `reusePort` or Node.js `cluster`) with full `listen()` options including `tls`. |
| `barejs/edge` (`BareEdge` / `BareJS`) | Zero-Node Edge runtime entrypoint (`dist/edge.js`) for Cloudflare Workers, Vercel Edge, and Deno Deploy (`export default app`). |
| `app.trustProxy(boolean \| string[])` | Enables forwarded IP resolution; accepts CIDR/IP allowlist (e.g. `['10.0.0.0/8', '127.0.0.1']`). |
| `app.useLog(boolean \| { format, onLog })` | Built-in request logger (`'pretty'` or structured `'json'`). |
| `app.onRequest(fn)` / `app.onResponse(fn)` | Lifecycle hooks executed before/after route dispatch (zero overhead when unused). |
| `app.onStart(fn)` / `app.onDrain(fn)` / `app.onStop(fn)` | Server startup, in-flight drain, and graceful shutdown hooks. |
| `app.docs(path?, opts?)` | Mounts auto-generated OpenAPI 3.1 JSON + Scalar UI (auto-detects `bareAuth`, `basicAuth`, per-status responses & cookie schemas). |
| `app.macro({ [name]: { beforeHandle?, resolve? } })` | Registers declarative route macros inherited across composable `app.use(plugin)` modules. |
| `app.ws(path, handlers)` | Native WebSocket route with fail-closed `body`/`query`/`headers` schemas, `subscribe`, `unsubscribe`, `publish`, and `drain` (Bun & `uWebSockets.js`). |
| `file(path, { root?, download?, contentType? })` | Ergonomic 1-liner static/download file response with root-jail traversal protection. |
| `staticFile(root, { spa, cacheMetadata, etag })` | Static file middleware with SPA fallback (`index.html`) and production LRU metadata cache. |
| `tracing(opts?)` / `serverTiming(name?)` | Zero-dependency W3C `traceparent` + `Server-Timing` observability middleware. |
| `ctx.defer(fn)` / `Symbol.asyncDispose` | Request-scoped LIFO cleanup callbacks (runs after handler completes, even on error; auto-disposes derived/macro values; 0 overhead when unused). |
| `ctx.problem(status, detailOrOpts?)` | RFC 9457 Problem Details JSON response (`application/problem+json`) with auto `title`, `instance`, extension members, and CORS/cookie preservation. |

---

## Optional Modular Subpaths

| Subpath | Bundle Size | Exports |
| :--- | :---: | :--- |
| `barejs/edge` | `36 KB` | Zero-`node:*`, zero-external-dep Edge runtime (Cloudflare Workers, Vercel Edge, Deno Deploy) |
| `barejs/mcp` | `11 KB` | `mcp(opts?)` — 1-line MCP (Model Context Protocol 2025-03-26) Streamable HTTP server auto-generated from BareJS routes & schemas |
| `barejs/devtools` | `8.4 KB` | `devtools(opts?)` — Live visual DevTools UI (`/__bare`), SSE request waterfall, p50/p95/p99 latency profiler, redacted headers, SSRF-safe replay (auto-disabled in prod) |
| `barejs/queue` | `3.5 KB` | `createQueue(opts?)` — Background job queue with concurrency limit, delayed jobs, exponential backoff retries, Dead-Letter Queue, and graceful drain |
| `barejs/webhooks` | `3.2 KB` | `verifyWebhook(opts)`, `signWebhookPayload()`, `sendWebhook()` — Web Crypto HMAC-SHA256 verification, replay window, secret rotation, retrying dispatcher |
| `barejs/metrics` | `3.1 KB` | `metrics(opts?)` — Prometheus `/metrics` exporter (`http_requests_total`, `http_request_duration_seconds`, `http_requests_in_flight`, custom counters/gauges) |
| `barejs/ai` | `2.5 KB` | `aiStream(producer)`, `parseOpenAISSE(stream)` — Typed LLM SSE streaming with client-disconnect `AbortSignal` propagation |
| `barejs/otel` | `3.5 KB` | `otel(opts)`, `createOtlpExporter(opts)` — Zero-dependency OTLP/HTTP JSON (`v1/traces`) exporter for Grafana/Datadog/Honeycomb |
| `barejs/store` | `5.4 KB` | `memoryStore()`, `sqliteStore()`, `upstashStore()`, `kvStore()`, `toRateLimitStore()`, `toCacheStore()`, `toIdempotencyStore()` — Unified `BareStore` |
| `barejs/workflow` | `5.0 KB` | `defineWorkflow(name, fn, { store })` — Crash-resumable durable workflows (`step.run`, `step.sleep`, `step.waitForEvent`, `sendEvent`) |
| `barejs/html` | `649 B` | `html`, `raw`, `escapeHtml`, `type HtmlString` (XSS-safe tagged template + `.toResponse()`) |
| `barejs/etag` | `1.8 KB` | `etag(opts?)`, `type EtagOptions` (weak `Bun.hash`/FNV-1a / strong SHA-256 + `304 Not Modified`) |
| `barejs/cache` | `2.2 KB` | `cache(opts?)`, `type CacheOptions` (`Cache-Control`, `Vary`, Web Cache API `caches.default`) |
| `barejs/jsx` / `barejs/jsx-runtime` | `4.5 KB` | `jsx`, `jsxs`, `Fragment`, `Suspense`, `renderToString`, `renderToReadableStream`, `htmlResponse`, `streamResponse` |
| `barejs/ssg` | `2.1 KB` | `toSSG(app, opts?)` (build-time Static Site Generator) |
| `barejs/aws-lambda` | `3.0 KB` | `awsLambda(app)`, `handle(app)` (API Gateway v1/v2 & ALB, cookies, binary base64) |
| `barejs/cloudflare-pages` | `768 B` | `handle(app)` / `cloudflarePages(app)` (`onRequest` Pages Functions adapter) |
| `barejs/netlify` | `752 B` | `handle(app)` / `netlify(app)` (Netlify Functions v2 adapter) |

---

## Performance & Environment Configuration

| Variable / File | Default | Description |
| :--- | :--- | :--- |
| `bare.config.ts` | Optional | Centralized config for `port` and Argon2/bcrypt `hash` parameters. |
| `poolSize` | `1024` | `new BareJS(poolSize)` — maximum number of released `Context` instances retained in the lazy bounded LIFO stack (`0..65536`; `0` disables retention). |
| `NODE_ENV` | `development` | Set to `production` to mask 500 stack traces, disable the startup banner, enable `staticFile` metadata caching by default, and disable the dev-mode Context Use-After-Free Proxy guard. |

