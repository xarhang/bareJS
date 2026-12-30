# BareJS API & Configuration Reference

## 1. `Context` (`ctx`) Reference

Every route handler and middleware receives its own `Context` (or `EdgeContext` in `barejs/edge`).

| Method / Property | Signature / Default | Description |
| :--- | :--- | :--- |
| `ctx.req` | `Request` | Raw incoming Web Standard `Request`. |
| `ctx.params` | `Record<string, string>` | Route parameters (`:id`, `:id{[0-9]+}`, `:type?`, or `ctx.params['*']`). Inferred automatically at compile time from the route path literal. |
| `ctx.query` | `Record<string, string>` | The query string. Values are text, or what a `query` schema makes of them, such as numbers. |
| `ctx.getQuery(k)` / `ctx.queryAll(k)` | `string \| undefined` / `string[]` | Safe single-key lookup or all repeated query values in order. |
| `ctx.body` | `any` (typed when schema present) | Validated & parsed request body (when route schema is attached). |
| `await ctx.jsonBody(maxBytes?, throwOnSyntaxError?)` | `1_048_576` (1 MB), `true` | The JSON body of a route without a `body` schema. `null` when it is empty or has no JSON `Content-Type`, so check it before you read a field. Wrong JSON gets `400`, or gives `null` when the second argument is `false`. Too large: `413`. On `EdgeContext`, the `Content-Type` does not matter, and there is no second argument. |
| `await ctx.upload(opts?)` | `{ maxFileSize?, maxFiles?, allowedTypes? }` | Safe `multipart/form-data` upload parser (default 5 MB per file, 10 files, all types); returns `{ fields, files }` where each file has `{ fieldName, filename, safeName, type, size, file }`. |
| `ctx.uploadStream(opts?)` | `{ maxFileSize?, maxFiles?, maxFieldSize?, maxFields?, allowedTypes? }` | Streaming `multipart/form-data` parser: an async generator with a `ReadableStream` per file, so memory use does not grow with the file. Read or cancel each file before the next part: a file that is still being read then ends with an error. Defaults: 100 MB per file, 10 files, 1 MB per text field, 1000 fields, all types. |
| `ctx.cookies` | `Record<string, string>` | Lazy parsed request cookies (null-prototype object). |
| `await ctx.setCookie(k, v, opts?)` | `HttpOnly; SameSite=Lax` default | Sets a cookie; optional `{ secret, maxAge, expires, path, domain, secure, httpOnly, sameSite }` (HMAC-SHA256 `secret` signing works on both `Context` and `EdgeContext`). Sync (`this`) on `Context`; returns `Promise<this>` on `EdgeContext` when `secret` is set (Web Crypto), so `await` is safe everywhere. |
| `await ctx.getSignedCookie(k, secret)` | `Promise<string \| null>` | Constant-time HMAC-SHA256 signed cookie verification (supported on both `Context` and `EdgeContext`). |
| `ctx.deleteCookie(k, opts?)` | `{ path?: '/', domain?, secure?, sameSite? }` | Expires a cookie immediately (`Max-Age=0`). `path` and `domain` must be those that set it. |
| `ctx.user` | `AuthUser \| undefined` | Set by `bareAuth()`: everything in the token, such as `id`, `role` and `exp`. With `basicAuth()`: `{ user, username }`. |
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
| `ctx.problem(status, detailOrOpts?)` | `string \| { type?, title?, detail?, instance?, … }` | RFC 9457 `application/problem+json` response. `title` comes from the status and `instance` from the path unless you set them. Any other field, such as `code`, is added as it is. |
| `ctx.send(msg, extra?)` | `Response` | Returns standardized `{ status, msg, ...extra }` JSON response. |
| `ctx.html(html, status?)` | `Response` | Returns `text/html; charset=utf-8` response. |
| `ctx.text(text, status?)` | `Response` | Returns `text/plain; charset=utf-8` response. |
| `ctx.bytes(data, contentType?, status?)` | `Response` | Returns a binary response (`Uint8Array \| ArrayBuffer`, default `'application/octet-stream'`); writes directly via `res.end(buf)` on the uWS Tier-1 fast path. Handlers may also return `Uint8Array`, `ArrayBuffer`, `Blob` or `ReadableStream` directly. |
| `ctx.rawBytes(maxBytes?)` | `Uint8Array \| Promise<Uint8Array>` | Reads raw request body bytes with a size limit (default `10 MiB`, throws `413`); synchronous on uWS Tier-1 with owned-buffer copy (0 UAF). |
| `ctx.rawText(maxBytes?)` | `string \| Promise<string>` | Reads raw request body as UTF-8 with a size limit (default `10 MiB`, throws `413`); synchronous on uWS Tier-1. Can be called again in the same request. |
| `ctx.redirect(url, status?)` | `Response` | Returns HTTP redirect response (default `302`). |
| `ctx.sse<T>(source)` | `SseResponse<T>` | Streams Server-Sent Events (`text/event-stream`); typed as `AsyncIterable<T>` in `bareRpc`. A yielded object that has only the keys `data`, `event`, `id` and `retry` is read as the event itself, so yield `{ data: value }` for an object that comes from a user. |
| `ctx.set(k, v)` / `ctx.get(k)` | `void` / `any` | Per-request key-value storage (belongs to one request). |

Only on `EdgeContext` (`barejs/edge`):

| Method / Property | Signature / Default | Description |
| :--- | :--- | :--- |
| `ctx.env` | your `Env` type | Bindings and variables of the platform, such as `ctx.env.DB` on Cloudflare Workers. |
| `ctx.executionCtx` | `ExecutionContext \| undefined` | The third argument of the Worker's `fetch()`. `ctx.executionCtx?.waitUntil(promise)` keeps the Worker alive for work after the reply. |
| `ctx.appendHeader(name, value)` | `this` | Adds a response header and keeps the ones with the same name, as `Set-Cookie` needs. |
| `await ctx.textBody()` | `Promise<string>` | The request body as text. On `BareJS`, use `ctx.rawText()`. |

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
| `app.ws(path, handlers)` | `{ body?, query?, headers?, allowedOrigins?, open?, message?, close?, drain?, onValidationError? }` | Native WebSocket route (the path can have `:param`, `:param?`, `:id{[0-9]+}` and `*`, as for HTTP) with fail-closed validation and pub/sub (`subscribe`, `unsubscribe`, `publish`), also between the workers of `listenCluster()`. Middleware registered before the route runs on the upgrade; `ws.data` carries `params`, `user` and `store`. Browser origins on another host need `allowedOrigins`. |
| `app.docs(path?, opts?)` | `{ title?, version?, description?, servers?, tags?, securitySchemes?, security?, excludePaths? }` | Mounts the OpenAPI 3.1 JSON at `<path>/json` and the Scalar UI at `<path>` (default `/docs`). [Options](#generateopenapispecroutes-options). |
| `app.rpc(path, procedures, opts?)` | `{ maxBatchSize?: 100 }` | Mounts a JSON-RPC 2.0 endpoint for single and batch calls. A larger batch is refused. |
| `app.cron(name, when, fn, opts?)` | `this` | Runs `fn` every `when` milliseconds, or at the times of a cron text such as `'0 9 * * 1'` ([format](guide.md#jobs-at-fixed-times)), never twice at the same time. Options: `{ timezone?, store?, lockTtlMs?, runOnStart?, perWorker?, onError? }`. `timezone` is for a cron text; without it, the clock of the server counts, which is often UTC. `lockTtlMs` is for milliseconds: 90% of `when` by default, at least 1 second. One worker of `listenCluster()` runs the job, or every worker with `perWorker: true`. Pass a shared `BareStore` to run it once across several machines. The timer starts at this call, also in a test that only imports the app, and stops with `app.stop()`. |
| `app.onRequest(fn)` / `app.onResponse(fn)` | `this` | Global request/response lifecycle hooks (0 ns overhead when unused). On `BareJS`: `(req, peerIp?)` / `(req, res, durationMs)`; on `BareEdge`: `(ctx)` / `(ctx, res)`. |
| `app.onError(fn)` / `app.setNotFound(fn)` | `this` | Custom error handler and 404 handler (both chainable; supported on both `BareJS` and `BareEdge`). |
| `app.onStart(fn)` / `app.onDrain(fn)` / `app.onStop(fn)` | `this` | Server startup, graceful in-flight drain, and shutdown hooks. `app.shutdownSignal` (`AbortSignal`) aborts before `onDrain` for clean SSE/WebSocket shutdown. |
| `app.trustProxy(val)` | `boolean \| string[]` | Enables forwarded IP resolution; accepts CIDR/IP allowlist (e.g. `['10.0.0.0/8', '127.0.0.1']`). |
| `app.useLog(opts)` | `{ enabled?: true, format?: 'pretty' \| 'json', onLog? }` | Built-in request logger (off by default). `app.useLog(true)` turns it on with the format `'pretty'`. `onLog(entry)` receives each entry in place of the console. |
| `app.listen(port?, host?, reusePort?, opts?)` | `{ engine?: 'auto' \| 'uws' \| 'http', tls?, maxRequestBodySize?, trustProxy?, http2?, http3?, idleTimeout?, wsMaxPayloadLength? }` | Starts the HTTP/WebSocket server (`await` it to catch a port that is in use) on Bun (supports `http2`/`http3`/`idleTimeout` on Bun 1.5+), Node.js (`uWebSockets.js` with `wsMaxPayloadLength` default `16 MiB` / `node:http`), or Deno. Automatically falls back to interpreted routing/projection if `new Function` is blocked (e.g. `--disallow-code-generation-from-strings`). |
| `app.listenCluster(port?, workers?, host?, opts?)` | Same as `listen()` + `drainTimeoutMs?` | Spawns multi-core workers (`reusePort` on Bun or `node:cluster` on Node.js) with TLS support; without `workers`, one for each CPU that the app may use, within the CPU limit of a container. The main process serves no requests; it keeps the state that the workers share ([list](guide.md#what-the-workers-share)). Resolves to `{ stop(), workers }` when the first worker serves, and rejects when none could start. |
| `app.stop()` | `Promise<void>` | Stops the server: runs the `onDrain` and `onStop` hooks, lets open requests end, and stops cron jobs. |
| `app.listRoutes()` | `{ method, path }[]` | All registered routes. A WebSocket route has the method `WS`. `bun app.ts --routes` prints them and exits. |
| `app.findRouteIssues()` | `string[]` | Routes that are registered twice, and routes with different parameter names at the same place. `listen()` prints these in development. |
| `app.suggestRoute(method, path)` | `string \| undefined` | The "did you mean" hint that a `404` carries in development. |
| `app.fetch(req, peerIp?)` / `app.request(path, init?)` | `Promise<Response>` | Web Standard Fetch handler (for Next.js/Astro/Workers/Lambda) and in-memory test helper. |

Options of a route, between the path and the handler. They are the same for `schemaValidator()`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `body`, `query`, `params`, `headers`, `cookies` | a schema | — | Checks that part of the request. A wrong one gets `400` ([codes](errors.md#request-data)). Numbers and booleans in the path, the query and cookies are converted. |
| `response` | a schema, or one per status: `{ 200: …, 404: … }` | — | Checks the reply and removes the fields that it does not name, also from each event of `ctx.sse()` and each part of a generator. A `Response` that the handler makes itself is not checked. |
| `stripUnknown` | `boolean` | `false` | Removes fields from `ctx.body` that the schema does not name. Zod does this without it. |
| `maxBodySize` | `number` | 1 MB | Largest JSON body in bytes. A larger one gets `413`. |
| `detail` | `{ summary?, description?, tags?, operationId?, mcp? }` | — | Texts for `app.docs()`. `operationId` is the tool name for `barejs/mcp`, and `mcp: false` hides the route there. |
| a macro name | what the macro takes | — | Runs a macro of `app.macro()`: `{ auth: 'admin' }`. |

Other exports of `barejs`:

| Export | Description |
| :--- | :--- |
| `BareRouter` | Routes without a server, for one part of a large app. Mount it with `app.route('/users', usersRouter)`. |
| `Type` / `T` / `TypeBox`, `Z` / `Zod` | The builders of TypeBox and Zod, for schemas. Valibot, ArkType and every other Standard Schema library work too. |
| `validate(schema)` | Middleware that checks only the body, for any kind of schema. `typebox()` (`t`), `zod()` (`z`), `standard()` and `native()` are the same for one kind. Prefer `{ body: schema }` on the route, which also gives the types. |
| `schemaValidator({ body?, query?, params?, headers?, cookies?, response?, detail?, stripUnknown?, maxBodySize? })` | The check of a route as middleware. |
| `Hash` / `Password` | `await Hash.make(password)`, `await Hash.verify(password, hash)`, and `Hash.needsRehash(hash)` after you changed the [settings](#6-performance--environment-configuration). |

Options of `listen()` and `listenCluster()`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `engine` | `'auto' \| 'uws' \| 'http'` | `'auto'` | Node.js only: `uWebSockets.js` when it is installed, else `node:http`. |
| `tls` | `{ key?, cert?, keyFileName?, certFileName?, passphrase?, ca? }` | — | Serves HTTPS. `key` and `cert` take a file path or the PEM text; `uWebSockets.js` needs file paths. |
| `maxRequestBodySize` | `number` | 10 MB | A larger request body gets `413`. |
| `trustProxy` | `boolean \| string[]` | `false` | Same as `app.trustProxy()`. |
| `http2` / `http3` | `boolean` | `false` | Bun 1.5 and later, only `listen()`. |
| `idleTimeout` | `number` | of the runtime | Seconds before Bun closes a silent connection, only `listen()`. |
| `wsMaxPayloadLength` | `number` | 16 MB | Largest WebSocket message in bytes. A larger one closes the connection. Only `listen()`. |
| `drainTimeoutMs` | `number` | `5000` | Only `listenCluster()`: how long workers may finish open requests before they are stopped. |

### `generateOpenAPISpec(routes, options)`
`app.docs()` takes the same options.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `title` | `string` | name of the app (`app.docs()`), `App` on `barejs/edge` | Title of the API. |
| `version` | `string` | `'1.0.0'` | Version of your API. |
| `description` | `string` | — | Text under the title. |
| `servers` | `{ url: string; description?: string }[]` | — | Base URLs of the API. |
| `tags` | `{ name: string; description?: string }[]` | — | Descriptions of the tags that routes use in `detail.tags`. |
| `securitySchemes` | `Record<string, object>` | found from the middleware | More security schemes, by name. `bareAuth()` and `basicAuth()` are found without this. |
| `security` | `Record<string, string[]>[]` | — | Security that applies to every route. |
| `excludePaths` | `string[]` | the docs routes | Paths that are left out. |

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
| `isRevoked` | `(payload, token) => boolean \| Promise<boolean>` | — | Your own check after the signature. `true` refuses the token with `401`. |
| `jwksCacheTtlMs` | `number` | `300_000` | How long the keys of `jwksUri` are kept. A token with an unknown `kid` makes it load them again earlier. |

> **Need JWE (encrypted JWTs) or custom RFC 7515 `crit` extensions?** Pair BareJS with [`jose`](https://github.com/panva/jose) in a 10-line middleware — see [`docs/cookbook.md`](cookbook.md#11-asymmetric-jwt-eddsa-ps256-ml-dsa-jwks--external-jose-jwe).

### `createToken(payload, secretOrKey, options)`
Returns a signed JWT: `const token = await createToken(user, secret, { expiresIn: '15m' })`, with any object as `user`, e.g. an `id` and a `role`. A token without `expiresIn` and without `exp` in the payload never expires. `iat` is not added.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `expiresIn` | `number \| string` | — | Seconds, or a text such as `'30s'`, `'15m'`, `'2h'` or `'7d'`. Sets `exp`, unless the payload has one. |
| `algorithm` | `JwtAlgorithm` | `'HS256'`, or that of the `CryptoKey` | The same names as `algorithms` of `bareAuth()`. All but `HS*` need a private `CryptoKey`. |
| `kid` | `string` | — | Key ID in the header, for a server that accepts several keys. |

### `basicAuth()`, `hasRole()`, `revokeToken()`, `isTokenRevoked()`
| Function | Description |
| :--- | :--- |
| `basicAuth({ user, pass })` | Asks for one user name and password (HTTP Basic). Replies `401` when they are wrong. |
| `hasRole(role)` | Middleware after `bareAuth()`: replies `403` unless `ctx.user.role` is `role`. |
| `revokeToken(tokenOrJti, ttlMs?, store?)` | Refuses a token from now on. By default until its `exp`, at least one hour. |
| `isTokenRevoked(tokenOrJti, store?)` | `true` when the token was revoked. |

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
| `message` | `string` | `'Too many requests, please try again later.'` | Text of the `429` reply. |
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

### `csrf(options)`
Refuses `POST`, `PUT`, `PATCH` and `DELETE` requests that a page of another site sends, with `403`.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `allowedOrigins` | `string[]` | — | Other origins that may send requests, e.g. `['https://admin.example.com']`. The app's own origin is always allowed. |
| `ignoreMethods` | `string[]` | `['GET', 'HEAD', 'OPTIONS']` | Methods without the check. |
| `allowMissingOrigin` | `boolean` | `false` | Accept requests without `Origin` and `Referer`, such as those of `curl` and of other servers. |
| `requireToken` | `boolean` | `false` | Also compare a cookie with a header (double submit). Your app sets the cookie, for example at login. |
| `cookieName` | `string` | `'csrf_token'` | Cookie with the token. |
| `headerName` | `string` | `'x-csrf-token'` | Header with the token. |

### `timeout(ms, options)`
Replies with `REQUEST_TIMEOUT` when the handler takes longer than `ms` (default `10_000`). The handler goes on in the background, so give `ctx.signal` or a timeout of its own to slow calls.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `status` | `number` | `408` | Status of the reply. |
| `message` | `string` | `'Request Timeout'` | Text of the reply. |

### `circuitBreaker(options)`
After several failures in a row, replies `503 CIRCUIT_OPEN` at once with `Retry-After`, then lets one request through to test. Use one instance per service that can fail.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `failureThreshold` | `number` | `5` | Failures in a row that open the circuit. |
| `resetTimeoutMs` | `number` | `30_000` | How long it stays open before the test request. |
| `isFailure` | `(res, err?) => boolean` | status `>= 500` or `408`, or a server error that was thrown | Decides what counts as a failure. |
| `onStateChange` | `(from, to) => void` | — | Called with `'CLOSED'`, `'OPEN'` or `'HALF_OPEN'`. |

### `redisStore(client, options)`
A store for `rateLimit()`, `idempotency()` and `bareAuth()` with `Bun.redis` or `ioredis`: `rateLimit({ store: redisStore(Bun.redis) })`. It fits these three as it is. For `cache()`, workflows, queues, memory, `app.cron()` or your own data, use `redisClientStore()` from `barejs/store` ([comparison](guide.md#choose-a-store)).

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `prefix` | `string` | `'barejs:'` | Start of every key. |

### `compress(options)`
Compresses text and JSON replies. Leaves images, video, audio, fonts, archives, PDF, streams, and replies that have a `Content-Encoding` as they are. A body that is not complete after 1 second is sent as it is.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `minSize` | `number` | `1024` | Smaller bodies in bytes are not compressed. |
| `maxSize` | `number` | 10 MB | Larger bodies are not compressed. |
| `level` | `0–9` | `6` | Level for `gzip` and `br`. `zstd` uses its own default. |
| `encodings` | `('zstd' \| 'br' \| 'gzip')[]` | `['zstd', 'br', 'gzip']` | Order of preference. `zstd` is used only where the runtime has it. |

### `staticFile(root, options)`
Serves the files of a folder: `app.use(staticFile('./public'))`. Hidden files (`.env`) and paths outside the folder are never sent.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `maxAge` | `number` | `3600` | Seconds in `Cache-Control: public, max-age=…`. |
| `etag` | `boolean` | `true` | Sends an `ETag` and answers `304` when the file did not change. |
| `spa` | `boolean` | `false` | For a single-page app: sends `spaFallback` for a `GET` that no route and no file answers. |
| `spaFallback` | `string` | `'index.html'` | File for `spa`, inside `root`. |
| `precompressed` | `boolean` | `false` | Sends `file.br` or `file.gz` from the same folder to a client that accepts it, with the `Content-Type` of the original, its own `ETag` and `Vary: Accept-Encoding`. The original is sent when there is no such file, or when it is older or not smaller. |
| `cacheMetadata` | `boolean \| { maxEntries?: number; ttlMs?: number }` | `true` in production | Keeps size and time of up to 1000 files for 30 seconds. A file that you replace is seen after that time. |

### `file(path, options)`
Returns one file as a reply: `ctx => file(ctx.params.name, { root: './invoices', download: true, request: ctx.req })`. A missing file is `404`.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `root` | `string` | — | Folder that the path cannot leave (`403`), also not through a symlink. **Set it whenever the path comes from the request.** |
| `request` | `Request` | — | Pass `ctx.req` to answer `Range` requests (`206`, `416`), which video players and resumed downloads need. Set a strong `etag` in `headers` so that a download can go on after a break: without one, a request with `If-Range` gets the whole file. |
| `download` | `boolean \| string` | `false` | `true` makes the browser save the file; a text also gives the file name. |
| `type` | `string` | from the file name | `Content-Type`. |
| `cacheControl` | `string` | — | `Cache-Control`. |
| `headers` | `Record<string, string>` | — | More response headers. |
| `status` | `number` | `200` | Status of a full reply. |

### `healthcheck(options)`
A plugin with a health endpoint: `app.use(healthcheck({ checks: { db: async () => (await db.query('select 1')) !== null } }))`. Replies `200 { "status": "ok", … }`, or `503` with `"status": "degraded"` when a check returns `false` or throws.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `path` | `string` | `'/health'` | Path of the endpoint. |
| `readyPath` | `string` | — | A second path with the same reply, e.g. `'/ready'`. |
| `version` | `string` | — | Added to the reply. |
| `checks` | `Record<string, () => boolean \| Promise<boolean>>` | — | Named checks of what the app needs. All run at the same time, on every request to the endpoint. |

### `logger(options)`
Logs each request and sends `X-Request-Id`.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `format` | `'pretty' \| 'json'` | `'pretty'` | One readable line, or one JSON object per request. |
| `requestId` | `boolean` | `true` | Add the request ID to the log and to the reply. |
| `skip` | `(ctx, path) => boolean` | — | Requests that are not logged, e.g. `(ctx, path) => path === '/health'`. |
| `onLog` | `(entry) => void` | console | Receives `{ timestamp, method, path, requestId?, ip? }`. |

### `tracing(options)`
Reads and creates W3C trace IDs. `ctx.get('traceId')` and `ctx.get('spanId')` give them to your code. `serverTiming(name?)` is the part that only sends `Server-Timing`.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `serverTiming` | `string \| false` | `'app'` | Name in the `Server-Timing` header; `false` sends none. |
| `exposeTraceparent` | `boolean` | `true` | Send `traceparent` in the reply. |
| `onSpan` | `(span) => void` | — | Called after each request with `{ traceId, spanId, parentSpanId?, traceparent, method, path, status, durationMs }`. |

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

### `bareRpc(target, options)`
`target` is the URL of the server, or the app itself for tests. `bareClient(target, { headers?, fetch?, transformer? })` takes the same, and has `get(path)`, `post(path, …)` and so on instead of one property per path segment.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `headers` | `Record<string, string>` | — | Headers of every request. |
| `fetch` | `typeof fetch` | `fetch` | Your own `fetch`. |
| `transformer` | `{ serialize, deserialize }` | — | Keeps `Date`, `Map`, `Set`, `BigInt` and others: `bareTransformer` or `superjson`. The server must use the same. |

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
| `barejs/edge` | Edge (<!-- AUTO:EDGE_SIZE -->54.2 KB gz<!-- /AUTO:EDGE_SIZE -->) | `BareEdge` (`BareJS`), `EdgeContext` (with Web Crypto signed cookies), `bareAuth`, `createToken`, `basicAuth`, `hasRole`, `revokeToken`, `isTokenRevoked`, `bareClient`, `bareRpc`, `bareTransformer`, `cors`, `csrf`, `securityHeaders`, `rateLimit`, `timeout`, `idempotency`, `circuitBreaker`, `createSingleflight`, `redisStore`, `type SecurityStore`, `healthcheck`, `logger`, `tracing`, `serverTiming`, `html`, `etag` (use `barejs/cache` for `cache()`). Zero `node:*` imports. |
| `barejs/client` | Browser (<!-- AUTO:CLIENT_SIZE -->6.3 KB gz<!-- /AUTO:CLIENT_SIZE -->) | Browser-only typed RPC client (`bareRpc`, `bareClient`, `bareTransformer`) — zero `node:*`, zero server code; supports HTTP-method path segments (`rpc.api.post.comments.get()`, `rpc.api.post('42').get()`, `rpc.api.$('post')({ id: 42 }).get()`). Also published on JSR (`@xarhang/barejs`). |
| `barejs/mcp` | Edge-safe · 0 deps | `mcp(options)` turns the routes into MCP `2025-03-26` tools, with optional resources, prompts and OAuth; `getMcpAuth(ctx)` gives the caller. [Options](#mcpoptions). |
| `barejs/devtools` | Server · 0 deps | `devtools(options)` — dark-mode request inspector, SSE waterfall, p50/p95/p99 latency, replay. Off in production. [Options](#devtoolsoptions). |
| `barejs/workflow` | Edge-safe · 0 deps | `defineWorkflow(name, async (input, step) => ..., options)` — steps that survive a restart. [Options and methods](#defineworkflowname-run-options). |
| `barejs/grpc` | Bun 1.5+, Node 20+ · 0 deps | `grpc(options)`, `defineService(name, methods)`, `createGrpcServer(options)`, `createGrpcClient(target, service, options)`, `createGrpcHealth(options)`, `GrpcHealthStatus`, `createGrpcReflection(services, options)`, `proto`, `toProto`, `GrpcStatus`, `GrpcError` — gRPC server & typed client with its own HTTP/2 (own port, or the port of the app with `samePort`; not on Edge). [Options and methods](#grpcoptions). |
| `barejs/agent` | Edge-safe · 0 deps | `createAgent(options)`, the models `openaiModel` and `anthropicModel`, `toolsFromApp`, `toolsFromMcp`, `tokenBudgetInterceptor`, `toolApprovalInterceptor`. [Options](#createagentoptions). |
| `barejs/memory` | Edge-safe · 0 deps | `createMemory({ driver?, embed?, maxContentLength?, defaultTtlMs? })` → `save(scope, { content, id?, tags?, metadata?, ttlMs? })`, `get(scope, id)`, `update(scope, id, patch)`, `delete(scope, id)`, `link(scope, fromId, toId)`, `list(scope, opts?)`, `search(scope, query, { limit?, tags?, minScore?, includeLinked? })` (returns `{ record, score }[]`) with `scope = { tenantId, userId, namespace? }`; `memoryDriver({ maxRecordsPerScope?, perWorker?, name? })` (shared by the workers of `listenCluster()`), `storeMemoryDriver(BareStore, { prefix?, lock? })` (writes to one scope are serialized across processes), `toMcpTools(memory, resolveScope)`, `toAgentTools(memory, scope)`, `memoryTools(memory, scope)` (the same tools in a neutral form) |
| `barejs/store` | Edge-safe · 0 deps | `memoryStore({ maxEntries?, maxKnownKeys?, perWorker?, name? })` (one store for all workers of `listenCluster()`, with JSON values; `perWorker: true` for a store per worker; at `maxEntries` it drops the least recently used entry, but never an unexpired lock or unfinished workflow: when `maxEntries` of those are held, new ones throw. `idempotency()` with it has the same limits as without a store), `sqliteStore(db, { tableName? })` (single-node disk), `redisClientStore(client, { prefix?: 'bare:' })` (`Bun.redis`, `ioredis`, `node-redis`; atomic; not the same as [`redisStore()`](#redisstoreclient-options)), `upstashStore({ url, token, prefix?: 'bare:', fetchImpl? })` (multi-node/serverless), `d1Store(env.DB, { tableName? })` (Cloudflare Workers; atomic), `kvStore(binding, { prefix? })` (eventually consistent and not atomic: for `cache()` and approximate rate limits; features that need a lock throw) + bridges. Custom stores may add atomic `lock(key, token, ttlMs)` / `unlock(key, token)`. Bridges: `toRateLimitStore()`, `toCacheStore(store, defaultTtlMs = 60_000, maxSize = 10 MB)`, `toIdempotencyStore()`. |
| `barejs/jsx` | Edge-safe · 0 deps | `jsx`, `jsxs`, `Fragment`, `Suspense`, `renderToString`, `renderToReadableStream`, `htmlResponse`, `streamResponse` (auto-merges `class` + `className`). |
| `barejs/webhooks` | Edge-safe · 0 deps | `verifyWebhook(options)`, `sendWebhook(url, payload, options)`, and `signWebhookPayload(payload, secret)`, which returns `{ timestamp, signature, header }` (send `header` as `x-bare-signature`). [Options](#verifywebhookoptions). |
| `barejs/otel` | Edge-safe · 0 deps | `otel(options)` — sends traces as OTLP/HTTP JSON (`v1/traces`) to Grafana, Datadog, Honeycomb or Jaeger; `createOtlpExporter(options)` is the exporter alone. [Options](#oteloptions). |
| `barejs/queue` | Edge-safe · 0 deps | `createQueue<JobMap>(options)` — typed background queue inside the process, with delayed jobs, retries, a dead-letter list and optional storage. [Options](#createqueueoptions). |
| `barejs/metrics` | Edge-safe · 0 deps | `const prom = metrics(options)` — [options](#metricsoptions) — Prometheus exporter (`http_requests_total`, `http_request_duration_seconds`, `http_requests_in_flight`); call `prom.incCounter(name, help, labels?, value?)` and `prom.setGauge(name, help, value, labels?)` on the returned plugin instance. With `listenCluster()`, the page shows the sum of all workers, and gauges get a `worker` label. |
| `barejs/aws-lambda` | Serverless · 0 deps | `awsLambda(app)` / `handle(app)` — API Gateway v1/v2 & ALB, cookies, binary base64. |
| `barejs/cache` | Edge-safe · 0 deps | `cache({ cacheControl?, vary?, ignoreHeaders?, ignoreValues?, cacheName?, cache?, keyGenerator?, wait?, cacheableStatuses? })` — see [what `cache()` stores](guide.md#what-cache-stores). |
| `barejs/etag` | Edge-safe · 0 deps | `etag(options)` — `ETag` and `304 Not Modified` for dynamic replies. [Options](#etagoptions). |
| `barejs/ai` | Edge-safe · 0 deps | `aiStream(fn, { status?: 200, headers? })` (SSE), `aiDataStream(fn, { status?: 200, headers? })` (Vercel AI SDK Data Stream Protocol v1, `x-vercel-ai-data-stream: v1`), both with `async (emit) => { ... }` as `fn`, and `parseOpenAISSE(stream)` with client-disconnect `AbortSignal`. `AiUsage` uses `{ promptTokens?, completionTokens?, totalTokens? }`. |
| `barejs/ssg` | Build-time · 0 deps | `toSSG(app, { dir?, routes?, dirIndex?, fs?, origin? })` — Build-time Static Site Generator with fail-closed path-traversal guard. |
| `barejs/html` | Edge-safe · 0 deps | `` html`...` ``, `raw(str)`, `escapeHtml(str)`, `.toResponse()`. |
| `barejs/cloudflare-pages` | Edge · 0 deps | `cloudflarePages(app)` / `handle(app)` — Cloudflare Pages Functions `onRequest` adapter. |
| `barejs/netlify` | Edge · 0 deps | `netlify(app)` / `handle(app)` — Netlify Functions v2 adapter. |
| `barejs/vercel` | Edge · 0 deps | `vercel(app)` / `handle(app)` — Vercel Functions & Edge Runtime Web Fetch adapter (`GET`/`POST`/... or `{ fetch }`). `ctx.ip` is the address that Vercel reports, and `ctx.env` holds `process.env`. Only for Vercel: elsewhere a client could set these headers. |

### `mcp(options)`
Mount it **after** the routes, so that it sees all of them. A tool is named `detail.operationId`, or `${method}_${path}` with `:id` as `by_id` and `*` as `wildcard`: `DELETE /orders/:id` is `delete_orders_by_id`.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `path` | `string` | `'/mcp'` | Path of the endpoint. |
| `name` | `string` | `'barejs-mcp'` | Server name for the client. |
| `version` | `string` | `'1.0.0'` | Server version for the client. |
| `expose` | `'all' \| 'annotated'` | `'all'` | `'annotated'` offers only routes with `detail: { mcp: true }`. A route with `detail: { mcp: false }` is never offered. |
| `include` | `(route: { method, path }) => boolean` | — | Return `false` to hide a route. |
| `exclude` | `string[]` | the MCP path, `/docs`, `/__bare`, `/health` | More path prefixes to hide. |
| `maxTools` | `number` | — | Largest number of routes that become tools. Your own `tools` do not count. |
| `forwardHeaders` | `string[]` | — | Request headers that tool calls pass to the route, e.g. `['authorization']`. |
| `allowedOrigins` | `string[]` | — | Browser origins that may call the endpoint (`'*'` for any). Clients without an `Origin` header are always allowed. Without `auth`, `GET` lists the tools, resources and prompts only for `localhost`, an IP address or a host in this list. |
| `tools` | `McpCustomTool[]` | — | Tools that are not routes. |
| `resources` | `McpResource[]` | — | Resources for `resources/list` and `resources/read`. |
| `prompts` | `McpPrompt[]` | — | Prompts for `prompts/list` and `prompts/get`. |
| `maxBodyBytes` | `number` | `1_048_576` | Largest request body. |
| `maxDepth` | `number` | `1` | How deep a tool call may call the MCP endpoint again. |
| `auth` | `McpAuthOptions` | — | OAuth 2.1, see below. Without it the endpoint is open to everyone who can reach it. |

#### The `auth` option of `mcp()`
| Field of `auth` | Default | Description |
| :--- | :--- | :--- |
| `resource` | — (required) | Full URL of the endpoint, e.g. `https://api.example.com/mcp`. |
| `authorizationServers` | — (required) | URLs of the servers that issue the tokens. |
| `verifyToken` | — (required) | `(token, ctx) => principal`. Return `null` or throw to refuse the token with `401`. |
| `requiredScopes` | — | Scopes that every request needs. |
| `toolScopes` | — | More scopes for single tools: `{ delete_orders_by_id: ['orders:write'] }`. |
| `scopesSupported` | — | Scopes that the metadata document lists. |
| `resourceDocumentation` | — | URL of your documentation in the metadata document. |
| `protectDiscovery` | `false` | Also ask for a token on `GET <path>`. |

### `devtools(options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `path` | `string` | `'/__bare'` | Path of the page. |
| `enabled` | `boolean` | `false` in production and on edge runtimes that do not set `NODE_ENV`, else `true` | Turns it on or off. |
| `maxEntries` | `number` | `200` | Requests that are kept. |
| `redactHeaders` | `string[]` | — | More headers whose value is hidden. Headers that DevTools does not know are always hidden. |
| `showHeaders` | `string[]` | — | Unknown headers whose value is shown. |
| `allowReplay` | `boolean` | `true` | Offer a button that sends a request again inside the app. |
| `allowedHosts` | `string[]` | — | Names under which it may be opened, besides `localhost` and IP addresses, e.g. `['myapp.local']`. `'.example.dev'` also allows the names below it, `'*'` any. |

### `defineWorkflow(name, run, options)`
Inside `run(input, step)`: `step.run(id, fn)`, `step.sleep(id, ms)`, `step.waitForEvent(id, eventName)`. On the workflow: `start()`, `resume()`, `resumeDue()`, `sendEvent(runId, event, payload, { bufferIfNotFound? })`, and `status(runId)`, which returns `{ runId, name, status, input, output, error, waitingFor, wakeAt }` (the result is in `output`).

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `store` | `BareStore` | `memoryStore()` | Use `sqliteStore()`, `upstashStore()` or `d1Store()` to survive a restart. |
| `ttlMs` | `number` | 7 days | How long the state of a run is kept. |
| `suspendOnSleep` | `boolean` | `false` | `step.sleep()` ends the run with the status `waiting`. Call `resumeDue()` later, for example from a cron job. Needed on serverless. |
| `lockTtlMs` | `number` | `30_000` | How long the lock of a run holds without renewal. `0` turns the lock between processes off. |
| `lockRetryMs` | `number` | `25` | Pause between two tries to get the lock. |
| `lockTimeoutMs` | `number` | `5000` | How long to try before an error. |

### `createQueue(options)`
Methods: `process(name, handler)`, `enqueue(name, data, { delayMs?, retries?, id? })`, `restore({ claimLockMs? })`, `drain()`, `stop()`. A job that was running when the process stopped runs again after `restore()`, so a handler must be safe to repeat.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `concurrency` | `number` | `4` | Jobs at the same time. |
| `retries` | `number` | `3` | Tries after the first failure. |
| `backoffMs` | `number` | `100` | Pause before the first retry. It doubles each time. |
| `maxBackoffMs` | `number` | `30_000` | Longest pause. |
| `maxQueueSize` | `number` | `10_000` | Waiting jobs. `enqueue()` throws when it is full. |
| `onDeadLetter` | `(job) => void` | — | Called when a job failed for the last time. |
| `store` | `BareStore` | — | Keeps jobs over a restart. Call `await queue.restore()` at the start. |
| `storeKey` | `string` | `'bare:queue'` | Start of the keys in `store`. Workers of `listenCluster()` separate their jobs under one key. With several machines, use one key per machine, or a queue such as BullMQ, QStash or SQS. |

### `verifyWebhook(options)`
Middleware that replies `401` when the signature is missing or wrong.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `secret` | `string \| string[]` | — (required) | Shared secret. A list accepts each of them, for a change without downtime. |
| `header` | `string` | `'x-bare-signature'` | Header with the signature, e.g. `'stripe-signature'` or `'x-hub-signature-256'`. |
| `format` | `'timestamped' \| 'sha256-prefix' \| 'hex'` | `'timestamped'`, or `'sha256-prefix'` for the GitHub header | `t=…,v1=…` (Stripe, BareJS), `sha256=…` (GitHub), or only the hex digits. |
| `toleranceSec` | `number` | `300` | Greatest age of a `timestamped` signature. |
| `maxBytes` | `number` | `1_048_576` | Largest body. |
| `parseJson` | `boolean` | `true` | Put the parsed JSON in `ctx.body`. |

### `sendWebhook(url, payload, options)`
Signs and sends a webhook. Returns `{ ok, status, attempts }`; `status` is `0` when there was no reply. Network errors, `429` and `5xx` are tried again. An address in a private network makes it throw.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `secret` | `string` | — (required) | Shared secret. |
| `header` | `string` | `'x-bare-signature'` | Header with the signature. |
| `headers` | `Record<string, string>` | — | More request headers. |
| `retries` | `number` | `3` | Tries after the first. |
| `backoffMs` | `number` | `200` | Pause before the first retry. It doubles each time. |
| `timeoutMs` | `number` | `10_000` | Time limit of one try, at least 100. |
| `allowRedirects` | `boolean` | `false` | Follow redirects. |
| `allowPrivateIps` | `boolean` | `false`, but `true` with `fetchImpl` | Allow `localhost` and private addresses, for example in development. Keep it off when users can enter the URL. |
| `fetchImpl` | `typeof fetch` | — | Your own `fetch`, for tests. |

### `etag(options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `weak` | `boolean` | `true` | `false` sends a strong `ETag` (SHA-256). |
| `maxSize` | `number` | 10 MB | Larger replies get no `ETag`. |
| `retainedHeaders` | `string[]` | `cache-control`, `content-location`, `date`, `etag`, `expires`, `vary` and three CORS headers | Headers that a `304` keeps. A list of your own replaces the default. |

### `otel(options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `url` | `string` | — (required) | Address for the traces, ending in `/v1/traces`. |
| `serviceName` | `string` | `'barejs-service'` | Name of your service. |
| `serviceVersion` | `string` | — | Version of your service. |
| `headers` | `Record<string, string>` | — | Headers for the collector, such as `authorization`. |
| `batchSize` | `number` | `32` | Spans that start an export. Up to 2048 wait while exports are slow; newer ones are then dropped. |
| `flushIntervalMs` | `number` | `5000` | Also export after this time. `0` turns that off. |
| `setResponseHeader` | `boolean` | `true` | Send `traceparent` in the reply. Not an option of `createOtlpExporter()`. |
| `onError` | `(err) => void` | — | Called when an export fails. Without it, failures are silent. |
| `fetchImpl` | `typeof fetch` | `fetch` | Your own `fetch`, for tests. |

`createOtlpExporter({ url, serviceName?, serviceVersion?, headers?, batchSize?, flushIntervalMs?, onError?, fetchImpl? })` returns the exporter alone, with `record(span)`, `flush()` and `stop()`: `tracing({ onSpan: (span) => exporter.record(span) })`.

### `metrics(options)`
Takes the options, or only the path as text.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `path` | `string` | `'/metrics'` | Path of the page. Everyone who reaches it can read it, so do not make it public. |
| `prefix` | `string` | `'barejs_'` | Start of the metric names. |
| `buckets` | `number[]` | `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]` | Steps of the latency histogram in seconds. |
| `maxRoutes` | `number` | `200` | Different path labels besides the registered routes. The rest is counted as `/__other__`. |

### `createAgent(options)`
Methods: `.run(input, { signal?, context?, history?, onEvent? })`, `.stream(input, { format?: 'sse' | 'vercel' })`, `.asWorkflow(name, workflowOptions?)`.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `model` | `AgentModel` | — (required) | `openaiModel(...)` or `anthropicModel(...)`, both with `{ apiKey, model, baseUrl?, headers?, fetchImpl? }`. `openaiModel` with `baseUrl` also works with OpenRouter, Groq, Ollama and others. |
| `tools` | `AgentTool[]` | — | `{ name, description, inputSchema, execute }`, or the result of `toolsFromApp()` or `toolsFromMcp()`. |
| `system` | `string` | — | System prompt. |
| `interceptors` | `AgentInterceptor[]` | — | Hooks around each step, such as `tokenBudgetInterceptor` and `toolApprovalInterceptor`. |
| `maxSteps` | `number` | `10` | Calls of the model per run. |
| `maxToolCallsPerStep` | `number` | `32` | Tool calls that one step may make. |
| `maxToolResultChars` | `number` | `32_000` | A longer tool result is cut. |

`toolsFromApp(app, { path?, headers?, filter?, exclude?, maxTools? })` offers the routes of an app as tools, and `toolsFromMcp(url, { headers?, filter?, exclude?, maxTools?, signal?, fetchImpl? })` those of an MCP server. `headers` are sent with each call; `filter`, `exclude` and `maxTools` limit the list.

### `grpc(options)`
Exported from `barejs/grpc`. Zero-dependency companion gRPC server plugin with its own HTTP/2 (Bun 1.5+, Node.js 20+; not included in `barejs/edge`). Runs on a separate port alongside `app.listen()`, or on the same port with `samePort: true`; `await app.listen()` waits for that port too and rejects when it is taken. Middleware registered before `app.use(grpc(...))` executes on every call (`ctx.user` reaches handlers; HTTP `401`/`403`/`429` map to `UNAUTHENTICATED`/`PERMISSION_DENIED`/`RESOURCE_EXHAUSTED`; `csrf()` is bypassed via an internal gate symbol).

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `port` | `number` | required without `samePort` | Dedicated TCP port for the HTTP/2 gRPC server (`0` for ephemeral port). |
| `samePort` | `boolean` | `false` | Answers gRPC on the port of `app.listen()`. The address, `reusePort` and TLS are then those of the app, so `port`, `host`, `reusePort` and `tls` cannot be set here. See [One port for HTTP and gRPC](#grpc-same-port). |
| `services` | `GrpcService[] \| Record<string, GrpcServiceDefinition>` | required | Services declared with `defineService(name, methods)` or a service map. |
| `host` | `string` | `app.listen()` host | Hostname or IP to bind. |
| `reusePort` | `boolean` | `app.listen()` value | Enable `SO_REUSEPORT` for multi-worker port sharing. |
| `tls` | `GrpcTlsOptions` | — | Optional TLS settings `{ key, cert, ca? }` for HTTP/2 over TLS (`h2` ALPN). |
| `maxMessageBytes` | `number` | `4 * 1024 * 1024` | Maximum gRPC message payload size in bytes (`DEFAULT_MAX_MESSAGE_BYTES`). Checked from the 5-byte frame header before buffering. |
| `maxDepth` | `number` | `32` | Maximum nesting depth when decoding Proto3 messages (`DEFAULT_MAX_PROTO_DEPTH`). |
| `maxConcurrentStreams` | `number` | `100` | Maximum concurrent HTTP/2 streams per connection. |
| `maxSessionMemory` | `number` | `10 * 1024 * 1024` | Maximum memory allocated per HTTP/2 session. |
| `maxHeaderListPairs` | `number` | `128` | Maximum header pairs accepted per request. |
| `maxHeaderListBytes` | `number` | `16384` | Maximum total header list size in bytes per request. |
| `maxRstPerSecond` | `number` | `100` | Maximum `RST_STREAM` resets per second per connection before closing (Rapid Reset mitigation). |
| `defaultTimeoutMs` | `number` | — | Default call timeout in milliseconds when `grpc-timeout` is absent. |
| `drainTimeoutMs` | `number` | `5000` | Graceful `app.stop()` drain wait in milliseconds before aborting active calls. |
| `compression` | `'none' \| 'gzip'` | `'none'` | Optional message compression. When `'gzip'`, validates `grpc-encoding` and bounds decompressed payloads by `maxMessageBytes`. |
| `health` | `boolean \| GrpcHealthController` | — | Enable standard `grpc.health.v1.Health` (`true` for automatic status tracking, or pass `createGrpcHealth()`). Shutdown marks services `NOT_SERVING`. |
| `reflection` | `boolean` | `false` | Enable standard `grpc.reflection.v1` and `v1alpha` Server Reflection services. |
| `interceptors` | `GrpcServerInterceptor[]` | — | Optional gRPC-level interceptors executed after BareJS middleware. |

<a id="grpc-same-port"></a>
#### One port for HTTP and gRPC

<!-- docs-run: skip gRPC needs a real port and Bun 1.5 -->
```ts
import { BareJS } from 'barejs';
import { defineService, grpc, proto } from 'barejs/grpc';

const Order = proto.message({ id: proto.int32(1), item: proto.string(2) }, 'Order');
const orders = defineService('shop.Orders', {
  Get: { request: Order, response: Order, handler: (order) => ({ id: order.id, item: 'tea' }) }
});

const app = new BareJS();
app.get('/', () => 'Hello over HTTP');
app.use(grpc({ samePort: true, services: [orders] }));
app.listen(3000);
```

BareJS looks at the first bytes of each connection. Without TLS, HTTP/2 goes to gRPC and HTTP/1.1 to the app. With TLS (`app.listen(port, host, reusePort, { tls })`), a client that offers only `h2` goes to gRPC, as gRPC clients do, and a client that also offers `http/1.1` goes to the app, as browsers do. Routes, WebSockets, `ctx.ip`, `listenCluster()` and `stop()` work as before.

- **Node.js**: `node:http` answers the app, also when uWebSockets.js is installed. `engine: 'uws'` throws, because uWebSockets.js cannot share its port.
- **Bun**: `Bun.serve()` cannot send what ends a gRPC call, so BareJS listens on the port itself and passes HTTP on to `Bun.serve()` inside the process. Each HTTP request takes a few microseconds more. When your app answers a very large number of small HTTP requests, give gRPC its own `port`.
- An HTTP client that speaks only HTTP/2 (`http2: true` without TLS, or TLS without `http/1.1`) reaches gRPC, not the app. `http3: true` throws.

A proxy can also give the outside one port, while the app has two. With nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
}
location /shop.Orders/ { # The name of the service
  grpc_pass grpc://127.0.0.1:50051;
  grpc_set_header X-Forwarded-For $remote_addr;
}
```

The server block needs HTTP/2 (`http2 on;`). Set `app.trustProxy([...])` to the address of the proxy, and `ctx.ip` is the client in both. In Kubernetes, a second Ingress for the path `/shop.Orders/` with the annotation `nginx.ingress.kubernetes.io/backend-protocol: "GRPC"` does the same with ingress-nginx.

### `createGrpcServer(options)`
Exported from `barejs/grpc`. Low-level standalone gRPC server with its own HTTP/2 (Bun 1.5+, Node.js 20+). Accepts the same limit/timeout options as `grpc()` plus `authorize` and `shutdownSignal`.
Methods: `.use(interceptor)`, `.service(name, definition)`, `.toProto(packageName?)`, `.listen(port, { host?, reusePort?, tls? })`, `.stop(timeoutMs?)`.
Call kinds in a service definition: `'unary'` (default), `'server-stream'`, `'client-stream'`, `'bidi-stream'`.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `maxMessageBytes` | `number` | `4 * 1024 * 1024` | Maximum gRPC message payload size in bytes (`DEFAULT_MAX_MESSAGE_BYTES`). Larger frames fail with `RESOURCE_EXHAUSTED`. |
| `maxDepth` | `number` | `32` | Maximum nesting depth when decoding Proto3 messages (`DEFAULT_MAX_PROTO_DEPTH`). |
| `maxConcurrentStreams` | `number` | `100` | Maximum concurrent HTTP/2 streams per connection. |
| `maxSessionMemory` | `number` | `10 * 1024 * 1024` | Maximum memory allocated per HTTP/2 session. |
| `maxHeaderListPairs` | `number` | `128` | Maximum header pairs accepted per request. |
| `maxHeaderListBytes` | `number` | `16384` | Maximum total header list size in bytes per request. |
| `maxRstPerSecond` | `number` | `100` | Maximum `RST_STREAM` resets per second per connection before closing. |
| `defaultTimeoutMs` | `number` | — | Default call timeout in milliseconds when `grpc-timeout` is absent. |
| `drainTimeoutMs` | `number` | `5000` | Graceful shutdown wait in milliseconds before cutting active calls. |
| `compression` | `'none' \| 'gzip'` | `'none'` | Optional message compression (`'gzip'` bounds decompressed size by `maxMessageBytes`). |
| `health` | `boolean \| GrpcHealthController` | — | Enable standard `grpc.health.v1.Health` (`true` or a `createGrpcHealth()` controller). |
| `reflection` | `boolean` | `false` | Enable standard `grpc.reflection.v1` and `v1alpha` Server Reflection services. |
| `authorize` | `(req) => GrpcAuthorizeResult` | — | Optional authorization gate run before body decoding or handler execution. |
| `shutdownSignal` | `() => AbortSignal \| undefined` | — | Optional getter exposing the host app's `shutdownSignal`. |

`listen(port, { host?, reusePort?, tls? })` accepts `host` (default `'0.0.0.0'`), `reusePort` (default `false`), and `tls: { key, cert, ca? }` for HTTP/2 over TLS (`h2` ALPN).

### `createGrpcClient(target, service, options)`
Exported from `barejs/grpc`. Strongly-typed, zero-dependency gRPC client over `node:http2` (Bun 1.5+, Node.js 20+) supporting unary, server-stream, client-stream, and bidi-stream calls. Accepts any `defineService()` value or `{ name, methods: { Method: { kind?, request, response } } }`.
Each method takes optional per-call `{ timeoutMs?, metadata?, signal? }` (`GrpcCallOptions`). `await client.close(timeoutMs = 5000)` waits for open calls for up to that time, then cancels them (`CANCELLED`) and closes the HTTP/2 session. A stream takes in no more than 16 messages or `maxMessageBytes` ahead of the app, and leaving its `for await` loop cancels the call.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `timeoutMs` | `number` | — | Default call timeout in milliseconds (sent as `grpc-timeout`). |
| `metadata` | `GrpcMetadata` | — | Default metadata headers sent with every call. |
| `maxMessageBytes` | `number` | `4 * 1024 * 1024` | Maximum encoded/decompressed message size in bytes. |
| `maxDepth` | `number` | `32` | Maximum nesting depth when decoding Proto3 messages. |
| `compression` | `'none' \| 'gzip'` | `'none'` | Optional request compression (`'gzip'` compresses payloads >= 128 bytes when smaller). |
| `tls` | `GrpcClientTlsOptions` | — | Optional TLS settings `{ ca?, key?, cert?, rejectUnauthorized?, servername? }` for `https://` targets. |

### `createGrpcHealth(options)`
Exported from `barejs/grpc`. Creates a standard `grpc.health.v1.Health` service (`Check`, `Watch`, `List`) compatible with Kubernetes, Envoy, Cloud Run, and `grpc-go/health`. Pass it to `grpc({ health, services })` or directly in `services: [health]`.
Methods: `setStatus(service, status)`, `getStatus(service?)`, `clearStatus(service)`, `shutdown()` (all `NOT_SERVING`), `resume()` (gives back the statuses from before `shutdown()`). A server calls `shutdown()` when its last listener stops, and `resume()` when it listens again.
Status values in `GrpcHealthStatus`: `UNKNOWN` (`0`), `SERVING` (`1`), `NOT_SERVING` (`2`), `SERVICE_UNKNOWN` (`3`).

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `initialStatus` | `GrpcHealthStatusCode` | `GrpcHealthStatus.SERVING` | Initial status for the overall server entry `""`. |
| `services` | `Record<string, GrpcHealthStatusCode>` | — | Optional initial per-service status map. |
| `maxListServices` | `number` | `100` | Maximum number of tracked services before `List` returns `RESOURCE_EXHAUSTED`. |

### `createGrpcReflection(services, options)`
Exported from `barejs/grpc`. Creates a standard `grpc.reflection.v1.ServerReflection` (or `v1alpha`) service that serves encoded `google.protobuf.FileDescriptorProto` descriptors derived from your TypeScript codecs. Prefer `reflection: true` on `grpc()` / `createGrpcServer()` to register both `v1` and `v1alpha` automatically.

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `version` | `'v1' \| 'v1alpha'` | `'v1'` | Reflection service version to expose. |

Helpers exported from `barejs/grpc`: `defineService(name, methods)`, `assertGrpcRuntime()`, `httpStatusToGrpcStatus(status)`, `GrpcStatus` (all 17 status codes `0..16`), `GrpcHealthStatus`, `GrpcError`, `proto` (`int32`, `int64`, `uint32`, `uint64`, `sint32`, `sint64`, `fixed32`, `fixed64`, `sfixed32`, `sfixed64`, `float`, `double`, `bool`, `string`, `bytes`, `enum`, `nested`, `optional`, `repeated`, `map`, `message`; explicit field numbers `1..536870911`, excluding `19000..19999`; `codec.decode(bytes, { maxDepth? })`), `toProto(services, packageName?)`, `DEFAULT_MAX_MESSAGE_BYTES`, `DEFAULT_MAX_PROTO_DEPTH`, `frameGrpcMessage(payload, compressed?)`, `createGrpcFrameDecoder(maxMessageBytes, onFrame, { allowCompressed? })`, `parseGrpcTimeout(header)`, `formatGrpcTimeout(ms)`, `encodeGrpcMessage(message)`, and `decodeGrpcMessage(value)`.

---

## 6. Performance & Environment Configuration

| Variable / File | Default | Description |
| :--- | :--- | :--- |
| `bare.config.ts` | Optional | Port and password hashing, see below. |
| `NODE_ENV` | `development` | Set to `production` to mask 500 stack traces, disable the startup banner, enable `staticFile` metadata caching and auto-disable `barejs/devtools`. |

`bare.config.ts` (or `.js`, `.mjs`) lies in the folder where you start the app. All fields are optional; these are the defaults:

```typescript
export default {
  port: 3000, // for app.listen() without a port
  hash: {
    algorithm: 'argon2id', // or 'bcrypt'
    memoryCost: 65536, // KB
    timeCost: 2
  }
};
```

Bun has both algorithms. On Node.js and Deno, install `@node-rs/argon2` for Argon2id or `bcryptjs` for bcrypt. Without `@node-rs/argon2`, `Hash.make()` uses scrypt with fixed settings.
