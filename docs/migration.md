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
| Error middleware | `app.use((err, req, res, next) => ...)` | `app.onError((err, ctx) => { const s = err.status \|\| 500; return ctx.problem(s, s >= 500 && process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message); })` |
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

const app = new BareJS()
  .post('/api/tasks', {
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

### Pre-1.0 Stability Status (`0.91.x`)

BareJS is currently in **active pre-1.0 (`0.91.x`)** development (production-capable core, evolving public surface):

- **Patch releases (`0.91.x`):** Bug fixes, security hardening, and performance improvements. A fix can change behaviour before `v1.0.0`; such changes are listed under "Breaking Changes" or "Security" in `CHANGELOG.md`. `0.3.12` is one of these: see [Upgrading to 0.3.12](#upgrading-to-0312).
- **Minor releases (`0.x.0`):** May introduce breaking changes or remove previously `@deprecated` aliases, always documented with migration steps in `CHANGELOG.md` and this guide.
- **Full SemVer stability guarantee:** Begins at `v1.0.0`.
- **Verification baseline:** Every release is tested on **Bun**, **Node.js 22 & 24**, and **Deno 2.x**.

### Known Caveats & Production Trade-Offs

- **`Context` after the reply:** a `Context` belongs to one request and is never reused. Changes made after the reply have no effect, and request data may be gone, so read what a background task needs before you return.
- **In-Process Defaults vs Multi-Pod Deployments:** Default stores for `rateLimit()`, `idempotency()`, `memoryStore()`, and `barejs/queue` are **in memory**, and the workers of `listenCluster()` [share them](guide.md#what-the-workers-share). For several machines or Kubernetes pods, configure a shared store (`redisStore()` from `'barejs'`, `upstashStore()` or `d1Store(env.DB)` from `'barejs/store'`, or an external queue such as BullMQ / SQS).
- **`uWebSockets.js` Accelerator (`barejs/node`):** Optional acceleration requires Node.js `>= 22` and `uWebSockets.js` 20.70 or later, which is not on npm: `npm install uNetworking/uWebSockets.js#v20.72.0`. `UwsContext.text()` sets `content-type: text/plain; charset=utf-8` by default, and handlers referencing unsupported `Context` APIs (e.g., cookies, `defer`, `sse`, `upload`) automatically fall back to Tier-2 `app.fetch()`.
- **WebSocket clients behind auth middleware:** Middleware registered before `app.ws()` runs on the upgrade request, and browsers cannot set `Authorization` on a WebSocket. Authenticate sockets with a cookie or a query token, or register public sockets before the auth middleware.
- **Edge & Serverless (`barejs/edge`):** Ships zero `node:*` imports. Node-only features (`Hash` Argon2id/scrypt, `file()`, `staticFile()`, native `tls`, WebSocket server) are unavailable on Edge runtimes. On `EdgeContext`, `ctx.setCookie(name, value, { secret })` returns a `Promise` when signing via Web Crypto — always `await ctx.setCookie(...)` in Edge/cross-runtime code.
- **Synthetic `app.fetch(new Request(...))` vs Live HTTP Framing:** When calling `app.fetch(new Request(...))` directly (tests, micro-benchmarks, Edge), BareJS enforces streaming byte-limit checking via `readBodyWithLimit()` to guard against forged `Content-Length` OOM DoS. Over real HTTP drivers (`Bun.serve`, `nodeDriver`, `uWebSockets.js`), BareJS enables its internal `TRUSTED_FRAMING` fast-path for `Content-Length <= maxBodySize` without `Transfer-Encoding`.

### Upgrading from 0.90

These apps need a change:

- **`ctx.sse()` and generators on a route with a `response` schema** send only the fields that the schema names, and an event that does not match ends the stream. Add the missing fields to the schema, or leave the schema out.
- **`devtools()` under a host name** other than `localhost` answers `403`. Name the host: `devtools({ allowedHosts: ['dev.example.com'] })`. IP addresses work as before.
- **`mcp()` without `auth`**: `GET /mcp` under a host name other than `localhost` no longer lists the tools. Add the origin to `allowedOrigins`. IP addresses work as before.

### Upgrading from 0.3.17

The version after 0.3.17 is 0.90.0, because npm still blocks 0.4.0 to 0.12.0, which an earlier owner of the package name used. `^0.3.17` does not reach it: write `^0.91.0` in `package.json`.

These apps need a change:

- **A limit that is not a number throws when the app starts**, for example `rateLimit({ max: Number(process.env.MAX) })` without `MAX`. Such a limit did not exist before. Set the variable, or give a default: `Number(process.env.MAX ?? 100)`.
- **Several `response` schemas on one route all count.** A reply that fits only the first one now gets `500`, and fields that a later schema leaves out are removed.
- **`ctx.uploadStream()`**: read or cancel each file before you ask for the next part. A file that is read in the background ends with an error, unless it had already arrived in full.
- **`barejs/edge`**: a route without a handler throws when it is added.

### Upgrading from 0.3.16

**`barejs/edge`: put `use()` before the routes that it must cover.** `app.use()` now covers only the routes that come after it, also inside `group()`, as `barejs` always did. Before, it covered every route of the app. If a login check stands below some routes of an edge app, move it above them, or those routes are open:

```typescript
import { BareJS } from 'barejs/edge';

const app = new BareJS()
  .get('/public', () => 'open to all')
  .use((ctx, next) => (ctx.req.headers.has('authorization') ? next() : ctx.status(401).text('Log in first')))
  .get('/private', () => 'only after the check');
```

`ctx.jsonBody()` answers malformed JSON with `400 Malformed JSON payload`, as routes with a `body` schema and `barejs/edge` do. It returned `null` before. An app that checks for `null` to send a reply of its own passes `false`:

```typescript
app.post('/import', async (ctx) => {
  const body = await ctx.jsonBody(1_048_576, false); // null when the JSON is wrong, as before
  if (!body) return ctx.problem(422, 'Send valid JSON');
  return { imported: body };
});
```

An empty body, and a body that is not sent as JSON, still give `null`.

`ctx.setCookie()` throws when the name, path or domain has a character that a cookie cannot have: a control character, a letter outside ASCII, `;`, and in a name also a space or `=`. `barejs/edge` left these out before. Percent-encode a path in another language, and use the ASCII form of a domain (`xn--…`). Values may still hold any text.

In JSX, a `style` property is left out when its value would end its own declaration. Write each declaration as its own property:

```typescript
const before = { color: 'red; margin: 0' }; // color is left out now
const after = { color: 'red', margin: 0 };
```

`app.useLog()` prints the path without the query.

### Upgrading to 0.3.12

`0.3.12` fixes security problems in most modules, so upgrade even if some of these changes affect you.

| If you use | What changed | What to do |
| :--- | :--- | :--- |
| Middleware in an array, or a value that may be `undefined` | Throws at startup | Spread the array: `app.get('/x', ...auth, handler)` |
| Signed cookies | Cookies signed by an older version are not accepted | Nothing; users sign in once more |
| An empty cookie secret, `hasRole(undefined)`, or edge `basicAuth()` without credentials | Throws | Set the value |
| `cors({ origin })` with an async function | Throws | Return a boolean |
| `cache()` for requests with an API key or a header that BareJS does not know | Not cached | Add the header to `vary` if the response depends on it, else to `ignoreHeaders` |
| `cache()` on a route whose handler reads a header, `ctx.ip`, `ctx.user` or a value from middleware such as `derive()` | The response is not stored, and one console warning says why | Add the header to `vary` or the value to `keyGenerator`; list shared values such as `db` in `ignoreValues` |
| `cache()` with state kept outside `ctx` (module variables, `AsyncLocalStorage`) | `cache()` cannot see it in production | Keep it on `ctx`, or put it in `keyGenerator` |
| `compress()` or `etag()` on a body that takes more than 1 second | Sent without compression or `ETag` | Nothing |
| A proxy that builds `new Response(r.body, { headers: r.headers })` from `fetch()` | Only a returned `fetch()` response is repaired | Delete `content-encoding` and `content-length` ([recipe](cookbook.md#9-proxy-another-server)) |
| `fetch(url, { decompress: false })` on Bun from a server that sends `deflate` without its zlib header | The reply loses `Content-Encoding` | Send `Accept-Encoding: gzip, br` to that server |
| `idempotency()` | Ignores `GET` and other safe methods; another query string answers `422`; other cookies or unknown headers answer `409 IDEMPOTENCY_SCOPE_MISMATCH` | Use a new key for a new operation. Set `scopeCookies`, `keyScope` or `ignoreHeaders` if headers change between retries |
| `idempotency()` with large or many responses | A response over 10 MB, one dropped from the 64 MB total or past `maxKeys` (10,000), or one that could not be saved answers a retry with `409`. The request does not run again | Raise `maxSize`, `maxBytes` or `maxKeys` if you need replays |
| `idempotency()` without `store` and a long `ttlMs` | Past 1,000,000 unexpired keys, or 500,000 of one caller or address, new keys get `503` | Set `trustProxy` behind a proxy, else all clients count as one address. Raise `maxKnownKeys`, lower `ttlMs`, or pass a `store` |
| `memoryStore()` as the store of workflows or locks | Throws when `maxEntries` (10,000) of them have not expired. Before, the oldest was forgotten, and could run twice | Raise `maxEntries`, or use another store |
| `memoryStore()` as the store of `idempotency()` | Has the limits of `idempotency()` without a store. Its entries are not in `store.keys()` | Nothing |
| `response` with a union in which one branch accepts any fields (`Type.Any()`, a record) and another names them | Fields that only the first accepts are removed, unless the value fits it without undeclared fields. A `oneOf` that then fits several branches answers `500` | Name the fields that clients need |
| `revokeToken()` | Throws past 1,000,000 unexpired tokens. Before, the oldest of 10,000 became valid again | Pass a `revocationStore` |
| A limit from `Number(process.env.X)` in `rateLimit()`, `createQueue()`, `sendWebhook()`, `createAgent()` or `tokenBudgetInterceptor()` | `NaN` throws | Set the variable or give a default |
| A bare schema as a route argument: `app.post('/x', Z.object({...}), handler)` | Throws at startup. Before, it was ignored and nothing was checked | Pass `z(schema)` or `{ body: schema }` |
| A route without a handler, `BareEdge.use(undefined)`, `tls` without a key (Bun), a secret that is not a non-empty string | Throws | Pass the value |
| `ctx.ip` compared with `127.0.0.1` | An unknown peer address is `0.0.0.0` | Do not treat an unknown address as local |
| `bareAuth()` with an empty or missing secret, or a `Buffer` or `CryptoKey` as `secret` | Throws at startup instead of answering `401` | Await the secret and pass a string; use `publicKey` for a `CryptoKey` |
| uWebSockets.js older than 20.70 | Not used, because it allows request smuggling: `node:http` serves with a warning, and `engine: 'uws'` throws | `npm install uNetworking/uWebSockets.js#v20.72.0` |
| Bun older than 1.4.4 | Not supported: `listen()` warns, because its HTTP server has known problems, some of them security problems | `bun upgrade` |
| `ws.send()` results on uWebSockets.js | Positive: sent, `-1`: queued, `0`: dropped (was `1`, `0`, `2`) | Change code that compares the number |
| `ctx.send()` on `BareEdge` | `status` is `'success'` or `'error'`, not the number | Read the HTTP status instead |
| Mounted apps with `onResponse()` or `onError()` | The hooks now run for the routes of that app | Remove a hook that you do not want there |
| `group()` with `onRequest()` | The hook runs after the middleware of the parent | Register it on the parent to run it first |
| `onError` that returns a plain object | The status is `err.status`, not always `500` | Call `ctx.status()` to choose another |
| `rpc()` notifications and `undefined` results | A failed notification gets no answer; `undefined` is `result: null` | Nothing |
| JSON Schema with an unsupported keyword or an unresolvable `$ref` | Throws at startup | Change the schema |
| `response` or `stripUnknown` with undeclared fields inside unions, tuples or deep data | The fields are removed; data nested too deep is refused | Declare the fields that clients need |
| Sub-apps with `onRequest` hooks | The hooks now run after mounting | Remove a hook that you do not want there |
| `new BareJS({ poolSize })`, `normalizePoolSize()` or `BARE_DEBUG_UAF` | Removed: a `Context` is never reused. A `poolSize` that is still passed has no effect | Remove them |
| A path check on the original url with repeated slashes | `ctx.req.url` of `//admin` is now `/admin` on `BareJS`, as it was on `BareEdge` | Nothing |
| WebSocket clients that do not read (Node.js) | Disconnected at 16 MB of unsent data | Check the result of `ws.send()` |
| SSE clients that do not read | Disconnected at 16 MB of unsent data | Nothing |
| `file()` with a dotfile | Answers `404` | Serve it with your own route |
| `devtools()` on Workers | Off by default | Pass `enabled: true` behind your own auth |
| `devtools()` with your own headers | Unknown headers are shown as `[REDACTED]` | List safe ones in `showHeaders` |
| `listenCluster()` with `rateLimit()`, `idempotency()`, `revokeToken()`, `memoryStore()` or `memoryDriver()` | The workers [share the state](guide.md#what-the-workers-share). Before, each had its own, so a limit of 100 let 100 per worker through | If you divided `max` by the number of workers, set the real limit, or `perWorker: true` |
| `listenCluster()` with `app.cron()` | One worker runs the job, not every worker | Set `perWorker: true` for a job on the memory of the worker itself |
| `listenCluster()` on Bun | The main process no longer serves requests, and one more worker does. The promise resolves when a worker serves, and rejects when none could start | Move work after `await app.listenCluster()` that handles requests or jobs into `app.onStart()` |
| `memoryStore()` with values that are not JSON, under `listenCluster()` | A `Date`, `Map` or class instance comes back as `JSON.parse(JSON.stringify(value))` | Store JSON, or set `perWorker: true` |
| `revokeToken()` | Returns a promise in a worker | `await` it, to be sure that every worker refuses the token |
| `metrics()` gauges with `listenCluster()` | Have a `worker` label, and counters are the sum of all workers | Sum over `worker` in your queries |
| `barejs/queue` with `storeKey` per worker | The workers keep their jobs apart by themselves | Use one `storeKey` per machine |
| `rpc()` errors | The text is hidden unless `NODE_ENV=development` | Set `NODE_ENV` while developing |
| Two agent tools with the same name | Throws | Rename one |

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

<!-- docs-check: skip before and after, side by side -->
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

<!-- docs-check: skip before and after, side by side -->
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
- **`app.setNotFound()`:** The handler gets `ctx` and returns a plain object with a `status`, such as `app.setNotFound(() => ({ status: 404, message: 'Not Found' }))`, a string or a `Response`.
- **Validator Middleware Exports vs Schema Builders:** Lowercase `z` and `t` exported from `'barejs'` are **validator middlewares** (`z(zodSchema)`, `t(typeboxSchema)`), not schema builders. Use `import { Z, Type } from 'barejs'` or `import { z } from 'zod'` / `import { Type } from '@sinclair/typebox'` when constructing schemas.
- **Single-Object `app.macro()` & `basicAuth()` Options:** `app.macro()` accepts a single object map (`app.macro({ auth: { beforeHandle, resolve } })`), not a 2-arg `(name, def)` signature. `basicAuth()` uses `{ user, pass }`, not `{ username, password }`.
- **Single-Argument `ctx.json()`:** Use `ctx.status(201).json(data)` (single argument to `ctx.json`), or `ctx.status(201); return data;` so response-schema secret stripping runs.

