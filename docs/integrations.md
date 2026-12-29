# External Integrations

Because BareJS is built on Web Standard `Request` (`ctx.req`) and `Response`, most modern TypeScript ecosystem libraries plug in directly in 1–5 lines without framework-specific adapters.

---

## 1. Better-Auth

Mount Better-Auth's Web Standard `handler(req)` directly on `/api/auth/*`:

<!-- docs-run: skip imports a file of the reader -->
```typescript
import { BareJS } from 'barejs';
import { auth } from './auth'; // betterAuth({ ... })

const app = new BareJS();

app.all('/api/auth/*', (ctx) => auth.handler(ctx.req));

// Optional: protect routes using Better-Auth session
app.derive(async (ctx) => {
  const session = await auth.api.getSession({ headers: ctx.req.headers });
  return { session };
});
```

---

## 2. GraphQL Yoga

Mount GraphQL Yoga's `yoga.fetch(req)` directly on `/graphql`:

```typescript
import { BareJS } from 'barejs';
import { createSchema, createYoga } from 'graphql-yoga';

const yoga = createYoga({
  schema: createSchema({
    typeDefs: `type Query { hello: String }`,
    resolvers: { Query: { hello: () => 'Hello from BareJS + Yoga!' } }
  })
});

const app = new BareJS();
app.all('/graphql', (ctx) => yoga.fetch(ctx.req));
```

---

## 3. Auth0 (Built-in JWKS Verification — Zero Extra SDK)

BareJS's built-in `bareAuth` supports `RS256` / `ES256` with automatic JWKS fetching, key rotation caching, and `issuer` / `audience` checks:

```typescript
import { BareJS, bareAuth } from 'barejs';

const app = new BareJS();

app.group('/api', bareAuth({
  algorithms: ['RS256'],
  jwksUri: 'https://YOUR_TENANT.auth0.com/.well-known/jwks.json',
  issuer: 'https://YOUR_TENANT.auth0.com/',
  audience: 'https://api.example.com'
}), (api) => {
  api.get('/profile', (ctx) => ({ user: ctx.user }));
});
```

---

## 4. Clerk (`@clerk/backend` or Built-in JWKS)

Use `@clerk/backend`'s `authenticateRequest(ctx.req)` or BareJS's built-in `bareAuth({ jwksUri })`:

```typescript
import { BareJS } from 'barejs';
import { createClerkClient } from '@clerk/backend';

const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY! });
const app = new BareJS();

app.group('/api', async (ctx, next) => {
  const requestState = await clerk.authenticateRequest(ctx.req);
  if (!requestState.isSignedIn) {
    return ctx.status(401).json({ error: 'Unauthorized' });
  }
  ctx.set('auth', requestState.toAuth());
  return next();
}, (api) => {
  api.get('/me', (ctx) => ({ auth: ctx.get('auth') }));
});
```

---

## 5. Sentry (`@sentry/bun` / `@sentry/node`)

`@sentry/bun` and `@sentry/node` instrument the runtime HTTP server automatically. Add `app.onError()` to capture handled/unhandled route errors with `requestId` context:

```typescript
import * as Sentry from '@sentry/bun'; // or '@sentry/node'
import { BareJS } from 'barejs';

Sentry.init({ dsn: process.env.SENTRY_DSN });

const app = new BareJS();

app.onError((err, ctx) => {
  Sentry.captureException(err, {
    extra: { requestId: ctx.requestId, url: ctx.req.url, method: ctx.req.method }
  });
  return ctx.status(err.status || 500).json({ error: 'Internal Server Error', requestId: ctx.requestId });
});
```

---

## 6. OpenTelemetry (`@opentelemetry/api`)

On `BareJS`, `await next()` in a middleware returns before the handler runs, so a middleware cannot end a span after it. (`BareEdge` does wait.) Make the span in an `onResponse` hook, which runs when the response is ready:

```typescript
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { BareJS } from 'barejs';

const tracer = trace.getTracer('barejs-app');

const app = new BareJS()
  .onResponse((req, res, durationMs) => {
    const end = Date.now();
    const span = tracer.startSpan(`${req.method} ${new URL(req.url).pathname}`, { startTime: end - durationMs });
    span.setAttribute('http.response.status_code', res.status);
    if (res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end(end);
  })
  .get('/users/:id', (ctx) => ({ id: ctx.params.id }));
```

This span is made after the request, so spans that your handler starts are not its children. If you do not need the OpenTelemetry SDK, the built-in exporter wraps the handler: `app.use(otel({ url, serviceName }))` from `barejs/otel`.

---

## 7. Meta Frameworks (Next.js, Astro, SvelteKit, Nuxt, Remix, SolidStart, TanStack Start)

Because `app.fetch` (and `BareEdge.fetch` in `barejs/edge`) is a Web Standard `(req: Request) => Response | Promise<Response>` handler and safely ignores non-string framework context arguments, you can mount a BareJS API inside any Web Standard meta framework using `new BareJS({ prefix: '/api' })` or `new BareJS().basePath('/api')`.

### Next.js (App Router)

Mount a catch-all API route at `app/api/[[...slug]]/route.ts`:

```typescript
import { BareJS, Type } from 'barejs';

const app = new BareJS({ prefix: '/api' })
  .get('/health', () => ({ ok: true }))
  .post(
    '/echo',
    { body: Type.Object({ message: Type.String() }) },
    (ctx) => ({ echoed: ctx.body.message })
  );

export type App = typeof app;

export const GET = app.fetch;
export const POST = app.fetch;
export const PUT = app.fetch;
export const PATCH = app.fetch;
export const DELETE = app.fetch;
export const OPTIONS = app.fetch;
export const HEAD = app.fetch;
```

> **Edge Runtime:** If you export `export const runtime = 'edge';` in Next.js, import `BareEdge` from `'barejs/edge'` instead of `'barejs'` (`new BareEdge({ prefix: '/api' })`).

Use `bareRpc` from Client or Server Components for end-to-end type safety:

```typescript
import { bareRpc } from 'barejs';
import type { App } from '@/app/api/[[...slug]]/route';

const api = bareRpc<App>('/api');
const { data } = await api.echo.post({ body: { message: 'hello' } });
```

### Astro

Create `src/pages/api/[...slug].ts`:

```typescript
import type { APIRoute } from 'astro';
import { BareJS } from 'barejs';

const app = new BareJS({ prefix: '/api' })
  .get('/hello', () => ({ message: 'Hello from BareJS + Astro!' }));

export const ALL: APIRoute = ({ request }) => app.fetch(request);
```

### SvelteKit

Create `src/routes/api/[...slug]/+server.ts`:

```typescript
import type { RequestHandler } from './$types';
import { BareJS } from 'barejs';

const app = new BareJS({ prefix: '/api' })
  .get('/hello', () => ({ message: 'Hello from BareJS + SvelteKit!' }));

export const fallback: RequestHandler = ({ request }) => app.fetch(request);
```

### Nuxt 3 / Nitro

Create `server/api/[...].ts`:

```typescript
import { defineEventHandler, toWebRequest } from 'h3';
import { BareJS } from 'barejs';

const app = new BareJS({ prefix: '/api' })
  .get('/hello', () => ({ message: 'Hello from BareJS + Nuxt!' }));

export default defineEventHandler((event) => app.fetch(toWebRequest(event)));
```

### Remix / React Router v7 / SolidStart / TanStack Start

Forward the Web Standard `request` directly to `app.fetch(request)` in any catch-all API route:

```typescript
// Remix / React Router v7 — app/routes/api.$.ts
import { BareJS } from 'barejs';

const app = new BareJS({ prefix: '/api' })
  .get('/hello', () => ({ message: 'Hello from BareJS!' }));

export const loader = ({ request }: { request: Request }) => app.fetch(request);
export const action = ({ request }: { request: Request }) => app.fetch(request);
```

---

## 8. ORMs (Prisma, Drizzle, Kysely, TypeORM)

Inject your ORM client via module scope or `app.derive()`, declare `response` schemas to strip internal columns automatically, and close connections cleanly in `app.onStop()`:

### Prisma (`@prisma/client`)

```typescript
import { BareJS, Type } from 'barejs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const UserPublic = Type.Object({
  id: Type.Integer(),
  email: Type.String(),
  name: Type.String()
});

const app = new BareJS()
  .get('/users/:id{[0-9]+}', {
    params: Type.Object({ id: Type.Integer() }),
    response: { 200: UserPublic, 404: Type.Object({ error: Type.String() }) }
  }, async (ctx) => {
    const user = await prisma.user.findUnique({ where: { id: ctx.params.id } });
    if (!user) {
      ctx.status(404);
      return { error: 'Not found' };
    }
    return user; // passwordHash / undeclared fields are automatically stripped
  })
  .onStop(async () => {
    await prisma.$disconnect();
  });
```

### Drizzle ORM (`drizzle-orm`)

```typescript
import { BareJS, Type } from 'barejs';
import { drizzle } from 'drizzle-orm/node-postgres'; // or 'drizzle-orm/bun-sqlite' | 'drizzle-orm/mysql2'
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { users } from './schema';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);

const app = new BareJS()
  .get('/users/:id{[0-9]+}', {
    params: Type.Object({ id: Type.Integer() })
  }, async (ctx) => {
    const [row] = await db.select().from(users).where(eq(users.id, ctx.params.id));
    if (!row) return ctx.status(404).json({ error: 'Not found' });
    return row;
  })
  .onStop(async () => {
    await pool.end();
  });
```

### Kysely (`kysely`)

```typescript
import { BareJS } from 'barejs';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';

const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.DATABASE_URL }) })
});

const app = new BareJS()
  .get('/products', () => db.selectFrom('products').selectAll().execute())
  .onStop(async () => {
    await db.destroy();
  });
```

### TypeORM (`typeorm`)

```typescript
import 'reflect-metadata';
import { BareJS } from 'barejs/node';
import { DataSource } from 'typeorm';
import { Order } from './entities/Order';

const dataSource = new DataSource({
  type: 'postgres', // 'mysql' | 'oracle' | 'sqlite'
  url: process.env.DATABASE_URL,
  entities: [Order]
});
await dataSource.initialize();

const app = new BareJS()
  .get('/orders', () => dataSource.getRepository(Order).find())
  .onStop(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });
```

---

## 9. Native Database Drivers (PostgreSQL, MySQL, Oracle, SQLite, MongoDB, Redis)

### PostgreSQL (`Bun.sql` / `postgres` / `pg`)

<!-- docs-run: skip needs a PostgreSQL server -->
```typescript
// Bun native SQL (zero external driver):
import { sql } from 'bun';
import { BareJS } from 'barejs';

const app = new BareJS()
  .get('/users', async () => await sql`SELECT id, email FROM users LIMIT 50`);

// Or Node.js / Bun with `pg`:
// import { Pool } from 'pg';
// const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
// app.get('/users', async () => (await pool.query('SELECT id, email FROM users LIMIT 50')).rows);
// app.onStop(() => pool.end());
```

### MySQL / MariaDB (`mysql2/promise`)

```typescript
import { BareJS, Type } from 'barejs';
import mysql from 'mysql2/promise';

const pool = mysql.createPool({
  uri: process.env.MYSQL_URL,
  connectionLimit: 20
});

const app = new BareJS()
  .get('/orders/:id{[0-9]+}', { params: Type.Object({ id: Type.Integer() }) }, async (ctx) => {
    const [rows] = await pool.execute('SELECT id, total FROM orders WHERE id = ?', [ctx.params.id]);
    return rows;
  })
  .onStop(() => pool.end());
```

### Oracle Database (`oracledb` — Thin Mode, Zero Instant Client)

```typescript
import { BareJS, Type } from 'barejs/node';
import oracledb from 'oracledb';

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;

const pool = await oracledb.createPool({
  user: process.env.ORACLE_USER,
  password: process.env.ORACLE_PASSWORD,
  connectString: process.env.ORACLE_CONNECT_STRING, // e.g. 'localhost:1521/FREEPDB1'
  poolMin: 2,
  poolMax: 20
});

const app = new BareJS()
  .get('/employees/:id{[0-9]+}', { params: Type.Object({ id: Type.Integer() }) }, async (ctx) => {
    const conn = await pool.getConnection();
    try {
      const result = await conn.execute(
        'SELECT employee_id, first_name, email FROM employees WHERE employee_id = :id',
        { id: ctx.params.id }
      );
      return result.rows ?? [];
    } finally {
      await conn.close();
    }
  })
  .onStop(async () => {
    await pool.close(10);
  });
```

### SQLite (`bun:sqlite` / `better-sqlite3`), MongoDB & Redis

- **SQLite (`bun:sqlite`):** `const db = new Database('app.db'); db.run('PRAGMA journal_mode = WAL');` (see [`examples/sqlite-rest-api.ts`](../examples/sqlite-rest-api.ts)).
- **MongoDB (`mongodb`):** `const client = new MongoClient(process.env.MONGO_URL!); await client.connect(); app.onStop(() => client.close());`
- **Redis (`Bun.redis` / `ioredis`):** BareJS includes `redisStore(client, { prefix })` out of the box for distributed `rateLimit()`, `idempotency()`, and `bareAuth()` token revocation, and `redisClientStore(client, { prefix })` from `barejs/store` (also with `node-redis`) for `cache()`, workflows, queues and your own data. [Which one to choose](guide.md#choose-a-store).

---

## 10. Frontend SSR, SPA & Full-Stack Patterns

- **Next.js / Astro / SvelteKit / Nuxt / Remix SSR:** Mount `export const GET = app.fetch` (Section 7) and call `bareRpc(app)` in Server Components / loaders for **zero-network in-process typed RPC** during SSR, and `bareRpc<App>('/api')` in the browser.
- **Vite / React / Vue / Svelte SPA:** Serve the built frontend bundle with `app.use(staticFile('./dist', { spa: true, etag: true }))` alongside your `/api/*` routes. If the build also writes `.br` or `.gz` files, add `precompressed: true`.
- **Zero-Bundle Server-Rendered HTML & Streaming SSR:**
  - Lightweight templates / HTMX: `import { html, raw } from 'barejs/html';`
  - Component SSR + streaming `<Suspense>`: `import { jsx, Suspense, streamResponse } from 'barejs/jsx';`
  - Pre-rendered static sites: `import { toSSG } from 'barejs/ssg';`

