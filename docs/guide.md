# BareJS Guide

> New to BareJS? Start with [Getting Started](start.md), which builds a small API step by step.

One chapter for each task, with examples to copy. All options with their defaults are in the [reference](reference.md), and longer recipes in the [cookbook](cookbook.md).

| You want to | Chapter |
| :--- | :--- |
| Start a project | [Create a project](#create-a-project) |
| Answer requests | [Routes](#routes) · [Validation](#validation) · [Middleware and plugins](#middleware-and-plugins) |
| Protect the app | [Logins and security](#logins-and-security) · [Limits and repeated requests](#limits-and-repeated-requests) |
| Send and receive more than JSON | [Files](#files) · [WebSocket and SSE](#websocket-and-sse) · [HTML, JSX and static sites](#html-jsx-and-static-sites) |
| Make it easy to call | [Typed client, OpenAPI and JSON-RPC](#typed-client-openapi-and-json-rpc) · [gRPC](#grpc) |
| Make replies cheaper | [Caching and compression](#caching-and-compression) |
| Work with AI | [AI: tools, agents and memory](#ai-tools-agents-and-memory) |
| Work in the background | [Stores, jobs and workflows](#stores-jobs-and-workflows) |
| Run it | [Logs, metrics and health](#logs-metrics-and-health) · [Several CPU cores](#several-cpu-cores) · [Edge and serverless](#edge-and-serverless) |
| Test it | [Testing and debugging](#testing-and-debugging) |

---

<a id="0-project-scaffolding-create-barejs"></a>
## Create a project

Create a production-ready BareJS app (pre-configured with JSON logging, `securityHeaders()`, `healthcheck()`, and OpenAPI 3.1 `/docs`) for **Bun**, **Node.js**, **Node.js + `uWebSockets.js`**, **Deno**, **Cloudflare Workers**, **Cloudflare Pages**, **Netlify**, or **AWS Lambda**:

```bash
# Interactive prompt
bun create barejs my-app

# Or pick a runtime directly
bun create barejs my-bun-app --bun
bun create barejs my-node-app --node
bun create barejs my-uws-app --node-uws
bun create barejs my-deno-app --deno
bun create barejs my-edge-app --edge
bun create barejs my-pages-app --cloudflare-pages
bun create barejs my-netlify-app --netlify
bun create barejs my-lambda-app --aws-lambda
```

<a id="ai-agent-skill-claude-code-cursor-codex-opencode"></a>
### Teach your AI assistant

This adds the BareJS skill to Claude Code, Cursor, Codex or OpenCode, so that it knows the API:

```bash
bunx skills add xarhang/bareJS
# or: npx skills add xarhang/bareJS
```

---

## Routes

```typescript
import { BareJS, BareRouter } from 'barejs';

const app = new BareJS();

app.get('/users/:id', (ctx) => ({ id: ctx.params.id }));                  // /users/42
app.get('/animals/:type?', (ctx) => ({ type: ctx.params.type ?? 'all' })); // /animals and /animals/cat
app.get('/orders/:id{[0-9]+}', (ctx) => ({ id: Number(ctx.params.id) })); // only digits
app.get('/files/*', (ctx) => ({ path: ctx.params['*'] }));                 // everything after /files/

// Routes with the same start, and middleware for them alone
app.group('/api', (ctx, next) => next(), (api) => {
  api.get('/status', () => 'ok'); // /api/status
});

// A part of the app in a file of its own
const users = new BareRouter().get('/', () => []).post('/', (ctx) => ctx.status(201).json({ id: 1 }));
app.route('/users', users);
```

There are `get`, `post`, `put`, `patch`, `delete`, `options`, `head` and `all`. A handler returns what the client gets: an object or an array becomes JSON, a string becomes text, a generator is streamed, and a `Response`, `Blob` or `Uint8Array` is sent as it is. Everything on `ctx` is in the [reference](reference.md#1-context-ctx-reference).

For the types of [`bareRpc`](#typed-client-openapi-and-json-rpc), chain the calls: `new BareJS().get(…).post(…)`.

---

<a id="1-unified-route-validation--auto-coercion-body-query-params-headers"></a>
## Validation

Put the schemas between the path and the handler. The handler runs only when everything fits, and TypeScript knows the types. The route also appears with its schemas in [`app.docs()`](#typed-client-openapi-and-json-rpc).

```typescript
import { BareJS, Type } from 'barejs';

const app = new BareJS();

app.post('/orders/:orderId', {
  detail: { summary: 'Create Order', tags: ['Orders'] },
  params: Type.Object({ orderId: Type.Integer() }),              // "42" -> 42
  query: Type.Object({ notify: Type.Optional(Type.Boolean()) }), // "true" -> true
  headers: Type.Object({ 'x-api-version': Type.Optional(Type.String()) }),
  body: Type.Object({
    item: Type.String({ minLength: 1 }),
    qty: Type.Integer({ minimum: 1 })
  }),
  response: Type.Object({
    orderId: Type.Number(),
    item: Type.String()
  }),
  stripUnknown: true,     // remove fields that the body schema does not name
  maxBodySize: 512 * 1024 // 512 KB, then 413
}, (ctx) => ({
  orderId: ctx.params.orderId, // number
  item: ctx.body.item,
  internal_cost: 9999          // not in the response schema, so it is not sent
}));
```

- **A wrong request** gets `400` with a [code](errors.md#request-data) such as `VALIDATION_FAILED` and the place of the mistake.
- **Unknown fields in the body** stay in `ctx.body` with TypeBox and JSON Schema unless you set `stripUnknown: true`. Set it before you write `ctx.body` to a database, or a client can send `role: 'admin'`.
- **`response`** removes the fields that it does not name, such as a password hash. It can also hold one schema for each status: `{ 200: User, 404: NotFound }`. With `ctx.sse()` or a generator, it holds for each part that is sent.

Every kind of schema works in these places: TypeBox (`Type`, comes with BareJS), Zod (`Z`, comes with BareJS), plain JSON Schema, and each library with Standard Schema, such as Valibot and ArkType:

```typescript
import { BareJS, Z, z, native } from 'barejs';

const app = new BareJS();

app.post('/zod', { body: Z.object({ email: Z.string().email() }) }, (ctx) => ({ email: ctx.body.email }));
app.post('/json-schema', {
  body: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }
}, (ctx) => ctx.body);

// The same as middleware, only for the body and without types in the handler
app.post('/zod-middleware', z(Z.object({ email: Z.string().email() })), (ctx) => ctx.body);
app.post('/native', native({
  properties: { title: { type: 'string' }, priority: { type: 'number' } },
  required: ['title'] // 'priority' is optional
}), (ctx) => ctx.body);
```

The API docs and the MCP tools need the JSON Schema of a schema. TypeBox, Zod and ArkType give it. For Valibot, wrap the schema in `toStandardJsonSchema()` from `@valibot/to-json-schema`; without it the checks still work, but the docs show only an object.

---

## Middleware and plugins

Middleware is a function `(ctx, next)`. Return a reply to stop the request, or `next()` to let it continue. `app.use()` adds it to the routes that come after it, also on `BareEdge` and inside a group. For a single route, put it before the handler: `app.get('/admin', hasRole('admin'), handler)`.

<a id="middleware-order-and-next"></a>
### Order and `next()`

On `BareJS`, `await next()` returns **before** the handler runs, and its value is not the response. It only lets the request continue. `BareEdge` does wait and returns the response. So do not time, trace or clean up after `await next()` on `BareJS`:

- after the response: `app.onResponse((req, res, durationMs) => ...)`
- clean-up for one request: `ctx.defer(fn)`
- timing and spans: the built-in `tracing()` or `otel()`, which do wrap the handler

Your own middleware can call built-in middleware, for example to apply it under a condition. Return what it returns:

```typescript
import { BareJS, timeout } from 'barejs';

const app = new BareJS();
const limit = timeout(5000);

app.get('/report', (ctx, next) => (ctx.query.full ? next() : limit(ctx, next)), () => ({ rows: 10 }));
```

Create it once, outside the function: `idempotency()`, `circuitBreaker()` and `rateLimit()` keep state. `cache()` stores nothing for the first request to such a route. Inside a handler, `idempotency()` only sees the work that it gets as `next`: `return idem(ctx, () => pay(ctx))`.

<a id="4-type-safe-context-derivation-appderive-plugins--lifecycle-hooks"></a>
### Add values to `ctx`

`app.derive()` runs for each request and adds typed values. `app.macro()` makes an option for routes:

```typescript
const withUser = new BareJS()
  .derive((ctx) => ({
    requestTime: Date.now(),
    traceId: ctx.requestId
  }))
  .macro({
    role: {
      beforeHandle: (ctx, role: string) => (ctx.user?.role === role ? undefined : ctx.problem(403, 'Not allowed'))
    }
  })
  .get('/trace', (ctx) => ({ traceId: ctx.traceId, requestTime: ctx.requestTime })) // typed as string and number
  .get('/admin', { role: 'admin' }, () => 'welcome');
```

<a id="request-cleanup-ctxdefer-symbolasyncdispose--rfc-9457-ctxproblem"></a>
### Clean up after a request

A value of `derive()` with `Symbol.asyncDispose` or `Symbol.dispose` is closed after the reply, also when the handler throws. `ctx.defer()` does the same for one function. The last one registered runs first, and the functions of the handler run before the values of `derive()`:

```typescript
import { BareJS } from 'barejs';

const app = new BareJS()
  .derive(() => ({
    tx: {
      query: (sql: string) => sql,
      async [Symbol.asyncDispose]() { /* auto-closed after handler completes */ }
    }
  }))
  .get('/users/:id', (ctx) => {
    ctx.defer(() => { /* LIFO cleanup, runs even if handler throws */ });
    if (ctx.params.id === '0') {
      return ctx.problem(404, { code: 'USER_NOT_FOUND', detail: 'User does not exist' });
    }
    return { id: ctx.params.id };
  });
```

`ctx.problem()` answers in the standard format for API errors (RFC 9457). More about errors: [errors of your own](errors.md#errors-of-your-own).

### Plugins, start, stop and errors

```typescript
// A plugin is an app, or an object with install()
app.use({
  name: 'health-plugin', // the same name is added only once
  install(instance: any) {
    instance.get('/healthz', (ctx: any) => ({ ok: true, requestId: ctx.requestId }));
  }
});

app.onStart(() => console.log('Database ready'));
app.onDrain(async () => console.log('Draining in-flight requests...'));
app.onStop(async () => console.log('Cleaned up resources'));
app.onError((err, ctx) => {
  const status = err.status || 500;
  const message = status >= 500 && process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message;
  return ctx.status(status).json({ status: 'error', message, requestId: ctx.requestId });
});
```

`app.onRequest((req) => …)` and `app.onResponse((req, res, durationMs) => …)` see every request and every reply.

---

<a id="3-production-security-suite-idempotency--singleflight"></a>
## Logins and security

Put these first, before the routes:

```typescript
import { BareJS, securityHeaders, cors, csrf } from 'barejs';

const app = new BareJS()
  .trustProxy(['10.0.0.0/8', '127.0.0.1']) // the addresses of your proxy, so that ctx.ip is the client and cannot be forged
  .use(securityHeaders())
  .use(cors({ origin: ['https://app.example.com'], credentials: true }))
  .use(csrf({ allowedOrigins: ['https://app.example.com'] }));
```

### Passwords and tokens

```typescript
import { BareJS, Hash, Type, bareAuth, createToken, hasRole, revokeToken } from 'barejs';

const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  throw new Error('JWT_SECRET (>= 32 random characters) must be configured');
}
const app = new BareJS();

app.post('/login', { body: Type.Object({ password: Type.String() }) }, async (ctx) => {
  // Made with `await Hash.make(password)` when the user signed up, and read from your database here
  const valid = await Hash.verify(ctx.body.password, storedPasswordHash);
  if (!valid) return ctx.problem(401, 'Wrong password');

  const token = await createToken({ id: 1, role: 'admin', jti: crypto.randomUUID() }, SECRET, { expiresIn: '1h' });
  return { token };
});

// The client sends `Authorization: Bearer <token>`
app.get('/admin', bareAuth({ secret: SECRET }), hasRole('admin'), (ctx) => ({ user: ctx.user }));

// Refuse a token before it expires
app.post('/logout', bareAuth({ secret: SECRET }), async (ctx) => {
  await revokeToken(ctx.user!.jti);
  return { ok: true };
});

// Tokens of a login service, with its public keys
app.get('/sso', bareAuth({ algorithms: ['RS256', 'ES256'], jwksUri: 'https://auth.example.com/.well-known/jwks.json' }), (ctx) => ctx.user);
```

- `bareAuth({ secret, isRevoked: async (payload) => … })` asks your own list, and `revocationStore: redisStore(…)` shares revoked tokens between several machines.
- `basicAuth({ user, pass })` protects a small internal page with one password.
- To protect everything but the login, use `app.group('/api', bareAuth({ secret }), (api) => { … })`.
- A complete login with roles, a cookie and logout is in the [cookbook](cookbook.md#1-jwt-authentication--rbac-macro--revocation).

<a id="2-cookies-hmac-signed-cookies--safe-file-uploads"></a>
### Cookies

A cookie is `HttpOnly` and `SameSite=Lax` unless you change it. With `secret` it is signed, so the client cannot change it:

```typescript
app.post('/session', async (ctx) => {
  await ctx.setCookie('session_id', 'user_42', {
    secret: process.env.COOKIE_SECRET!,
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    maxAge: 3600
  });
  return { loggedIn: true };
});

app.get('/session', async (ctx) => {
  const userId = await ctx.getSignedCookie('session_id', process.env.COOKIE_SECRET!);
  if (!userId) return ctx.status(401).json({ error: 'Invalid or tampered cookie' });
  return { userId };
});
```

---

## Limits and repeated requests

```typescript
import { BareJS, circuitBreaker, createSingleflight, idempotency, rateLimit, timeout } from 'barejs';

const app = new BareJS()
  .use(timeout(10_000))                          // 408 when a handler takes longer than 10 seconds
  .use(rateLimit({ max: 100, windowMs: 60_000 })); // 429 after 100 requests a minute from one client

// A payment that is sent again with the same `Idempotency-Key` header runs once, and gets the same reply
app.post('/payments', idempotency({ ttlMs: 86_400_000 }), async (ctx) => {
  const body = await ctx.jsonBody();
  return { chargeId: 'ch_101', amount: body.amount, status: 'paid' };
});

// Many requests at the same moment share one run of a slow query
const singleflight = createSingleflight();
app.get('/reports/daily', () => singleflight.do('daily-report', async () => ({ revenue: 125_000, generatedAt: Date.now() })));

// 503 at once while another service is down, instead of waiting for it each time
app.get('/weather', circuitBreaker({ failureThreshold: 3 }), () => fetch('https://weather.example.com/today'));
```

- `singleflight.do(key, fn)` gives the value, and `singleflight(key, fn)` gives `{ data, shared }`.
- Stored replies of `idempotency()` are limited to 10 MB each (`maxSize`) and 64 MB in total (`maxBytes`).
- The state is in memory and shared by the [workers of `listenCluster()`](#what-the-workers-share). For several machines, give `rateLimit()`, `idempotency()` and `bareAuth({ revocationStore })` a store: `const store = redisStore(Bun.redis, { prefix: 'myapp:' })`.

---

## Files

### Receive files

```typescript
app.post('/upload', async (ctx) => {
  const { fields, files } = await ctx.upload({
    maxFileSize: 5 * 1024 * 1024, // 5 MB -> 413 if exceeded
    maxFiles: 3,                  // -> 413 if exceeded
    allowedTypes: ['image/png', 'image/jpeg', 'application/pdf'] // -> 415 if unsupported
  });
  // Each item in `files` has `{ fieldName, filename, safeName, type, size, file }`.
  // `type` is what the client claims (Bun 1.4 takes it from the file name). Check the bytes yourself when it matters.
  return {
    fields,
    uploaded: files.map((f) => ({ safeName: f.safeName, size: f.size, type: f.type, fileName: f.file.name }))
  };
});

// Large files: each one is a stream, so memory use does not grow with the file
app.post('/upload-stream', async (ctx) => {
  const uploaded: string[] = [];
  for await (const part of ctx.uploadStream({ maxFileSize: 500 * 1024 * 1024 })) {
    if (part.type === 'file' && part.stream) {
      await Bun.write(`./uploads/${part.safeName}`, new Response(part.stream));
      uploaded.push(part.safeName!);
    }
  }
  return { uploaded };
});
```

### Send files

```typescript
import { BareJS, file, staticFile } from 'barejs';

const app = new BareJS()
  // One file. `root` is the folder that it cannot leave, and `request` allows parts of it, for video and resumed downloads
  .get('/invoices/:name', (ctx) => file(ctx.params.name, { root: './invoices', download: true, request: ctx.req }))
  // A folder. With `spa: true`, unknown paths get index.html
  .use(staticFile('public', { spa: true, maxAge: 3600, precompressed: true }));
```

- `precompressed: true` sends `app.js.br` or `app.js.gz` in place of `app.js` to a client that accepts it. Make these files in your build. The original has to stay, and a compressed file that is older or not smaller than it is not used.
- In production, `staticFile()` keeps the size and time of files for 30 seconds: `cacheMetadata: { maxEntries: 1024, ttlMs: 30_000 }`.
- Do not let untrusted users create files or symlinks in a folder that you serve. The symlink checks are not complete against someone who can write there: on Bun when the path leads to a file over 64 KB, on Windows, and on Deno without permission to read `/proc`.

---

<a id="5-real-time-websocket-sse-openapi-31-json-rpc-20--client"></a>
## WebSocket and SSE

```typescript
import { BareJS, Type } from 'barejs';

const app = new BareJS();

app.ws('/ws/chat', {
  allowedOrigins: ['https://app.example.com'], // pages on another host that may connect
  open: (ws) => { ws.subscribe('lobby'); ws.send('connected'); },
  message: (ws, msg) => { ws.publish('lobby', msg); ws.send(`echo: ${msg}`); }
});

// With a schema, a message is JSON, and a wrong one never reaches the handler
app.ws('/ws/:room', {
  body: Type.Object({ text: Type.String() }),
  message: (ws, msg) => { ws.publish(ws.data.params.room, msg.text); }
});

// Server-Sent Events: send(data, event?, id?)
app.get('/events', (ctx) => ctx.sse(async (send) => {
  send({ step: 1, msg: 'streaming...' }, 'progress', '1');
}));
```

- A `response` schema on a route with `ctx.sse()` describes the data of each event, and fields that it does not name are not sent. It can also describe the whole event: `Type.Object({ data: Order })`. An event that does not match ends the stream, because its status is already sent. Text is sent as it is.
- `publish()` reaches the subscribers on Bun, Node.js and Deno, also in other [workers](#what-the-workers-share). It does not reach the sender.
- Earlier middleware also runs when a socket is opened. Browsers cannot send an `Authorization` header there, so use a cookie or a value in the query string.
- `ctx.onAbort(() => …)` and `ctx.signal` tell a handler that the client has left. Pass `ctx.signal` to `fetch()` to stop work that nobody waits for.

---

## Typed client, OpenAPI and JSON-RPC

```typescript
import { BareJS, BareRouter, Type, bareClient, bareRpc } from 'barejs';

const usersRouter = new BareRouter().get('/users/:id', {
  params: Type.Object({ id: Type.Integer() }),
  query: Type.Object({ full: Type.Optional(Type.Boolean()) })
}, (ctx) => ({ id: ctx.params.id, full: ctx.query.full }));

const app = new BareJS()
  .route('/api', usersRouter)
  .rpc('/rpc', { add: ({ a, b }: { a: number; b: number }) => a + b }) // JSON-RPC 2.0: single, batch and notifications
  .docs('/docs', { title: 'My BareJS API', version: '1.0.0' });         // a page at /docs and OpenAPI 3.1 at /docs/json

// In the front end: import only the type of the app, and `bareRpc` from 'barejs/client'
const api = bareRpc<typeof app>('https://api.example.com');
const res = await api.api.users({ id: 42 }).get({ query: { full: true } });
if (res.ok) console.log(res.data);
else console.log(res.status, res.error);

// The same with paths, here on the app itself without a network
const client = bareClient(app);
const local = await client.get('/api/users/:id', { params: { id: 42 }, query: { full: true } });
```

`app.docs()` finds `bareAuth()` and `basicAuth()` by itself and shows them as the login of a route.

<a id="client-disconnect-ctxsignal-typed-sse-rpc--rich-type-transformer-baretransformer"></a>
### Send `Date`, `Map` and `Set`

`bareTransformer` is **two-sided**: server handlers (both JSON and SSE routes) must wrap rich-type payloads (`Date`, `Map`, `Set`, `BigInt`, `RegExp`, `URL`) with `bareTransformer.serialize(data)`, and the client passes `{ transformer: bareTransformer }` to `bareRpc()`.

```typescript
import { BareJS, bareRpc, bareTransformer } from 'barejs';

const app = new BareJS()
  .post('/items', (ctx) => {
    // Wrap JSON responses so Date/Set/Map/BigInt survive JSON serialization:
    return bareTransformer.serialize({ name: 'Widget', createdAt: new Date(), tags: new Set(['rpc']) });
  })
  .get('/stream', (ctx) => {
    ctx.onAbort(() => console.log('Client disconnected'));
    return ctx.sse<{ step: number; at: Date }>((async function* () {
      yield bareTransformer.serialize({ step: 1, at: new Date() });
      yield bareTransformer.serialize({ step: 2, at: new Date() });
    })());
  });

const client = bareRpc<typeof app>(app, { transformer: bareTransformer });
const item = await client.items.post();
if (item.ok) {
  console.log(item.data.createdAt instanceof Date, item.data.tags instanceof Set); // true, true
}
const res = await client.stream.get();
if (res.ok) {
  for await (const chunk of res.data) {
    // chunk is compile-time typed as { step: number; at: Date }!
    console.log(chunk.step, chunk.at.toISOString());
  }
}
```

---

## gRPC

[gRPC](https://grpc.io) lets services call each other with small binary messages, from many languages. `barejs/grpc` answers such calls next to your routes, on Bun 1.5 or later and Node.js 20 or later. You need no `.proto` file and no code generator: you write the messages in TypeScript.

<!-- docs-run: skip gRPC needs a real port and Bun 1.5 -->
```typescript
import { BareJS, bareAuth } from 'barejs';
import { GrpcError, GrpcStatus, defineService, grpc, proto } from 'barejs/grpc';

const GetOrder = proto.message({ id: proto.int32(1) }, 'GetOrder'); // 1 is the field number
const Order = proto.message({ id: proto.int32(1), item: proto.string(2) }, 'Order');

const orders = defineService('shop.Orders', {
  Get: {
    request: GetOrder,
    response: Order,
    handler: (req) => {
      if (req.id > 100) throw new GrpcError(GrpcStatus.NOT_FOUND, `No order ${req.id}`);
      return { id: req.id, item: 'tea' };
    }
  },
  List: {
    kind: 'server-stream', // or 'client-stream', 'bidi-stream'
    request: GetOrder,
    response: Order,
    async *handler() {
      for (let id = 1; id <= 3; id++) yield { id, item: 'tea' };
    }
  }
});

const plugin = grpc({ port: 50051, services: [orders] });

const app = new BareJS()
  .get('/', () => 'Hello over HTTP')
  .use(bareAuth({ secret: process.env.JWT_SECRET! })) // also counts for the gRPC calls
  .use(plugin);

await app.listen(3000); // HTTP on 3000, gRPC on 50051
console.log(plugin.toProto()); // the .proto file for clients in other languages
```

- **Middleware that stands before `grpc()` runs for each call**, so logins and rate limits hold there too. The client sends the token as metadata: `authorization: Bearer <token>`. A `401` arrives as `UNAUTHENTICATED`, a `403` as `PERMISSION_DENIED` and a `429` as `RESOURCE_EXHAUSTED`.
- **In a handler**, the second argument has `ctx.user`, `ctx.metadata` and `ctx.signal`, which ends when the client leaves or its time is over.
- **One port for both**: `grpc({ samePort: true, services })` answers on the port of `app.listen()`. See [what it costs and when it does not work](reference.md#grpc-same-port).
- **Health checks and reflection**: set `health: true` (or pass `createGrpcHealth()`) for `grpc.health.v1.Health` (`Check`, `Watch`, `List`; `app.stop()` flips it to `NOT_SERVING`), and `reflection: true` for `grpc.reflection.v1` / `v1alpha` so tools such as `grpcurl` can discover your services without a `.proto` file. Middleware before `grpc()` runs for health checks too, and the probes of Kubernetes send no token, so let `/grpc.health.v1.Health/` pass your login, as [this example](https://github.com/xarhang/bareJS/blob/main/examples/grpc-api.ts) does.
- **Typed client and compression**: call services from Bun or Node.js with `createGrpcClient('http://127.0.0.1:50051', orders)`, reusing the same `defineService()` and `proto.message()` definitions. Pass `compression: 'gzip'` on server and/or client to opt into gzip framing (decompressed payloads stay bounded by `maxMessageBytes`, and those that wait for a handler by `maxSessionMemory`). Leaving a `for await` loop over a stream cancels the call.
- **`app.stop()`** lets running calls end first, for up to 5 seconds.
- A browser cannot call gRPC. Use [`bareRpc`](#typed-client-openapi-and-json-rpc) there.
- To put it behind Caddy or nginx, see [Deploy](deploy.md#grpc-next-to-the-app). All options are in the [reference](reference.md#grpcoptions).

---

<a id="9-optional-modular-subpaths-barejshtml-barejsetag-barejscache-barejsaws-lambda"></a>
## HTML, JSX and static sites

<a id="xss-safe-html-templates-barejshtml"></a>
### HTML templates

`html` escapes every value, so text from a user cannot become markup. `raw()` is for HTML that you wrote yourself:

```typescript
import { BareJS } from 'barejs';
import { html, raw } from 'barejs/html';

const app = new BareJS().get('/profile', (ctx) => {
  const name = ctx.query.name || 'Guest';
  const badge = raw('<span class="verified">✓</span>');
  return html`<h1>Hello ${name}</h1>${badge}`.toResponse();
});
```

<a id="jsx-streaming-ssr-barejsjsx--static-site-generation-barejsssg"></a>
### JSX and pages made at build time

```typescript
import { BareJS } from 'barejs';
import { jsx, Suspense, streamResponse } from 'barejs/jsx';
import { toSSG } from 'barejs/ssg';

const Slow = async () => jsx('p', { children: 'Loaded asynchronously!' });

const app = new BareJS()
  .get('/', () => streamResponse(
    jsx(Suspense, { fallback: jsx('p', { children: 'Loading...' }), children: jsx(Slow, null) })
  ));

// Pre-render static GET routes to ./static at build time:
await toSSG(app, { dir: './static', routes: ['/'] });
```

To write `<p>` instead of `jsx('p', …)`, set `"jsx": "react-jsx"` and `"jsxImportSource": "barejs"` in `tsconfig.json`.

---

<a id="edge-cache--cache-control-middleware-barejscache"></a>
<a id="dynamic-api-etag-middleware-barejsetag"></a>
## Caching and compression

```typescript
import { BareJS, compress } from 'barejs';
import { cache } from 'barejs/cache';
import { etag } from 'barejs/etag';
import { memoryStore, toCacheStore } from 'barejs/store';

const app = new BareJS()
  .use(compress()) // zstd, br or gzip, whatever the client accepts
  .use(etag())     // 304 when the client already has the reply; { weak: false } makes a strong ETag with SHA-256
  .get('/feed', cache({
    cache: toCacheStore(memoryStore(), 60_000),
    cacheControl: 'public, max-age=60, stale-while-revalidate=30'
  }), () => ({ updatedAt: Date.now() }));
```

On Cloudflare Workers, leave out `cache`: `cache({ cacheControl: 'public, max-age=60' })` then uses the cache of the platform (`caches.default`).

`compress()` and `etag()` pass a body on unchanged when it is not complete after 1 second, and stop reading it when the client leaves.

### What `cache()` stores

`cache()` stores a `GET` response only when it cannot depend on more than the cache key, which is the URL plus the headers in `vary`.

- A request with cookies, `Authorization`, `ctx.user` or a header that BareJS does not know is not cached. Put the header in `vary` if the response depends on it, or in `ignoreHeaders` if it does not.
- A response is not stored when the handler or middleware read something that is not in the key: a request header (also a common one such as `Accept-Language`), `ctx.ip`, all headers at once, `ctx.user`, or a value that earlier middleware put on `ctx`, `ctx.store` or `ctx.req`. List values that are the same for every caller in `ignoreValues`.
- With `keyGenerator`, requests with a login can be cached, so the key must tell callers apart. What the function reads counts as part of the key.
- `cacheControl` becomes `private` on a response that depends on the caller.
- One console warning says why a response was not stored.

```typescript
import { BareJS } from 'barejs';
import { cache } from 'barejs/cache';

const app = new BareJS()
  .derive(() => ({ db: { products: () => [{ id: 1 }] } }))
  .get('/products', cache({
    vary: 'Accept-Language',
    ignoreHeaders: ['x-build-id'],  // added by our proxy, same response
    ignoreValues: ['db']            // shared by every caller
  }), (ctx) => ({ language: ctx.req.headers.get('accept-language'), items: ctx.db.products() }));
```

**Limit:** `cache()` sees what is read through `ctx`. In production it cannot see user state that you keep elsewhere, such as a module variable or `AsyncLocalStorage`. Keep such state on `ctx`, or put it in `keyGenerator`.

While `NODE_ENV` is unset or `development`, `cache()` also runs the handler again on a cache hit. It warns when the new response differs, which points to state that is missing from the key.

---

<a id="10-production-kit-subpaths-mcp-devtools-queue-webhooks-metrics-ai--request-cleanup"></a>
## AI: tools, agents and memory

<a id="1-line-mcp-server-barejsmcp--live-devtools-barejsdevtools"></a>
### Offer your routes to an AI (MCP)

```typescript
import { BareJS, Type } from 'barejs';
import { mcp } from 'barejs/mcp';

const app = new BareJS()
  .post('/orders', {
    body: Type.Object({ item: Type.String(), qty: Type.Integer() }),
    detail: { summary: 'Create a new order' }
  }, (ctx) => ({ created: ctx.body }))
  .use(mcp({ path: '/mcp', name: 'orders-mcp' })); // after the routes: POST /orders is now the tool `post_orders`
```

The name of a tool is `detail.operationId`, or the method and the path: `DELETE /orders/:id` is `delete_orders_by_id`. By default every route is a tool. In a large app, use `expose: 'annotated'` and mark the routes with `detail: { mcp: true }`.

<a id="mcp-oauth-21-barejsmcp-auth"></a>
### Logins for the MCP endpoint

Turn the MCP endpoint into a standards-compliant **OAuth 2.1 protected resource** (RFC 9728) so Claude Code, Cursor, Codex, VS Code and ChatGPT can sign users in through the browser instead of pasting API keys:
```typescript
import { BareJS } from 'barejs';
import { mcp, getMcpAuth } from 'barejs/mcp';

const app = new BareJS().use(mcp({
  path: '/mcp',
  auth: {
    resource: 'https://api.example.com/mcp',            // canonical URL of this MCP server
    authorizationServers: ['https://auth.example.com'], // your OAuth 2.1 issuer(s)
    scopesSupported: ['mcp:read', 'mcp:write'],
    requiredScopes: ['mcp:read'],                       // every request
    toolScopes: { delete_order: ['mcp:write'] },        // per tool
    verifyToken: async (token, ctx) => {                // JWT/JWKS check or token introspection
      const claims = await verifyJwt(token);
      return claims ? { sub: claims.sub, scopes: claims.scope.split(' '), tenantId: claims.org } : null;
    }
  },
  tools: [{ name: 'whoami', description: 'Current user', inputSchema: { type: 'object', properties: {} },
            handler: (_args, ctx) => ({ sub: getMcpAuth(ctx)?.sub }) }]
}));
```
- Serves `GET /.well-known/oauth-protected-resource` and the path-scoped `/.well-known/oauth-protected-resource/mcp`.
- Missing/invalid token → `401` + `WWW-Authenticate: Bearer error="invalid_token", resource_metadata="…"`; missing scope → `403` `insufficient_scope`.
- `verifyToken` throwing is treated as `invalid_token` (the error message is never sent to the client).
- Read the authenticated principal with `getMcpAuth(ctx)` (equivalent to `ctx.get('mcpAuth')`).
- Omit `auth` and nothing changes (no enforcement, no metadata routes).

<a id="agent-memory-barejsmemory--ai-agents-barejsagent"></a>
### Agents and memory

```typescript
import { BareJS } from 'barejs';
import type { Context } from 'barejs';
import { mcp, getMcpAuth } from 'barejs/mcp';
import { createMemory, storeMemoryDriver, toMcpTools } from 'barejs/memory';
import { createAgent, openaiModel, toolsFromApp, tokenBudgetInterceptor, toolApprovalInterceptor } from 'barejs/agent';
import { sqliteStore } from 'barejs/store';

// Memory is isolated per { tenantId, userId, namespace }; swap the driver for durable storage.
const memory = createMemory({ driver: storeMemoryDriver(sqliteStore(db)) /*, embed: myEmbedFn */ });
const scopeOf = (ctx: Context) => ({ tenantId: getMcpAuth(ctx)!.tenantId!, userId: getMcpAuth(ctx)!.sub });

const app = new BareJS()
  .get('/products', () => [{ id: 1, name: 'Pen' }])
  .use(mcp({ auth: mcpAuthOptions /* the `auth` object shown above */, tools: toMcpTools(memory, scopeOf) })); // memory_save/search/get/delete/link

const agent = createAgent({
  model: openaiModel({ apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4.1-mini' }), // or anthropicModel(...)
  // The routes and the memory tools of `app`. Without MCP: tools: toAgentTools(memory, { tenantId: 't1', userId: 'u1' })
  tools: await toolsFromApp(app, { headers: { authorization: `Bearer ${userToken}` } }),
  interceptors: [
    tokenBudgetInterceptor({ maxTotalTokens: 20_000 }),
    toolApprovalInterceptor({ requireApprovalFor: ['delete_order'], approve: (call) => askHuman(call) })
  ],
  maxSteps: 8
});

const result = await agent.run('What did I say about tea?');  // { text, messages, steps, usage, stopReason }
const response = agent.stream('Summarize my orders', { format: 'vercel' }); // SSE ('sse') or Vercel Data Stream v1
const durable = agent.asWorkflow('support-agent', { store }); // every model/tool call is a crash-resumable step
```
- **Scope safety:** memory tools take the scope from your resolver / fixed scope — **never from model-supplied arguments** — so a prompt-injected model cannot read another tenant's data.
- `createMemory().search()` is multilingual Unicode BM25 powered by `Intl.Segmenter` (proper dictionary word segmentation for English, Chinese, Japanese, Thai, Lao, Vietnamese, and all Unicode scripts) with optional vector + Reciprocal Rank Fusion when you pass `embed`.
- `mcp()` accepts `application/json` only and refuses browser pages from other hosts; list web clients in `allowedOrigins`. Non-browser clients send no `Origin` and are not affected. Without `auth`, a `GET` to a host name other than `localhost` shows the lists only if the name is in `allowedOrigins`; `POST` with `tools/list` works as before.
- `toolsFromApp(app)` requires `mcp()` on the app; calls run through `app.fetch()` so validation, auth and middleware still apply. Use `toolsFromMcp(url, { headers })` for remote MCP servers.
- Provider adapters are non-streaming; `agent.stream()` streams loop events (text per turn, tool calls/results, usage).

### Stream text to the browser

`aiStream()` sends SSE, and `aiDataStream()` the format of the Vercel AI SDK. `parseOpenAISSE(stream)` reads the stream of a model:

```typescript
import { BareJS } from 'barejs';
import { aiStream } from 'barejs/ai';

const app = new BareJS().get('/ai/chat', () => aiStream(async (emit) => {
  emit.text('Hello from BareJS AI!');
  emit.done();
}));
```

---

<a id="opentelemetry-otlp-barejsotel-unified-store-barejsstore--durable-workflows-barejsworkflow"></a>
## Stores, jobs and workflows

### Choose a store

A store keeps the state of `rateLimit()`, `idempotency()`, `cache()`, workflows, queues and memory:

| Store | Use it for |
| :--- | :--- |
| `memoryStore()` | One machine, and state that may be lost at a restart |
| `sqliteStore(db)` | One machine, and state that survives a restart |
| `redisClientStore(client)`, `upstashStore({ url, token })` | Several machines |
| `d1Store(env.DB)` | Cloudflare Workers |
| `kvStore(binding)` | Cloudflare KV, only for `cache()` and rough limits, because it is not exact |

```typescript
import { BareJS, rateLimit, idempotency } from 'barejs';
import { cache } from 'barejs/cache';
import { upstashStore, toRateLimitStore, toCacheStore, toIdempotencyStore } from 'barejs/store';

const store = upstashStore({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!
});

const app = new BareJS()
  .use(rateLimit({ max: 100, windowMs: 60_000, store: toRateLimitStore(store) }))
  .get('/catalog', cache({ cache: toCacheStore(store, 60_000), cacheControl: 'public, max-age=60' }), () => ({ items: [] }))
  .post('/orders', idempotency({ store: toIdempotencyStore(store) }), () => ({ ok: true }));
```

**`redisStore()` or `redisClientStore()`?** Both use the Redis or Valkey that you have, and both may use the same one:

| | `redisStore(client)` | `redisClientStore(client)` |
| :--- | :--- | :--- |
| Import from | `barejs` | `barejs/store` |
| For | `rateLimit()`, `idempotency()` and the `revocationStore` of `bareAuth()` | `cache()`, workflows, queues, memory, `app.cron()` and your own data |
| How to pass it | As it is: `rateLimit({ store: redisStore(client) })` | As it is, but through `toCacheStore()`, `toRateLimitStore()` or `toIdempotencyStore()` for those three |
| Clients | `Bun.redis`, `ioredis` | `Bun.redis`, `ioredis`, `node-redis` |
| Start of its keys | `barejs:` | `bare:` |

When you need only the first group, take `redisStore()`. When you need the second group as well, one `redisClientStore()` can do both, except the `revocationStore`.

### Write your own store

A store is an object with a few async methods, so any database can be one. [`examples/postgres-store.ts`](https://github.com/xarhang/bareJS/blob/main/examples/postgres-store.ts) is a complete one for PostgreSQL. Copy it into your app, and use it like the others:

<!-- docs-run: skip needs a PostgreSQL server -->
```typescript
import { BareJS, rateLimit } from 'barejs';
import { toRateLimitStore, type BareStore } from 'barejs/store';
import { Pool } from 'pg';

declare const postgresStore: (db: Pool) => BareStore; // from your copy: import { postgresStore } from './postgres-store'

const store = postgresStore(new Pool({ connectionString: process.env.DATABASE_URL }));

const app = new BareJS()
  .use(rateLimit({ max: 100, windowMs: 60_000, store: toRateLimitStore(store) }))
  .onStop(() => store.close?.());
```

For MySQL, Oracle or another database, keep the methods and change the SQL:

| Method | What it must do |
| :--- | :--- |
| `get(key)` | Give back the value, or `undefined` when there is none or its time is over |
| `set(key, value, ttlMs?)` | Write the value. Without `ttlMs` it stays |
| `del(key)` | Delete the key |
| `incr(key, ttlMs)` | Add 1 and give back `{ count, resetAt }`. The time starts with the first count and later ones do not move it. After its end the count starts at 1 again |
| `lock(key, token, ttlMs)` | `true` when the lock was free, its time was over, or `token` has it already. Else `false` |
| `unlock(key, token)` | Delete the lock, but only when `token` has it |
| `keys(prefix?)` | Optional: the keys that start with `prefix`. BareJS does not call it itself |
| `close()` | Optional: end the connection |

- **`incr()` and `lock()` must be one step in the database**, such as one statement or a transaction that locks the row. Reading first and writing after lets two machines take the same lock. If your database cannot do it, set `atomic: false` on the store: then features that need a lock refuse it.
- PostgreSQL does this with `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`. MySQL has `INSERT ... ON DUPLICATE KEY UPDATE` without `RETURNING`, and Oracle has `MERGE`: there, use a transaction with `SELECT ... FOR UPDATE` on a row that exists.
- Several machines start at the same time, so the statement that makes the table can fail on all but one. The example checks again before it gives up.
- Delete expired rows from time to time, as the example does with a small part of its writes.

### Jobs at fixed times

```typescript
// Every 60 seconds, counted from the start of the app
app.cron('clean-up', 60_000, async () => { /* ... */ }, { onError: (err) => console.error(err) });

// Every Monday at 9:00 in Laos
app.cron('weekly-report', '0 9 * * 1', async () => { /* ... */ }, { timezone: 'Asia/Vientiane' });
```

A run never overlaps with the one before it. One worker of `listenCluster()` runs the job; for several machines, add `{ store }`.

**Set `timezone` for a job at a time of the day.** Without it, the clock of the server counts, and many servers and containers run on UTC: there, `'0 9 * * *'` is 16:00 in Laos.

A cron text has five parts: minute, hour, day of the month, month, and day of the week (0 and 7 are Sunday).

| Text | Runs |
| :--- | :--- |
| `'0 9 * * 1'` or `'0 9 * * MON'` | Mondays at 9:00 |
| `'*/15 * * * *'` | Every 15 minutes, at :00, :15, :30 and :45 |
| `'0 8-17 * * MON-FRI'` | Each full hour from 8:00 to 17:00, on working days |
| `'30 0 1,15 * *'` | On the 1st and the 15th at 0:30 |
| `'0 0 13 * 5'` | On the 13th, and on every Friday: with both kinds of days, one is enough |
| `'@hourly'`, `'@daily'`, `'@weekly'`, `'@monthly'`, `'@yearly'` | At the start of each |

- A wrong text, an unknown time zone, and a date that never comes (30 February) throw a `RangeError` when the app starts.
- **A time runs at most once.** A time that comes while the app is down, or while the run before still goes on, is left out. A job that has to finish after a crash belongs in a [`barejs/workflow`](#workflows-that-survive-a-restart) that the cron job starts.
- When the clocks change for summer or winter, a job at a fixed time runs once that day. A job with `*` in the minute or hour follows the clock.
- On Cloudflare Workers there is no `app.cron()`. Their Cron Triggers always use UTC, and there `1` is **Sunday**: write `MON`.

<a id="background-queue-barejsqueue-signed-webhooks-barejswebhooks-prometheus-barejsmetrics--ai-streaming-barejsai"></a>
### Work after the reply, and webhooks

```typescript
import { BareJS } from 'barejs';
import { createQueue } from 'barejs/queue';
import { sendWebhook, verifyWebhook } from 'barejs/webhooks';

const jobs = createQueue({ concurrency: 4, retries: 3 });
jobs.process<{ email: string }>('welcome', async (job) => { /* send email */ });

const app = new BareJS()
  // Receive: a request with a wrong signature gets 401
  .post('/webhooks/stripe', verifyWebhook({ secret: process.env.WEBHOOK_SECRET!, header: 'stripe-signature', toleranceSec: 300 }), (ctx) => {
    jobs.enqueue('welcome', { email: ctx.body.email });
    return { received: true };
  })
  // Send: signed, and tried again when the other side fails
  .post('/orders/:id/ship', async (ctx) => {
    const sent = await sendWebhook('https://partner.example.com/hooks', { shipped: ctx.params.id }, { secret: process.env.WEBHOOK_SECRET! });
    return { delivered: sent.ok };
  })
  .onStop(() => jobs.stop());
```

The queue lives in the process. With `createQueue({ store })` and `await jobs.restore()` at the start, its jobs survive a restart; a job that was running then runs again.

### Workflows that survive a restart

Each `step.run()` is stored, so after a crash the workflow goes on where it stopped and does not charge twice:

```typescript
import { BareJS } from 'barejs';
import { memoryStore } from 'barejs/store';
import { defineWorkflow } from 'barejs/workflow';

const store = memoryStore(); // sqliteStore(db) or upstashStore(...) in production

const orderFlow = defineWorkflow('order-flow', async (input: { id: string }, step) => {
  const charge = await step.run('charge', () => ({ ok: true, id: input.id }));
  await step.sleep('wait', 60_000);
  const approval = await step.waitForEvent<{ approvedBy: string }>('approval', 'order.approved');
  return { charge, approval };
}, { store, suspendOnSleep: true }); // start() returns at the sleep

const app = new BareJS()
  .post('/orders/:id', (ctx) => orderFlow.start({ id: ctx.params.id }, { runId: ctx.params.id }))
  .post('/orders/:id/approve', (ctx) => orderFlow.sendEvent(ctx.params.id, 'order.approved', { approvedBy: 'Ann' }, { bufferIfNotFound: true }))
  .cron('wake-orders', 10_000, async () => { await orderFlow.resumeDue(); }); // goes on with the runs whose sleep is over
```

---

<a id="6-production-observability-hooks--zero-trust-hardening"></a>
## Logs, metrics and health

```typescript
import { BareJS, healthcheck } from 'barejs';
import { devtools } from 'barejs/devtools';
import { metrics } from 'barejs/metrics';
import { otel } from 'barejs/otel';

const app = new BareJS()
  .useLog({ format: 'json' }) // one line for each request; onLog: (entry) => … sends it elsewhere
  .use(healthcheck({
    path: '/health',
    readyPath: '/ready',
    version: '1.0.0',
    checks: { db: async () => true } // false or an error gives 503
  }))
  // Prometheus
  .use(metrics({ path: '/metrics', prefix: 'myapp_' }))
  // OpenTelemetry
  .use(otel({ url: 'https://otlp.example.com/v1/traces', serviceName: 'orders-api' }))
  // A page with the last requests, off in production
  .use(devtools({ path: '/__bare' }))
  .onResponse((req, res, durationMs) => {
    if (durationMs > 1000) console.warn(`slow: ${req.method} ${new URL(req.url).pathname} ${res.status}`);
  });
```

Everyone who can reach `/metrics` can read it, so do not make it public. For a password, write `app.use(basicAuth({ user, pass }), metrics())` as the last line, after all routes: it then holds only for `/metrics`. Traces and your own metrics are in the [cookbook](cookbook.md#6-observability-opentelemetry-otlp--prometheus-metrics).

---

<a id="7-multi-core-clustering-listencluster--nodejs-uwebsocketsjs-driver"></a>
## Several CPU cores

`app.listenCluster()` starts several processes on one port, on Bun, Node.js and Deno. Docker and systemd files are on the [Deploy](deploy.md) page.

```typescript
import { BareJS } from 'barejs';

const app = new BareJS().get('/ping', () => 'pong');

// port, workers (leave it out to fit the CPUs), host, options
app.listenCluster(8443, 4, '0.0.0.0', {
  tls: { keyFileName: '/certs/server.key', certFileName: '/certs/server.crt' }, // optional HTTPS
  maxRequestBodySize: 2 * 1024 * 1024
});
```

Without a number of workers, there is one for each CPU that the app may use. That follows the limit of a container, such as `docker run --cpus=2` or a CPU limit in Kubernetes: 1.5 CPUs give two workers, and 1.4 give one. With one CPU, the app runs in one process. A number that you give always counts.

A worker that dies is started again after 200 ms to 5 s, but not after `stop()`, and not when the app never started.

On Linux, the system divides the new connections evenly between the workers. While one of them is busy with a long calculation, the others get its new connections, on Bun and on Node.js 22.12 or later with `node:http`, also for `barejs/grpc`. That starts after 10 to 40 ms, so shorter work is not affected. `uWebSockets.js` and Deno do not have it. A connection stays with its worker until it closes. On macOS and Windows, one worker gets all of them on Bun, and most of them on Windows with Node.js, so several workers do not make the app faster there.

On Node.js, install `uWebSockets.js` and BareJS uses it by itself, for HTTP and WebSocket. `engine: 'http'` keeps `node:http`, and `engine: 'uws'` fails when the package is missing.

### What the workers share

The built-in parts work as if the workers were one process, without any setting:

| Part | With several workers | To change it |
| :--- | :--- | :--- |
| `rateLimit()` | `max` holds for all workers together | `store`, or `perWorker: true` to count in each worker |
| `idempotency()` | A payment that is sent again runs once, whichever worker gets it | `store` |
| `revokeToken()` | Every worker refuses the token; `await` it to be sure that all of them know | `revocationStore` |
| `app.cron()` | One worker runs the job, and another takes over when that one dies | `store`, or `perWorker: true` to run it in every worker |
| `ws.publish()` | Reaches the subscribers in every worker | None |
| `memoryStore()`, and everything that uses it | One store, whose values must be JSON | Another store, or `perWorker: true` |
| `memoryDriver()` (`barejs/memory`) | One set of records | `storeMemoryDriver(store)`, or `perWorker: true` |
| `metrics()` | `/metrics` shows the sum; a gauge that you set gets a `worker` label | None |
| `barejs/queue` with a `store` | Each worker keeps its own jobs, and takes over those of a worker that is gone | `storeKey` |
| `devtools()` | Shows the requests of all workers | None |

The state is kept in the main process, which serves no requests. It survives a worker that dies, but not a restart of the app. For state that must survive a restart, or for several machines, pass a `store`.

- **The main process also runs your module** up to `listenCluster()`. Start work that belongs to the server, such as a timer or a queue, in `app.onStart()`, which only runs in the workers.
- **Cost:** a request through `rateLimit()` takes one message to the main process and back, and `idempotency()` takes two: about 0.05 to 0.3 ms each. Other routes and `app.listen()` do not change. For a limit on a very busy route, use `perWorker: true` and divide `max` by the number of workers.
- **When the main process does not answer** within 5 seconds, `rateLimit()`, `idempotency()` and `memoryStore()` fail with an error (`status` 503) instead of letting the request through. Other routes go on.
- **Created after the start:** a `rateLimit()`, `idempotency()`, `memoryStore()` or `memoryDriver()` that is created inside a handler needs a `name`, so that the workers know which ones belong together. Create it once and keep it.
- `cache()`, `createSingleflight()` and `circuitBreaker()` work per worker.
- `await app.listenCluster()` returns in the main process when the first worker serves, and throws when none of them could start. `SIGTERM` lets running requests finish.

---

<a id="8-zero-node-edge-runtime-barejsedge"></a>
<a id="8-zero-node-edge-runtime-barejs-edge"></a>
## Edge and serverless

For complete config files, see [Deploy](deploy.md). `barejs/edge` has no `node:*` imports. It runs on Cloudflare Workers, Vercel Edge, Deno Deploy and Fastly Compute:

```typescript
import { BareJS, cors, securityHeaders, createSingleflight } from 'barejs/edge';

const sf = createSingleflight();

const app = new BareJS<{ API_KEY: string }>()
  .use(securityHeaders())
  .use(cors({ origin: '*' }))
  .get('/ping', () => 'pong')
  .get('/users/:id', (ctx) => ({
    id: ctx.params.id,
    region: ctx.req.headers.get('cf-ipcountry'),
    hasKey: Boolean(ctx.env.API_KEY)
  }))
  .get('/cached', () => sf.do('report', async () => ({ generatedAt: Date.now() })));

export default app;
```

<a id="edge-schemas"></a>
### Schemas on routes

[Schemas](#validation) go between the path and the handler, as on `barejs`, with the same options and error codes. `barejs/edge` brings no schema library, so that it stays small. Plain JSON Schema needs none; for others, install and import the library:

```typescript
import { BareJS } from 'barejs/edge';
import { z } from 'zod'; // or Type from '@sinclair/typebox', Valibot, ArkType

const app = new BareJS();

app.post('/orders', {
  body: z.object({ item: z.string().min(1), qty: z.number().int().positive() }),
  response: { type: 'object', properties: { id: { type: 'integer' }, item: { type: 'string' } }, required: ['id'] }
}, (ctx) => ({ id: 1, item: ctx.body.item, internal_cost: 9 })); // internal_cost is not sent

app.docs('/docs', { title: 'Orders' }); // a page at /docs and OpenAPI 3.1 at /docs/json

export default app;
```

- For TypeBox, the text and the `path` of an error differ from `barejs` (`qty` instead of `/qty`), but the `code` is the same.
- `Type.Date()`, `Type.Uint8Array()` and other types that JSON does not have, and a `format` that BareJS does not know, throw when the route is added. The formats of the `FormatRegistry` of TypeBox are only used by `barejs`.

<a id="aws-lambda-cloudflare-pages--netlify-adapters"></a>
### AWS Lambda, Cloudflare Pages and Netlify

```typescript
import { BareJS } from 'barejs/edge';
import { awsLambda } from 'barejs/aws-lambda';
import { handle as cfPages } from 'barejs/cloudflare-pages';
import { handle as netlify } from 'barejs/netlify';

const app = new BareJS()
  .get('/animals/:type?', (ctx) => ({ type: ctx.params.type ?? 'all' }))
  .get('/users/:id{[0-9]+}', (ctx) => ({ id: Number(ctx.params.id) }));

export const handler = awsLambda(app);   // AWS Lambda (API Gateway v1/v2 & ALB)
export const onRequest = cfPages(app);   // Cloudflare Pages Functions
export default netlify(app);             // Netlify Functions v2
```

<a id="bareedge-barejsedge-vs-barejs-barejs"></a>
### What `barejs/edge` leaves out

- `barejs/edge` (zero `node:*` imports, zero external deps) supports `BareEdge` (`BareJS`), `EdgeContext` (including Web Crypto `setCookie({ secret })` / `getSignedCookie()`), `group(prefix, ...mws, cb)`, `setNotFound()`, `bareAuth`, `createToken`, `basicAuth`, `hasRole`, `revokeToken`, `cors`, `csrf`, `securityHeaders`, `rateLimit`, `timeout`, `idempotency`, `circuitBreaker`, `createSingleflight`, `tracing`, `html`, `etag`, and `bareClient`/`bareRpc`.
- `Type`, `Z` and the middleware `z()`, `native()`, `standard()` and `validate()` are only in `barejs`. [Schemas on routes](#edge-schemas) work, with a library that you import yourself.
- `app.derive()`, `app.macro()`, `app.docs()` and `app.rpc()` work as on `barejs`. Without `title`, the docs are named `App`, because a Worker has no `package.json` to read. An app that you add with `app.route()` does not bring its macros, so register them in the app whose routes use them.
- `app.useLog()`, `app.onStart()` and `app.onStop()` are only in `barejs`. For logs, use `logger()`.
- API differences on `BareEdge`: `onRequest(ctx)` / `onResponse(ctx, res)` receive `EdgeContext`; `file()`, `staticFile()`, `app.listen()`, `app.ws()`, `app.cron()` and `barejs/grpc` need a server of Node.js or Bun, so `barejs/edge` does not have them.

| Capability | `BareJS` (`barejs`) | `BareEdge` (`barejs/edge`) |
|---|---|---|
| Runtime | Bun, Node.js, Deno | Workers, Lambda, Pages, Netlify, any Web-standard runtime |
| `app.listen()`, `app.ws()`, `app.cron()`, `file()`/`staticFile()` | Yes | No (export `app.fetch`) |
| `group(prefix, ...mws, cb)`, `setNotFound()` | Yes | Yes (same signature) |
| Schemas on routes, `response` filter | Yes (compiled) | Yes (interpreted, no TypeBox or Zod in the bundle) |
| `derive()`, `macro()`, `docs()`, `rpc()` | Yes | Yes |
| JIT routing | Yes (auto-fallback to interpreted) | No (interpreted) |
| `listRoutes()`, `findRouteIssues()`, `suggestRoute()`, dev 404 `hint` | Yes | Yes |
| `app.request('/relative')` for tests | Yes (relative paths only; use `app.fetch(new Request(url))` for custom Host) | Use `app.fetch(new Request(url))` |
| Security middlewares (`cors`, `csrf`, `rateLimit`, ...) | Yes | Yes |
| Generator streaming, `onError()` non-`Response`, `basicAuth()` `{ user, username }`, `barejs/mcp`, `barejs/ssg`, `barejs/devtools`, `barejs/metrics` latency | Yes | Yes |
| `bareClient` / `bareRpc` | Yes | Yes |

---

<a id="11-testing--cross-runtime-parity-apprequest-barerpc-bareedge"></a>
<a id="zero-network-in-memory-testing"></a>
## Testing and debugging

Use `app.request()` or `bareRpc(app)` to test HTTP routes, WebSockets (including `subscribe`/`unsubscribe`/`publish`), SSE, and auth without binding a TCP port:

```typescript
import { BareJS, bareRpc } from 'barejs';

const app = new BareJS()
  .get('/health', () => ({ ok: true }))
  .ws('/ws/room', {
    open(ws) { ws.subscribe('lobby'); },
    message(ws, msg) { ws.publish('lobby', msg); }
  });

// 1. Direct Fetch-based helper
const res = await app.request('/health');
// 2. End-to-end typed in-memory RPC & WebSocket client
const api = bareRpc(app);
const { data } = await api.health.get();
```

<a id="live-ephemeral-port-testing-on-nodejs"></a>
### A real server in a test
When binding port `0` in tests, `await app.listen()` before reading `server.port`. It rejects when the server cannot start, for example because the port is in use:

```typescript
const server = await app.listen(0);
const res = await fetch(`http://127.0.0.1:${server.port}/health`);
await server.stop(true);
```

<a id="debugging-routes-development-dx"></a>
### Find out why a route does not answer
```ts
const app = new BareJS().get('/users', () => 'ok').post('/login', () => 'ok');
app.listRoutes();                 // [{ method: 'GET', path: '/users' }, { method: 'POST', path: '/login' }]
app.findRouteIssues();            // [] or ['Duplicate route "GET /a" ...', 'Param name conflict under "/u": ":id" vs ":userId" ...']
app.suggestRoute('GET', '/usres'); // 'Did you mean "GET /users"?'
```
- `app.listen()` outside production prints the route table and warns about duplicates / param-name conflicts. Run `bun index.ts --routes` (or `node --import tsx index.ts --routes`) to print the table and exit without serving (scaffolded projects have `npm run routes`).
- Hints also understand `:param` routes (`/users/5/psots` → `Did you mean "GET /users/:id/posts"?`). They work on `BareEdge` too.
- With `NODE_ENV=development` (or any non-production `listen()` on `BareJS`), the default 404 JSON gains a `hint` field (method mismatch or closest static route). Production and custom `setNotFound()` bodies are untouched.
- Trusting a reverse proxy is opt-in: `new BareJS().trustProxy(true)` (or a CIDR list). CORS exposes headers via `exposedHeaders`.
