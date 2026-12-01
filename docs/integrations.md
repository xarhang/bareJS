# External Integrations

Because BareJS is built on Web Standard `Request` (`ctx.req`) and `Response`, most modern TypeScript ecosystem libraries plug in directly in 1–5 lines without framework-specific adapters.

---

## 1. Better-Auth

Mount Better-Auth's Web Standard `handler(req)` directly on `/api/auth/*`:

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

app.use('/api/*', bareAuth({
  algorithms: ['RS256'],
  jwksUri: 'https://YOUR_TENANT.auth0.com/.well-known/jwks.json',
  issuer: 'https://YOUR_TENANT.auth0.com/',
  audience: 'https://api.example.com'
}));

app.get('/api/profile', (ctx) => ({ user: ctx.user }));
```

---

## 4. Clerk (`@clerk/backend` or Built-in JWKS)

Use `@clerk/backend`'s `authenticateRequest(ctx.req)` or BareJS's built-in `bareAuth({ jwksUri })`:

```typescript
import { BareJS } from 'barejs';
import { createClerkClient } from '@clerk/backend';

const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY! });
const app = new BareJS();

app.use('/api/*', async (ctx, next) => {
  const requestState = await clerk.authenticateRequest(ctx.req);
  if (!requestState.isSignedIn) {
    return ctx.status(401).json({ error: 'Unauthorized' });
  }
  ctx.set('auth', requestState.toAuth());
  return next();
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

`@opentelemetry/instrumentation-http` captures HTTP spans at the runtime layer. Add a lightweight middleware to attach route metadata and `requestId`:

```typescript
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { BareJS } from 'barejs';

const tracer = trace.getTracer('barejs-app');
const app = new BareJS();

app.use(async (ctx, next) => {
  return tracer.startActiveSpan(`${ctx.req.method} ${new URL(ctx.req.url).pathname}`, async (span) => {
    span.setAttribute('http.request_id', ctx.requestId);
    try {
      const res = await next();
      if (res instanceof Response) span.setAttribute('http.status_code', res.status);
      return res;
    } catch (err: any) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
});
```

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

Use `bareTreaty` from Client or Server Components for end-to-end type safety:

```typescript
import { bareTreaty } from 'barejs';
import type { App } from '@/app/api/[[...slug]]/route';

const api = bareTreaty<App>('/api');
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
