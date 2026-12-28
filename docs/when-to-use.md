# When to use BareJS

BareJS is a framework for APIs, servers and AI apps in TypeScript. This page helps you decide before you start: what it does well, where another tool is the better choice, and what its design costs you.

## What stands out

**Made for AI, in the same package.**

- **AI can use your API.** One line, [`mcp()`](guide.md#offer-your-routes-to-an-ai-mcp), offers your routes as tools to Claude, Cursor, ChatGPT and other MCP clients. A call goes through the same middleware and checks as a request, and users can [sign in with OAuth](guide.md#logins-for-the-mcp-endpoint).
- **You can build your own agent.** [`createAgent()`](guide.md#agents-and-memory) works with OpenAI, Anthropic or a compatible model. It can use your routes as tools, stop at a token limit, ask a person before a dangerous step, and go on after a crash.
- **The agent can remember.** `createMemory()` keeps notes apart for each user and finds them in many languages, also in those without spaces between words, such as Lao, Thai and Chinese.
- **Your chat page gets the text as it is written.** [`aiStream()` and `aiDataStream()`](guide.md#stream-text-to-the-browser) stream it, also to the Vercel AI SDK.
- **Your coding assistant knows BareJS.** The package contains `llms.txt`, and there is a [skill](guide.md#teach-your-ai-assistant) for Claude Code, Cursor, Codex and OpenCode.

**One schema, many uses.** Write a schema once: it checks the request, gives the types in the handler and in the client, makes the API docs, describes the AI tool, and removes fields that must not leave the server. TypeBox and Zod come with BareJS, and [Valibot and ArkType](guide.md#validation) work too.

**Built in, with no other packages.** Logins, rate limits, uploads, WebSocket, jobs, workflows, metrics and a [page to inspect requests](guide.md#logs-metrics-and-health) install as one package without dependencies.

**The same code on Bun, Node.js and Deno.** Every change is tested on all three. On Linux it can use [all CPU cores](guide.md#several-cpu-cores), and it also runs on [AWS Lambda](deploy.md#6-aws-lambda).

## A good fit

| Your project | What BareJS brings |
| :--- | :--- |
| An AI chat, an agent or an MCP server | [Tools, agents, memory and streamed text](guide.md#ai-tools-agents-and-memory). A [demo](https://github.com/xarhang/bareJS/tree/main/examples/ai-fullstack-app) runs without an API key. |
| A JSON API for a web or mobile app | Routes, checked input, clear errors and API docs with [one line](guide.md#typed-client-openapi-and-json-rpc). |
| The backend of a React, Vue or Svelte app | The app calls your routes with [`bareRpc`](guide.md#typed-client-openapi-and-json-rpc), a client that knows their types without generated code. [`staticFile()` with `spa: true`](integrations.md#10-frontend-ssr-spa--full-stack-patterns) serves the built files from the same server, and every page address opens the app. |
| Logins and protection | [Passwords, tokens, cookies, roles](guide.md#logins-and-security), CSRF, security headers and [rate limits](guide.md#limits-and-repeated-requests) are built in. With `idempotency()`, a payment request that is sent twice runs once. |
| Chat, live updates, notifications | [WebSocket and SSE](guide.md#websocket-and-sse) are in the core, with types on both ends. |
| Services that call each other | [gRPC](guide.md#grpc) on Bun and Node.js, next to the routes and behind the same login. Messages are written in TypeScript, and other languages get a `.proto` file. |
| Uploads and downloads | [Files](guide.md#files) have limits on size, number and type. Large uploads can be streamed to disk, and a stopped download can continue. |
| Work after the reply, or in many steps | [Jobs, signed webhooks](guide.md#work-after-the-reply-and-webhooks), and [workflows that survive a restart](guide.md#workflows-that-survive-a-restart), such as an order that is paid, packed and sent. |
| Simple web pages without a front end framework | [HTML templates, JSX on the server and static sites](guide.md#html-jsx-and-static-sites) made at build time. |
| A server that you must watch | [Logs, health checks, Prometheus metrics](guide.md#logs-metrics-and-health) and OpenTelemetry traces. |

## Not a good fit

| Your project | Why, and what to use |
| :--- | :--- |
| React, Vue or Svelte pages made on the server (SSR) | With SSR, the server sends each page as finished HTML, so it shows sooner and search engines can read it; then the browser makes it interactive. BareJS does not do this for React, Vue or Svelte. If you need it, use Next.js, Nuxt or SvelteKit for the pages, and [put BareJS inside as the API](integrations.md#7-meta-frameworks-nextjs-astro-sveltekit-nuxt-remix-solidstart-tanstack-start). If your app is built in the browser, as with Vite, you do not need SSR and BareJS fits well. |
| Background jobs that several machines share | A job is work done after the reply, such as sending an email. On one machine, [`barejs/queue`](guide.md#background-queue-barejsqueue-signed-webhooks-barejswebhooks-prometheus-barejsmetrics--ai-streaming-barejsai) does this well, with retries, and with a store the jobs survive a restart. With several machines, each has its own list: a free machine cannot take jobs from a busy one. If you need that, use BullMQ, SQS or QStash for the jobs, and keep BareJS for the API. |

## Good to know before you start

BareJS works in these cases. Each has a limit that is better known early.

| Your project | What to know |
| :--- | :--- |
| An API on Cloudflare Workers or Vercel Edge | `barejs/edge` runs there and is made small for it. Schemas on routes work, but bring no schema library with them. It has no `app.docs()`, `app.ws()`, `app.cron()`, gRPC, `derive()` or `macro()`. See [what it leaves out](guide.md#what-barejsedge-leaves-out). |
| An app that moves from Express | The [migration guide](migration.md#1-migrating-from-expressjs) shows the code side by side. Express middleware, `(req, res, next)`, does not run in BareJS; replace it, often with a built-in one. |
| An app that runs for years | BareJS is below 1.0, so a new version can change behaviour when a fix needs it. Keep an exact version in `package.json`, and read the [migration guide](migration.md) before you update. |
| A team that uses many plugins | Much is built in, but BareJS is young: there are few plugins, articles and examples from other people yet. |

BareJS needs Bun 1.4.4, Node.js 20 or Deno 2, or a later version. It serves HTTP/2 and HTTP/3 itself only on Bun 1.5 or later; elsewhere, put a proxy such as Caddy in front.

## What we chose, and what it costs

**Everything in one package.** You install one package and get no others with it, so the parts fit together and there is less to update and check. The cost: a fix in one part is a new version of the whole, and we do not cover every special case. Parts such as `barejs/mcp` and `barejs/queue` are only loaded when you import them.

**Strict from the start.** `bareAuth()` without a secret, an array in place of middleware or a rate limit that is `NaN` stops the app when it starts, and a JSON body over 1 MB is refused. The cost: code from another framework may need changes before it runs.

**One function for each route.** When the app starts, BareJS joins the middleware, the checks and the handler of a route into one function. The cost: middleware runs before the handler and not around it, so `await next()` returns before the handler runs. Measure and clean up with [`app.onResponse()` and `ctx.defer()`](guide.md#order-and-next). This is different on `barejs/edge`, where `next()` waits.

**State in memory.** `rateLimit()`, `idempotency()` and the other parts work without a database. The cost: the state is gone after a restart, and other machines do not see it. For those cases, give them a [store](guide.md#choose-a-store).

**A smaller edition for the edge.** `barejs/edge` leaves out what needs Node.js or Bun, so it runs where only web standards exist. The cost: an app that uses the missing parts cannot move to Workers unchanged.

## Try it

[Getting started](start.md) takes about ten minutes and ends with a tested API. Do you come from Express, Hono or Elysia? The [migration guide](migration.md) puts the code side by side.
