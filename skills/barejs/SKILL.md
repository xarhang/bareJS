---
name: barejs
description: Build, test and debug backend apps with the BareJS TypeScript framework (npm package `barejs`) on Bun, Node.js, Deno, Cloudflare Workers, AWS Lambda and Netlify. Use for any project that imports `barejs` or `barejs/*`, and when the user asks for a BareJS API, WebSocket, typed client, MCP server or AI agent.
---

# BareJS

BareJS is a TypeScript web framework without dependencies. It looks like Hono, Elysia and Express, but differs in places, so read the rules below before you write code.

**This file has the rules, the import paths and the common tasks. Every option, default and error code is in `llms.txt`:**

- `node_modules/barejs/llms.txt` fits the installed version. Where it differs from this file, it is right.
- Without `node_modules` (Deno): https://xarhang.github.io/bareJS/llms.txt

`llms.txt` is long, so search it instead of reading all of it. Tasks start with `## `, for example `## Jobs, webhooks and workflows`. Options start with `#### ` and the name, for example ``#### `rateLimit(options)` ``. Error codes are at the end.

Do not invent an option: if `llms.txt` does not have it, it does not exist. The Context7 ID is `/xarhang/barejs`.

## Rules

<!-- rules:start (from llms.txt, by `bun run docs:sync`) -->
- **Return the reply.** An object or array becomes JSON, a string becomes text, a generator is streamed. A `Response`, `Blob` or `Uint8Array` is sent as it is.
- **Order of a route**: `app.post(path, middleware, middleware, { body: schema }, handler)`. Middleware are separate arguments, never an array. The schemas are in one object, directly before the handler.
- **On `BareJS`, `app.use()` only covers routes that come after it.** Put security first, then the routes, then `mcp()`. On `BareEdge` it covers every route of the app or group, also earlier ones: give `bareAuth()` to a route or a group there.
- **On `BareJS`, `await next()` returns before the handler runs.** Do not time, log or clean up after it. Use `app.onResponse((req, res, durationMs) => …)`, `ctx.defer(fn)` or `tracing()`. On `BareEdge`, `next()` does wait.
- **Read the body from `ctx.body`** when the route has a `body` schema, else with `await ctx.jsonBody()`, which gives `null` for an empty body or another `Content-Type`, and `400` for wrong JSON.
- **Unknown fields stay in `ctx.body`** with TypeBox and JSON Schema unless the route has `stripUnknown: true`. Set it before you store `ctx.body`. Zod removes them by itself.
- **A `response` schema removes every field that it does not name**, such as `passwordHash`. Give one to each route that returns a database row.
- **Chain the calls** (`new BareJS().get(…).post(…)`) when you use `bareRpc<typeof app>()`, or its types are missing.
- **One `Context` per request.** Read what a background task needs before you return.
- **Create middleware with state once**, outside the handler: `rateLimit()`, `idempotency()`, `circuitBreaker()`, `createSingleflight()`, `cache()`.
- **`onError()` sees what a handler throws.** The replies of validation and middleware (`400`, `401`, `429` …) are sent as they are.
- **Secrets**: a missing or empty secret throws. Use at least 32 random characters.
- **Set `NODE_ENV=production`** on the server. It hides the text of `500` errors and turns DevTools off.
<!-- rules:end -->

## Common mistakes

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
| `import { BareJS } from 'barejs/edge'` and then `Type`, `Z`, `app.listen()`, `app.ws()` or `app.cron()` | These are only in `'barejs'`. Schemas on routes work on the edge too: import `z` from `'zod'` or `Type` from `'@sinclair/typebox'`. |
| `setTimeout(() => log(ctx.ip), 100)` | `const ip = ctx.ip` before you return |
| `new BareJS({ poolSize })`, `normalizePoolSize()`, `bareTreaty()` | Leave the first two out; use `bareRpc()` |
| `npm install cors helmet express-rate-limit jsonwebtoken bcrypt multer ws` | `cors()`, `securityHeaders()`, `rateLimit()`, `createToken()`, `Hash`, `ctx.upload()`, `app.ws()` |
<!-- mistakes:end -->

## Start a project

```bash
bun create barejs my-app --bun   # or --node --node-uws --deno --edge --cloudflare-pages --netlify --aws-lambda
bun add barejs                   # in a project that you have; npm install barejs · deno add npm:barejs
```

Needs Bun 1.4.4, Node.js 20 or Deno 2, or later. On Node.js, set `"type": "module"` in `package.json`.

## A complete API

Keep the app and `listen()` in two files, so that tests do not open a port.

```typescript
// app.ts
import { BareJS, Hash, Type, bareAuth, cors, createToken, hasRole, healthcheck, rateLimit, securityHeaders } from 'barejs';

const NewOrder = Type.Object({ item: Type.String({ minLength: 1 }), qty: Type.Integer({ minimum: 1 }) });
const Order = Type.Object({ id: Type.Integer(), item: Type.String(), qty: Type.Integer() });
const Problem = Type.Object({ detail: Type.String() });

export function createApp(options: { secret: string; passwordHash: string }) {
  const orders = new Map<number, { id: number; item: string; qty: number; cost: number }>();

  return new BareJS()
    .use(securityHeaders(), cors({ origin: ['https://app.example.com'], credentials: true }))
    .use(rateLimit({ max: 100, windowMs: 60_000 }))
    .use(healthcheck()) // GET /health
    .onError((err, ctx) => {
      const status = err.status || 500;
      const hide = status >= 500 && process.env.NODE_ENV === 'production';
      return ctx.problem(status, hide ? 'Internal Server Error' : err.message);
    })
    .post('/login', { body: Type.Object({ password: Type.String() }) }, async (ctx) => {
      if (!(await Hash.verify(ctx.body.password, options.passwordHash))) return ctx.problem(401, 'Wrong password');
      return { token: await createToken({ id: 1, role: 'admin' }, options.secret, { expiresIn: '1h' }) };
    })
    .get('/orders/:id', {
      params: Type.Object({ id: Type.Integer() }), // "42" becomes 42
      response: { 200: Order, 404: Problem }       // `cost` is removed from the reply
    }, (ctx) => orders.get(ctx.params.id) ?? ctx.problem(404, 'No such order'))
    .post('/orders', bareAuth({ secret: options.secret }), {
      body: NewOrder,
      response: { 201: Order },
      stripUnknown: true
    }, (ctx) => {
      const order = { id: orders.size + 1, ...ctx.body, cost: 5 };
      orders.set(order.id, order);
      return ctx.status(201).json(order);
    })
    .group('/admin', bareAuth({ secret: options.secret }), hasRole('admin'), (admin) => {
      admin.get('/orders', () => ({ count: orders.size })); // GET /admin/orders
    })
    .docs('/docs', { title: 'Orders', version: '1.0.0' }); // OpenAPI JSON at /docs/json
}

export type App = ReturnType<typeof createApp>;
```

<!-- docs-check: skip imports the file above -->
```typescript
// server.ts
import { createApp } from './app';

const app = createApp({ secret: process.env.JWT_SECRET!, passwordHash: process.env.PASSWORD_HASH! }); // await Hash.make(password)
await app.listen(Number(process.env.PORT ?? 3000)); // all cores: await app.listenCluster(3000)
```

<!-- docs-check: skip imports the file above -->
```typescript
// app.test.ts
import { Hash, bareRpc } from 'barejs';
import { expect, test } from 'bun:test'; // or node:test, vitest
import { createApp } from './app';

test('creates an order', async () => {
  const app = createApp({ secret: 'a-secret-for-tests-with-32-chars!', passwordHash: await Hash.make('pw') });
  const api = bareRpc<typeof app>(app); // no port; or app.request('/orders', { method: 'POST', headers, body })
  const login = await api.login.post({ body: { password: 'pw' } });
  expect(login.ok).toBe(true);
  const res = await api.orders.post({
    body: { item: 'Pen', qty: 2 },
    headers: { authorization: `Bearer ${(login.data as { token: string }).token}` }
  });
  expect(res.status).toBe(201);
  expect(res.data).toEqual({ id: 1, item: 'Pen', qty: 2 });
});
```

## `ctx` and `app` at a glance

- **Middleware**: `(ctx, next) => ok ? next() : ctx.problem(403, 'text')`, for all routes with `use()`, or on one route before the schemas.
- **Request**: `ctx.params`, `ctx.query`, `ctx.queryAll(name)`, `ctx.body`, `await ctx.jsonBody()`, `ctx.getHeader(name)`, `ctx.cookies`, `ctx.user`, `ctx.ip`, `ctx.signal`, `ctx.req` (the web `Request`).
- **`ctx.user`** is what you put in the token. Its type stays optional, so write `ctx.user!.id` after `bareAuth()`.
- **Reply**: `ctx.status(201).json(data)`, `ctx.problem(404, 'text')` (`application/problem+json`), `ctx.text()`, `ctx.html()`, `ctx.redirect(url)`, `ctx.setHeader(name, value)`, `ctx.sse(async (send) => …)`.
- **Cookies and files**: `await ctx.setCookie(name, value, { secret })`, `await ctx.getSignedCookie(name, secret)`, `const { fields, files } = await ctx.upload({ maxFileSize, maxFiles, allowedTypes })`; each file has `fieldName`, `safeName` (use this one for paths), `size` and `file` (a web `File`).
- **After the reply**: `ctx.defer(fn)`.
- **Paths**: `/users/:id`, `/users/:id{[0-9]+}`, `/animals/:type?`, `/files/*` (`ctx.params['*']`).
- **Values for every request**: `app.derive((ctx) => ({ tenant: ctx.getHeader('x-tenant') ?? 'public' }))`, then `ctx.tenant` with its type.
- **Query**: `query: Type.Object({ limit: Type.Optional(Type.Integer()) })` turns text into numbers. With Zod, write `z.coerce.number()`.
- **Repeated requests**: `app.post('/pay', idempotency(), handler)` runs once per `Idempotency-Key` header and caller.
- **Metrics with a password**: `app.use(basicAuth({ user, pass }), metrics())` as the last line, after all routes and `mcp()`. The password then holds only for `/metrics`, and all routes are counted. In a `group()`, it counts only the routes of the group.
- **App**: `use`, `group`, `route`, `derive`, `macro`, `ws`, `rpc`, `docs`, `cron(name, msOrCronText, fn)`, `onRequest`, `onResponse`, `onError`, `setNotFound`, `onStart`, `onDrain`, `onStop`, `trustProxy`, `useLog`, `request`, `listen`, `listenCluster`, `stop`.

## Typed client

```typescript
import { BareJS, Type, bareRpc } from 'barejs'; // in a browser: from 'barejs/client', and `import type { App }`

const app = new BareJS()
  .get('/users/:id', { params: Type.Object({ id: Type.Integer() }) }, (ctx) => ({ id: ctx.params.id }))
  .post('/users', { body: Type.Object({ name: Type.String() }) }, (ctx) => ({ name: ctx.body.name }));

const api = bareRpc<typeof app>(app); // or bareRpc<App>('https://api.example.com')
const res = await api.users({ id: 42 }).get(); // GET /users/42; does not throw on 4xx and 5xx
if (res.ok) console.log(res.data.id);
else console.log(res.status, res.error);
await api.users.post({ body: { name: 'Ann' }, headers: { 'x-client': 'web' } });
```

## WebSocket, streams and files

```typescript
import { BareJS, Type, file, staticFile } from 'barejs';

const app = new BareJS()
  .ws('/ws/:room', {
    body: Type.Object({ text: Type.String() }), // messages are JSON and checked
    open: (ws) => { ws.subscribe(ws.data.params.room); },
    message: (ws, msg) => { ws.publish(ws.data.params.room, JSON.stringify(msg)); } // all but the sender
  })
  // a wrong message gets an error reply, and the socket stays open
  .get('/events', (ctx) => ctx.sse(async (send) => { send({ step: 1 }, 'progress'); }))
  .get('/stream', async function* () { yield 'part 1\n'; yield 'part 2\n'; })
  .get('/invoices/:name', (ctx) => file(ctx.params.name, { root: './invoices', request: ctx.req })) // always give a root
  .use(staticFile('public', { spa: true }));
```

## MCP and AI agents

```typescript
import { BareJS, Type } from 'barejs';
import { createAgent, openaiModel, toolsFromApp } from 'barejs/agent';
import { mcp } from 'barejs/mcp';

const app = new BareJS()
  .get('/orders/:id', {
    params: Type.Object({ id: Type.Integer() }),
    detail: { summary: 'Read an order', mcp: true }
  }, (ctx) => ({ id: ctx.params.id }))
  .use(mcp({ path: '/mcp', name: 'orders', expose: 'annotated' })); // after the routes; this is the tool get_orders_by_id

const agent = createAgent({
  model: openaiModel({ apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4.1-mini' }), // or anthropicModel(…)
  tools: await toolsFromApp(app) // needs mcp() on the app
});
const { text } = await agent.run('Where is order 42?');
```

- The MCP endpoint is open to everyone until you set `auth` (OAuth 2.1).
- In `barejs/memory`, the scope `{ tenantId, userId }` comes from your code, never from the model.

## Edge and serverless

`barejs/edge` is a smaller framework: routes with schemas, `group()`, middleware, `derive()`, `macro()`, `docs()`, `rpc()`, logins, cookies, SSE and the typed client. See the table of mistakes for what it does not have.

```typescript
import { BareJS, bareAuth, cors, type EdgeContext } from 'barejs/edge';
import { z } from 'zod'; // your own import: barejs/edge has no Type or Z

type Env = { JWT_SECRET: string };

const login = (ctx: EdgeContext<Env>, next: () => Promise<any>) => bareAuth({ secret: ctx.env.JWT_SECRET })(ctx, next);

const app = new BareJS<Env>()
  .use(cors())
  .post('/orders', { body: z.object({ item: z.string() }) }, (ctx) => ctx.status(201).json({ item: ctx.body.item }))
  .get('/me', login, (ctx) => ({ id: ctx.user!.id }));

export default app; // Cloudflare Workers, Vercel Edge, Deno Deploy
```

- In a test: `await app.fetch(new Request('http://localhost/me'), { JWT_SECRET: '…' })`.
- AWS Lambda: `export const handler = awsLambda(app)`. Cloudflare Pages: `export const onRequest = handle(app)`. Netlify: `export default handle(app)`.
- Next.js, Astro, SvelteKit, Nuxt: `new BareJS({ prefix: '/api' })`, then `export const GET = app.fetch; export const POST = app.fetch;`.

## Import paths

| Import | What it has |
| :--- | :--- |
| `barejs` | `BareJS`, `BareRouter`, `Type` and `Z`, `bareRpc`, `bareClient`, `bareTransformer`; logins: `bareAuth`, `createToken`, `revokeToken`, `basicAuth`, `hasRole`, `Hash`; protection: `cors`, `csrf`, `securityHeaders`, `rateLimit`, `timeout`, `idempotency`, `circuitBreaker`, `createSingleflight`; `redisStore`, `compress`, `staticFile`, `file`, `healthcheck`, `logger`, `tracing` |
| `barejs/edge` | `BareJS` for edge runtimes, with the middleware and logins above |
| `barejs/client` | `bareRpc`, `bareClient`, `bareTransformer` for the browser |
| `barejs/store` | `memoryStore`, `sqliteStore`, `upstashStore`, `d1Store`, `kvStore`; `toRateLimitStore`, `toCacheStore`, `toIdempotencyStore` |
| `barejs/cache` | `cache`: keeps replies |
| `barejs/etag` | `etag`: `304` for replies that did not change |
| `barejs/html` | `html`, `raw`, `escapeHtml` |
| `barejs/jsx` | `jsx`, `Suspense`, `renderToString`, `htmlResponse`, `streamResponse`. In `tsconfig.json`: `"jsx": "react-jsx", "jsxImportSource": "barejs"` |
| `barejs/ssg` | `toSSG`: writes pages at build time |
| `barejs/queue` | `createQueue`: jobs in the background |
| `barejs/workflow` | `defineWorkflow`: steps that survive a restart |
| `barejs/grpc` | `grpc`, `defineService`, `createGrpcServer`, `proto`, `toProto`: gRPC server with its own HTTP/2 (Bun 1.5+, Node 20+; own `port`, or `samePort: true` for the port of the app) |
| `barejs/webhooks` | `verifyWebhook`, `sendWebhook`, `signWebhookPayload` |
| `barejs/mcp` | `mcp`, `getMcpAuth` |
| `barejs/agent` | `createAgent`, `openaiModel`, `anthropicModel`, `toolsFromApp`, `toolsFromMcp`, `tokenBudgetInterceptor`, `toolApprovalInterceptor` |
| `barejs/memory` | `createMemory`, `memoryDriver`, `storeMemoryDriver`, `toMcpTools`, `toAgentTools` |
| `barejs/ai` | `aiStream`, `aiDataStream`, `parseOpenAISSE` |
| `barejs/devtools` | `devtools`: page at `/__bare`, off in production |
| `barejs/metrics` | `metrics`: Prometheus page at `/metrics` |
| `barejs/otel` | `otel`, `createOtlpExporter` |
| `barejs/aws-lambda` | `awsLambda` |
| `barejs/cloudflare-pages` | `handle` |
| `barejs/netlify` | `handle` |

## Before you say it is done

1. Type-check: `bunx tsc --noEmit`.
2. Run the tests. `app.request()` and `bareRpc(app)` also run middleware and validation.
3. Print the routes with `bun server.ts --routes`. It also names routes that are registered twice.
