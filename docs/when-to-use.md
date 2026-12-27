# When to use BareJS

BareJS is a framework for APIs and servers in TypeScript. This page helps you decide before you start: what it does well, where another tool is the better choice, and what its design costs you.

## A good fit

| Your project | What BareJS brings |
| :--- | :--- |
| A JSON API for a web or mobile app | One schema checks the request, gives the types in the handler, and makes the API docs. A `response` schema also removes fields that must not leave the server. |
| A TypeScript front end that calls the API | [`bareRpc`](guide.md#typed-client-openapi-and-json-rpc) knows the routes from the type of the app. There is no code to generate. |
| A server with more than routes | Logins, rate limits, uploads, WebSocket, jobs and metrics are in the same package and work together. |
| The same app on Bun, Node.js and Deno | The code stays the same, and every change is tested on all three. |
| An API that AI assistants should use | [`mcp()`](guide.md#offer-your-routes-to-an-ai-mcp) offers the routes as tools. A call goes through the same middleware and checks as a request. |

## Not a good fit

| Your project | Why, and what to use |
| :--- | :--- |
| A website with interactive React, Vue or Svelte pages | BareJS makes HTML on the server and does not bring it to life in the browser. Use Next.js, Nuxt, Astro or SvelteKit. BareJS can be the [API inside them](integrations.md). |
| A large app on Cloudflare Workers or Vercel Edge | `barejs/edge` is smaller: no schemas on routes, and no `app.docs()`, `app.ws()`, `app.cron()`, `derive()` or `macro()`. You check the input in the handler. It is good for a small API; see [what it leaves out](guide.md#what-barejsedge-leaves-out). |
| An Express app with much middleware | Express middleware, `(req, res, next)`, does not run in BareJS. Each one needs a replacement, often a [built-in one](migration.md#1-migrating-from-expressjs). |
| A job queue for several machines | `barejs/queue` works inside one app. Use BullMQ, SQS or QStash. `app.cron()` takes an interval in milliseconds, not a time such as "every Monday at 9". |
| Software that must not change for years | BareJS is below 1.0. A small release can change behaviour when a fix needs it; the [migration guide](migration.md) names each case. |
| A team that relies on many plugins and answers online | BareJS is young. There are few plugins, articles and examples from other people yet. |

BareJS needs Bun 1.4.4, Node.js 20 or Deno 2, or a later version. It serves HTTP/2 and HTTP/3 itself only on Bun 1.5 or later; elsewhere, put a proxy such as Caddy in front.

## What we chose, and what it costs

**Everything in one package.** You install one package and get no others with it, so the parts fit together and there is less to update and check. The cost: a fix in one part is a new version of the whole, and we do not cover every special case. Parts such as `barejs/mcp` and `barejs/queue` are only loaded when you import them.

**Strict from the start.** `bareAuth()` without a secret, an array in place of middleware or a rate limit that is `NaN` stops the app when it starts, and a JSON body over 1 MB is refused. The cost: code from another framework may need changes before it runs.

**One function for each route.** When the app starts, BareJS joins the middleware, the checks and the handler of a route into one function. The cost: middleware runs before the handler and not around it, so `await next()` returns before the handler runs. Measure and clean up with [`app.onResponse()` and `ctx.defer()`](guide.md#order-and-next). This is different on `barejs/edge`, where `next()` waits.

**State in memory.** `rateLimit()`, `idempotency()` and the other parts work without a database. The cost: the state is gone after a restart, and other machines do not see it. For those cases, give them a [store](guide.md#choose-a-store).

**A smaller edition for the edge.** `barejs/edge` leaves out what needs Node.js or Bun, so it runs where only web standards exist. The cost: an app that uses the missing parts cannot move to Workers unchanged.

## Try it

[Getting started](start.md) takes about ten minutes and ends with a tested API. Do you come from Express, Hono or Elysia? The [migration guide](migration.md) puts the code side by side.
