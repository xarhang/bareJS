# Getting Started with BareJS

Build a small notes API from an empty folder: routes, checked input, errors, tests and a production start. It takes about ten minutes. Every step shows what you should see.

You need [Bun](https://bun.sh) 1.4.4 or later, or [Node.js](https://nodejs.org) 22.18 or later. BareJS itself runs on Node.js 20 too, but only newer versions run TypeScript files directly.

> **In a hurry?** `bun create barejs@latest my-app` makes a complete project with tests, health checks and API docs. Come back here to learn what is in it.

---

## 1. Create the project

With Bun:

```bash
mkdir notes && cd notes
bun add barejs
bun add --dev @types/bun    # types for the editor
```

With Node.js:

```bash
mkdir notes && cd notes
npm init -y
npm pkg set type=module
npm install barejs
```

## 2. Write the first route

Create `app.ts`. It describes the app, but does not start it, so that the tests can use it later:

```typescript
import { BareJS } from 'barejs';

export const app = new BareJS();

app.get('/', () => ({ hello: 'world' }));
```

Create `server.ts`, which starts it:

<!-- docs-check: skip imports the file above -->
```typescript
import { app } from './app.ts';

app.listen(Number(process.env.PORT ?? 3000));
```

Start it. The server starts again when you save a file:

```bash
bun --watch server.ts     # Bun
node --watch server.ts    # Node.js
```

Open http://localhost:3000 or use a second terminal:

```bash
curl http://localhost:3000/
# {"hello":"world"}
```

What a handler returns becomes the reply: an object becomes JSON, a string becomes text, and a `Response` is sent as it is.

## 3. Read from the request

A handler gets one argument, the context `ctx`. Add this to `app.ts`:

```typescript
app.get('/hello/:name', (ctx) => `Hello ${ctx.params.name}`);
app.get('/search', (ctx) => ({ looking_for: ctx.query.q ?? null }));
```

```bash
curl http://localhost:3000/hello/Ada
# Hello Ada
curl "http://localhost:3000/search?q=tea"
# {"looking_for":"tea"}
```

| You want | Use |
| :--- | :--- |
| A part of the path (`/hello/:name`) | `ctx.params.name` |
| A value after the `?` | `ctx.query.q` |
| A request header | `ctx.getHeader('user-agent')` |
| The JSON body, unchecked | `await ctx.jsonBody()` |
| The JSON body, checked by a schema | `ctx.body` (next step) |

The [reference](reference.md#1-context-ctx-reference) lists everything on `ctx`.

## 4. Check the input

Put a schema between the path and the handler. BareJS checks the request first, so the handler only sees valid data, and TypeScript knows its types. Replace `app.ts` with this:

```typescript
import { BareJS, Type } from 'barejs';

export const app = new BareJS();

const notes: { id: number; text: string }[] = [];

app.get('/notes', () => notes);

app.post('/notes', {
  body: Type.Object({ text: Type.String({ minLength: 1 }) })
}, (ctx) => {
  const note = { id: notes.length + 1, text: ctx.body.text };
  notes.push(note);
  return ctx.status(201).json(note);
});

app.get('/notes/:id', {
  params: Type.Object({ id: Type.Integer() }) // "1" in the path becomes the number 1
}, (ctx) => {
  const note = notes.find((n) => n.id === ctx.params.id);
  return note ?? ctx.problem(404, 'No note with this id');
});

app.docs('/docs', { title: 'Notes API', version: '1.0.0' });
```

```bash
curl http://localhost:3000/notes -H "content-type: application/json" -d '{"text":"Buy tea"}'
# {"id":1,"text":"Buy tea"}
curl http://localhost:3000/notes/1
# {"id":1,"text":"Buy tea"}
```

A wrong request never reaches the handler. It gets status `400` and the place of the mistake:

```bash
curl http://localhost:3000/notes -H "content-type: application/json" -d '{"text":""}'
# {"status":"error","code":"VALIDATION_FAILED","error":{"message":"Expected string length greater or equal to 1","path":"/text"}}
```

The schemas also make the API docs: open http://localhost:3000/docs in the browser. `Type` comes with BareJS. You can use [Zod, Valibot or ArkType](guide.md#validation) instead.

> The notes are in memory, so they are gone after a restart. For a database, see [integrations](integrations.md#8-orms-prisma-drizzle-kysely-typeorm).

## 5. Answer with an error

| You want | Write |
| :--- | :--- |
| An error with a status, in the standard format | `return ctx.problem(404, 'No note with this id')` |
| Your own JSON with a status | `return ctx.status(409).json({ error: 'Already exists' })` |
| One place for all thrown errors | `app.onError((err, ctx) => ...)` |

An error that nobody catches becomes a `500` with the text `Internal Server Error`. Its message goes to the client only when the error has a `status` below 500, so a database error does not leak.

## 6. Add what every app needs

Middleware runs before the handler. `app.use()` adds it to the routes that come **after** it, so put it right below `new BareJS()`. Add `cors`, `rateLimit` and `securityHeaders` to the import at the top:

```typescript
import { BareJS, Type, cors, rateLimit, securityHeaders } from 'barejs';

export const app = new BareJS();

app.use(
  securityHeaders(),
  cors({ origin: 'https://app.example.com' }),
  rateLimit({ max: 100, windowMs: 60_000 }) // 100 requests a minute for each client
);
```

Your own middleware gets `ctx` and `next`. Return a reply to stop the request, or return `next()` to let it continue:

```typescript
app.use((ctx, next) => {
  if (process.env.READ_ONLY === '1' && ctx.req.method !== 'GET') {
    return ctx.status(503).json({ error: 'Notes can only be read for now' });
  }
  return next();
});
```

For logins there is [`bareAuth()`](guide.md#logins-and-security).

## 7. Test it

`app.request()` sends a request to the app without a server or a port.

With Bun, create `app.test.ts` and run `bun test`:

<!-- docs-check: skip imports the file above -->
```typescript
import { expect, test } from 'bun:test';
import { app } from './app.ts';

test('creates a note', async () => {
  const res = await app.request('/notes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Buy tea' })
  });
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({ id: 1, text: 'Buy tea' });
});

test('refuses an empty note', async () => {
  const res = await app.request('/notes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '' })
  });
  expect(res.status).toBe(400);
});
```

With Node.js, write the same with its own test runner and run `node --test`:

<!-- docs-check: skip imports the file above -->
```typescript
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { app } from './app.ts';

test('refuses an empty note', async () => {
  const res = await app.request('/notes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '' })
  });
  assert.equal(res.status, 400);
});
```

## 8. Start it in production

Set `NODE_ENV=production`. It turns off the start banner, the devtools and the hints for developers:

```bash
NODE_ENV=production PORT=8080 bun server.ts     # Bun
NODE_ENV=production PORT=8080 node server.ts    # Node.js
```

There is no build step. `Ctrl+C` or a `SIGTERM` lets running requests finish before the server stops.

---

## 9. Why BareJS is built this way

Nothing in the eight steps above needs a build step, a plugin, or a second package. That is the point of the design, and it decides which projects fit.

| Design choice | What it gives you | What it costs |
| :--- | :--- | :--- |
| One package, no dependencies | `npm install barejs` is the whole install. Nothing can break your app from below, and every subpath (`barejs/edge`, `barejs/mcp`, `barejs/client`) is part of the same version | A peer dependency you skip is a feature you skip: Zod, Valibot, ArkType and `@sinclair/typebox` are optional, so schemas need one of them or the bundled `Type` |
| Routes, schemas and handlers compiled at startup | A small route table, matched in one lookup instead of one branch per route, and a handler pipeline built once | Work belongs in the handlers, not on the request path. When `new Function` is blocked (a strict CSP, `--disallow-code-generation-from-strings`), BareJS falls back to interpreted routing and keeps running |
| `barejs/edge` with no `node:*` imports | The same routing and router code deployed to Workers, Vercel Edge, Deno Deploy and Netlify, at a small bundle size | Server-only features stay out of it: `app.listen()`, `app.ws()`, `app.docs()` and route schemas are in `barejs`, so the edge app checks the body in the handler |

Reach for BareJS when you want one small, dependency-free core that covers routing, validation, security and docs together, on a server runtime and on an edge runtime from the same app. It fits APIs and services that deploy to both places, and projects that would rather not assemble a dozen packages.

It is a weaker fit if you need a templating language with a compiler of its own, a large plugin ecosystem, or code you cannot run through `new Function` and cannot afford the interpreted path. [Migration](migration.md) shows the equivalents for Express, Hono and ElysiaJS, so you can compare against what you already run.

---

## Where to go next

| To do this | Read |
| :--- | :--- |
| Logins, cookies, uploads, WebSocket, SSE | [Guide](guide.md) |
| Look up a method or an option | [Reference](reference.md) |
| Find out what an error means | [Error codes](errors.md) |
| Copy a complete recipe | [Cookbook](cookbook.md) |
| Use a database, an auth provider or Next.js | [Integrations](integrations.md) |
| Come from Express, Hono or Elysia | [Migration](migration.md) |
| Deploy with Docker, on a VPS, on Workers or on Lambda | [Deploy](deploy.md) |
| Use all CPU cores | [Clustering](guide.md#several-cpu-cores) |
