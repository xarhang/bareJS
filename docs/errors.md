# Error Codes & Troubleshooting

Every reply that BareJS itself makes for a failed request, what causes it, and what to do. For errors of your own, see [below](#errors-of-your-own).

An error reply is JSON. Most have a `code`. In a client, compare `code`: `message` is for people and may change.

```typescript
const res = await fetch('/notes', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{}'
});
if (!res.ok) {
  const body = await res.json();
  if (body.code === 'VALIDATION_FAILED') console.log(body.error.path, body.error.message);
  else console.log(res.status, body.message);
}
```

## All codes

| Code | Status | Cause |
| :--- | :--- | :--- |
| [`VALIDATION_FAILED`](#validation_failed) | 400 | The body does not match the `body` schema of the route. |
| [`ADDITIONAL_PROPERTIES`](#additional_properties) | 400 | Inside `error` of `VALIDATION_FAILED`: the body has a field that a JSON Schema with `additionalProperties: false` does not list. |
| [`ZOD_ERROR`](#zod_error) | 400 | Only with the older middleware `zod(schema)`: the body does not match. |
| [`TYPE_MISMATCH`](#type_mismatch) | 400 | Only with the older middleware `native(schema)`: the body does not match a plain JSON Schema. |
| [`QUERY_INVALID`](#query_invalid) | 400 | The query string does not match the `query` schema. |
| [`PARAMS_INVALID`](#params_invalid) | 400 | A part of the path does not match the `params` schema, such as `/users/abc` where the schema wants a number. |
| [`HEADERS_INVALID`](#headers_invalid) | 400 | A request header does not match the `headers` schema. |
| [`COOKIES_INVALID`](#cookies_invalid) | 400 | A cookie does not match the `cookies` schema. |
| [`PAYLOAD_TOO_LARGE`](#payload_too_large) | 413 | The body is larger than allowed: 1 MB for a JSON body, `maxBytes` for `verifyWebhook()`. |
| [`RESPONSE_VALIDATION_FAILED`](#response_validation_failed) | 500 | The handler returned something that does not match the `response` schema of the route. |
| [`CSRF_FORBIDDEN`](#csrf_forbidden) | 403 | `csrf()` refused a `POST`, `PUT`, `PATCH` or `DELETE` that came from a page on another origin, or that says nothing about its origin. |
| [`CSRF_TOKEN_INVALID`](#csrf_token_invalid) | 403 | With `csrf({ requireToken: true })`: the header and the cookie are missing or differ. |
| [`RATE_LIMITED`](#rate_limited) | 429 | The caller sent more than `max` requests in `windowMs`. |
| [`REQUEST_TIMEOUT`](#request_timeout) | 408 | The handler took longer than `timeout(ms)`. |
| [`CIRCUIT_OPEN`](#circuit_open) | 503 | `circuitBreaker()` saw several failures in a row and refuses requests for `resetTimeoutMs`. |
| [`IDEMPOTENT_IN_FLIGHT`](#idempotent_in_flight) | 409 | A request with the same key is still running. |
| [`IDEMPOTENCY_KEY_REUSED`](#idempotency_key_reused) | 422 | The key was used before with another body or query. |
| [`IDEMPOTENCY_SCOPE_MISMATCH`](#idempotency_scope_mismatch) | 409 | The key was used before with other cookies or other headers that may identify the caller. |
| [`IDEMPOTENT_RESULT_NOT_KEPT`](#idempotent_result_not_kept) | 409 | The first request ran, but its reply was too large or is no longer in memory. |
| [`IDEMPOTENCY_STORE_FULL`](#idempotency_store_full) | 503 | So many keys are still valid that no new one fits. |
| [`WEBHOOK_SIGNATURE_MISSING`](#webhook_signature_missing) | 401 | The request to `verifyWebhook()` has no signature header. |
| [`WEBHOOK_SIGNATURE_INVALID`](#webhook_signature_invalid) | 401 | The signature is wrong or has another format. |
| [`WEBHOOK_TIMESTAMP_EXPIRED`](#webhook_timestamp_expired) | 401 | The signature is older than `toleranceSec` (5 minutes), or the clocks differ. |
| [`INVALID_JSON`](#invalid_json) | 400 | The signature is right, but the body is not JSON. |
| [`WS_ORIGIN_FORBIDDEN`](#ws_origin_forbidden) | 403 | A page on another host opened the socket. |
| [`WS_QUERY_INVALID`](#ws_query_invalid) | 400 | The query string of the socket URL does not match the `query` schema. |
| [`WS_HEADERS_INVALID`](#ws_headers_invalid) | 400 | A header of the upgrade request does not match the `headers` schema. |
| [`WS_UPGRADE_INVALID`](#ws_upgrade_invalid) | 400, or close code 1008 | The upgrade was refused without a code of its own. |
| [`WS_NOT_FOUND`](#ws_not_found) | close code 1002 | In tests with `bareRpc(app)`: no `app.ws()` route has this path. |
| [`WS_INVALID_JSON`](#ws_invalid_json) | message on the socket | The route has a `body` schema and got a message that is not JSON. |
| [`WS_VALIDATION_FAILED`](#ws_validation_failed) | message on the socket | A message does not match the `body` schema. |

## Request data

### `VALIDATION_FAILED`
**Status:** 400. The body does not match the `body` schema of the route.

```json
{
  "status": "error",
  "code": "VALIDATION_FAILED",
  "error": { "message": "Expected required property", "path": "/title" }
}
```

**What to do:** Send the field that `error.path` names in the right type. In a browser form, check that numbers are not sent as text. The shape of `error` depends on the schema library: TypeBox and JSON Schema give `{ message, path }`, Zod gives `{ formErrors, fieldErrors }`, and Valibot, ArkType and other Standard Schema libraries give a list of `{ message, path }`. The answer names at most 1,000 errors, or fewer when they are long. The older middleware `typebox()` and `standard()` put `message` and `path`, or `errors`, next to `code`.

### `ADDITIONAL_PROPERTIES`
**Status:** 400. Inside `error` of `VALIDATION_FAILED`: the body has a field that a JSON Schema with `additionalProperties: false` does not list.

```json
{
  "status": "error",
  "code": "VALIDATION_FAILED",
  "error": { "code": "ADDITIONAL_PROPERTIES", "message": "Unknown field 'x' is not allowed", "path": "x" }
}
```

**What to do:** Leave the field out, or add it to the schema. Without `additionalProperties: false`, the request is accepted. With TypeBox and JSON Schema the field then stays in `ctx.body`, unless the route has `stripUnknown: true`; Zod removes it. TypeBox names an unknown field without this inner code: `Unexpected property`.

### `ZOD_ERROR`
**Status:** 400. Only with the older middleware `zod(schema)`: the body does not match.

```json
{
  "status": "error",
  "code": "ZOD_ERROR",
  "errors": { "formErrors": [], "fieldErrors": { "title": ["Required"] } }
}
```

**What to do:** Send the fields that `errors.fieldErrors` names. New code gives the schema to the route, `{ body: schema }`, and then gets `VALIDATION_FAILED`.

### `TYPE_MISMATCH`
**Status:** 400. Only with the older middleware `native(schema)`: the body does not match a plain JSON Schema.

```json
{
  "status": "error",
  "code": "TYPE_MISMATCH",
  "message": "Field 'title' must be of type string",
  "field": "title"
}
```

**What to do:** Correct the field that `field` names. New code gives the schema to the route, `{ body: schema }`, and then gets `VALIDATION_FAILED`.

### `QUERY_INVALID`
**Status:** 400. The query string does not match the `query` schema.

```json
{
  "status": "error",
  "code": "QUERY_INVALID",
  "error": { "message": "Expected required property", "path": "/page" }
}
```

**What to do:** Correct the parameter in the URL. Text such as `?page=2` becomes a number by itself when the schema asks for one. For a parameter that may be missing, use `Type.Optional()`.

### `PARAMS_INVALID`
**Status:** 400. A part of the path does not match the `params` schema, such as `/users/abc` where the schema wants a number.

```json
{
  "status": "error",
  "code": "PARAMS_INVALID",
  "error": { "message": "Expected number", "path": "/id" }
}
```

**What to do:** Correct the URL. Often another route was meant: `/users/me` also fits `/users/:id` when no route `/users/me` exists.

### `HEADERS_INVALID`
**Status:** 400. A request header does not match the `headers` schema.

```json
{
  "status": "error",
  "code": "HEADERS_INVALID",
  "error": { "message": "Expected required property", "path": "/x-version" }
}
```

**What to do:** Send the header. Write header names in the schema in small letters. From a browser on another origin, also allow the header with `cors({ allowedHeaders })`.

### `COOKIES_INVALID`
**Status:** 400. A cookie does not match the `cookies` schema.

```json
{
  "status": "error",
  "code": "COOKIES_INVALID",
  "error": { "message": "Expected required property", "path": "/session" }
}
```

**What to do:** Check that the browser sends the cookie: on another origin, `fetch()` needs `credentials: 'include'` and the server `cors({ origin: 'https://…', credentials: true })`.

### `PAYLOAD_TOO_LARGE`
**Status:** 413. The body is larger than allowed: 1 MB for a JSON body, `maxBytes` for `verifyWebhook()`.

```json
{
  "status": "error",
  "code": "PAYLOAD_TOO_LARGE",
  "message": "Payload Too Large"
}
```

**What to do:** Send less, or raise the limit: `maxBodySize` next to the schema of the route, or `await ctx.jsonBody(5 * 1024 * 1024)` without a schema. For files, use `ctx.upload()` or `ctx.uploadStream()`. `listen({ maxRequestBodySize })` is a limit for all routes, 10 MB by default.

## Reply

### `RESPONSE_VALIDATION_FAILED`
**Status:** 500. The handler returned something that does not match the `response` schema of the route. This is a fault in the server, not in the request.

```json
{
  "status": "error",
  "code": "RESPONSE_VALIDATION_FAILED",
  "error": { "message": "Expected number", "path": "/id" }
}
```

**What to do:** Correct the handler or the schema. A database that gives an ID as text is a common reason. In production, the reply has only `"message": "Internal Server Error"`, so reproduce it with `NODE_ENV` unset. In `ctx.sse()` and generators, the status is already sent, so the stream ends with an error in place of this reply.

## Protection

### `CSRF_FORBIDDEN`
**Status:** 403. `csrf()` refused a `POST`, `PUT`, `PATCH` or `DELETE` that came from a page on another origin, or that says nothing about its origin.

```json
{
  "status": "error",
  "code": "CSRF_FORBIDDEN",
  "message": "Origin mismatch"
}
```

**What to do:** For a front end on another origin, use `csrf({ allowedOrigins: ['https://app.example.com'] })`. Behind a proxy, set `trustProxy`, so that the app knows its public origin. For `curl`, mobile apps and other servers, `message` is `Missing Origin or Referer header`: send an `Origin` header, or set `allowMissingOrigin: true`.

### `CSRF_TOKEN_INVALID`
**Status:** 403. With `csrf({ requireToken: true })`: the header and the cookie are missing or differ.

```json
{
  "status": "error",
  "code": "CSRF_TOKEN_INVALID",
  "message": "Invalid or missing CSRF token"
}
```

**What to do:** Set the cookie `csrf_token` in your app, for example at login, with `httpOnly: false`. The page reads it and sends the same value in the header `x-csrf-token`.

### `RATE_LIMITED`
**Status:** 429. The caller sent more than `max` requests in `windowMs`.

```json
{
  "status": "error",
  "code": "RATE_LIMITED",
  "message": "Too many requests, please try again later."
}
```

**What to do:** Wait for the seconds in the `Retry-After` header. When all users are limited together, the app sees one address for all of them: set `trustProxy` to the address of your proxy, or give `rateLimit()` a `keyGenerator`.

### `REQUEST_TIMEOUT`
**Status:** 408. The handler took longer than `timeout(ms)`. The status can be changed with `timeout(ms, { status })`.

```json
{
  "status": "error",
  "code": "REQUEST_TIMEOUT",
  "message": "Request Timeout"
}
```

**What to do:** Make the slow part faster or raise the limit. The handler goes on after this reply, so pass `ctx.signal` or `AbortSignal.timeout()` to your own `fetch()` calls. A repeated `POST` can run twice unless you use `idempotency()`.

### `CIRCUIT_OPEN`
**Status:** 503. `circuitBreaker()` saw several failures in a row and refuses requests for `resetTimeoutMs`.

```json
{
  "status": "error",
  "code": "CIRCUIT_OPEN",
  "message": "Service temporarily unavailable"
}
```

**What to do:** Repair the service behind it; the log of the earlier `5xx` replies says what failed. Clients wait for the seconds in `Retry-After`.

## Idempotency keys

### `IDEMPOTENT_IN_FLIGHT`
**Status:** 409. A request with the same key is still running.

```json
{
  "status": "error",
  "code": "IDEMPOTENT_IN_FLIGHT",
  "message": "Duplicate request is currently in flight"
}
```

**What to do:** Wait a moment and send the same request again. It then gets the stored reply.

### `IDEMPOTENCY_KEY_REUSED`
**Status:** 422. The key was used before with another body or query.

```json
{
  "status": "error",
  "code": "IDEMPOTENCY_KEY_REUSED",
  "message": "This Idempotency-Key was already used with a different request body or query"
}
```

**What to do:** Use a new key for each new action, for example `crypto.randomUUID()`, and the same key only to repeat the same request.

### `IDEMPOTENCY_SCOPE_MISMATCH`
**Status:** 409. The key was used before with other cookies or other headers that may identify the caller.

```json
{
  "status": "error",
  "code": "IDEMPOTENCY_SCOPE_MISMATCH",
  "message": "This Idempotency-Key was already used with different cookies or login headers. …"
}
```

**What to do:** Tell `idempotency()` who the caller is: `scopeCookies: ['session']`, or `keyScope: (ctx) => ctx.user?.id`. Name a header that changes between retries in `ignoreHeaders`.

### `IDEMPOTENT_RESULT_NOT_KEPT`
**Status:** 409. The first request ran, but its reply was too large or is no longer in memory. BareJS does not run it again.

```json
{
  "status": "error",
  "code": "IDEMPOTENT_RESULT_NOT_KEPT",
  "message": "This request was already processed, but its response is no longer available"
}
```

**What to do:** Ask for the result with a `GET`. On the server, raise `maxSize`, `maxBytes` or `maxKeys`.

### `IDEMPOTENCY_STORE_FULL`
**Status:** 503. So many keys are still valid that no new one fits. The request was not run.

```json
{
  "status": "error",
  "code": "IDEMPOTENCY_STORE_FULL",
  "message": "Too many recent Idempotency-Keys. This request was not processed, so try again later"
}
```

**What to do:** Try again after `Retry-After`. On the server, raise `maxKnownKeys` or lower `ttlMs`. One address may use half of the keys, so set `trustProxy` behind a proxy.

## Webhooks

### `WEBHOOK_SIGNATURE_MISSING`
**Status:** 401. The request to `verifyWebhook()` has no signature header.

```json
{
  "status": "error",
  "code": "WEBHOOK_SIGNATURE_MISSING",
  "message": "Missing x-bare-signature header"
}
```

**What to do:** Set `header` to the name that the sender uses: `'stripe-signature'` for Stripe, `'x-hub-signature-256'` for GitHub.

### `WEBHOOK_SIGNATURE_INVALID`
**Status:** 401. The signature is wrong or has another format.

```json
{
  "status": "error",
  "code": "WEBHOOK_SIGNATURE_INVALID",
  "message": "Invalid webhook signature"
}
```

**What to do:** Compare the secret on both sides, and `format`. The signature belongs to the exact bytes of the body, so no proxy may change it. `Malformed webhook signature` means that `format` does not fit.

### `WEBHOOK_TIMESTAMP_EXPIRED`
**Status:** 401. The signature is older than `toleranceSec` (5 minutes), or the clocks differ.

```json
{
  "status": "error",
  "code": "WEBHOOK_TIMESTAMP_EXPIRED",
  "message": "Webhook timestamp outside tolerance window"
}
```

**What to do:** Set the clock of the server (NTP). A stored request cannot be sent again later; sign it again.

### `INVALID_JSON`
**Status:** 400. The signature is right, but the body is not JSON.

```json
{
  "status": "error",
  "code": "INVALID_JSON",
  "message": "Malformed JSON webhook body"
}
```

**What to do:** For another format, use `verifyWebhook({ secret, parseJson: false })` and read `ctx.get('rawBody')`.

## WebSocket

### `WS_ORIGIN_FORBIDDEN`
**Status:** 403. A page on another host opened the socket.

```json
{
  "status": "error",
  "code": "WS_ORIGIN_FORBIDDEN",
  "error": "Origin is not allowed. Add it to `allowedOrigins`."
}
```

**What to do:** Add the origin of the page to the route: `app.ws('/chat', { allowedOrigins: ['https://app.example.com'], … })`.

### `WS_QUERY_INVALID`
**Status:** 400. The query string of the socket URL does not match the `query` schema.

```json
{
  "status": "error",
  "code": "WS_QUERY_INVALID",
  "error": { "message": "Expected required property", "path": "/room" }
}
```

**What to do:** Correct the URL. A browser shows only that the connection failed, so open the same URL with `curl` or a test to read the reply.

### `WS_HEADERS_INVALID`
**Status:** 400. A header of the upgrade request does not match the `headers` schema.

```json
{
  "status": "error",
  "code": "WS_HEADERS_INVALID",
  "error": { "message": "Expected required property", "path": "/x-version" }
}
```

**What to do:** Browsers cannot set headers on a WebSocket. Use a cookie or the query string instead.

### `WS_UPGRADE_INVALID`
**Status:** 400, or close code 1008. The upgrade was refused without a code of its own. In tests with `bareRpc(app)`, also when middleware refused it.

```json
{
  "status": "error",
  "code": "WS_UPGRADE_INVALID"
}
```

**What to do:** Look at the middleware ahead of the route, such as `bareAuth()`.

### `WS_NOT_FOUND`
**Sent as:** close code 1002. In tests with `bareRpc(app)`: no `app.ws()` route has this path. On a real server the reply is a plain `404`.

**What to do:** Compare the path with `app.ws(path, …)` and with the prefix of its group.

### `WS_INVALID_JSON`
**Sent as:** message on the socket. The route has a `body` schema and got a message that is not JSON. The socket stays open.

```json
{
  "status": "error",
  "code": "WS_INVALID_JSON",
  "error": "Malformed JSON message"
}
```

**What to do:** Send `JSON.stringify(value)`. For plain text, leave out the `body` schema.

### `WS_VALIDATION_FAILED`
**Sent as:** message on the socket. A message does not match the `body` schema. The handler `message()` does not see it, and the socket stays open.

```json
{
  "status": "error",
  "code": "WS_VALIDATION_FAILED",
  "error": { "message": "Expected required property", "path": "/text" }
}
```

**What to do:** Correct the message. With `onValidationError(ws, { code, error, raw })` in the route, you decide what is sent instead.

## Replies without a code

| Status | Body | Cause and fix |
| :--- | :--- | :--- |
| 400 | `{ "status": "error", "message": "Malformed JSON payload" }` | The body is not JSON, or it is empty. Send `JSON.stringify(value)` with the header `content-type: application/json`. |
| 401 | `{ "status": "error", "msg": "Bearer token required" }` | `bareAuth()` found no token. Send `Authorization: Bearer <token>`, or set `cookieName`. |
| 401 | `{ "status": "error", "msg": "Invalid signature" }` | The token was signed with another secret or changed. Other texts name the reason, such as an expired or revoked token. |
| 401 | `{ "status": "error", "message": "Basic Auth required" }` | `basicAuth()` found no user name and password. |
| 403 | `{ "status": "error", "message": "Required role: admin" }` | `hasRole('admin')`: `ctx.user.role` is something else. |
| 404 | `{ "status": 404, "message": "Route not found" }` | No route has this method and path. In development, `hint` names a similar one. `bun app.ts --routes` prints all routes. |
| 413 | `{ "status": 413, "message": "Payload Too Large" }` | `ctx.jsonBody()`, `ctx.rawText()`, `ctx.rawBytes()` or an upload went over its limit. The message of an upload names the limit. |
| 415 | `{ "status": 415, "message": "Unsupported file type: text/plain" }` | `ctx.upload({ allowedTypes })` does not have the type of the file. |
| 500 | `{ "status": 500, "message": "Internal Server Error" }` | The handler threw an error. Its text is not sent to the client; look at the log or use `app.onError()`. |

`app.rpc()` and `barejs/mcp` use the numbers of JSON-RPC 2.0 in `error.code`: `-32700` not JSON, `-32600` not a valid request, `-32601` unknown method, `-32602` wrong parameters, `-32603` error in the method.

## Errors of your own

Throw an error with a `status` below 500 and its message goes to the client. The text of every other error stays on the server:

```typescript
const app = new BareJS();

app.get('/notes/:id', () => {
  throw Object.assign(new Error('No such note'), { status: 404 });
});
// 404 { "status": 404, "message": "No such note" }
```

Or return a reply with a `code` of your own, in the standard format for API errors (RFC 9457):

```typescript
app.post('/orders', (ctx) => ctx.problem(409, { code: 'SOLD_OUT', detail: 'The last one was just sold' }));
// 409 { "type": "about:blank", "title": "Conflict", "status": 409, "detail": "The last one was just sold", "instance": "/orders", "code": "SOLD_OUT" }
```

`app.onError()` sees every error that a handler throws, for the log and for one format of all replies. Replies that middleware and validation return, as in the lists above, do not pass through it. A file that is too large or of a wrong type in `ctx.upload()` does (`413`, `415`):

```typescript
app.onError((err, ctx) => {
  console.error(ctx.requestId, err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  return ctx.status(status).json({ status: 'error', message: status < 500 ? err.message : 'Internal Server Error' });
});
```

To give a refusal of built-in middleware your own form, wrap it. It returns the reply when it refuses, and what `next()` returns when it lets the request pass:

```typescript
import { BareJS, rateLimit, type Context, type Next } from 'barejs';

const app = new BareJS();
const limit = rateLimit({ max: 5, windowMs: 60_000 });

const loginLimit = async (ctx: Context, next: Next) => {
  const refused = await limit(ctx, next);
  if (refused instanceof Response && refused.status === 429) return ctx.problem(429, { code: 'SLOW_DOWN', detail: 'Try again in a minute' });
  return refused;
};

app.post('/login', loginLimit, () => ({ ok: true }));
```

## Troubleshooting

### Why is `ctx.body` `undefined`?
`ctx.body` is automatically populated when you attach a route schema (`{ body: ... }`). On schema-less routes, call `await ctx.jsonBody()` (enforces 1 MB limit) or `await ctx.req.json()`.

### Why did `barejs/devtools` return `404` in production?
`devtools()` automatically disables itself when `NODE_ENV=production` for security. Pass `devtools({ enabled: true })` only if you explicitly protect `/__bare` behind auth/VPN.

### Why does `barejs/devtools` return `403`?
You opened it under a name, such as that of a tunnel or `myapp.local`. Add the name: `devtools({ allowedHosts: ['myapp.local'] })`. Without this check, a website could point its own name at your machine and read your requests (DNS rebinding). `localhost` and IP addresses always work.

### Why did `barejs/edge` fail to import `node:fs`?
`barejs/edge` is intentionally zero-Node (zero `node:*` imports) for Cloudflare Workers / Vercel Edge / Deno Deploy. Use `barejs` (or `barejs/node`) for Node/Bun server APIs like `file()` or `staticFile()`.

### Why is my response not cached?
`cache()` prints one warning that names the reason. See [what `cache()` stores](guide.md#what-cache-stores).

### Can a background task use `ctx` after the reply?
A `Context` is never reused, so it cannot touch another request. Read what the task needs (`ctx.ip`, headers, body) before you return, because changes made after the reply have no effect and request data may be gone.

### How do I keep TypeScript fast with 100–300+ routes?
Split domain endpoints into separate `new BareRouter()` modules (e.g. `usersRouter`, `ordersRouter`) and mount them via `app.route('/users', usersRouter)` instead of chaining 200+ `.get()` calls on a single `BareJS` instance.

### Does BareJS work under strict CSP / `--disallow-code-generation-from-strings`?
Yes. BareJS probes dynamic code evaluation once at startup and automatically falls back to interpreted Radix routing, pipeline execution, and response projection with zero `EvalError`s when `new Function` is blocked.

### Why does my middleware not run?
`app.use()` applies to the routes that are registered after it. Move it above them.

### Why do all users have the same `ctx.ip`?
The app sees the address of your proxy. Set `app.trustProxy(['10.0.0.0/8'])` to the addresses of the proxy. `true` believes every client, so use it only when nobody can reach the app around the proxy.

### Why does the browser report a CORS error?
Either `cors()` does not list the origin, or the request failed before `cors()` ran. Register `cors()` before everything else, and look at the status of the request in the network tab.
