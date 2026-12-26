# BareJS Production Cookbook & Recipes

Copy-pasteable, production-hardened patterns using BareJS built-in APIs and zero-dependency subpaths.

---

## 1. JWT Authentication + RBAC Macro + Revocation

```typescript
import { BareJS, bareAuth, createToken, Hash, Type } from 'barejs';

const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters');
}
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
    return { user: { id: 'u_1', role: 'admin' } };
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

### 1.1 Asymmetric JWT (`EdDSA`, `PS256`, `ML-DSA`), JWKS & External `jose` (JWE)

`bareAuth()` and `createToken()` natively support all 16 standard Web Crypto JWS algorithms (`HS256/384/512`, `RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA`, and Post-Quantum `ML-DSA-44/65/87`) with **SPKI PEM**, **JWK (`BareJwk`)**, **`CryptoKey`**, or remote **JWKS** — on both `barejs` and `barejs/edge`:

```typescript
import { BareJS, bareAuth, createToken } from 'barejs';

// A) EdDSA (Ed25519) or RSA-PSS (PS256) or Post-Quantum (ML-DSA-65 on Bun >= 1.4 / Node >= 24.7)
const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'Ed25519' }, // or { name: 'ML-DSA-65' } / { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1,0,1]), hash: 'SHA-256' }
  true,
  ['sign', 'verify']
) as CryptoKeyPair;

const token = await createToken({ sub: 'u_1', role: 'admin' }, privateKey, { expiresIn: '15m' });
// Algorithm is auto-inferred from CryptoKey or JWK (or pass `algorithms: ['EdDSA']` explicitly)
app.get('/ed', bareAuth({ publicKey }), (ctx) => ({ user: ctx.user }));

// B) Remote JWKS (Auth0, Clerk, Keycloak, Supabase, Cognito)
app.get('/sso', bareAuth({
  jwksUri: 'https://your-tenant.auth0.com/.well-known/jwks.json',
  algorithms: ['RS256', 'ES256', 'EdDSA'],
  issuer: 'https://your-tenant.auth0.com/',
  audience: 'https://api.myapp.com'
}), (ctx) => ({ user: ctx.user }));
```

**Integrating external libraries (e.g. `jose` for JWE Encrypted JWTs or custom `crit` extensions):**

Because BareJS middleware is a plain `(ctx, next) => ...` function, plugging in `jose`, Better Auth, or Clerk takes ~10 lines and populates the exact same `ctx.user`:

```typescript
import { jwtDecrypt } from 'jose';
import type { Context, Next } from 'barejs';

const jweSecret = new TextEncoder().encode(process.env.JWE_KEY_32_BYTES!);

const jweAuth = async (ctx: Context, next: Next) => {
  const token = ctx.req.headers.get('Authorization')?.replace(/^Bearer\s+/, '');
  if (!token) return ctx.status(401).json({ error: 'Bearer JWE required' });
  try {
    const { payload } = await jwtDecrypt(token, jweSecret, {
      issuer: 'urn:myapp:issuer',
      audience: 'urn:myapp:api'
    });
    ctx.set('user', payload);
    return next();
  } catch {
    return ctx.status(401).json({ error: 'Invalid or expired JWE token' });
  }
};

app.get('/vault', jweAuth, (ctx) => ({ secretData: true, user: ctx.user }));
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
      // Automatically invoked via ctx.defer() in LIFO order AFTER handler ctx.defer() callbacks (even on error)!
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
import { aiStream, parseOpenAISSE } from 'barejs/ai';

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
      if (res.body) {
        for await (const chunk of parseOpenAISSE(res.body)) {
          if (chunk.text) emit.text(chunk.text);
        }
      }
      emit.done();
    })
  )
  .use(mcp({ path: '/mcp', name: 'my-assistant' }));

app.listen(3000);
```

---

## 4. Distributed Rate-Limiting, Caching & Idempotency with `barejs/store`

Switch seamlessly from local dev (`memoryStore()` / `sqliteStore(db)`) to multi-region production (`upstashStore()`, or `d1Store(env.DB)` on Cloudflare):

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

> **Cloudflare:** Workers KV is eventually consistent and has no atomic operations, so it cannot hold a lock. `toIdempotencyStore()`, `defineWorkflow()`, `storeMemoryDriver()`, `app.cron({ store })` and `queue.restore()` throw when they get a `kvStore()`. Bind a D1 database and use `d1Store(env.DB)` (it creates its own table). `kvStore()` remains fine for `cache()` and approximate rate limits.

---

## 5. Durable Multi-Step Order Workflow + Signed Webhooks

Persist completed steps so a server crash never replays already-saved steps. For external side effects (such as charging a card), **also pass a deterministic idempotency key to the payment provider** (exact parameter name depends on your SDK) so a crash *between* the provider call and saving the step cannot double-charge. Events are stored under dedicated keys (safe against multi-node overwrites) and per-run execution is serialized with a distributed `BareStore` lock. On serverless/edge, enable `suspendOnSleep: true` and wake sleeping runs via `app.cron()` or a Cloudflare Cron Trigger calling `orderWorkflow.resumeDue()`:

```typescript
import { BareJS } from 'barejs';
import { upstashStore } from 'barejs/store';
import { defineWorkflow } from 'barejs/workflow';
import { verifyWebhook } from 'barejs/webhooks';

// Use sqliteStore(db) for single-node persistent disk, upstashStore(...) for multi-node/serverless, or d1Store(env.DB) on Cloudflare
const store = upstashStore({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!
});

const orderWorkflow = defineWorkflow('order-fulfillment', async (input: { orderId: string; amount: number }, step) => {
  const receipt = await step.run('charge-card', () =>
    // Forward a deterministic idempotency key to your payment provider SDK (parameter name varies by provider)
    paymentProvider.charge({ amount: input.amount, idempotencyKey: input.orderId })
  );
  await step.sleep('fraud-cooldown', 60_000); // Suspends cleanly instead of holding a timer
  const approval = await step.waitForEvent<{ approvedBy: string }>('wait-fraud-check', 'fraud.cleared');
  const tracking = await step.run('dispatch', () => ({ trackingId: `TRK_${input.orderId}`, by: approval.approvedBy }));
  return { receipt, tracking };
}, { store, suspendOnSleep: true });

const app = new BareJS()
  .cron('wake-orders', 10_000, async () => { await orderWorkflow.resumeDue(); }, { store })
  .post('/orders/:id', async (ctx) => {
    const order = await db.orders.find(ctx.params.id); // the price comes from your data, never from the client
    return orderWorkflow.start({ orderId: order.id, amount: order.amount }, { runId: order.id });
  })
  .post('/webhooks/fraud', verifyWebhook({ secret: process.env.WEBHOOK_SECRET! }), async (ctx) => {
    const { orderId, approvedBy } = ctx.body;
    // bufferIfNotFound: true buffers webhooks that arrive before start() finishes creating the run
    return orderWorkflow.sendEvent(orderId, 'fraud.cleared', { approvedBy }, { bufferIfNotFound: true });
  });
```

---

## 5.1 Multi-Tenant AI Agent with Memory over an OAuth-Protected MCP Server

Use `expose: 'annotated'` (opt-in via `detail: { mcp: true }`) or `include`/`exclude` + `maxTools` to avoid LLM context bloat on large apps. `mcp()` automatically blocks re-entrant `app.fetch()` recursion loops (`maxDepth: 1` by default) when you forward `{ context: { req: ctx.req } }` to `agent.run()`:

```typescript
import { BareJS } from 'barejs';
import { mcp, getMcpAuth } from 'barejs/mcp';
import { createMemory } from 'barejs/memory';
import { toMcpTools } from 'barejs/memory';
import { createAgent, openaiModel, toolsFromMcp, tokenBudgetInterceptor } from 'barejs/agent';

const memory = createMemory(); // use storeMemoryDriver(sqliteStore(db)) on single-node, or upstashStore(...) for multi-node

const app = new BareJS().use(mcp({
  expose: 'annotated', // Only expose routes with detail: { mcp: true } + explicit custom tools
  maxDepth: 1,         // Rejects nested MCP -> route -> MCP self-recursion
  auth: {
    resource: 'https://api.example.com/mcp',
    authorizationServers: ['https://auth.example.com'],
    requiredScopes: ['mcp:read'],
    verifyToken: async (token) => verifyAccessToken(token) // -> { sub, scopes, tenantId } | null
  },
  tools: toMcpTools(memory, (ctx) => ({ tenantId: getMcpAuth(ctx)!.tenantId!, userId: getMcpAuth(ctx)!.sub }))
}));

// Any MCP client (Claude Code, Cursor, ChatGPT) can now sign in via OAuth and call memory_* tools.
// Or drive the same server from your own agent:
const tools = await toolsFromMcp('https://api.example.com/mcp', {
  headers: { authorization: `Bearer ${userToken}` },
  maxTools: 20
});
const agent = createAgent({
  model: openaiModel({ apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4.1-mini' }),
  tools,
  interceptors: [tokenBudgetInterceptor({ maxTotalTokens: 20_000 })]
});
console.log((await agent.run('Remember that I prefer oolong tea')).text);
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
  .onStop(() => otelMw.exporter.stop());
```

---

## 7. Multi-Core Cluster, Distributed Cron, Restart-Safe In-Process Queue & Graceful Shutdown

> **Scaling note:** on one machine, the workers of `listenCluster()` run each `app.cron()` job once per tick without a `store` ([what the workers share](guide.md#what-the-workers-share)). For several machines or Kubernetes pods, `app.cron({ store })` uses a distributed lock so only **one** instance executes per tick. `barejs/queue` is a lightweight **in-process** background queue with restart recovery (`restore()` acquires a short claim lock to prevent duplicate claims during rolling restarts) — scope `storeKey` per pod (e.g. `process.env.POD_NAME`; the workers of one `listenCluster()` separate their jobs by themselves) or use a dedicated distributed broker (**BullMQ**, **Upstash QStash**, **AWS SQS**) for horizontally scaled multi-pod job queues. Likewise, `sqliteStore()` is for single-node / persistent-disk deployments; use `upstashStore()`, or `d1Store(env.DB)` on Cloudflare, for shared multi-node state (`kvStore()` has no locks, so `app.cron({ store })` and `restore()` throw with it).

```typescript
import { BareJS, healthcheck } from 'barejs';
import { createQueue } from 'barejs/queue';
import { upstashStore } from 'barejs/store';

const store = upstashStore({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

// One storeKey per pod. The workers of listenCluster() keep their jobs apart under it, and take over those of a dead worker
const jobs = createQueue({ concurrency: 4, store, storeKey: `app:queue:email:${process.env.POD_NAME ?? 'main'}` })
  .process('welcome', async (p: { to: string }) => { /* send email */ });

const app = new BareJS()
  .use(healthcheck({ path: '/healthz' }))
  // onStart() runs in the workers, not in the main process of listenCluster().
  // Re-run pending and interrupted jobs after a restart (at-least-once, claim-locked against concurrent boots)
  .onStart(async () => { await jobs.restore(); })
  // The store makes one pod run the job per tick; the workers of one machine do not need it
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
  `barejs/edge` is intentionally zero-Node (zero `node:*` imports) for Cloudflare Workers / Vercel Edge / Deno Deploy. Use `barejs` (or `barejs/node`) for Node/Bun server APIs like `file()` or `staticFile()`.
- **Why is my response not cached?**
  `cache()` prints one warning that names the reason. See [what `cache()` stores](guide.md#what-cache-stores).
- **Can a background task use `ctx` after the reply?**
  A `Context` is never reused, so it cannot touch another request. Read what the task needs (`ctx.ip`, headers, body) before you return, because changes made after the reply have no effect and request data may be gone.
- **How do I keep TypeScript fast with 100–300+ routes?**
  Split domain endpoints into separate `new BareRouter()` modules (e.g. `usersRouter`, `ordersRouter`) and mount them via `app.route('/users', usersRouter)` instead of chaining 200+ `.get()` calls on a single `BareJS` instance.
- **Does BareJS work under strict CSP / `--disallow-code-generation-from-strings`?**
  Yes. BareJS probes dynamic code evaluation once at startup and automatically falls back to interpreted Radix routing, pipeline execution, and response projection with zero `EvalError`s when `new Function` is blocked.

---

## 9. Proxy Another Server

Returning the `fetch()` response as it is works on every engine. `fetch()` decompresses the body, and BareJS removes the `Content-Encoding` and `Content-Length` of the compressed one:

```typescript
import { BareJS } from 'barejs';

const app = new BareJS().get('/api/*', (ctx) => {
  const { pathname, search } = new URL(ctx.req.url);
  return fetch(`https://upstream.example.com${pathname}${search}`, { signal: ctx.signal });
});
```

If you build a new `Response` from it, BareJS cannot tell that it came from `fetch()`, so delete both headers yourself:

```typescript
import { BareJS } from 'barejs';

const app = new BareJS().get('/proxy', async () => {
  const r = await fetch('https://upstream.example.com/data');
  const headers = new Headers(r.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.set('x-proxied', '1');
  return new Response(r.body, { status: r.status, headers });
});
```
