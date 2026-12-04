# BareJS Production Cookbook & Recipes

Copy-pasteable, production-hardened patterns using BareJS built-in APIs and zero-dependency subpaths.

---

## 1. JWT Authentication + RBAC Macro + Revocation

```typescript
import { BareJS, bareAuth, createToken, Hash, Type } from 'barejs';

const SECRET = process.env.JWT_SECRET!;
const revoked = new Set<string>();

const app = new BareJS()
  .macro({
    requireRole: {
      beforeHandle: (ctx, role: 'admin' | 'editor') => {
        if (!ctx.user) return ctx.problem(401, 'Authentication required');
        if (ctx.user.role !== role && ctx.user.role !== 'admin') {
          return ctx.problem(403, `Requires ${role} role`);
        }
      }
    }
  })
  .post('/auth/login', {
    body: Type.Object({ email: Type.String({ format: 'email' }), password: Type.String({ minLength: 8 }) })
  }, async (ctx) => {
    const valid = await Hash.verify(ctx.body.password, storedPasswordHash);
    if (!valid) return ctx.problem(401, 'Invalid credentials');
    const token = await createToken({ sub: 'u_1', role: 'admin', jti: crypto.randomUUID() }, SECRET, { expiresIn: '15m' });
    await ctx.setCookie('session', token, { httpOnly: true, secure: true, sameSite: 'Lax', maxAge: 900 });
    return { token };
  })
  .group('/admin', bareAuth({
    secret: SECRET,
    cookieName: 'session',
    revocationStore: {
      revoke: (jti) => { revoked.add(jti); },
      isRevoked: (jti) => revoked.has(jti)
    }
  }), (r) => {
    r.delete('/users/:id', { requireRole: 'admin' }, (ctx) => ({ deleted: ctx.params.id }));
  });
```

---

## 2. Database Connection Scoping with `ctx.defer()` & `Symbol.asyncDispose`

Never leak DB connections or transactions even when a handler throws:

```typescript
import { BareJS } from 'barejs';

const app = new BareJS()
  .derive(async () => {
    const conn = await pool.acquire();
    return {
      db: conn,
      // Automatically invoked AFTER the handler finishes (or throws)!
      [Symbol.asyncDispose]: async () => { await conn.release(); }
    };
  })
  .post('/transfer', async (ctx) => {
    const tx = await ctx.db.begin();
    let committed = false;
    ctx.defer(async () => {
      if (!committed) await tx.rollback();
    });

    await tx.exec('UPDATE accounts SET balance = balance - 100 WHERE id = 1');
    await tx.exec('UPDATE accounts SET balance = balance + 100 WHERE id = 2');
    await tx.commit();
    committed = true;
    return { ok: true };
  });
```

---

## 3. AI Chat API + MCP Server + Live DevTools

Expose your existing REST routes to Claude / Cursor via MCP and inspect live latency at `/__bare`:

```typescript
import { BareJS, Type } from 'barejs';
import { mcp } from 'barejs/mcp';
import { devtools } from 'barejs/devtools';
import { aiStream } from 'barejs/ai';

const app = new BareJS()
  .use(devtools({ path: '/__bare' })) // auto-disabled when NODE_ENV=production
  .get('/weather/:city', {
    detail: { summary: 'Get current weather for a city' }
  }, (ctx) => ({ city: ctx.params.city, tempC: 30 }))
  .post('/ai/chat', {
    body: Type.Object({ prompt: Type.String() })
  }, (ctx) =>
    aiStream(async (emit) => {
      // Aborts automatically if the user clicks Stop
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: emit.signal,
        headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: ctx.body.prompt }] })
      });
      emit.text('Streaming response...');
      emit.done();
    })
  )
  .use(mcp({ path: '/mcp', name: 'my-assistant' }));

app.listen(3000);
```

---

## 4. Distributed Rate-Limiting, Caching & Idempotency with `barejs/store`

Switch seamlessly from local dev (`memoryStore()` / `sqliteStore(db)`) to multi-region production (`upstashStore()` / `kvStore(env.KV)`):

```typescript
import { BareJS, rateLimit, idempotency } from 'barejs';
import { cache } from 'barejs/cache';
import { upstashStore, toRateLimitStore, toCacheStore, toIdempotencyStore } from 'barejs/store';

const store = upstashStore({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!
});

const app = new BareJS()
  .use(rateLimit({ max: 120, windowMs: 60_000, store: toRateLimitStore(store) }))
  .get('/products', cache({ cache: toCacheStore(store, 60_000), cacheControl: 'public, max-age=60' }), () => ({ items: [] }))
  .post('/payments', idempotency({ store: toIdempotencyStore(store), ttlMs: 300_000 }), (ctx) => ({ charged: true }));
```

---

## 5. Durable Multi-Step Order Workflow + Signed Webhooks

Persist completed steps so a server crash never double-charges a customer:

```typescript
import { BareJS } from 'barejs';
import { memoryStore } from 'barejs/store';
import { defineWorkflow } from 'barejs/workflow';
import { verifyWebhook } from 'barejs/webhooks';

const store = memoryStore(); // swap for sqliteStore(db) or upstashStore(...) in production

const orderWorkflow = defineWorkflow('order-fulfillment', async (input: { orderId: string }, step) => {
  const receipt = await step.run('charge-card', () => ({ receiptId: `rcpt_${input.orderId}` }));
  const approval = await step.waitForEvent<{ approvedBy: string }>('wait-fraud-check', 'fraud.cleared');
  const tracking = await step.run('dispatch', () => ({ trackingId: `TRK_${input.orderId}`, by: approval.approvedBy }));
  return { receipt, tracking };
}, { store });

const app = new BareJS()
  .post('/orders/:id', (ctx) => orderWorkflow.start({ orderId: ctx.params.id }, { runId: ctx.params.id }))
  .post('/webhooks/fraud', verifyWebhook({ secret: process.env.WEBHOOK_SECRET! }), async (ctx) => {
    const { orderId, approvedBy } = ctx.body;
    return orderWorkflow.sendEvent(orderId, 'fraud.cleared', { approvedBy });
  });
```

---

## 6. Observability: OpenTelemetry OTLP + Prometheus Metrics

```typescript
import { BareJS } from 'barejs';
import { otel } from 'barejs/otel';
import { metrics } from 'barejs/metrics';

const otelMw = otel({
  url: process.env.OTLP_URL || 'http://localhost:4318/v1/traces',
  serviceName: 'billing-api',
  headers: { authorization: `Bearer ${process.env.OTLP_TOKEN}` }
});

const app = new BareJS()
  .use(otelMw)
  .use(metrics({ path: '/metrics', prefix: 'billing_' }))
  .get('/health', () => ({ ok: true }))
  .onStop(() => otelMw.stop());
```

---

## 7. Multi-Core Cluster, Distributed Cron/Queue & Graceful Shutdown

```typescript
import { BareJS, healthcheck } from 'barejs';
import { createQueue } from 'barejs/queue';
import { upstashStore } from 'barejs/store';

const store = upstashStore({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

const jobs = createQueue({ concurrency: 4, store, storeKey: 'app:queue:email' })
  .process('welcome', async (p: { to: string }) => { /* send email */ });
await jobs.restore(); // Resume any pending jobs after a rolling restart

const app = new BareJS()
  .use(healthcheck({ path: '/healthz' }))
  // Distributed lock: only 1 worker/pod executes per tick across the entire cluster
  .cron('sync-invoices', 60_000, async () => { /* ... */ }, { store, lockTtlMs: 55_000 })
  // Clean rolling-update exit for long-lived SSE / AI streams
  .get('/events', (ctx) => ctx.sse(async (send) => {
    const combined = AbortSignal.any([ctx.signal, app.shutdownSignal]);
    while (!combined.aborted) {
      send({ ts: Date.now() });
      await Bun.sleep(1000);
    }
  }))
  .onDrain(async () => { await jobs.stop(); })
  .onStop(async () => { /* close DB pools */ });

app.listenCluster(8443, undefined, '0.0.0.0', {
  engine: 'auto', // Bun native -> uWebSockets.js -> node:http
  tls: {
    keyFileName: '/etc/certs/server.key',
    certFileName: '/etc/certs/server.crt'
  }
});
```

---

## 8. Troubleshooting & FAQ

- **Why is `ctx.body` `undefined`?**
  `ctx.body` is automatically populated when you attach a route schema (`{ body: ... }`). On schema-less routes, call `await ctx.jsonBody()` (enforces 1 MB limit) or `await ctx.req.json()`.
- **Why did `barejs/devtools` return `404` in production?**
  `devtools()` automatically disables itself when `NODE_ENV=production` for security. Pass `devtools({ enabled: true })` only if you explicitly protect `/__bare` behind auth/VPN.
- **Why did `barejs/edge` fail to import `node:fs`?**
  `barejs/edge` is intentionally zero-Node (`39 KB`) for Cloudflare Workers / Vercel Edge / Deno Deploy. Use `barejs` (or `barejs/node`) for Node/Bun server APIs like `file()` or `staticFile()`.
- **How do I avoid `Context` Use-After-Free in background tasks?**
  `Context` instances are pooled and reset after the response is sent. Either call `ctx.detach()` before handing `ctx` to a background task (`setTimeout`, queue, etc.) so that instance is never recycled, or copy the needed primitives (`const ip = ctx.ip; const body = ctx.body;`) beforehand.
- **How do I keep TypeScript fast with 100–300+ routes?**
  Split domain endpoints into separate `new BareRouter()` modules (e.g. `usersRouter`, `ordersRouter`) and mount them via `app.route('/users', usersRouter)` instead of chaining 200+ `.get()` calls on a single `BareJS` instance.
- **Does BareJS work under strict CSP / `--disallow-code-generation-from-strings`?**
  Yes. BareJS probes dynamic code evaluation once at startup and automatically falls back to interpreted Radix routing, pipeline execution, and response projection with zero `EvalError`s when `new Function` is blocked.
