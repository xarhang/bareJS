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

// End-to-end typed client (works in-memory for tests or over HTTP)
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
