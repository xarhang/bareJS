# Changelog

All notable changes to **BareJS** are documented in this file.

## [0.91.0] - 2026-12-31

### Added
- **`createGrpcClient()`** in `barejs/grpc`: `createGrpcClient('http://127.0.0.1:50051', orders)` calls a gRPC server from Bun or Node.js, with the same `defineService()` that the server uses, so requests and replies are typed. All four kinds of calls, metadata, deadlines, `AbortSignal` and TLS work. Leaving a `for await` loop over a stream cancels the call.
- **Health checks and reflection** in `barejs/grpc`: `health: true` answers `grpc.health.v1.Health`, as the gRPC probes of Kubernetes ask for it, and says `NOT_SERVING` once `app.stop()` begins. `reflection: true` lets tools such as `grpcurl` list and call your services without a `.proto` file. Middleware before `grpc()` runs for both.
- **`compression: 'gzip'`** for the gRPC server and client. It is off unless you set it. `maxMessageBytes` counts the size after decompression.
- **`barejs/vercel`**: `handle(app)` runs an app on Vercel Functions and the Edge Runtime. See [Deploy](docs/deploy.md#7-vercel-functions--edge).
- **`redisClientStore(client, { prefix })`** in `barejs/store`: a store for `cache()`, workflows, queues and your own data in Redis or Valkey, with `Bun.redis`, `ioredis` or `node-redis`. Counters and locks are atomic.
- **Examples and guides**: a [store of your own](docs/guide.md#write-your-own-store), with a complete one for PostgreSQL in `examples/postgres-store.ts`, `examples/grpc-api.ts`, `examples/cron-and-edge-schema.ts`, and how to deploy to Cloud Run and Fly.io.

### Changed
- **`ctx.sse()` and generators** follow the `response` schema of the route, as `ctx.json()` does: a field that the schema does not name is not sent. The schema describes the data of an event, or the whole event as `{ data }`. An event that does not match ends the stream. `ctx.sse()` sent every field before, and a generator with a schema answered `500`.
- **`mcp()`**: without `auth`, `GET /mcp` lists the tools, resources and prompts only when it is opened on `localhost`, an IP address or a host in `allowedOrigins`. A website could read them from a server on your machine through DNS rebinding. `POST` already refused such pages.
- **`devtools()`** answers `403` when it is opened under a host name other than `localhost`, unless the name is in the new option `allowedHosts`. IP addresses work as before. A website could read the requests of an app on your machine, and send them again, through DNS rebinding.

### Fixed
- **`wsMaxPayloadLength`** of `app.listen()` works on Bun and on Node.js with `node:http`. Only uWebSockets.js used it; the others kept their own limit of 16 MB.
- **A `headers` schema with numbers or booleans** accepts the text of the header, as `query`, `params` and `cookies` do. Every request got `400 HEADERS_INVALID`. This also holds for WebSocket upgrades.
- **`tracing()` and `serverTiming()`** add one `Server-Timing` to an empty response that the app returns for every request. Each request added one more.
- **`otel().flush()` and `stop()`** wait for the exports that are already running, and give `false` when one of them failed. The last spans could be lost when the process ended.
- **`kvStore()`**: `incr()` goes on from a number that `set()` stored; it gave `NaN`. `set(key, undefined)` stores `null`, also in `upstashStore()`.
- **Parameters such as `/users/:user-id`**, with other characters than `a` to `z`, digits and `_`, are shown in the docs, are arguments of the tools of `mcp()`, and are filled in by `bareClient()`. The routes worked, but these three did not know the name. Patterns with braces inside, such as `/:year{[0-9]{4}}`, had the same fault in the docs and `mcp()`.
- **`app.ws()`** reads its path as the other routes do. `/rooms/:id{[0-9]+}` took any text and gave it as `ws.data.params['id{[0-9]+}']`, and `/chat/:lang?` did not open without the last part.
- **`mcp()`**: when two tools have the same long name, the second one stays within 64 characters. Some clients refuse a longer name.
- **`toSSG()`** writes pages whose path has a colon inside a part, such as `/docs:old`. They were left out. Their type no longer has a parameter either.
- **A `/` in the pattern of a parameter**, as in `/:id{[^/]+}`, works. The route answered every request with `404`. Letters outside ASCII after a brace in a pattern, as in `/:x{(a{2}|ລາວ)}`, match too.
- **JSX and `` html`` ``** leave out a function that is given as an attribute, a style value or a child. The page showed its source code.
- **Validation errors** of Zod, Valibot, ArkType and other Standard Schema libraries: an answer lists at most 1,000 errors, and about 100,000 characters. A body of 22 KB could get an answer of 20 MB.
- **Zod 3**: a wrong field named `toString` or `valueOf` gets `400`. It got `500`.
- **`listenCluster()` on Bun and Linux**: a worker that was busy for a moment gets new connections again. Sometimes it got none until another worker was busy, so with two workers one did all the work.
- **`listenCluster()` on Bun**: workers that are still starting when the main process is killed end too. They started a cluster of their own, which kept the port and went on serving the old version of the app.
- **`bareTransformer`** refuses more regular expressions from the other side that can take long on a short text, such as `a{0,99}aa*ba*$`: two open repeats together with a wide `{0,99}`.
- **Request bodies**: a `Content-Type` such as `text/plain, application/x+json`, which is not one valid type, is no longer read as JSON.
- **`barejs/edge`**: a route such as `/users/:id?` counts as `/users` and `/users/:id` in `listRoutes()`, `findRouteIssues()`, `suggestRoute()` and the docs, as on `barejs`.

## [0.90.1] - 2026-12-29

### Fixed
- **esbuild for Node.js**, as in the AWS Lambda template of `create-barejs`, can bundle `barejs` again. 0.90.0 stopped it with `Could not resolve "bun:ffi"`.

## [0.90.0] - 2026-12-29

The version goes from 0.3.17 straight to 0.90.0; there are no releases in between. npm does not let us use 0.4.0 to 0.12.0, because an earlier owner of the package name published them, and 0.90 also shows that 1.0 is getting close. An app that asks for `^0.3.17` stays on 0.3: change it to `^0.90.0`.

### Added
- **`app.cron()` at a time of the day**: the second argument can be a cron text, such as `app.cron('report', '0 9 * * 1', fn, { timezone: 'Asia/Vientiane' })`. Milliseconds work as before. Without `timezone`, the clock of the server counts. Each time runs at most once, also with `listenCluster()` or a shared `store`, and when the clocks change.
- **`barejs/grpc`**: a gRPC server without dependencies, on Bun 1.5 or later and Node.js 20 or later. Messages and services are written in TypeScript, and `toProto()` prints the `.proto` file for other languages. `app.use(grpc({ port, services }))` starts it on its own port next to the app, behind the middleware that stands before it, so `bareAuth()` and `rateLimit()` count there too. The app itself can run on uWebSockets.js. With `samePort: true` gRPC answers on the port of `app.listen()` instead, on Bun and `node:http`; on Bun, each HTTP request of such an app then takes a few microseconds more. It has its own HTTP/2, all four kinds of calls, deadlines, TLS and limits against hostile clients. See the [reference](docs/reference.md#grpcoptions).
- **Schemas on the routes of `barejs/edge`**: `body`, `query`, `params`, `headers`, `cookies`, `response`, `stripUnknown` and `maxBodySize`, as on `barejs`, with JSON Schema, TypeBox, Zod and Standard Schema. The bundle holds no schema library. `app.routes` gives the routes with their schemas to `generateOpenAPISpec()`, and the tools of `mcp()` show them. See [Schemas on routes](docs/guide.md#edge-schemas).
- **`derive()`, `macro()`, `docs()` and `rpc()`** on `barejs/edge`, as on `barejs`.
- **`ctx.queryAll()`** on `barejs/edge`.

### Changed
- **`listenCluster()` without a number of workers** follows the CPU limit of the container, such as `docker run --cpus=2` or a limit in Kubernetes. On Bun and Node.js it could start one worker for each core of the machine, which made the app slower. Half a CPU or more counts as one, so 1.5 CPUs give two workers.
- **`listenCluster()` on Linux**: while a worker is busy with a long calculation, new connections go to the others, on Bun and on Node.js with `node:http`, also for `barejs/grpc`. Before, a busy worker still got its share, and these connections waited.
- **`barejs/edge`**: adding a route without a handler, or with something that is not a function or schemas, throws, as on `barejs`. It answered `500` or `404`.

### Fixed
- **`listenCluster()` on Node.js and Deno** says when the port is already in use. It ended with `exit code 0` and no reason.
- **`ctx.query`** on `barejs/edge`: the name of a parameter can start with `?`, as on `barejs`.
- **`onError()` on a route with a `response` schema** sends its own reply. `ctx.json()` in `onError()` was checked against that schema, so the client got `500 RESPONSE_VALIDATION_FAILED` instead.
- **Several `response` schemas on one route** all count. Without middleware on the app, only the first one did, so a field that a later schema leaves out was sent.
- **`mcp()`**: a tool can only reach its own route. With routes `/:team/users` and `/admin/*`, the tool of the first one, called with the team `admin`, ran the second one, even when that was hidden with `detail: { mcp: false }` or its tool asks for more scopes.
- **Limits that are not a number**: an option such as `verifyWebhook({ toleranceSec })`, `ctx.upload({ maxFileSize })`, `ctx.jsonBody(maxBytes)`, `mcp({ maxBodyBytes, maxDepth })` or `rateLimit({ max })` throws when it is `NaN` or a word. `Number(process.env.UNSET)` is `NaN`, every comparison with it is false, and so the limit silently did not exist: a webhook signed a year ago was accepted.
- **Node.js (`node:http`)**: a client that is still sending a too large body receives the `413`. The connection was closed at once, so on Windows, and on Linux under load, the client saw only a broken connection. The server now drops what still arrives for up to 2 seconds before it closes.
- **`d1Store()` on Cloudflare Workers**: when the first client left while the table was being made, every later request of that Worker instance that used the store could answer `500` until the instance was replaced. Another request now makes the table itself.
- **`ctx.uploadStream()`**: a file whose stream is read in the background, without waiting for it before the next part, no longer receives the bytes of the parts that follow, and these parts are no longer damaged. Such a file now ends with an error, unless it had already arrived in full: read or cancel each file before you ask for the next part.
- **`ctx.uploadStream({ maxFieldSize })`** accepts a field of exactly that size however the network splits the request. It answered `413` when the split fell inside the boundary after the field.
- **`ctx.uploadStream()`** reads the request to its end before the loop ends. It stopped at the last boundary, so on Node.js and Deno a client that sent the last bytes slowly on a request with `Connection: close` could lose the answer.
- **`ctx.redirect()`** encodes letters that a header cannot hold: `ctx.redirect('/ລາວ')` answered `500`. What is encoded already stays as it is.
- **A string that a handler returns** is sent as `text/plain; charset=utf-8`. On Node.js the charset was missing, so a browser could show other letters.
- **`bareAuth()`** accepts `Authorization: bearer <token>` in small letters, as `basicAuth()` and `mcp()` do.
- **`etag()`** keeps `Set-Cookie` on a `304`. A session cookie that is renewed on each request was lost.
- **`ctx.getSignedCookie()`** on `barejs` accepts only the exact text of a signature. Its last letter could be one of four.
- **A clock that is set back**, for example by NTP or when a virtual machine is restored, no longer keeps `circuitBreaker()` open, clients out of `rateLimit()`, or removed keys of `bareAuth({ jwksUri })` valid for that long.
- **Times over 24.8 days, or `Infinity`**: `queue.drain(Infinity)` waits, `createOtlpExporter({ flushIntervalMs })` no longer sends every span alone, `listenCluster({ drainTimeoutMs })` no longer ends its workers at once, and a long lock is not renewed all the time.
- **`toIdempotencyStore()`**: when the store fails before the handler runs, the key can be used again. It answered `409` until its time was over.
- **`cache()` on Bun**: a reply from the cache keeps the type of `new Response('text')`. It was sent as `application/octet-stream`, so a browser could offer it as a download.
- **`revokeToken()`**: entries that have expired are removed as new ones come. They stayed in memory until there were a million of them, and in a worker of `listenCluster()` they stayed for good.
- **`file()`** with `request`: a download that goes on after the file has changed gets the whole new file. `If-Range` was ignored, so the client joined parts of two versions. A part is sent only when `If-Range` has the strong `ETag` that you set in `headers`. `Range` no longer counts for `POST`, or when `status` is not `200`.
- **`bareRpc()`**: a part of the path after a method can have a name that functions have, such as `api.post.name.get()` or `api.get.call.post()`.
- **`metrics()`**: a `\r` in a label or a help text no longer makes Prometheus refuse the whole page. It is written as the two characters `\` and `r`.
- **OpenAPI docs and `mcp()`**: schemas that are used twice under one id, or that hold themselves, can be shown. Their `$ref` led nowhere. They are now in `components.schemas`, and in `$defs` of a tool. A Zod schema that holds itself and a date made the docs page answer `500`.
- **`app.docs()` in an app that `route()` or `use(prefix, app)` adds to another one**: the page finds its JSON, and shows the paths and logins that the routes have there. It stayed empty.
- **`app.docs()` with a path outside ASCII** no longer lists its own two routes.
- **`detail.operationId`** is in the OpenAPI document and names the tool of `mcp()`, as documented. It was ignored.
- **`bareClient()`** reads server-sent events of other servers that end their lines with `\r`.
- **`storeMemoryDriver()`**: when the store fails during `save()`, no record is left behind that `list()` does not show.

## [0.3.17] - 2026-12-27

### Changed
- **`barejs/edge`**: `app.use()` covers only the routes that come after it, as on `barejs`. It covered every route. **Check your edge apps:** a login check that stands below some routes no longer protects these. See the [migration guide](docs/migration.md#upgrading-from-0316).
- **`staticFile({ precompressed: true })`** is faster: it opens only the `.br` or `.gz` file that it sends, and no longer the original too. With or without the option, it no longer makes a file object for each request to find the type.
- **`ctx.jsonBody()`** answers malformed JSON with `400`, as routes with a `body` schema and `barejs/edge` do. It returned `null`, so a handler that read a field of it answered `500`. `ctx.jsonBody(maxBytes, false)` returns `null` as before. An empty body and a body that is not sent as JSON still give `null`.
- **`ctx.setCookie()`** throws for a name, path or domain with characters that no cookie can have, such as control characters or letters outside ASCII. Some browsers and proxies read them as something else. On `barejs/edge` it left such characters out and set a cookie with another name.
- **JSX**: a property of a `style` object is left out when its value or name would add another CSS declaration, such as `color: 'red; position: fixed'`.
- **`useLog()`** no longer prints the query of a request. It can hold a token, for example the one of a WebSocket.

### Fixed
- **Standard Schema (ArkType)**: routes, `standard()`, OpenAPI docs, and MCP tools accept function-based Standard Schemas (such as ArkType) that expose `~standard` on a callable function rather than a plain object.
- **`metrics()` on Cloudflare Workers**: in-flight request counts now decrement properly when a client disconnects before the response completes.
- **Cookies**: a no-break space is part of a cookie name, as in browsers. A page on a sibling domain could set a cookie that was read as `__Host-` or as another cookie of the app.
- **`idempotency({ scopeCookies })`** uses the last of several cookies with one name, as `ctx.cookies` does. It used the first, so two users could share a scope and get each other's reply.
- **Logs**: JSON lines escape control characters above `0x7f`, and `ctx.requestId` takes only printable ASCII from `X-Request-Id`.
- **uWebSockets.js**: an error whose `status` is a text such as `'404'` is answered with that status and not with `500`.
- **Windows and macOS**: `staticFile()` and `file()` with a `root` only serve a file under the name that it has on the disk, as on Linux. These systems also find it as `/ADMIN/page.html`, and Windows as `/admin::$INDEX_ALLOCATION/page.html`, so such a request went past a login on `/admin/*`. On Windows drives with short names, `/ENV~1` sent `.env`.
- **Windows**: `file()` with a `root` works when the path of the folder is written with other capitals or a short name. Every file got `403`.
- **WebSockets on Cloudflare Workers**: a handler of `barejs/edge` that returns the `101` response of an accepted WebSocket keeps its socket when the app also sets a header or cookie, for example with `securityHeaders()`, `cors()` or `tracing()`. The connection failed.
- **`metrics()`** on `barejs/edge` no longer stops `cache()` from storing replies.
- **`healthcheck()`** on Cloudflare Workers: `uptimeMs` counts from the first health check. It was the time since 1970, because Workers have no clock while a module loads.
- **Bun** and **uWebSockets.js**: of two routes that differ only in the name of a parameter, such as `/u/:id` and `/u/:name`, the one registered last always answers, as in `app.fetch()` and on node:http. Registering the first path again after the second had no effect.
- **`compress()`**: an `encodings` option that is not a list, such as an empty string from a setting, no longer makes every request answer `500`. One name is taken as a list of one, and unknown names are left out.
- **Validation**: a schema that has only `not` or `if`, such as `Type.Not(Type.String())`, no longer refuses arrays and other values that are not objects.
- **Response schemas**: in an intersection or union, a field whose name fits a pattern of one member no longer loses what `additionalProperties` of another member declares for it.
- **Bun**: a `fetch()` reply taken with `decompress: false` and passed on keeps its `Content-Encoding: br` when the Brotli data starts with long tables. Clients got compressed bytes without the header.
- **`idempotency()`** twice on one route, with one called from the app's own middleware or with another header name: when the handler fails, a retry runs again. It got `409` until the key expired. A reply is now always stored by the one that holds the key.
- **uWebSockets.js**: a request with an unusable `Host` and a body over the limit gets `400` on every route. It was `413` on some.
- **`app.listRoutes()`** and `--routes` list WebSocket routes too, with the method `WS`.
- **`barejs/edge`**: `ctx` and `next` of inline middleware on a route have types.

## [0.3.16] - 2026-12-26

### Added
- **`staticFile()`** has the option `precompressed: true`. A client that accepts it gets `app.js.br` or `app.js.gz` in place of `app.js`, and nothing has to be compressed for the request. It is off by default.

### Fixed
- **`idempotency()`** with a `store`, or in a cluster: when a handler returned an object that the app changed while the store was still saving it, the first reply or its replay had the later state. That could be the data of another request. Both are now what the handler returned.
- **uWebSockets.js**: `helper(ctx.status(201))` and `const c = ctx.status(201)` no longer answer `500` when the code that gets `ctx` uses a member such as `send()` or `setCookie()`. A handler that uses `ctx.req.signal` through a variable gets a signal that tells of a disconnect.
- **uWebSockets.js**: a request whose `Host` makes no valid url, such as `1.2.3.999`, gets a `400` on every route, as on `node:http`. Routes on the fast path answered it.
- **WebSocket routes** match the path that middleware sees in `ctx.req.url`. On `node:http` and uWebSockets.js a path with `.` or `..` segments chose the route as it was sent, and on every server `/%61dmin` opened a route `/admin`. Middleware that decides by path, for example a login check for everything under `/admin`, could miss such an upgrade. Routes such as `/ລາວ` still match their percent-encoded form.
- **Bun and uWebSockets.js**: a route with a parameter, such as `/user/:id`, no longer answers `/user/..`, `/user/%2e` or `/user/a\b` with that text as the value. A url parser reads these as another path, so the request goes to the route of that path, as on `node:http` and in apps with middleware.
- **`compress()`**: JSON replies on Bun are faster again for clients that send no `Accept-Encoding`. They became slower in 0.3.11.

### Changed
- **uWebSockets.js**: requests that do not take the fast path, for example in an app with `onError()` or `cors()`, only make a web `Request` and `Response` when code needs one, as on `node:http`. Apps with `onRequest()` or `onResponse()` hooks run as before.
- **uWebSockets.js**: a handler takes the slow path for what it uses of `ctx`, and no longer because of a name such as `user` or a call such as `db.get(id)`.
- **`staticFile()` and `ctx.bytes()`** on uWebSockets.js and `node:http`: a file up to 64 KB, or bytes in memory, are sent without a web `Response` and its stream, unless code reads the reply. The checks of `staticFile()` are the same.
- **`staticFile()`** on Linux opens a small file once and asks the system where the opened file is, instead of resolving its path before that too. Files outside the folder get the same `403`.

## [0.3.15] - 2026-12-25

### Fixed
- **Node.js 24**: when a reply fails halfway while an earlier one is still being sent on the same connection, the connection is closed. It stayed open, and the failed reply could look complete.
- **`timeout()`** cancels the stream of a reply that comes after its 408. Before, the source of that stream stayed open.
- **Forms and queries with many names without a value** (`a&b&c`) no longer block Node.js 24.21 to 24.24 and 26.10 to 26.15.0, whose `URLSearchParams` is slow for them (nodejs/node#67652). This is for `ctx.req.formData()`, `ctx.upload()`, `ctx.queryAll()`, and queries on `BareEdge` and WebSocket routes.
- **Response schemas and `stripUnknown`**: a field that matches several patterns or records, for example in `Type.Intersect()`, keeps what all of them declare. A union finds the branch that fits when the object without extra fields is further down.
- **uWebSockets.js**: `compress()` reads every `Accept-Encoding` line of a request, not only the first.
- **`sendWebhook()`** asks DNS for a host such as `0..`, which is a name and not an address, and checks the answer.
- **JSON bodies** that hold only a byte order mark get the same `400` on every server.
- **`ctx.queryAll()`** finds a name that starts with `?`, as in `/path??a=1`. On uWebSockets.js, a fragment sent in the request line is no longer part of `ctx.query`.

### Changed
- **uWebSockets.js**: a handler that uses `ctx.queryAll()` can run on the fast path.

## [0.3.14] - 2026-12-25

### Fixed
- **uWebSockets.js**: a `POST`, `PUT`, `PATCH` or `DELETE` with `Content-Length: 0` always gets an answer. It got none when its headers arrived in more than one packet, for example with large cookies.

## [0.3.13] - 2026-12-25

### Fixed
- **Built-in middleware called from your own middleware** now works on `BareJS`, as in `(ctx, next) => idem(ctx, next)`. It did nothing there: `idempotency()` ran the handler again for a repeated key, `timeout()` and `circuitBreaker()` never stopped a request, a response schema did not remove undeclared fields, and `etag()`, `compress()`, `cache()` and `tracing()` had no effect or measured the wrong time. Middleware passed directly to a route or to `app.use()` was not affected.
- **`idempotency()`** runs the function that it gets as `next`, as in `return idem(ctx, () => pay(ctx))`, and stores what it returns. It warns when it is called in a handler and cannot see the reply.
- **`timeout()`** with `compress()` sends the JSON body of the `408` again. It was empty in 0.3.12.
- **`app.ws()`** throws at startup when it gets middleware, as in `app.ws(path, guard, { ... })`. It ignored the arguments after the first two, so a guard there never ran. Use `app.use()` or `group()`.

## [0.3.12] - 2026-12-25

This version fixes many security problems and changes some behaviour. See [Upgrading to 0.3.12](./docs/migration.md#upgrading-to-0312).

### Security
- **One request's data in another's reply**: `Context` objects are never reused. Code that wrote to `ctx` after the reply, or that set its own property such as `ctx.account`, could reach the next user, including a `Set-Cookie`. On uWebSockets.js an async handler could also read another request.
- **Shared empty responses**: one `new Response(null, ...)` kept in a constant no longer carries headers and cookies from one user to the next.
- **WebSocket**: an error in a handler closes that socket with `1011` instead of ending the process. On Node.js, a client that does not read is disconnected at 16 MB, and small frames no longer cost quadratic CPU time. A text message keeps a byte order mark at its start.
- **uWebSockets.js**: several ordinary requests, and `ws.send()` after a client left, ended the process. A reply that a handler built and then discarded is no longer sent, and `ctx.status('...')` cannot inject headers.
- **uWebSockets.js older than 20.70 is not used**: it accepts two different `Content-Length` headers, so behind some proxies a client could hide a second request in the body. `node:http` serves instead, with a warning, and `engine: 'uws'` throws.
- **Bun older than 1.4.4** is no longer supported, and `listen()` warns about it. The server in some versions before 1.4 accepts two different `Content-Length` headers, and a body in tiny chunks takes seconds of CPU time. Before 1.4.4, `tls.ca` makes it refuse every client without a certificate.
- **Node.js**: a body that does not match its `Content-Length` can no longer be read as part of the next response. Uploads slow down to the speed of the handler, and a stream stops when the client has left.
- **`staticFile()`**: a guard on `/admin/*` can no longer be avoided with `/%61dmin/...`, `/admin%2f...` or `..%2f`. **`file()`** does not decode its path a second time, and treats dotfiles as missing.
- **`staticFile()`** and **`file()`** with `root` also check the file that was opened, not only its path (on Bun, only when the file that was found is up to 64 KB). It is not a full protection against someone who can write there, so do not let untrusted users write to a folder that you serve.
- **`cache()`**: a request with cookies, `Authorization`, `ctx.user` or a header that BareJS does not know is not cached, unless that header is in `vary` or in the new `ignoreHeaders`. A response is not stored when its handler or middleware read something that is not in the cache key: a header, `ctx.ip`, all headers at once, `ctx.user`, or a value that earlier middleware put on `ctx`, `ctx.store` or `ctx.req` (`ignoreValues` lists shared ones such as a database handle). This also holds with `keyGenerator`. One console warning says why. `X-Forwarded-Host`, `X-Forwarded-Proto` and similar headers are part of the key, and `cacheControl` becomes `private` on responses that depend on the caller. In development, `cache()` also runs the handler again on a hit and warns when the response differs.
- **Middleware**: an array, `undefined` or another value that is not a function throws at startup. It was skipped, which left the route open. Hooks of mounted apps now run on `BareJS` and `BareEdge`, and hooks added after `listen()` apply to every route.
- **Paths with repeated slashes**: `ctx.req.url` of `//admin` is now `/admin`, the route that it matches. A hook or middleware that compared the path with `/admin` let such a request through.
- **Signed cookies** are bound to their name, and an empty secret is refused. The signed value of one cookie was valid for any other.
- **`bareAuth()`**: tokens with an unknown key no longer cause one JWKS request each, an error body does not remove the known keys, `revokeToken()` lasts until the token expires, and an ECDSA token with an altered signature does not avoid `isRevoked`. `hasRole()` without a role and edge `basicAuth()` without credentials throw.
- **`cors()`**: an async `origin` function throws. Its promise counted as a match and allowed every origin.
- **Schemas**: undeclared fields are removed at every depth and inside unions, tuples and `oneOf`. A union no longer sends a field that one branch accepts without naming it (`Type.Any()`, a record) and the branch that the value was meant for leaves out, such as a password. `$ref`, `prefixItems`, `contains`, `if`/`then`, `propertyNames` and `dependentSchemas` are enforced, and a rule that is not supported throws at startup.
- **`ctx.ip`**: is the client's address on Cloudflare Workers and behind an AWS load balancer, and for `HEAD` on Bun. A port in `X-Forwarded-For` no longer gives a client a new rate limit each time.
- **`rateLimit()`**: a full table no longer refuses new clients, and no longer forgets one that has used its limit or most of it. After 10,000 other clients, someone who had made exactly `max` requests could start again. `maxEntries` is now 100,000 by default.
- **`listenCluster()`**: `rateLimit()` counts, and `revokeToken()` applies, in all workers together. A limit let its `max` through once per worker, and a revoked token still worked in the other workers. `revokeToken()` returns a promise in a worker, which resolves when all of them refuse the token. When the main process does not answer, protected routes fail and do not open.
- **`idempotency()`**: only applies to methods that change data, includes `X-API-Key` in its scope and the query string in its check, and does not run a handler twice when the store fails to save the result. A replay has all headers of the first reply. A key reused with other cookies or other headers that may identify the caller answers `409 IDEMPOTENCY_SCOPE_MISMATCH`. Stored responses are limited by the new `maxBytes` (64 MB in total) and `maxSize` (10 MB each); a retry whose response was not kept answers `409 IDEMPOTENT_RESULT_NOT_KEPT`. New `ignoreHeaders` lists headers that change between retries. With `timeout()`, the key stays locked until the handler has ended.
- **`idempotency()`** never forgets an unexpired key to make room for new ones. After 10,000 other keys, a payment that was sent again ran a second time. Now a retry gets `409` when its reply was dropped, and new keys get `503` when the memory is full (new option `maxKnownKeys`, default 1,000,000). One caller, and one address, can use at most half of it, also with a new `Authorization` header for each request.
- **`revokeToken()`**: a revoked token no longer becomes valid again after 10,000 others. The list holds 1,000,000 unexpired tokens, and then `revokeToken()` throws.
- **`memoryStore()`** never drops an unexpired lock, cron lock, queue or unfinished workflow for other entries, and `idempotency()` with it has the same limits as without a store. Filling the store could let two callers hold one lock, or run a payment or a workflow step twice. When it is full of them, new ones throw.
- **`mcp()`**: tool calls see the client's address behind a proxy, and streams stop when the client leaves. **`verifyWebhook()`** checks the received bytes.
- **`barejs/agent`**: two tools with one name throw, and tool errors are not sent to the client in production. **`rpc()`** hides error text unless `NODE_ENV` is `development`.
- **`barejs/jsx`** drops `javascript:` URLs. **`barejs/client`** keeps a path segment that contains `../` in one piece. **`barejs/devtools`** shows only the values of headers that it knows (`showHeaders` adds more), and is off on Workers by default. **`metrics()`** gives unknown paths one label.
- **Limits that are `NaN`**, such as `Number(process.env.UNSET)`, throw in `rateLimit()`, `createQueue()`, `sendWebhook()`, `createAgent()` and `tokenBudgetInterceptor()`. They switched the limit off without a word.
- **A schema as a route argument**, such as `app.post('/x', Z.object({...}), handler)`, throws. It was ignored, so nothing was checked. Pass `z(schema)` or `{ body: schema }`.
- **Missing values throw**: a route without a handler, `BareEdge.use(undefined)`, `tls` without a key on Bun, and a secret that is not a non-empty string.
- **Secrets on `BareEdge`**: a secret that was not awaited, or was a `CryptoKey` or an object, became a text that anyone can guess, and signed tokens and cookies with it. `bareAuth()`, `createToken()`, signed cookies and webhooks now refuse it. `basicAuth()` refuses an empty password, and `Hash.make()` a value that is not a string.
- **JWT**: a `kid` that is not a string answers `401` on every engine. Damaged entries in a JWKS are skipped.
- **Mounted apps**: `onResponse()` and `onError()` of a sub-app now apply to its routes on `BareJS`, and `onError()` on `BareEdge`.
- **`HEAD`**: a route with `app.head()` and middleware next to `app.get()` runs that middleware on Bun. A refused `HEAD` request on uWebSockets.js has no body, which a proxy could read as the next reply.
- **Bodies in tiny chunks** no longer take hundreds of megabytes of memory.
- **Unknown client address**: `ctx.ip` is `0.0.0.0` when the peer address is not known, not `127.0.0.1`.
- **Slow input**: crafted JSON, multipart, query strings, SSE streams, `uniqueItems`, nested unions and regular expressions took quadratic time or worse.
- **`circuitBreaker()`**: a thrown client error (`status` 4xx except 408, such as the 413 from `ctx.rawText(limit)`) no longer counts as a failure. Bad requests from one client could open the circuit for everyone. `isFailure` still overrides this.

### Fixed
- **`return fetch(url)`** of a compressed upstream works on every engine and with `BareEdge` on Bun and Deno: `Content-Encoding` and `Content-Length` are removed, a strong `ETag` becomes weak, and a damaged upstream answers `502`. A body that the runtime did not decompress, such as `deflate` on Deno, keeps them. This also holds for replies that `cache()` or `idempotency()` sends again. A store of `cache()` gets a reply that is still being sent only after its end, up to 10 MB.
- **uWebSockets.js**: `ctx.setHeader('vary', 'A, B')` no longer repeats names that `Vary` already has.
- **`compress()` / `etag()`** cancel the source when the client leaves. A body that is not complete after 1 second is passed on without compression or `ETag`.
- **`await app.listen()`** rejects on Node.js when the port is in use, as on Bun. Only `await server.ready` did, so a `try`/`catch` around `listen()` missed the error.
- **`derive()`** that returns `ctx` or `{ ...ctx }` no longer stops the server on Bun.
- **`listen()`** called twice on one app: `stop()` closes both servers, and hooks added later apply to both.
- **`toCacheStore()`** does not store responses over its new third argument `maxSize` (10 MB). `CacheLike.put()` receives an optional `{ signal }`.
- **`listenCluster()`**: the built-in parts work across the workers of one machine without a store. Before, each worker had its own state. See [What the workers share](./docs/guide.md#what-the-workers-share).
  - `idempotency()` runs a repeated request once, and `app.cron()` runs a job once per interval, not once per worker.
  - `ws.publish()` reaches subscribers in every worker, and `memoryStore()` and `memoryDriver()` hold the same data in all of them. Values in `memoryStore()` must be JSON there.
  - `metrics()` shows the sum of all workers, and gauges get a `worker` label. `devtools()` shows the requests of all workers.
  - `barejs/queue` no longer loses jobs or runs them twice when workers use the same `storeKey`.
  - New options: `perWorker` for `rateLimit()`, `app.cron()`, `memoryStore()` and `memoryDriver()`, and `name` for instances that are created after the start. An explicit `store` works as before.
- **`listenCluster()`**: on Bun, the main process no longer serves requests, as on Node.js. The promise resolves when the first worker serves and rejects when none could start. `SIGTERM` and Ctrl-C let the workers finish their requests, also when the signal reaches every process of the cluster.
- **`listenCluster()`** replaces a worker that died, after 200 ms to 5 s, but not after `stop()` or when the app never started. On Bun, workers end with the main process.
- **Bun**: an async handler without parameters answers a JSON 500 when its result is not JSON, such as a `BigInt`, like other handlers.
- **Errors**: when `onError` returns a plain object, the status is `err.status`. Headers set before a throw are kept on native routes. An `onLog` that throws does not fail the request.
- **`barejs/aws-lambda`**: ALB query strings are decoded once, cookies work for ALB target groups without multi-value headers, and bytes that are not UTF-8 text are sent as base64 instead of being damaged.
- **Server stop and streams**: a second `drain()` call waits for the first like a second `stop()`, two apps in one process both finish on `SIGTERM`, uWebSockets.js finishes streams and large replies, every server closes WebSockets with `1001` on `stop()`, `HEAD` does not start an `sse()` source or leave a stream running, and an `onStart` that throws is logged.
- **`rpc()`**: a handler that returns `undefined` answers `result: null`, and a failed notification gets no answer. **`mcp()`** answers odd names, arguments and ids with a JSON-RPC error, not a 500.
- **`ctx.signal`** fires when the client leaves a returned `new Response(stream)`.
- **`HEAD`** no longer says `Content-Length: 0` for a page with a body, and an invalid `Host` no longer causes a 500 on Bun and uWebSockets.js. With an empty or invalid `Host`, `ctx.req.url` on Bun is still a complete URL. On Bun, `HEAD` goes to the same route as in `app.fetch()`.
- **uWebSockets.js**: `ws.send()` returns the same as on Bun (positive: sent, `-1`: queued, `0`: dropped). A slow client may have 16 MB of unsent messages, not 64 KB, and is then disconnected.
- **`barejs/client`**: WebSocket messages sent before the socket is open are kept.
- **Schemas**: `Type.Optional()` works in schemas that TypeBox cannot compile, and an invalid `patternProperties` expression throws at startup.
- **Routes with `{regex}` params**: which route answers no longer depends on routes of other methods.
- **`BareEdge`**: `ctx.send()` returns `status: 'success' | 'error'`, as `BareJS` does.
- **`docs({ excludePaths })`** adds to the paths that are left out.
- **Half a surrogate pair** (`"\ud83d"` in JSON) in a cookie value, a `cache()` or `idempotency()` key, a workflow id, an `mcp()` path argument or a `barejs/client` path no longer throws. A client could cause a 500 with it. On uWebSockets.js, such a text sent or published over a WebSocket no longer disconnects the clients that receive it.
- **Apps with many routes** start. `listen()` threw `Cannot declare a const variable twice` when nine or more routes began with different segments and two of them ended in `/*` for different methods.
- **Routes with non-ASCII text**, such as `/ລາວ/:id`, match. They answered 404, and `listen()` threw on Bun.
- **`app.cron()`**, queue delays and sleeps longer than 24.8 days no longer run at once. A failing async `onError` or `onDeadLetter` does not end the process.
- **`barejs/queue`**: no stored job is lost or run twice. Jobs stay in the store until `restore()` has read them, also when the store failed or another instance holds the claim (they are taken over when the claim expires). `restore()` takes every stored job, even over `maxQueueSize`. A payload that cannot be saved throws in `enqueue()`, a handler that damages its payload does not stop saves, and a job stopped by `stop()` is kept. A save that fails is logged.
- **`sqliteStore()` / `d1Store()`** delete expired rows. **`memoryStore().incr()`** gives a value without a TTL one.
- **`sendWebhook()`** fails when DNS has no address for the host, and no longer waits forever for a receiver that answers `101`. **`barejs/otel`** limits exports while the collector hangs.
- **`app.stop()`**: overlapping calls wait for running requests, and an open WebSocket on Node.js does not hold it up.
- **`timeout()`**: `ctx.defer()` clean-up waits until the handler has really ended.
- **`ctx.getHeader()` / `ctx.header()`** now work on every engine and route. Before, only the uWebSockets.js fast path had them, so in 0.3.11 a uWS handler that used one and also passed `ctx` to a helper failed with a 500.
- **`ctx.text()` / `ctx.html()`** keep a `Content-Type` set with `ctx.setHeader()` on every engine. Before, `ctx.setHeader('Content-Type', 'text/csv').text(...)` was sent as `text/plain` on Bun and Node.js, and since 0.3.11 on some uWebSockets.js routes.
- **`ctx.rawText()` / `ctx.rawBytes()`** can be called more than once in a request. The second call used to fail with a 500 outside the uWebSockets.js fast path.
- **`compress()`** on uWebSockets.js also compresses a `Response` returned by the handler, not only `ctx.*` helpers and plain values.
- **`compress()` / `etag()` / `cache()`** on Bun keep the text type of `new Response('text')`. Browsers received `application/octet-stream`, or no type, and could download the page instead of showing it.
- **`bareTransformer`** has no limit on the number of values. Past about 10,000 it dropped the rest of the data without an error.
- **Node.js**: a `file()` or `staticFile()` response that is made but never sent, for example because the handler throws after it, no longer keeps its file open forever.
- **Node.js**: when a response stream fails halfway, the connection is closed, so the client can tell that the body is incomplete. It used to end like a complete response.
- **TypeScript**: BareJS works with TypeScript 7, 6 and 5, also with `skipLibCheck: false`. The type check of an app failed with TS2589 or took seconds.
- **Types with `moduleResolution: "NodeNext"`** work. Handler arguments were `any`. `barejs/edge` and `barejs/client` need no other package for their types.
- **`Hash.verify()` on Node.js** says once which package is missing when it cannot check a bcrypt or Argon2 hash. It only returned `false`, so every login looked like a wrong password.
- **`Hash` with bcrypt on Node.js**: a password with half a surrogate pair no longer hangs the process with bcryptjs 2.

### Performance
- **uWebSockets.js**: routes with a TypeBox body or response schema and one handler that only uses basic `ctx` members get about 3 times the requests per second. Other POST routes gain about 20%. A plain string from such a handler is now sent as `text/plain; charset=utf-8`.
- **Bun**: handlers without parameters, such as `() => 'pong'`, take the fast path for every `NODE_ENV`, not only in `production`. Their `Content-Type` is now the same everywhere: `text/plain;charset=utf-8`, and none for an empty string.
- **Bun**: JSON POST routes with a TypeBox body schema take about 10% less CPU per request. Reading, checking and answering is one step when the request states its length; the body limit, content-type check and prototype-key removal are the same.
- **`node:http`**: 2.3 to 3 times the requests per second for simple GET and JSON POST routes. A web `Request` and `Response` are only made when code looks at them, and a small body that comes with its headers is given to the handler at once. Apps with `onRequest()` or `onResponse()` hooks work as before.
- **`barejs/queue`**: a burst of `enqueue()` calls with a store saves once; 2,500 calls blocked the process for more than 5 seconds.
- **`compress()`**: large bodies are compressed outside the event loop on Bun and Node.js.
- **`rateLimit()`** with a full table takes about 1 µs per new client, not 8 µs (80 µs with 100,000 entries).
- **`staticFile()`** with `cacheMetadata: false` (the default outside production) answers about 40% more requests per second for a small file on Bun than 0.3.11. The path and symlink checks are the same.
- **`staticFile()`** misses, `memoryStore()` at its limit, `barejs/memory` search, MCP tool calls, JSX rendering and the client's JSON parsing take less time.
- **Node.js**: a response that is already in memory goes out in one write with a `Content-Length` instead of as a chunked stream, about 15% less CPU per request in a local measurement. Streams and SSE still send their headers at once.
- **Bun**: `ctx.text()`, `ctx.html()`, `ctx.bytes()` and handlers that return a string answer about 6% more requests per second in our test, because their headers are prepared once.

## [0.3.11] - 2026-12-24

This release fixes security problems and changes some behaviour. See [Upgrading to 0.3.11](./docs/migration.md#upgrading-to-0311).

### Security
- **`app.ws()`**: middleware registered before the route (`app.use`, groups, mounted routers) and `onRequest` hooks now run on the upgrade request, and a refusal is sent as a normal HTTP response. Accepted sockets get `ws.data.user` and `ws.data.store`. Browsers cannot set `Authorization` on a WebSocket, so use cookies or a query token, or register public sockets before the auth middleware.
- **`app.ws()`**: a browser `Origin` from another host gets `403 WS_ORIGIN_FORBIDDEN` unless it is in the route's `allowedOrigins`.
- **`mcp()`**: requires `Content-Type: application/json`, and refuses a browser `Origin` that is neither loopback nor in `allowedOrigins`.
- **`sendWebhook()`**: hostnames are resolved and checked for private addresses on every attempt and redirect, and the connection goes to the checked address, so a changing DNS answer cannot reach a private host (Bun, Node.js, Deno). These requests no longer use `HTTP_PROXY` on Bun; pass `fetchImpl` for that.
- **`staticFile()`**: dotfiles are treated as missing, except under `/.well-known`.
- **`rateLimit()`**: the default key groups IPv6 clients by `/64`, and a full table drops its oldest unlimited client instead of putting all new clients in one bucket.
- **`ctx.uploadStream()`**: a text field that arrives in many small chunks takes CPU time in proportion to its size, no longer to its square.

### Breaking Changes
- **`idempotency()`**: a key reused with a different body now returns `422 IDEMPOTENCY_KEY_REUSED`. The default scope is the `Authorization` header plus the new `scopeCookies` option; without `scopeCookies` or `keyScope`, a key reused with different cookies returns `409 IDEMPOTENCY_SCOPE_MISMATCH` instead of running the handler again. Custom stores must keep the new `cookieTag` and `bodyHash` entry fields.
- **`barejs/queue`**: `restore()` now also re-runs jobs that were running when the process stopped (at-least-once delivery). A job that has used all its attempts moves to the dead-letter queue instead.
- **uWebSockets.js TLS**: inline PEM or byte `tls` values now throw a clear error, because uWebSockets.js only loads files.
- **Handlers that return `Uint8Array`, `ArrayBuffer`, `Blob` or `ReadableStream`** now send those bytes on every runtime, with the content type set on `ctx`, the `Blob` type, or `application/octet-stream`. They were serialized to JSON such as `{"0":1}` before. A response schema does not apply to them.
- **WebSocket binary messages on uWebSockets.js** arrive as `Buffer`, as on Bun and Node.js.
- **`kvStore()` (Cloudflare KV)** is refused by everything that needs a lock: `toIdempotencyStore()`, `defineWorkflow()`, `storeMemoryDriver()`, `app.cron({ store })` and `queue.restore()`. KV has no atomic writes, so these locks let several Workers in. Use the new `d1Store(env.DB)`, or turn the lock off (`lockTtlMs: 0`, `lock: false`, `claimLockMs: 0`) if only one Worker writes.

### Features
- **`d1Store(env.DB)`** in `barejs/store`: a `BareStore` on Cloudflare D1 with atomic counters and locks.
- **`BareStore`**: optional atomic `lock()` / `unlock()`, implemented by the memory, SQLite, Upstash and D1 stores.

### Bug Fixes
- **uWebSockets.js Tier 1**: handlers that pass `ctx` to a helper, or use a `Context` member Tier 1 does not implement, now run on Tier 2 instead of failing with `500`; `ctx.rawText(max)` / `ctx.rawBytes(max)` enforce `max` with `413`; `compress()` honours `Cache-Control: no-transform`, skips `206` and SSE, and weakens strong ETags.
- **Zod 4**: query, params, header and cookie coercion, repeated query arrays, and OpenAPI generation now work with Zod 4 as well as Zod 3.
- **`staticFile()`**: sends the full file when `If-Range` is present (its validators are weak) and for multi-range requests.
- **`staticFile()` as a route handler** (`app.get('/*', staticFile(dir))`): a missing file now answers with the `404` handler instead of `200 null`.
- **`barejs/workflow`**: a step that runs longer than `lockTtlMs` no longer runs a second time on another worker; runs that go to sleep at the same time are all resumed; a sleep longer than `ttlMs` no longer loses the run; an in-memory `step.sleep()` over 24.8 days no longer ends at once; a received event is saved before its buffer is deleted.
- **`barejs/memory`**: records saved by several processes at the same time are all listed, and overlapping `update()`, `link()`, `save()` and `delete()` calls no longer overwrite each other, also between processes that share a store.
- **`sqliteStore()`**: `incr()` is one atomic statement, so two processes can no longer both take the same lock, and a write waits up to 5 seconds for another process instead of failing at once.
- **`toolsFromMcp()`**: returns when the reply arrives instead of waiting for the server to close its SSE stream, and reads multi-line SSE data.
- **uWebSockets.js Tier 1**: string results have a `content-type`, headers set on `ctx` are added to a returned `Response`, and handlers that read `arguments` run on Tier 2.

### Performance
- **`ctx.rawText()` / `ctx.rawBytes()`**: read the body directly when a real HTTP server enforces `Content-Length`.
- **`compress()`**: JSON routes compress the serialized body directly instead of reading the `Response` back.
- **`staticFile()`**: small files on Node.js are read at once instead of through a stream, and metadata cache hits skip the async file system queue.
- **JSON bodies on `barejs/edge`**: parsed without a `JSON.parse` reviver.
- **`barejs/memory`**: `search()` keeps the tokens of stored records, and `list()` reads records in parallel.

## [0.3.10] - 2026-12-23

### Performance (uWebSockets.js Tier-1 Overhaul)
- **Tier-1 `POST` / `PUT` / `PATCH` & Zero-Stream Binary Responses (`src/core/native-routes.ts`, `src/runtime/uws.ts`, `src/core/context.ts`)**: Promoted compatible body routes onto uWS Tier-1 `res.onData` with owned-buffer copies (100% UAF-free for sync & async handlers) and `maxRequestBodySize` `413` enforcement; added `ctx.bytes()`, `ctx.rawBytes()`, and `ctx.rawText()` helpers working identically across Bun, Node.js, Deno, Edge, and uWS Tier-1 (synchronous zero-Promise path on uWS Tier-1).
- **Tier-1 Native `compress()` Middleware (`src/utils/compress.ts`, `src/core/native-routes.ts`, `src/runtime/uws.ts`)**: Exposed internal `__compressRaw` so single-middleware `compress()` routes run directly on uWS Tier-1 with `Vary: Accept-Encoding`, `minSize`/`maxSize`, and MIME checks (no `new Request`/`ReadableStream` fallback).
- **Lazy Headers, Lazy `store`, Lazy `peerIp` & O(1) Host Check (`src/runtime/uws.ts`)**: Switched native uWS Tier-1 Host validation to O(1) `req.getHeader('host')` (zero `req.forEach` allocation); lazily initialized `UwsContext.store`, `_reqHeaders`, and async `peerIp` snapshots (preserving delegated `(ctx) => helper(ctx)` safety).

### Protocol Compliance & Bun 1.5.0 Options
- **WebSocket `maxPayloadLength` (`src/runtime/uws.ts`, `src/runtime/types.ts`)**: Defaulted uWS `app.ws` `maxPayloadLength` to `16 MiB` (configurable via `wsMaxPayloadLength`), fixing all 7 Autobahn 64 KiB payload failures (`237/244` → `244/244`).
- **HTTP/1.1 Compliance (`src/runtime/uws.ts`)**: Fixed `COMP-HEAD-CL-MATCHES-GET` using `res.endWithoutBody(byteLength)` on both Tier-1 and Tier-2 `HEAD` responses, `COMP-ABSOLUTE-FORM` (`http://`/`https://` request-targets parsed safely per RFC 9112 §3.2.2), and `COMP-UNKNOWN-METHOD` (returning `501 Not Implemented` instead of `404`).
- **Bun 1.5.0 Server Options (`src/runtime/types.ts`, `src/runtime/bun.ts`, `src/core/bare.ts`)**: Forwarded `http2`, `http3`, and `idleTimeout` options from `app.listen()` to `Bun.serve()`.

### Testing
- Added `tests/uws-tier1-and-compliance.test.ts` covering WS `maxPayloadLength`, `HEAD` `Content-Length`, absolute-form URIs, `501` unknown methods, O(1) native Host checks, Tier-1 `POST` (`rawText`/`rawBytes`, multi-chunk, `413`, async UAF safety), Tier-1 `compress()`, `ctx.bytes()`, and Bun 1.5 options forwarding. Updated `tests/phase2-router-jit.test.ts` for Tier-1 `POST` promotion.

## [0.3.9] - 2026-12-23

### Bug Fixes (Rounds 1–4 Exhaustive Audit — 76 Confirmed Fixes)
- **Core & Runtime**: Fixed `BareEdge.setNotFound()` returning `404` by default and `BareJS.setNotFound()` handling `Response`/`string`/`Promise` consistently; unified `BareEdge.onError()` non-`Response` returns and sync/async generator streaming; disposed top-level `[Symbol.asyncDispose]`/`[Symbol.dispose]` values returned from `app.derive()` & `macro.resolve()`; prevented premature DLQ moves in `queue.restore()`; fixed `devtools()` on `BareEdge`; restricted SSE envelope detection to exact envelope keys (`data`/`event`/`id`/`retry`); skipped WS exact-match fast path when path contains `:` or `*` (raw or decoded); always cloned `matched.handler` into `ws.data` across Bun, Node.js, Deno, and uWS; added `ArrayBuffer` support in native RFC 6455 Node WS `send()`; gated `reusePort` to Linux in `node.ts` and wrapped `bcrypt`/`argon2` verify errors to return `false`; filtered unsupported `Context` APIs out of uWS Tier-1 promotion, suppressed `HEAD`/`204`/`205`/`304` bodies, added `text/plain; charset=utf-8` default, moved `JSON.stringify` before `_responded = true`, percent-decoded route params, aligned `UwsContext.query` to last-value-wins, merged `vary`, eliminated nested `res.cork()`, guarded one-shot `onWritable`, and tracked `inFlight` through Tier-1 async & Tier-2 streaming; updated `expandOptionalPaths()` to truncate consecutive optional params as prefixes while keeping mid-path optional params working; and fixed `isTrustedProxyIp()` IPv4-mapped IPv6 hex matching (`::ffff:7f00:1`).
- **Security & Validation**: Closed recursive/`$ref`/`$defs` secret-field leaks and fixed `oneOf`/`anyOf` `additionalProperties: false` & overlapping branch merging in `response-projector.ts`; ensured standalone `typebox()`, `native()`, `zod()`, and `standard()` validators reject malformed JSON with `400` and `Context.json(undefined)` serializes as `null`; stripped `#fragment` in `query`/`queryAll`; cloned frozen `EdgeContext._headers` in `setHeader()`/`appendHeader()`; preserved earlier custom headers in `securityHeaders()`; cleared unmatched CORS headers in `cors()`; honored `x-forwarded-host` in `csrf()`; aligned `basicAuth()` `ctx.user` shape to `{ user, username }` across Node & Edge; made `edge-auth` `loadJwks` fail closed, hardened `kid` validation & cache keys, and attached OpenAPI markers; and updated `idempotency()`/`edge-idempotency()` with path normalization, `barejs.streaming` bypass, in-memory `defer()` lock release, and merged `ctx` + `Response` replay headers.
- **AI, Client & OpenAPI**: Fixed `bareRpc` HTTP-method path segment TypeScript typing and made `.subscribe` a dual callable+Proxy; added `duplex: 'half'` for `ReadableStream` bodies and trailing SSE frame flushing in `bareClient`; queued in-memory WS sends inside client `onOpen` until server `open()` completes (preserving open-before-first-message order); blocked unrolled `?` quantifier ReDoS in `bareTransformer`; updated `mcp()` with `wrappedBody` tracking, `BareEdge` discovery & `env`/`executionCtx` invocation, unprefixed RFC 9728 `/.well-known` metadata on prefixed apps, HTTP `202` for JSON-RPC notifications, non-body (`DELETE`) query routing, custom tool deduplication, and `undefined` result stringification; serialized `storeMemoryDriver` `put`/`delete` inside `withLock`, passed `safeQuery` to `embed()`, and filtered/sorted linked records by `minScore`; merged headers case-insensitively in `agent.ts`, emitted `tool_call` after `beforeTool` redactions, and skipped empty assistant blocks / merged consecutive user messages in `anthropicModel`; checked Standard Schema `jsonSchema.input` before `_def`, guarded `Array.isArray(route.handlers)`, and normalized `excludePaths` in `openapi.ts`; and serialized `aiStream` `emit.json()` directly without `{ delta }` wrapping.
- **SSR, Utils & Multipart**: Preserved CSS custom properties (`--*`), serialized non-boolean `false` attributes (e.g. `draggable={false}`, `aria-hidden={false}`), and enforced parent-before-child nested `<Suspense>` flushing in `jsx.ts`; enabled `toSSG()` route discovery via `listRoutes()` on `BareEdge`; added quote-aware `If-None-Match` parsing, skipped bodyless `HEAD` hashing, and guarded `BareEdge.applyCtxHeaders` on `etag()` `304` responses; inherited stacked trace context and cloned immutable `Response` headers in `tracing()`; normalized slashes/trailing slash/fragment, deduplicated sanitized label keys, and added `WeakMap` duration tracking for `BareEdge` in `metrics()`; and hardened `multipart.ts` with verified boundary delimiter suffix matching, serialized `readMore()` on cancel/drain, RFC 6266/5987 `Content-Disposition` (`filename*=`, escaped quotes, unquoted tokens), and preserved text field budgets when `maxFiles: 0`.

### AI-Agent DX, Documentation & Benchmarks
- **AI-Agent 1-Shot Eval:** Verified **10/10** tasks (**22/22 tests**, `tsc --noEmit` 0 errors) against the packed tarball; updated `docs/migration.md` (964 tests / 76 suites, `UwsContext.text()` default `text/plain`, `27.7 KB gz` edge bundle) and `docs/guide.md` (`BareEdge` parity table).
- **CI Benchmarks (`7a01586`):** Refreshed `BENCHMARKS.md` and `README.md` with latest GitHub Actions numbers (`161,319 req/s` plaintext HTTP, `871 ns` 100-route dynamic params, `749 ns` 10-middleware chain, `9.60 µs` SQLite write).

### Testing
- Added cross-runtime regression suites `tests/round4-wave1-2-regressions.test.ts` and `tests/round4-wave3-4-regressions.test.ts` (zero `Bun.*`) — **964 tests across 76 files** passing on Bun, Node.js 22/24, and Deno 2.x, plus **3,424** autonomous Bug-Hunter checks with 0 failures.

## [0.3.8] - 2026-12-23

### Performance
- **Lazy `server.requestIP(req)` / `Context._peerIp` (`src/core/context.ts`, `src/runtime/bun.ts`, `src/core/native-routes.ts`, `src/core/jit-compiler.ts`, `src/core/interpreted-fetch.ts`)**: Replaced eager `srv.requestIP(req)` calls on every incoming request with lazy `_peerIpVal` / `_peerSource` resolution (0 `requestIP` calls on routes that never read `ctx.ip`), cached on first read, materialized on `ctx.detach()`, and reserved in `DERIVE_RESERVED` (`src/core/bare.ts`).
- **Schema-validated route promotion & hoisted closures (`src/core/native-routes.ts`)**: Promoted `[schemaValidator, handler]` routes into `Bun.serve({ routes })` while preserving fail-closed shadowing against skipped middleware/wildcard/optional routes; hoisted `stripHeadBody`, `recycle`, and `finishAndRecycle` out of per-request callbacks and specialized `HEAD` vs non-`HEAD` wrappers.
- **Zero-alloc `Content-Length` parsing & body-only TypeBox fast-path (`src/core/context.ts`, `src/security/validators.ts`)**: Replaced the `Content-Length` regex with zero-alloc `parseStrictNonNegInt()`, hoisted `handleBodyParseError`, and added a compile-time body-only TypeBox fast-path (no `{ ok, data }` allocation or `try/catch` around `Check()`) while preserving all security checks (`maxBodySize`, `413`, `400`, prototype-pollution sanitization).

### Benchmarks & Testing
- **Isolated-process `Bun.serve` HTTP benchmark (`benchmarks/http-bun-bench.ts`, `scripts/update-readme.ts`, `BENCHMARKS.md`, `.github/workflows/bench.yml`)**: Added `bun run bench:http` comparing BareJS, Elysia, and Hono in isolated child processes over 32 concurrent HTTP/1.1 keep-alive connections (pre-flight `200` + `400`/`422` validation checks, 0 errors), wired into CI and `BENCHMARKS.md`.
- Added regression tests for lazy `requestIP` (0 calls when unused, caching, pool isolation, `detach()`) and schema-validated route promotion (`stripUnknown`/response stripping, `400`, `413`, fail-closed custom middleware) — **942 tests across 74 files** passing on Bun, Node.js 22/24, and Deno 2.x.

## [0.3.7] - 2026-12-23

### Performance
- **Fail-closed native route promotion & WebSocket parity (`src/core/native-routes.ts`)**: Added `couldShadowSkippedRoute()` and `couldOverlapWsRoutes()` so disjoint parameterized routes (e.g. `/delay/:ms`, `/static/:name`) stay on Bun's native router and uWS Tier-1 even when other routes carry middleware, while strictly blocking any route that could shadow skipped middleware/wildcard/optional routes. Removed the blanket `host.wsRoutes.size > 0` bailout in `buildUwsRoutes()`.
- **uWebSockets.js driver fast-paths (`src/runtime/uws.ts`)**: Replaced `new URLSearchParams()` in `UwsContext.query` with a zero-allocation `indexOf('&')`/`indexOf('=')` parser (preserving `+`/`%20`/`%ZZ`, first-value semantics, and `__proto__`/`constructor`/`prototype` guards), added `UwsContext.queryAll(key)` parity with `Context.queryAll()`, and made `UwsContext.ip` lazy during sync callbacks with pre-await caching for async handlers (zero C++ UB).
- **Trusted-framing JSON fast-path & single-chunk zero-copy (`src/core/context.ts`, `src/runtime/bun.ts`, `src/runtime/node.ts`, `src/runtime/uws.ts`, `src/core/native-routes.ts`)**: Added internal `TRUSTED_FRAMING` `Symbol` (not exported publicly) stamped only by real HTTP drivers so `jsonBody()` uses `req.text()` + `Bun.peek` when `Content-Length <= maxBytes` and `Transfer-Encoding` is absent (~**1.82x faster** live `Bun.serve` POST JSON: `490.8 µs` → `270.1 µs`). Untrusted/synthetic `ReadableStream` bodies continue using `readBodyWithLimit()` (now zero-copy when `chunks.length === 1`).

### Security Examples & Documentation
- **Hardened runnable examples (`examples/rest-api.ts`, `examples/saas-production-api.ts`)**: Require password verification via `Hash.verify()` and fail-fast secret checks (no hardcoded production fallbacks); switched SaaS example to Cookie-only EdDSA JWT auth with `csrf()` Origin + double-submit token guards, `csrfToken` SPA bootstrap for cross-origin setups, `SameSite=Lax` vs `None` notes, and full CSRF negative/positive E2E verification.
- **Error masking & API consistency (`docs/`, `llms.txt`, `skills/barejs/SKILL.md`)**: Masked 5xx `err.message` in production across `app.onError()` examples, clarified `createSingleflight()` (`sf.do()` vs `sf()`) and `await ctx.setCookie()` (sync `Context` vs async `EdgeContext` with `secret`), and documented external payment provider `idempotencyKey` requirements in `docs/cookbook.md`.
- **Docs7 & AI Agent navigation (`docs/docs.json`, `llms.txt`, `.github/workflows/docs.yml`)**: Added Docs7 config with bidirectional drift check, removed unverified `github.io` Context7 Ask tags in favor of the live Docs7 `/ask` search endpoint, added Quick Task → API Map to `llms.txt`, and trimmed redundant `SKILL.md` duplication from `llms-full.txt`.

### Testing
- Added 1,000-concurrent Context Pool isolation stress test, fail-closed native-route overlap & WS parity tests, `UwsContext.query`/`queryAll`/lazy-IP tests, and `TRUSTED_FRAMING` 413 regression tests — **940 tests across 74 files** passing on Bun, Node.js 22/24, and Deno 2.x.

## [0.3.6] - 2026-12-22

### Bug Fixes
- **`compileHandler` middleware ordering & short-circuit logging (`src/core/bare.ts`)**: Hoist `fn?.__circuitBreaker` into `postPipeline` when registered before `__wrapHandler` middlewares (`tracing()`, `cache()`), and ensure `useLog()` + `applyCtxHeadersToRes()` still run when a `__wrapHandler` short-circuits (e.g. `cache()` hit) as the first middleware.
- **Route diagnostics hardening (`src/core/route-diagnostics.ts`)**: Strip `{regex}` constraints from param names in `findRouteIssues()` (eliminates false conflict on `:id{[0-9]+}` vs `:id`), fix duplicate-route warning to reflect actual overwrite semantics (`earlier registration is overwritten`), enforce inline regex constraints in `suggestRoute()`, and bound segment length difference before `levenshtein()` to prevent CPU spikes on long 404 paths.
- **DevTools root path & SSE abort cleanup (`src/utils/devtools.ts`)**: Normalize root route `path` to `'/'` in `/__bare/api/state` and close `/__bare/stream` SSE + clean up subscriber immediately when `ctx.req.signal` aborts.

### AI-Agent DX
- Added `context7.json` for Context7 MCP indexing with BareJS coding rules.
- Shipped `skills/barejs/SKILL.md` inside the published npm package alongside `llms.txt`.
- Updated `llms.txt` and `skills/barejs/SKILL.md` with `--routes` CLI inspection and `BareEdge` diagnostics parity.

### Testing
- Added POC regression tests for middleware hoisting, cache-hit logging, route-diagnostics edge cases/DoS bounds, and DevTools root path/SSE abort — **935 tests across 74 files** passing across Bun, Node.js 22/24, and Deno 2.x.

## [0.3.5] - 2026-12-20

### Developer Experience
- **Route inspection (`src/core/router.ts`)**: new `app.listRoutes()` returns a read-only `{ method, path }[]` snapshot of every registered route.
- **Route diagnostics (`src/core/router.ts`)**: new `app.findRouteIssues()` reports duplicate `METHOD path` registrations (later one is unreachable) and sibling routes using different param names at the same position (e.g. `/u/:id` vs `/u/:userId/x`).
- **Dev startup route table (`src/core/bare.ts`)**: `listen()` in non-production prints the route table (or a count above 50 routes) and warns on `findRouteIssues()` hits. Nothing is printed in production.
- **Dev-only 404 hints (`src/core/bare.ts`)**: with `NODE_ENV=development`, the default 404 body gains a `hint` ("`/login` exists for POST, not GET" or `Did you mean "GET /users"?`). New public `app.suggestRoute(method, path)`. Production/test 404 bodies are unchanged; custom `setNotFound()` handlers are unaffected (the typed signature is still zero-arg).

- **`BareEdge` parity (`src/edge.ts`)**: `listRoutes()`, `findRouteIssues()`, `suggestRoute()` and the dev 404 `hint` (when `NODE_ENV=development`). Logic is shared via the new zero-`node:*` module `src/core/route-diagnostics.ts`.
- **`:param`-aware hints**: suggestions compare per segment (params match anything), so `/users/5/psots` → `Did you mean "GET /users/:id/posts"?`.
- **`--routes` flag**: `app.listen()` prints the route table (and issues) and exits when the process is started with `--routes`; `create-barejs` templates (bun/node/deno) gain a `routes` script.
- **Hints without `NODE_ENV`**: any non-production `listen()` now enables 404 hints.

### Testing
- Test-only hardening for `proxy-ip`, `cors`, `csrf`, `workflow` (exhaustive Layer 5 mutation score **95.4%**, 708/742 killed) plus `tests/dx-route-diagnostics.test.ts` — **924 tests across 74 files**.

## [0.3.4] - 2026-12-19

### Bug Fixes (Discovered by Autonomous Bug-Hunter — Issue #1)
- **Wildcard Segment-Level Percent-Decoding Parity (`src/core/radix.ts`)**: Ported F12 segment-level fallback decoding to both `RadixNode.lookup()` (Interpreted) and `RadixNode.emitParamsAssign()` (JIT) with zero fast-path overhead — when a wildcard route (`/files/*`) contains valid percent-encoding in one segment and malformed `%ZZ` in another (e.g. `/files/my%20dir/%ZZ/other%20file.txt` or `/files/%5c/stats/%ZZ`), `BareJS` JIT, `BareJS` Interpreted, and `BareEdge` now decode valid segments identically (`my dir/%ZZ/other file.txt`, `\/stats/%ZZ`).

### Testing, Security Hardening & CI Automation
- **100% Exhaustive Layer 5 AST Mutation Testing (`scripts/bug-hunter/layer5-mutation.ts`, `.github/workflows/bug-hunter.yml`)**:
  - Added `--max-mutants=all` exhaustive mode (deterministic **86.7%** across all **742/742 AST mutants** — `mcp: 100%` (303/303), `queue: 100%` (76/76), `csrf: 88.2%`, `workflow: 82.7%`, `cors: 77.6%`, `proxy-ip: 65.7%`), complete target test suite mappings, `--bail=1` fast failure, collapsible per-file GitHub Step Summaries (`$GITHUB_STEP_SUMMARY`), and deduplicated Auto-Issue reporting (`bug-hunter` label) on failure.
  - Switched nightly cron to off-peak `23 3 * * *` and fixed empty `FUZZ_SEED` handling.
- **Expanded Security & Workflow Hardening Tests (`tests/security-hardening.test.ts`, `tests/arch-hardening.test.ts`)**: Added targeted coverage for `csrf()` (`Sec-Fetch-Site: cross-site`, `Referer` fallback, invalid `X-Forwarded-Proto` & `X-Forwarded-Host`), `cors()` (`exposedHeaders`, `maxAge` validation, `credentials + origin: '*'` guard, immutable `204/304`), `proxy-ip` (non-hex IPv6, 5-octet IPv4, non-digit CIDR prefix, IPv4-mapped IPv6 mismatch, `::/0` CIDR), and `workflow` (`resume()` on completed/sleeping runs, `resumeDue({ limit })`, `lockTtlMs: 0`, and sleep-index write hygiene) — **915 tests across 73 files** passing across Bun, Node.js 22/24, and Deno 2.x.

## [0.3.3] - 2026-12-18

### Bug Fixes (Discovered by Autonomous 5-Layer Bug-Hunter)
- **Header NUL Byte (`\x00`) Crash Prevention (`src/core/context.ts`, `src/edge/context.ts`)**: `Context.setHeader()`, `EdgeContext.setHeader()`, and `EdgeContext.appendHeader()` now strip NUL bytes (`\0`) alongside `\r`/`\n` (zero-allocation fast path on clean headers), preventing RFC 9110 `Headers` `TypeError` HTTP 500 crashes when untrusted input contains `%00`.
- **Wildcard Trailing-Slash Parity (`src/core/jit-compiler.ts`, `src/core/interpreted-fetch.ts`)**: Normalized trailing slashes on `urlLen` / `rawPath` in both JIT and Interpreted `BareJS` engines so wildcard routes (`/files/*`) produce identical `ctx.params['*']` values across JIT `BareJS`, Interpreted `BareJS`, and `BareEdge`.

### Testing & Automation
- **5-Layer Autonomous Bug-Hunter (`scripts/bug-hunter/*`, `tests/autonomous-bug-hunter.test.ts`, `.github/workflows/bug-hunter.yml`)**:
  - **Layer 1 — Differential Oracle**: Randomized route tables (Standard & Compact JIT) verifying `JIT BareJS === Interpreted BareJS === BareEdge`.
  - **Layer 2 — Property-Based & Security Fuzzing**: Seeded fuzzing across JSON, schemas, URLs, CRLF/NUL, JWT bit-flips, signed cookies, ReDoS, HTML XSS, MCP, and SSRF webhooks.
  - **Layer 3 — Stateful Model Checking**: Multi-pod Workflow chaos, Multi-tenant Memory isolation, `memoryStore` vs `sqliteStore` parity, and 4-pod Queue restore races.
  - **Layer 4 — Concurrency & Context-Pool Isolation Hunter**: Parallel interleaved requests against tight `poolSize: 4` with random mid-flight aborts.
  - **Layer 5 — Zero-Dep TypeScript AST Mutation Testing (`bun run test:mutate`)**: Isolated sandbox AST mutant runner reporting killed/surviving mutants.
  - Runs nightly via GitHub Actions with fresh random seeds (`bun run test:hunt`, reproducible via `FUZZ_SEED`).
- **Automated Documentation Sync (`scripts/sync-docs.ts`, `bun run docs:sync`)**: Removed hardcoded server subpath KB sizes across docs and added CI-verified auto-sync for `barejs/edge` & `barejs/client` gzip sizes, `package.json` → `jsr.json` / `docs/index.html` version, and test suite counts — **908 tests across 73 files** passing across Bun, Node.js 22/24, and Deno 2.x.

## [0.3.2] - 2026-12-18

### Architectural Hardening & Parity
- **MCP & AI Agent Guards (`barejs/mcp`, `barejs/agent`, `RouteDetail`)**:
  - Added fail-closed re-entrant `app.fetch()` recursion depth guard (`maxDepth`, default `1`) using the `x-bare-mcp-depth` header on `tools/call` (rejects malformed depth headers with `-32600` and blocks nested MCP → route → MCP self-recursion with `-32000`).
  - Added `expose: 'all' | 'annotated'`, `maxTools`, and `RouteDetail.mcp?: boolean` (`detail: { mcp: true | false }`) to prevent LLM context bloat on large apps.
  - Added `filter`, `exclude`, and `maxTools` options to `toolsFromApp()` and `toolsFromMcp()`, plus automatic `x-bare-mcp-depth` propagation when passing `{ context: { req: ctx.req } }` into `agent.run()`.
- **Multi-Node & Serverless Durable Workflows (`barejs/workflow`)**:
  - Added distributed per-run locking via `store.incr()` (`lockTtlMs`, `lockRetryMs`, `lockTimeoutMs`) with owner-token verification to prevent concurrent pods/workers from double-executing steps.
  - Separated incoming event storage into dedicated per-event keys (`wf:evt:...`) written before acquiring the run lock, preventing multi-node lost event updates during active `step.run()` calls; added `sendEvent(..., { bufferIfNotFound: true })` for webhooks arriving before `start()`.
  - Added `wakeAt` tracking and `workflow.resumeDue()` so `suspendOnSleep: true` workflows can be woken in 1 line from `app.cron()` or Cloudflare Cron Triggers.
- **Queue Rolling-Restart Claim Lock & Multi-Pod Docs (`barejs/queue`, `docs/cookbook.md`)**:
  - Added atomic `restore({ claimLockMs? })` claim locking via `store.incr()` (default `15_000ms`, released automatically on graceful `stop()`) to prevent duplicate job execution when multiple instances boot concurrently against a shared store.
  - Clarified `docs/cookbook.md` (Cookbook 5, 5.1, 7), `docs/reference.md`, `llms.txt`, and `skills/barejs/SKILL.md` on in-process queue scoping (`storeKey` per worker vs BullMQ/QStash/SQS) and `sqliteStore` (single-node) vs `upstashStore`/`kvStore` (multi-node/serverless).
- **`BareEdge` API Parity (`barejs/edge`)**:
  - Upgraded `BareEdge.group()` to support `group(prefix, ...middlewares, cb)` in addition to `group(prefix, cb)`, matching `BareJS.group()`.
  - Added chainable `BareEdge.setNotFound(fn)` with full global middleware header preservation.

### Tests & Verification
- Added `tests/arch-hardening.test.ts` (11 tests, 52 assertions) covering all 4 hardening areas — **904 tests across 72 files on Bun** passing with 0 errors.

## [0.2.28] - 2026-12-17

### Security & Hardening (Full 74-File Codebase Audit — Phases 12–14 + Post-Fix Red-Team)
- **Core, JIT & Immutable Response Header Integrity (`src/core/{bare,jit-compiler,context,radix,native-routes,proxy-ip}.ts`)**:
  - Deferred `Context` pool recycling until `ctx.defer()` hooks settle (preserving sync fast path when no defers exist) and ensured `Context.signal` reflects `_aborted`.
  - Fixed immutable `Response` header merging (e.g. `Response.redirect()`, `fetch()` upstream responses, immutable `204`/`304`): clones `Headers`/`Response` on `TypeError` instead of silently dropping `cors()`, `securityHeaders()`, or `Set-Cookie` headers while preserving null-body statuses.
  - Hardened `isTrustedProxyIp()` IPv4-mapped IPv6 CIDR matching (e.g. `::ffff:10.0.0.0/104`, `::ffff:0:0/96`) and rejected dot-only / empty-label `Host` headers (`.`, `..`, `foo..bar`) in `isValidHostHeader()`.
- **Edge, Adapters & Client SDK (`src/edge.ts`, `src/edge/*`, `src/adapters/aws-lambda.ts`, `src/client/*`)**:
  - Added `trustProxy` option & `.trustProxy()` method to `BareEdge` (default `false`); `EdgeContext.ip` ignores `X-Forwarded-For` / `cf-connecting-ip` unless trusted and walks `X-Forwarded-For` right-to-left for CIDR allowlists.
  - Normalized double-slash URLs in `BareEdge` while preserving the normalized URL across `c.req.clone()`.
  - Replaced `bareTransformer` regex filter with a static stack-based ReDoS guard blocking exponential (`(a|aa)+$`, `(a?){25}a{25}`, `(?=a+)+$`) and polynomial (`a*a*a*a*b`, `.*a.*b.*c`, adjacent repeating quantifiers) ReDoS patterns.
  - Hardened `awsLambda()` against invalid `Host` headers and preserved multi-value `Set-Cookie`.
- **Auth, CORS, Security Headers & Idempotency (`src/security/{auth,edge-auth,jwt-algs,cors,headers,store,idempotency,edge-idempotency,validators,native-schema,response-projector}.ts`)**:
  - Added pure-JS ECDSA malleable twin token revocation (`getEcdsaTwinToken`) across ES256 (P-256), ES384 (P-384), and ES512 (P-521), plus `validateCryptoKeyForAlg` and canonical base64url signature enforcement across Node & Edge auth.
  - Encoded idempotency key components with `encodeURIComponent` to prevent `:` / `%3A` delimiter collisions across method, path, scope, and key; moved `toIdempotencyStore` data keys to `idem:data:` and switched `redisStore` release to FIFO.
  - Hardened `sqliteStore` case-sensitive keys & `tableName` validation, `native-schema` prototype key rejection, and `response-projector` nested/array/union secret stripping.
- **Runtimes, WebSockets, Streaming, Files & Web Utils (`src/runtime/*`, `src/core/{multipart,sse,web-crypto,ws-adapter,ws-match,cluster}.ts`, `src/utils/*`)**:
  - Hardened `attachNodeWebSocket` RFC 6455 close code validation, multi-frame split UTF-8 decoding, and fragment count caps (`1024`).
  - Hardened `sendWebhook()` SSRF protection: defaults to `redirect: 'manual'`, restricts to `http:`/`https:`, and blocks private/loopback/metadata/CGNAT/ULA plus exotic IPv6 ranges (SIIT `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96` & `64:ff9b:1::/48`, discard `100::/64`, 6to4, Teredo) unless `allowPrivateIps: true` or a custom `fetchImpl` is provided.
  - Hardened `compress()` / `etag()` `maxSize` pass-through streaming, `staticFile()` / `file()` symlink & traversal guards, `barejs/jsx` `Symbol.for('barejs.jsx')` brand & attribute-name sanitization, `devtools()` percent-encoded/case-variant replay self-target guard, `mcp()` multi-encoded traversal guard & `exclude` normalization, and `queue.drain()` persistence awaiting.

### Added & Examples
- **AI-Native Full-Stack & SQLite Auth CRUD Examples (`examples/ai-fullstack-demo`, `examples/sqlite-auth-crud`)**: Zero-config demos showcasing `barejs/client`, `barejs/ai`, `barejs/memory`, MCP OAuth 2.1, and IDOR-safe SQLite Auth CRUD.

### Tests & Verification
- Added **Phase 12–14 security & post-fix adversarial regression suites** (`tests/phase12-sql-blind-audit.test.ts`, `tests/phase13-core-redteam-audit.test.ts`, `tests/phase14-squad1..6.test.ts`, `tests/phase14-redteam-followup.test.ts`) — **893 tests across 71 files on Bun**, **890 tests across 70 files on Node.js 22/24**, and **Deno 2.x** verified green in CI.

## [0.2.27] - 2026-12-14

### Improved
- **Multilingual `Intl.Segmenter` BM25 Tokenizer (`barejs/memory`)**: Replaced character bigrams with standard ICU dictionary word segmentation via `Intl.Segmenter(undefined, { granularity: 'word' })` (zero dependencies, Edge-safe) with `NFC` Unicode normalization, cross-runtime (JSC/V8) alphanumeric token preservation (e.g. `BM25`, `v0.2.26`), and `/[^\p{L}\p{M}\p{N}]+/u` fallback for proper word-level search across English, Chinese, Japanese, Thai, Lao, Vietnamese, and all Unicode scripts.
- **Docs & Tests**: Updated `docs/guide.md` and expanded `tests/ai-native.test.ts` with multilingual word search tests (EN, LA, TH, ZH, JA, VI + alphanumeric + NFC/NFD).

## [0.2.26] - 2026-12-14

### Security & Hardening
- **`barejs/mcp` OAuth 2.1 & `tools/call` Hardening (`src/utils/mcp.ts`)**: Rejects empty/whitespace-only `principal.sub` and oversized Bearer tokens (`> 16 KB`) with `401 invalid_token`; uses `Object.hasOwn` for `toolScopes` lookups; deduplicates `WWW-Authenticate` `scope` lists; recursively strips `__proto__`/`constructor`/`prototype` from `tools/call` arguments; masks custom tool error messages when `NODE_ENV=production`.
- **`barejs/memory` Hardening (`src/utils/memory.ts`)**: Caps BM25 search query length (`4,096` chars) against Thai/Lao/CJK bigram DoS; guards `NaN`/non-finite `limit` in `list()`/`search()`; strips prototype keys from `metadata`; lazily prunes expired TTL record IDs from `storeMemoryDriver` index arrays.
- **`barejs/agent` Hardening (`src/utils/agent.ts`)**: Strips prototype keys from parsed LLM tool-call JSON arguments; adds `maxToolCallsPerStep` (default `32`) and per-tool `AbortSignal` cancellation checks; forwards per-call `ctx.signal` in `toolsFromMcp` and cancels `202` notify response bodies; emits cumulative `usage` in `agent.stream(..., { format: 'vercel' })` finish frames.

### Tests
- **Phase 11 AI-Native Security Audit Suite (`tests/phase11-ai-native-security-audit.test.ts`)**: Regression tests verified on Bun, Node.js 22/24, and Deno 2.

## [0.2.25] - 2026-12-10

### Added
- **MCP OAuth 2.1 / RFC 9728 (`barejs/mcp` — `auth`, `getMcpAuth`)**: opt-in `mcp({ auth: { resource, authorizationServers, verifyToken, requiredScopes?, toolScopes?, scopesSupported?, protectDiscovery? } })` serves `/.well-known/oauth-protected-resource` (root + path-scoped), enforces Bearer tokens with `401`/`403` `WWW-Authenticate` challenges (including `resource_metadata`), per-tool scopes, and exposes the principal via `getMcpAuth(ctx)`. Fully backward compatible when `auth` is omitted.
- **Agent Memory (`barejs/memory`, `3.5 KB gz`)**: `createMemory` with strict `{ tenantId, userId, namespace }` isolation, links, TTL, BM25 search (Latin/Thai/Lao/CJK) with optional vector + RRF, `memoryDriver`, `storeMemoryDriver(BareStore)`, `toMcpTools`, `toAgentTools` (scope never taken from tool arguments).
- **AI Agents (`barejs/agent`, `7.4 KB gz`)**: zero-dependency `createAgent` tool loop with interceptors (`tokenBudgetInterceptor`, `toolApprovalInterceptor`), `openaiModel` / `anthropicModel` adapters, `toolsFromApp` / `toolsFromMcp`, `run` / `stream` (SSE + Vercel Data Stream v1) and crash-resumable `asWorkflow`.
- **Agent plugin manifests**: `.claude-plugin/` and `.cursor-plugin/` marketplace manifests for the bundled `skills/barejs` skill.

### Tests & Docs
- `tests/ai-native.test.ts` (25 tests), clean-tarball consumer E2E coverage, and `scripts/verify-docs.ts` export gates for the new subpaths.

## [0.2.24] - 2026-12-09

### Documentation & JSR
- **JSR Package Overview (`src/index.ts`)**: Removed the root `@module` override on `src/index.ts` so `https://jsr.io/@xarhang/barejs` renders the full `README.md` on the Overview tab while retaining a **100% (18/18) JSR Score** across all 23 subpaths.

## [0.2.23] - 2026-12-09

### Fixed & Hardened
- **`bareRpc` HTTP-Method Path Segments (`src/client/index.ts`)**: Resolved proxy collision on routes whose path segments match HTTP method names (e.g. `GET /api/post/:id`, `GET /api/post/comments`, `GET /api/delete/logs`). `rpc.api.post.comments.get()`, `rpc.api.post('42').get()`, and `rpc.api.$('post')({ id: 42 }).get()` all work seamlessly while keeping `rpc.api.post({ body })` 100% backward compatible.
- **Native Peer IP Extraction for `Deno.serve(app.fetch)` & `Bun.serve({ fetch: app.fetch })` (`src/core/proxy-ip.ts`, `jit-compiler.ts`, `interpreted-fetch.ts`)**: Added `extractPeerIp(req, peerIp)` supporting raw strings, `{ ip }`, Deno `ServeHandlerInfo` (`remoteAddr.hostname`), and Bun `Server` (`requestIP(req)`), ensuring accurate `ctx.ip`, `rateLimit()`, and `trustProxy` CIDR allowlists across all runtimes.
- **`barejs/jsx` Duplicate `class` + `className` Merging (`src/utils/jsx.ts`)**: Merged simultaneous `class` and `className` props into a single escaped `class="..."` attribute instead of emitting duplicate attributes.

### Documentation & JSR
- **JSR 100% Package Score Readiness (`@xarhang/barejs`)**: Added `@module` JSDoc headers to all 21 JSR entrypoint modules and JSDoc comments across all 253 previously undocumented exported symbols in `src/` (100% exported symbol documentation, 0 slow-type errors).
- **Phase 10 Issue-Hardening Tests (`tests/phase10-issue-hardening.test.ts`)**: Added regression tests verified on both Bun and Node.js 22 Vitest (**686 tests across 58 files**).

## [0.2.22] - 2026-12-09

### Added
- **Browser-Only Typed RPC Subpath (`barejs/client`, `3.5 KB gz`)**: Dedicated frontend subpath exporting `bareRpc`, `bareClient`, and `bareTransformer` with zero `node:*` imports, zero validator imports, and zero server code (enforced in `scripts/security-audit.ts` with an `< 8 KB gz` budget).
- **Vercel AI SDK Data Stream Protocol v1 (`barejs/ai` — `aiDataStream()`)**: Added `aiDataStream()` emitting `x-vercel-ai-data-stream: v1` frames (`0:` text, `2:` data, `3:` error, `9:` toolCall, `a:` toolResult, `d:` finish) with `AbortSignal` on client cancel, JSON-escaped frame injection protection, clean stream close on serialization error, and `NODE_ENV=production` error masking.
- **MCP 2025-03-26 Resources & Prompts (`barejs/mcp`)**: Extended `mcp()` with `resources` (`resources/list`, `resources/read`) and `prompts` (`prompts/list`, `prompts/get`) using exact-match `Map` lookups (preventing URI traversal & prototype lookup), deduplicated listing, `params.arguments` prototype-key sanitization, required-argument validation, and production `-32603` error masking.
- **Standard Schema v1 `jsonSchema.output` Response Projection (`src/security/response-projector.ts`)**: `compileProjector()` now extracts `~standard.jsonSchema.output({ target: 'draft-2020-12' })` when available to automatically strip undeclared secret fields for Standard Schema v1 libraries (with cyclic-schema depth guard and safe fallback).
- **JSR Package Support (`jsr.json` — `@xarhang/barejs`)**: Added `jsr.json` mapping all 23 subpaths directly to TypeScript sources, resolved all 22 JSR Fast Types annotations (`0 slow-type errors`), added `jsr.json` version/export parity checks to `scripts/verify-docs.ts`, and enabled automatic JSR OIDC Trusted Publishing alongside npm in `.github/workflows/publish.yml`.

### Tests & Verification
- **Phase 9 Future Features & Hardening Suite (`tests/phase9-v0222-future-features.test.ts`)**: Added 16 tests covering `barejs/client`, `aiDataStream`, MCP Resources/Prompts, Standard Schema `jsonSchema.output` projection, `jsr.json` parity, and adversarial regressions (**683 tests across 57 files on Bun**, **680 tests across 56 files on Node 22 Vitest**, plus live Chromium 159 cross-origin Enterprise Full-Stack CRUD E2E).

## [0.2.21] - 2026-12-09

### Breaking Changes & Deprecations
- **Typed Proxy RPC Renamed (`bareTreaty` → `bareRpc`)**: Renamed the primary end-to-end typed proxy RPC client to `bareRpc` (`client.rpc`, `BareRpcNode`, `RpcTree`) across all documentation, examples, and AI skills for a clearer, framework-agnostic API. `bareTreaty` remains exported as a `@deprecated` alias during `0.2.x` and will be removed in `v0.3.0`.
- **`securityHeaders()` Default Headers**: Added safe OWASP defaults `Permissions-Policy: geolocation=(), microphone=(), camera=()` and `Cross-Origin-Opener-Policy: same-origin-allow-popups` (pass `false` to disable either). `Cross-Origin-Resource-Policy` and `Content-Security-Policy` remain opt-in (`contentSecurityPolicy: 'strict-api'` preset added) so OAuth popups, cross-origin assets, and Scalar `/docs` are never broken by default.

### Security & Tests
- **RFC 6455 & JWT Deep Security Tests (`tests/round15-hardening.test.ts`)**: Added RFC 6455 WebSocket protocol violation tests (unmasked frames, non-zero RSV bits, reserved opcodes, fragmented/oversized control frames, stray continuation frames → `1002`), Edge JWKS `kid` rotation & unknown `kid` fail-closed tests, and JWT algorithm-confusion / `alg: none` tests.
- **8-Phase Production-Quality Test Coverage Expansion (`tests/phase1-core-pool.test.ts` .. `tests/phase8-final-polish.test.ts`)**: Added 72 cross-runtime tests (verified on both Bun and Node 22 Vitest) covering Context object pooling & UAF detection, Radix/JIT/No-JIT `interpreted-fetch.ts` & `native-routes.ts`, TypeBox/Zod/Standard Schema validation & response projection, live HTTP lifecycle, streaming/AI/WebSockets, `edge-idempotency.ts`, `cluster.ts` IPC drain, `jwt-algs.ts`, `cors.ts`, `file.ts`, `cache.ts`, `queue.ts`, `webhooks.ts`, `devtools.ts`, `store.ts`, `jsx.ts`, `openapi.ts`, and `mcp.ts` — lifting overall `src/` coverage from **88.57% → 96.83% lines** and **86.29% → 93.48% functions** (**667 tests across 56 files**).

## [0.2.20] - 2026-12-09

### Added
- **Full 16-Algorithm Web Crypto JWS & Post-Quantum JWT (`src/security/jwt-algs.ts`, `auth.ts`, `edge-auth.ts`)**: Added native zero-dependency support for `HS256/384/512`, `RS256/384/512`, `PS256/384/512` (RFC 7518 saltLength 32/48/64), `ES256/384/512`, `EdDSA` (Ed25519), and NIST FIPS 204 Post-Quantum `ML-DSA-44/65/87` (Bun `>= 1.4` / Node `>= 24.7`), with SPKI PEM, `BareJwk` objects, `CryptoKey`, and remote JWKS (`kty: RSA | EC | OKP | AKP`), plus RFC 7515 §4.1.11 fail-closed `crit` header rejection.
- **`barejs/edge` Full Web Crypto Security Parity (`src/edge.ts`, `src/edge/context.ts`, `src/security/edge-auth.ts`, `edge-idempotency.ts`, `src/core/web-crypto.ts`)**: Exported zero-Node `bareAuth`, `createToken`, `basicAuth`, `hasRole`, `revokeToken`, `isTokenRevoked`, `csrf`, `idempotency`, `type SecurityStore`, and Web Crypto signed cookies (`setCookie({ secret })` / `getSignedCookie()`) + `deleteCookie(options)` parity in `dist/edge.js` (`20.0 KB gz`, 0 `node:*` imports).
- **Enhanced `cors()` Middleware (`src/security/cors.ts`)**: Added `RegExp` origin matching (with `lastIndex` reset), `methods: string | string[]`, and `maxAge?: number` (`Access-Control-Max-Age` preflight header).
- **Real-World SaaS API Example (`examples/saas-production-api.ts`)**: Added a complete runnable production SaaS example (`EdDSA` JWT, Argon2id `Hash`, RBAC, `idempotency()`, `verifyWebhook()`, `ctx.defer()`, `ctx.problem()`, `/metrics`, `/health`, `/docs`, and `bareTreaty` E2E self-test).
- **Syntax Highlighting on Docs Site (`docs/docs.html`, `docs/index.html`)**: Added a zero-dependency single-pass syntax highlighter (TypeScript/JS, Bash, JSON) and language badges to all code blocks on GitHub Pages.

### Fixed & Hardened
- **Security & Protocol Hardening**: Enforced RFC 6455 §5.1–§5.5 client masking, continuation frame, RSV bits, reserved opcode, and control frame checks in `src/runtime/node-ws.ts`; added streaming `maxBytes` & `__proto__` stripping in `verifyWebhook()`; canceled response bodies in `sendWebhook()` and `createOtlpExporter()`; added CRLF/NUL guards & query parity in `UwsContext`; prevented `metrics()` `inFlight` leaks when `onRequest` short-circuits or throws; added CAS token-verified locking to `toIdempotencyStore()`; added UUID `runId`, per-run concurrency lock, and `suspendOnSleep` to `defineWorkflow()`; preserved `headers` in `redisStore().set()`; guarded `createToken()` against string secrets with asymmetric algorithms; added 5s timeout, 15s cooldown `kid`-rotation refresh, and canonical base64url checks to Edge JWKS; fixed TS 5.7+ DOM lib `Uint8Array` compatibility in `multipart.ts` and `compress.ts`.

### Refactored & Packaging
- **Modular Acyclic Architecture**: Split `bare.ts`, `context.ts`, `validators.ts`, `edge.ts`, `client/index.ts`, `runtime/node.ts`, and deduplicated `auth.ts`/`edge-auth.ts` via `jwt-algs.ts` (72 source files, 0 runtime circular dependencies).
- **46% Smaller npm Tarball**: Enabled `minify: true` in `scripts/build.ts` and excluded raw `src/` from published `files` (`252.3 KB` compressed / `864.2 KB` unpacked).
- **CI & Docs Verification**: Added `--frozen-lockfile` to `ci.yml`, scoped `bench.yml` to code paths + release + manual dispatch (no schedule), and upgraded `scripts/verify-docs.ts` to verify all 8 doc/skill files, `docs/index.html`, and all 19 runtime export maps (**593 tests across 48 files**).

## [0.2.19] - 2026-12-08

### Fixed
- **WebSocket Pub/Sub Parity Across Runtimes (`src/core/ws-match.ts`, `src/runtime/node.ts`, `src/client/index.ts`, `src/core/bare.ts`)**: Implemented shared `attachWsPubSub()` (`ws.subscribe()`, `ws.unsubscribe()`, `ws.publish()`) across Node.js native RFC 6455 WebSockets, Node.js `ws` package upgrades, Deno `upgradeWebSocket`, and `bareTreaty(app)` in-memory WebSockets, matching Bun's native topic pub/sub semantics (broadcasting to subscribed peers excluding sender and cleaning up on close).
- **Single-Route `file()` on 0-Byte Files (`src/utils/file.ts`)**: Returned `''` instead of `Bun.file(...)` for 0-byte files so live Bun servers return HTTP `200 OK` with `Content-Length: 0` instead of `204 No Content`.
- **`BareEdge` `onResponse` Hooks on Thrown Errors (`src/edge.ts`)**: Executed registered `onResponse(ctx, res)` hooks on error responses (both custom `onError` and default `500` fallback) so response instrumentation and headers run consistently.
- **`securityHeaders()` on Unmatched `404` Responses (`src/security/headers.ts`, `src/core/bare.ts`)**: Tagged `securityHeaders()` middleware (`__isSecurityHeaders`) and applied it in the `404` finalizer (both JIT and No-JIT modes) so default `404`, custom `setNotFound()`, and `staticFile()` miss responses all include configured security headers.

### Documentation
- **AI Quick Reference & Reference Docs (`llms.txt`, `docs/reference.md`)**: Corrected `barejs/workflow` and `barejs/store` export listings in `llms.txt`; removed `cache` from the `barejs/edge` row in `docs/reference.md` (noting `barejs/cache`), added `format?: 'hex' | 'sha256-prefix'` to `verifyWebhook`, clarified `prom.incCounter`/`prom.setGauge` instance methods on `metrics()`, and documented `BareEdge`/`EdgeContext` API differences (`group`, `onRequest`/`onResponse`, cookie signing).

## [0.2.18] - 2026-12-08

### Security & Fixed
- **Runtime `NODE_ENV` Evaluation (`src/core/env.ts`, `bare.ts`, `runtime/node.ts`, `runtime/uws.ts`, `utils/static.ts`, `utils/devtools.ts`, `scripts/security-audit.ts`)**: Prevented `Bun.build()` from constant-folding `process.env.NODE_ENV` checks into `development` inside built `dist/` bundles so production 500 error masking, `DevTools` auto-disable, and production fast paths always honor runtime `NODE_ENV`. Added a security-audit check to catch bundle folding.
- **Null-Body HTTP Statuses (`204`/`205`/`304`) & `HEAD` Parity (`context.ts`, `bare.ts`, `edge.ts`, `idempotency.ts`)**: Returned `null` Response bodies for `204`/`205`/`304` across `Context.json()`, `BareJS` JIT/No-JIT finalizers, `BareEdge`, and `idempotency()` (fixing `TypeError` crashes on Node.js 22), preserved `ctx._status` on empty `BareEdge` returns, and stripped bodies on all `HEAD` responses including explicit `app.head()`/`app.all()`/`BareEdge.head()` routes.
- **`idempotency()` Replay Fidelity & LRU (`src/security/idempotency.ts`)**: Preserved `text/plain` content types for direct string returns and `Location`/`ETag`/`Content-Location` headers from `ctx._headers`, and refreshed LRU position on cache hits.
- **`barejs/store` Fixes (`src/utils/store.ts`)**: Made `memoryStore` LRU eviction true LRU across `get()`/`set()`/`incr()`; added `keys(prefix)` to `upstashStore`; escaped SQLite `LIKE` wildcards (`%`, `_`, `\`) and made `sqliteStore.close()` idempotent; updated `toCacheStore()` to preserve binary payloads via base64, handle `204`/`304`, and avoid caching `max-age=0`.
- **Schema Validation & Type Inference (`validators.ts`, `context.ts`, `bare.ts`, `router.ts`)**: Unwrapped `native()`/`typebox()`/`zod()`/`standard()` middleware wrappers inside `RouteSchemas` and `app.ws()`, failed closed on non-object schemas, supported top-level `Type.Optional()`, added union query coercion, preserved mixed-case header names (with `additionalProperties: false`/Zod `.strict()`), accepted optional empty `POST` bodies, short-circuited `Context.json()` when `response` validation returns a `500` `Response`, and used `Omit<Context, 'body' | 'query' | 'params' | 'cookies'>` on `TypedRouteHandler`/`TypedRouterHandler`.
- **Static, ETag, Compress, HTML, CORS + Cache (`static.ts`, `etag.ts`, `compress.ts`, `html.ts`, `cors.ts`, `cache.ts`)**: Validated `staticFile()` `cacheMetadata` hits via `stat()` (serving updates & `404` on deletion) and fixed 0-byte static files returning `204` on Bun; added `304` checking for pre-existing `ETag`, empty `200` ETag support, and streaming generator passthrough in `etag()`; weakened strong ETags on compression (`W/"..."`); deduplicated case-insensitive `Content-Type` in `html().toResponse()`; isolated `cors()` + `cache()` by `Origin` and cleared dynamic `ACAO`/`ACAC` on unmatched origins.
- **`devtools()`, WebSockets, Lifecycle, Node HTTP/1.1 & Serverless (`devtools.ts`, `ws-match.ts`, `client/index.ts`, `runtime/node.ts`, `context.ts`, `aws-lambda.ts`, `cloudflare-pages.ts`)**: Hardened `/__bare/api/replay` against CRLF/backslashes/self-replay/invalid methods and bounded `latencies` map size; decoded percent-encoded WS `:param`/`*` segments safely; fixed `bareTreaty` in-memory WS matching, open ordering, `1002` unmatched close, server close hook, and Node 22 network `onerror` fallback; made `onStop()` once-per-lifecycle; routed `onRequest()` thrown errors through `onError`/masked 500; wired `useLog()` in No-JIT CSP mode; added RFC 9112 absolute-form URI support & duplicate `Host` `400` rejection in `nodeDriver`; rejected empty multipart in `uploadStream()`; merged single/multi-value headers & queries and validated base64 in `awsLambda`; propagated `ip` across `netlify`/`awsLambda` for `BareJS` and `BareEdge`.

## [0.2.17] - 2026-12-05

### Fixed
- **`ctx.ip` Leading-Comma `X-Forwarded-For` & Case-Insensitive `::FFFF:` CIDR (`src/core/context.ts`)**: Iterates comma-separated `X-Forwarded-For` segments and returns the first non-empty trimmed value (preventing leading-comma headers from falling back to spoofable `X-Real-IP`), and strips `::ffff:` case-insensitively in `isTrustedProxyIp()`.
- **In-Memory `bareClient(app)` & `bareTreaty(app)` `AbortSignal` (`src/client/index.ts`)**: Immediately rejects pre-aborted signals and races `app.fetch(req)` against the `'abort'` event for mid-flight cancellation parity with network `fetch()`.
- **`app.use(derivePlugin)` Middleware Propagation (`src/core/bare.ts`)**: Propagates `__isDerive` middlewares from mounted `BareJS` plugins onto host `groupMiddleware` so runtime behavior matches `Derived & D2` TypeScript types.
- **Node.js Native TLS URL Scheme & Unmatched WS Upgrade `404` (`src/runtime/node.ts`)**: Uses `https://` in `ctx.req.url` when `opts.tls` is enabled and writes `HTTP/1.1 404 Not Found` before closing sockets on unmatched WebSocket upgrade paths.
- **`BareEdge` `ctx.setCookie()` Deduplication (`src/edge.ts`)**: Clears `EdgeContext._setCookies` after consuming in `buildHeaders()` and `redirect()` so `BareEdge.applyCtxHeaders()` never emits duplicate `Set-Cookie` headers.
- **`toSSG()` Backslash & Null-Byte Guard (`src/utils/ssg.ts`)**: Rejects `\` and `\0` in `routeToFilePath()` to block Windows path traversal.

## [0.2.16] - 2026-12-04

### Added & Fixed
- **uWebSockets.js Graceful Drain Ordering (`src/runtime/uws.ts`)**: `uWS` `stop(false)` now delegates to `drainFn()` and awaits in-flight HTTP requests before `onStop` hooks run, matching Bun and `node:http`.
- **`staticFile()` Directory Index & Clean-URL `.html` Resolution**: Automatically resolves `index.html` for directory paths (`GET /`) and clean-URL `.html` files (`GET /docs/intro` → `docs/intro.html`) generated by `barejs/ssg` `toSSG()` while preserving symlink containment.
- **`file()` HTTP Byte-Range Streaming (`206` / `416`)**: Added optional `request?: Request` to `FileResponseOptions` so single-route `file(path, { request: ctx.req })` handlers support `Accept-Ranges: bytes`, `206 Partial Content`, and `416 Range Not Satisfiable`.
- **`toSSG()` Fail-Closed Traversal Check**: Validated route path traversal (`..`) before calling `app.fetch()` so traversal attempts fail closed even when the route returns `404`.
- **Docs**: Fixed `LambdaEvent`/`LambdaResult` type names in `llms.txt`, `toSSG` option list in `docs/reference.md`, added all optional subpaths to `llms.txt` Section 0, and noted `await server.ready` for Node.js ephemeral port `0`.
- **`barejs/mcp` & `generateOpenAPISpec()` `native()` + Standard Schema + `-32700` Parse Error**: `extractSchema()` now unwraps `native()` validator middleware (`__schema`) instead of throwing on `JSON.parse(JSON.stringify(fn))` and avoids leaking raw `~standard` objects; malformed JSON in `POST /mcp` now reliably returns JSON-RPC 2.0 `-32700` ("Parse error").
- **`barejs/cache` `Vary` Cache Partitioning**: Cache keys now incorporate configured `vary` request header values (and bypass caching on `Vary: *`), preventing cross-variant cache poisoning across `Accept-Language`/`Accept-Encoding`.
- **`barejs/otel` & `tracing()` Error Span Capture**: Wrapped `await next()` in `try/catch` inside `tracing()` so unhandled thrown route errors still emit OTLP spans with `500` (or `err.status`) and `STATUS_CODE_ERROR` before rethrowing.
- **`bareTreaty` Multi-Method Parameterized Route Inference**: Refactored `TreatyTree` to merge route segments in an object tree before collapsing `:param` segments into a single callable signature, fixing `TS2339` when `GET`/`PUT`/`DELETE` share `/:id`.
- **`barejs/jsx` Dynamic Attribute Name Validation**: Validated JSX attribute names against `/^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/` in `renderAttrs()` to block spread-prop attribute-name XSS injection.
- **`barejs/webhooks` Strict `sha256-prefix` Format**: `verifyWebhook({ format: 'sha256-prefix' })` now rejects raw hex signatures missing the `sha256=` prefix with `401`.
- **Null-Body HTTP Statuses (`204`/`205`/`304`)**: `Context.text()`/`html()` and `EdgeContext.text()`/`html()` now pass `null` as the Response body for `204`/`205`/`304` so Fetch-spec-compliant runtimes (Node.js/Deno/Workers) never throw `TypeError`.
- **Node.js Client Disconnect, Chunked `413` & Keep-Alive Drain (`src/runtime/node.ts`)**: Wired `AbortController` to `res.once('close')` so `ctx.signal` & `ctx.onAbort()` fire on Node.js client disconnects; replaced `req.destroy()` with `req.pause()` + `Connection: close` on chunked body overflow so HTTP `413` flushes cleanly instead of `ECONNRESET`; called `server.closeIdleConnections()` during graceful `stop(false)` drain so idle keep-alive sockets do not hang shutdown.
- **RFC 9110 `HEAD` Fallback to `GET`**: Both `BareJS` and `BareEdge` now fall back unmatched `HEAD` requests to registered `GET` routes with a 0-byte body and identical headers.
- **`barejs/edge` Parity & Zero-`Buffer` `redisStore`**: Replaced `Buffer.from` in `redisStore` with pure Web `btoa`/`atob` + `Uint8Array`; made `EdgeContext.user` store-backed (`store.get('user')`) for `bareAuth()` compatibility; added mid-path optional params (`/:lang?/docs`), `.group()`, `.route()`, and universal middleware typing to `BareEdge`.
- **OpenAPI Regex Params & RFC 7617 `basicAuth`**: Stripped inline `{regex}`/`?` markers in `generateOpenAPISpec()` path templates (`/items/:id{[0-9]+}` → `/items/{id}`); matched `Basic ` auth scheme case-insensitively and populated `ctx.user` (`ctx.set('user', { user })`) in `basicAuth()`.
- **Node.js Built-in RFC 6455 WebSocket Shutdown & TCP FIN (`src/runtime/node.ts`)**: Handled socket `'end'` (abrupt TCP FIN without WS Close frame) to close half-open sockets and fire `close(ws, 1006, '')`; tracked upgraded WS sockets so `app.stop(true)` destroys them cleanly without hanging.
- **`barejs/edge` Strict Contextual Typing, `problem(503)` & `barejs/metrics`**: Used bivariant `EdgeMiddleware<Env>` so `BareEdge` preserves contextual `EdgeContext<Env>` inference (`TS7006`-free) while accepting `barejs/cache` / `barejs/etag` without casts; fixed `EdgeContext.problem(503)` title (`'Service Unavailable'`); supported `BareEdge` `onRequest`/`onResponse` in `barejs/metrics`.

## [0.2.15] - 2026-12-04

### Fixed
- **Graceful Shutdown Drain Ordering (`app.stop()` / `app.drain()`)**: `BareJS.stop()` now `await`s `server.stop(closeActiveConnections)` (and the Bun runtime adapter returns `server.stop()`'s Promise), guaranteeing that in-flight requests finish before `onStop` hooks close DB pools or Redis connections.
- **Unicode & Percent-Encoded Route Params**: `RadixTree` (JIT + interpreted) and `BareEdge` now safely `decodeURIComponent()` dynamic `:param` and `*` segments when `'%'` is present (0 ns overhead on ASCII params; malformed sequences fall back safely without throwing).
- **P1 Bun Native Routes `ctx.detach()` & `ctx.sse()` UAF Fix (`buildBunNativeRoutes`)**: Guarded all 4 pool release branches on `Bun.serve({ routes })` native routes with `!ctx._detached && !ctx._poolDetached` so `ctx.detach()` and `ctx.sse()` never suffer Use-After-Free on live Bun TCP servers.
- **Typed `app.use()` Middleware Overload**: Added typed `(ctx, next) => any` overload to `BareRouter.use()` and `BareJS.use()` so inline middlewares get contextual `Context & Derived` typing under `strict: true`.
- **P0 Context Pool Hygiene (`releaseCode`)**: Cleared `_rFilter`, `_abortController`, and `_aborted` in the JIT inline pool release path (`BareJS.compile()`) so a prior route's response schema filter can never leak into a subsequent schema-less `ctx.json()` call on a recycled `Context`.
- **P1 Queue Stop Persistence (`barejs/queue`)**: Preserved unstarted `pending` immediate jobs in `BareStore` during `queue.stop()` while draining in-flight active jobs, so `queue.restore()` recovers both pending immediate and delayed jobs with zero data loss.
- **P1 `ctx.detach()` + `idempotency()` Compatibility**: Separated pool detachment (`_poolDetached`) from timeout cancellation (`_detached`) so calling `ctx.detach()` inside an idempotent route still commits the response cache and releases external locks.
- **`ctx.sse()` Auto-Detach**: Automatically detaches the pooled `Context` inside `ctx.sse()` so long-lived SSE generators reading `ctx.signal` / `ctx.params` never trigger Use-After-Free warnings.
- **TypeBox Standard JSON Schema Formats (JIT + No-JIT CSP)**: Pre-registered standard RFC formats (`email`, `uuid`, `uri`, `url`, `date-time`, `date`, `time`, `ipv4`, `ipv6`, `hostname`) in TypeBox `FormatRegistry` and enforced them inside the interpreted fallback validator (`--disallow-code-generation-from-strings`) as well as JIT mode.
- **`barejs/edge` Optional & Regex Route Params**: Added full support for optional `:param?` segments and regex-constrained `:id{[0-9]+}` parameters (with automatic fallthrough to generic `:slug` routes) in `BareEdge`.
- **`BareJS.group()` Derived & Macro Type Preservation**: Overrode `group()` on `BareJS<Derived, Routes, Macros>` with exact generic order (`BareJS<Derived, any, Macros>`) so grouped routes preserve `app.derive()` and `app.macro()` types under `strict: true` without collapsing `ctx` to `any`.
- **`ctx.sse(AsyncIterable)` Raw Chunk Serialization**: Yielding raw objects, numbers, booleans, or arrays from an `AsyncIterable` now JSON-serializes them cleanly instead of emitting empty `data: ` frames (while still supporting `{ event, data, id, retry }` envelopes).
- **Docs Accuracy**: Fixed `app.onRequest(req)` / `app.onResponse(req, res, durationMs)` example in `docs/guide.md` and clarified exact parameter/return signatures for `barejs/metrics`, `barejs/webhooks`, `barejs/queue`, and `barejs/ai` in `docs/reference.md`.

## [0.2.14] - 2026-12-04

### Added & Fixed
- **Auth Ergonomics (`createToken` & `bareAuth`)**: Added optional 3rd argument `{ expiresIn?: number | string }` (e.g. `'15m'`, `'2h'`, `'7d'`) to `createToken()` and optional `cookieName?: string` fallback to `bareAuth()` when `Authorization: Bearer` is absent.
- **Unified `createSingleflight()` API**: Both `barejs` and `barejs/edge` now return a callable `Singleflight` function that also exposes `.do(key, fn)` and `.size()`.
- **Prometheus Metrics Ergonomics (`barejs/metrics`)**: `metrics()` now accepts a string path shorthand (`metrics('/metrics')`) in addition to `MetricsOptions`, and explicit `prefix` now consistently qualifies custom `incCounter()` and `setGauge()` metrics.
- **Typed `app.group()`**: Added TypeScript overloads to `BareRouter.group()` so callback parameter `g` is inferred cleanly under `strict: true` with zero `TS7006` errors.
- **Bug Fixes**: Fixed `app.shutdownSignal` returning `aborted: false` when lazily accessed inside `onDrain()` / after `stop()`; persisted and restored delayed jobs (`{ delayMs }`) in `barejs/queue`; fixed startup banner to display `JIT: Fallback (Interpreted)` when dynamic code evaluation is disallowed; fixed doc option typos (`compress.minSize`, `mcp.forwardHeaders`, `verifyWebhook.header`) and auto-rewrote relative example imports to `'barejs'` in `llms-full.txt`.

## [0.2.13] - 2026-12-04

### Added & Fixed
- **Safe Pool Detachment (`ctx.detach()`)**: Retire a `Context` instance (and snapshot its `params`) from the LIFO pool in 1 call when handing `ctx` to detached background tasks (`setTimeout`, job queues, etc.) with 0 ns overhead when unused.
- **Automatic Secret Stripping in `ctx.json()`**: Routes declaring a `response` schema now automatically run secret-field stripping inside `return ctx.status(201).json(obj)` as well as plain object returns, without affecting middleware error responses (`401`/`400`).
- **Inline Per-Route Middleware Type Inference**: Added typed `(path, mw1, [mw2], [schemas], handler)` overloads to `BareJS` and `BareRouter` so `bareTreaty` preserves full compile-time types even when middlewares are inserted inline on a route.
- **Supply-Chain Hygiene (Socket.dev)**: Published unminified, human-readable ESM bundles in `dist/`, removed the `globalThis.ReadableStream` Proxy monkey-patch (`Reflect.construct`) in favor of standard `Transfer-Encoding` chunked detection, and removed redundant native `peerDependencies` (`ws`, `@node-rs/argon2`, `bcryptjs`).
- **Distributed Cron Lock & Persistent Job Queue (`BareStore`)**: `app.cron(name, ms, fn, { store, lockTtlMs })` now acquires an atomic distributed lock via `store.incr()` so only 1 worker/pod executes per tick across `listenCluster()` / Kubernetes; `createQueue({ store, storeKey })` persists pending & dead-letter jobs and exposes `await queue.restore()` for crash-resumable restarts.
- **Graceful Shutdown Signal (`app.shutdownSignal`)**: Added lazy `AbortSignal` getter on `BareJS` that aborts as soon as `app.drain()` or `app.stop()` begins (before `onDrain` and socket shutdown), enabling clean rolling-update termination of long-lived SSE / AI streams and WebSocket loops.
- **Automatic Interpreted Fallback (Strict CSP / `--disallow-code-generation-from-strings`)**: BareJS now probes dynamic code evaluation once at startup and seamlessly falls back to interpreted Radix routing, handler pipelines, and response-schema projection when `new Function` is disallowed — with 0% hot-path overhead when JIT is allowed.
- **Docs, SEO & AI Indexing**: Added `og-image.png`, `FAQPage` & `TechArticle` JSON-LD, `<noscript>` Markdown index in `docs/docs.html`, explicit AI crawler rules in `docs/robots.txt`, and `<lastmod>` dates in `docs/sitemap.xml` (**544 tests / 7,123 assertions across 45 files**).

## [0.2.12] - 2026-12-03

### Added
- **Compile-Time Route Params & Return Inference on Schema-Less Routes**: Added `ExtractRouteParams<P>` and typed `(path, handler)` overloads on `BareJS` and `BareRouter` so `.get('/users/:id', (ctx) => ...)` infers `ctx.params.id` and `bareTreaty` return types without `TS7006` implicit `any`.
- **Client Disconnect `AbortSignal` (`ctx.signal` & `ctx.onAbort()`)**: Lazy zero-overhead `AbortSignal` getter and `onAbort(cb)` helper on both `Context` and `EdgeContext`.
- **Compile-Time Typed SSE Streaming & Rich Type Transformer in `bareTreaty`**: `ctx.sse<T>()` returns `SseResponse<T>`, automatically unwrapped to `AsyncIterable<T>` in `bareTreaty` / `bareClient` with `options.signal` cancellation, plus opt-in `bareTransformer` (`Date`, `Map`, `Set`, `BigInt`, `RegExp`, `URL`; `superjson`-compatible).
- **`barejs/otel` (`3.5 KB`)**: Zero-dependency OpenTelemetry OTLP/HTTP JSON (`v1/traces`) batch exporter (`otel()`, `createOtlpExporter()`) for Grafana Tempo, Datadog, Honeycomb, and Jaeger.
- **`barejs/store` (`5.4 KB`)**: Unified `BareStore` adapters (`memoryStore`, `sqliteStore`, `upstashStore`, `kvStore`) and middleware bridges (`toRateLimitStore`, `toCacheStore`, `toIdempotencyStore`) for distributed `rateLimit()`, `cache()`, `idempotency()`, and workflows.
- **`barejs/workflow` (`5.0 KB`)**: Zero-dependency durable, crash-resumable multi-step workflows (`defineWorkflow`, `step.run`, `step.sleep`, `step.waitForEvent`, `sendEvent`, `resume`) backed by `BareStore`.

### Performance
- **Single-Handler Async Fast-Path (`Bun.peek`)**: Eliminated redundant `async` wrapper Promises on single-handler routes in `compileHandler()`, speeding up Async Handler + Query Parsing by ~25% and reducing allocations by ~31% (BareJS now leads all 4 core benchmark scenarios by >10%).

### Fixed & Docs
- **Deno 2.x `barejs/queue` `drain()`**: Kept `drain()` timeout timer ref'd until drained so Deno's event loop stays alive while awaiting `queue.drain()`.
- **Multi-Runtime Release Gate**: Updated `.github/workflows/publish.yml` so npm publish requires `verify-bun`, `verify-node` (22 & 24), and `verify-deno` (2.x) to all pass before publishing.
- **Expanded Docs & Examples**: Doubled `docs/reference.md`, added `docs/migration.md` (Express/Hono/Elysia → BareJS), `docs/cookbook.md`, 4 new runnable examples, and expanded `llms-full.txt` to `104 KB` (**537 tests / 7,097 assertions across 43 files**).

## [0.2.11] - 2026-12-02

### Added
- **Scoped Request Cleanup (`ctx.defer()` & `Symbol.asyncDispose` / `Symbol.dispose`)**: Register LIFO cleanup callbacks directly on `Context` / `EdgeContext` (0 ns overhead when unused, error-isolated, works across Bun JIT, compact 20+ routes, native routes, and `BareEdge`), plus automatic disposal of `Symbol.asyncDispose` / `Symbol.dispose` values returned by `app.derive()` and `app.macro().resolve()`.
- **RFC 9457 Problem Details (`ctx.problem()`)**: First-class `ctx.problem(status, detailOrOpts)` returning `application/problem+json` with automatic `title`/`instance`, custom extension members, and full CORS/cookie preservation on both `BareJS` and `BareEdge`.
- **Plugin & Sub-App Deduplication**: `name` + `seed` deduplication across `BareRouter.use()`, `BareRouter.route()`, and `BareEdge.use()` prevents duplicate middleware execution in diamond plugin graphs.
- **6 Zero-Dependency Optional Subpaths (0 bytes in core/edge when unused)**:
  - `barejs/mcp` (`11 KB`): 1-line MCP `2025-03-26` Streamable HTTP server auto-generated from BareJS routes & schemas with in-memory `app.fetch()` execution and auth header forwarding.
  - `barejs/devtools` (`8.4 KB`): Live dark-mode Request Inspector (`/__bare`) with SSE waterfall, p50/p95/p99 latency profiler, redacted headers, SSRF-safe replay, and automatic production disable (`NODE_ENV=production`).
  - `barejs/queue` (`2.8 KB`): Bounded concurrency, delayed jobs, exponential backoff retries, Dead-Letter Queue, graceful `drain()`/`stop()`, and compile-time typed job name & payload inference via chained `.process()` or `createQueue<JobMap>()`.
  - `barejs/webhooks` (`3.7 KB`): Web Crypto HMAC-SHA256 `verifyWebhook()` with replay-window protection, key rotation, and retrying `sendWebhook()`.
  - `barejs/metrics` (`3.5 KB`): Prometheus `/metrics` exporter with automatic ID/UUID path normalization and custom counters/gauges.
  - `barejs/ai` (`2.5 KB`): Typed LLM SSE streaming (`aiStream`) with client-disconnect `AbortSignal` propagation and `parseOpenAISSE()`.

### Docs & Verification
- Updated `README.md`, `docs/guide.md`, `docs/reference.md`, `docs/index.html`, `llms.txt`, and `skills/barejs/SKILL.md` (verified via `bun run test:docs`).
- **532 tests / 7,044 assertions across 42 files** passing with strict `tsc --noEmit` and clean-tarball consumer E2E verification.

## [0.2.10] - 2026-12-02

### Security & Bug Fixes
- **Zero-Dependency `barejs/edge` Bundle (`33 KB`)**: Eliminated accidental static `zod` / `@sinclair/typebox` imports from `dist/edge.js` so `barejs/edge` works in clean consumer projects with zero external dependencies.
- **P0 `cache()` + Middleware Ordering & Private Response Guard**: `__wrapHandler` now preserves `prePipeline` (`bareAuth`, `cors`, `rateLimit`) before cache lookup, and `cache()` skips shared caching for `Set-Cookie`, `Cache-Control: private`/`no-store`, and `Authorization`/`Cookie` requests.
- **P0 Bun/uWS Native Route Anti-Shadowing**: Prevented offloaded `:param` routes from shadowing auth-protected or multi-handler static routes on the same HTTP method.
- **P0 uWS Tier 1 Abort Safety & Invalid `Host` DoS Guard**: Fixed pooled `UwsContext` abort race, deduplicated `Set-Cookie`, guarded malformed `Host`/URL with `400 Bad Request` across Node HTTP, uWS, and AWS Lambda, and fixed Node stream close race on oversized bodies.
- **P1/P2 Fixes**: Fixed CSRF `trustProxy` CIDR allowlist check, wired `tracing()`/`serverTiming()` with `__wrapHandler` for real latency & status, fixed `jsx` `Symbol.for('BareRawHtml')` brand & nested `<Suspense>` IDs, added `BareEdge.use(plugin)` `.install()` + header/cookie preservation + trailing-slash handling, skipped binary MIME types in `compress()`, retained CORS headers on `etag()` `304`, added `ctx.sse()` `iter.return()` cleanup, fixed `app.docs()` `prefix`, merged child `.ws()` routes in `group()`, and added `toSSG()` path-traversal guard.
- **TypeScript `.d.ts` Fixes**: Fixed `barejs/jsx` callable `Fragment`/`Suspense` & async children types, `bareTreaty` regex-constrained param keys (`:id{[0-9]+}` -> `id`), `BareEdge.use()` standard `Middleware` compatibility, and `awsLambda(edgeApp)` compatibility.

### Performance
- **Hot-Path Optimizations**: Scoped UAF `Proxy` to explicit `NODE_ENV=development` / `BARE_DEBUG_UAF=1`, added sync fast-paths for `__compress`/`__postResponse`/`__wrapHandler`/`etag`/`cache`, skipped `getEs256TwinToken()` on HS256 JWTs, removed `rateLimit` Map churn, fast-pathed `cors` `Vary: Origin`, memoized `validators` `anyOf`/`oneOf` branch compilers, enabled native `Bun.hash` in `etag()`, and added zero-middleware fast-path in `BareEdge` (+5% to +95% faster across production workloads).

### CI & Quality Gates
- Added `bun run typecheck`, `bun run test:docs`, `bun run test:consumer` (clean tarball + strict `tsc --noEmit` + live full-system E2E), upgraded CI to Node 22/24 & `actions/*@v7`, and enabled npm OIDC Trusted Publishing in `publish.yml` (**520 tests / 6,963 assertions across 39 files**).

## [0.2.9] - 2026-12-01

### Fixed
- **P0 JIT `app.derive()` Multi-Route Cleanup Crash** (`src/core/bare.ts`): Fixed `delete ctx[...]` → `delete rawCtx[...]` in generated `_rel(rawCtx, _uaf)` helper so `app.derive()` works cleanly on apps with 20+ routes.
- **P0 `app.macro()` Inside `app.group()`** (`src/core/bare.ts`, `src/core/router.ts`): Added `_createGroupRouter` override in `BareJS` so routes registered inside `app.group()` (and nested groups) inherit and enforce all registered macros (`beforeHandle` / `resolve`).
- **Chainable `app.setNotFound()`** (`src/core/bare.ts`): `setNotFound()` now returns `this` for fluent chaining alongside `onError`, `rpc`, `cron`, and `docs`.

### Added
- **Meta Framework Integrations (`prefix`, `.basePath()`, safe `app.fetch`)** (`src/core/bare.ts`, `src/edge.ts`, `docs/integrations.md`, `tests/meta-frameworks.test.ts`):
  - Added `{ prefix }` constructor option and fluent `.basePath()` on both `BareJS` and `BareEdge` (including `app.ws()`).
  - Hardened `app.fetch(req, peerIp?)` to safely ignore non-string 2nd arguments (such as Next.js App Router route `context`), enabling direct `export const GET = app.fetch` in Next.js, Astro, SvelteKit, Nuxt 3, Remix, and TanStack Start.
- **Official AI Agent Skill (`skills/barejs/SKILL.md`)**:
  - Installable via `bunx skills add xarhang/bareJS` / `npx skills add xarhang/bareJS` (verified with blind E2E evaluations across Claude Code / Cursor / Codex / OpenCode).

### Tests
- Added `tests/meta-frameworks.test.ts` and regression tests for multi-route `app.derive()`, grouped `app.macro()`, and chainable `setNotFound()` (**511 tests / 6,918 assertions across 38 files**).

## [0.2.8] - 2026-11-30

### Added
- **Optional & Regex-Constrained Route Parameters** (`src/core/router.ts`, `src/core/radix.ts`, `src/core/bare.ts`):
  - Registration-time expansion for optional route params (`/api/animals/:type?`, `/posts/:year?/:month?`) with 0 ns runtime overhead.
  - Inline JIT-compiled regex-constrained params (`/users/:id{[0-9]+}`) with automatic fall-through to generic params (`/users/:slug`) and 0 ns overhead on non-regex routes.
- **Zero-Bloat Optional Subpath Exports** (`package.json`, `scripts/build.ts`, `src/core/bare.ts`):
  - `barejs/html` (`1.3 KB`): XSS-safe `html` tagged template literal + `raw()` + `escapeHtml()` + `.toResponse()`.
  - `barejs/etag` (`2.4 KB`): Edge-safe dynamic `etag()` middleware (`304 Not Modified`, weak FNV-1a 64-bit default / strong SHA-256) wired via `__postResponse`.
  - `barejs/cache` (`2.2 KB`): Edge-safe `cache()` middleware (`Cache-Control`, `Vary`, Web Cache API `caches.default`, custom `CacheLike` store option) wired via `__wrapHandler`.
  - `barejs/jsx` & `barejs/jsx-runtime` (`4.5 KB`): Zero-dep JSX/TSX SSR engine with async components and out-of-order streaming `<Suspense>` (`renderToString`, `renderToReadableStream`, `htmlResponse`, `streamResponse`).
  - `barejs/ssg` (`2.1 KB`): Build-time Static Site Generator (`toSSG(app, { dir, routes, dirIndex })`).
  - `barejs/aws-lambda` (`3.0 KB`): AWS Lambda adapter (`awsLambda` / `handle`) for API Gateway v1/v2 & ALB with cookies & binary base64.
  - `barejs/cloudflare-pages` (`768 B`) & `barejs/netlify` (`752 B`): Dedicated serverless adapters (`handle(app)`).
- **Production Examples & AI/SEO Discovery**:
  - Added copy-paste production starters in `examples/` (`sqlite-rest-api.ts`, `realtime-ws-chat.ts`, `cloudflare-worker.ts`, `aws-lambda.ts`).
  - Restructured `README.md` & `llms.txt` for instant human + AI scannability, added `docs/robots.txt`, `docs/sitemap.xml`, JSON-LD structured data in `docs/index.html`, and automatic `llms-full.txt` deployment on GitHub Pages.

### Tests
- Added `tests/optional-subpaths.test.ts` and `tests/advanced-routing-ssr-adapters.test.ts` (**502 tests / 6,880 assertions across 37 files**, verified in CI across Bun, Node.js 20/22, and Deno 2).

## [0.2.7] - 2026-11-30

### Added
- **Ergonomic `file()` 1-Liner Helper** (`src/utils/file.ts`, `src/index.ts`):
  - Serve files directly with `app.get('/logo', () => file('public/logo.png'))` or `file(ctx.params.name, { root: './uploads', download: true })` using zero-copy `Bun.file` on Bun and streaming `fs.createReadStream` on Node.js.
  - Enforces null-byte rejection (`400`), percent-decoded path traversal & symlink containment (`403`), missing file handling (`404`), and CRLF-safe `Content-Disposition` headers.
- **Generator Streaming (`function*` & `async function*`)** (`src/core/bare.ts`):
  - Directly return sync or async generators from any handler for pull-based `ReadableStream<Uint8Array>` backpressure streaming (text, binary, or NDJSON objects) with automatic `gen.return()` cleanup on client abort (zero allocation overhead on normal JSON routes).
- **Declarative `RouteSchemas.cookies` Validation + OpenAPI 3.1** (`src/security/validators.ts`, `src/utils/openapi.ts`, `src/core/router.ts`, `src/core/bare.ts`):
  - Validate and auto-coerce `ctx.cookies` fail-closed (returning `400 COOKIES_INVALID` on error), with full TypeScript `ctx.cookies` inference and OpenAPI 3.1 `in: 'cookie'` parameter generation (0 overhead when unused).
- **Composable Plugin Macros (`app.use(plugin)`)** (`src/core/bare.ts`):
  - Mounting a modular `BareJS` plugin via `app.use(plugin)` now merges both `routes` and `macros` with full compile-time TypeScript inference.
- **Interactive Docs Site (`docs/docs.html`)**:
  - Added cross-doc Instant Search (`Ctrl+K` / `/`) and sticky auto-generated **On This Page** Table of Contents sidebar on GitHub Pages.

### Tests
- Expanded `tests/dx-parity-features.test.ts` to 10 tests covering `file()`, generator streaming, `RouteSchemas.cookies`, and composable plugin macros (**493 tests** across 35 files).

## [0.2.6] - 2026-11-30

### Added
- **Per-Status Response Schemas** (`src/security/validators.ts`, `src/core/router.ts`, `src/core/bare.ts`, `src/utils/openapi.ts`):
  - `response: { 200: UserSchema, 404: ErrorSchema }` compiles per-status secret-stripping filters at registration time (0 overhead on single-schema routes), emits full per-status OpenAPI 3.1 `responses`, and infers typed `data` (2xx) and `error` (4xx/5xx) unions in `bareClient().safe` and `bareTreaty()`.
- **Strict Compile-Time `bareTreaty` Path & Error Inference** (`src/client/index.ts`):
  - Added pure type-level `TreatyTree<Routes>` (0 runtime overhead) providing full autocomplete across nested path segments, params, body, response, per-status errors, and `.subscribe()` WebSockets for both `bareTreaty(app)` and `bareTreaty<typeof app>(url)`.
- **Declarative Route `app.macro()` System** (`src/core/bare.ts`):
  - Added `app.macro({ name: { beforeHandle, resolve } })` with per-route TypeScript context inference, automatic pool cleanup (`__isDerive`), prototype-key guards, and zero overhead on routes that do not opt in.
- **Fail-Closed WebSocket Schema Validation Across All Runtimes** (`src/core/ws-match.ts`, `src/core/bare.ts`, `src/runtime/bun.ts`, `src/runtime/node.ts`, `src/runtime/uws.ts`, `src/client/index.ts`):
  - Added optional `body`, `query`, `headers`, `response`, and `onValidationError` schemas on `app.ws()`, preserving raw native zero-overhead speed when no schemas are declared and enforcing sync/async fail-closed validation across Bun, Node.js, `uWebSockets.js`, Deno, and in-memory clients.
- **Zero-Dependency W3C `tracing()` & `serverTiming()` Middleware** (`src/utils/tracing.ts`, `src/index.ts`, `src/edge.ts`):
  - Added Edge-safe W3C `traceparent` propagation, `Server-Timing` header emission, and optional `onSpan` callback with 0 dependencies.

### Performance
- **4x Smaller Edge Bundle (`dist/edge.js`: `201 KB` → `50 KB`)** (`scripts/build.ts`): Externalized optional peer validators (`@sinclair/typebox`, `zod`) from `barejs/edge` while preserving zero `node:*` imports.
- **O(1) Grouped Radix Dispatch** (`src/core/radix.ts`): Replaced double string `switch` in `RadixNode.jitCompile()` for >8 identical-shape sibling routes with a single `Object.create(null)` O(1) lookup table.
- **Production-Mode CI Benchmarks** (`.github/workflows/bench.yml`, `package.json`): Enabled `NODE_ENV=production` across all benchmarked frameworks (BareJS, ElysiaJS, Hono) for fair production parity (**7/7 scenarios faster on both mean and p99**).

### Tests
- Added `tests/dx-parity-features.test.ts` (**489 tests / 6,789 assertions** across 35 files).

## [0.2.5] - 2026-11-30

### Added
- **Native TLS Support** (`src/runtime/types.ts`, `src/runtime/bun.ts`, `src/runtime/uws.ts`, `src/runtime/node.ts`, `src/core/bare.ts`):
  - Added unified `tls` (`ServeTlsOptions`) support to `app.listen()` and `app.listenCluster()` across **Bun** (`Bun.serve({ tls })`), **Node.js `uWebSockets.js`** (`uWS.SSLApp`), and **Node.js `https`** (`node:https`).
- **Zero-Node Edge Runtime (`barejs/edge`)** (`src/edge.ts`, `scripts/build.ts`, `package.json`):
  - Added a dedicated `"./edge"` export (`dist/edge.js`, ~195 KB, zero `node:*` imports) for **Cloudflare Workers**, **Vercel Edge**, and **Deno Deploy** with `BareEdge` (aliased as `BareJS`), `EdgeContext`, `EdgeRadixNode`, pure-JS `createSingleflight()`, and Edge-safe middlewares.
- **Universal Standard Schema v1 (`~standard`) Validation** (`src/security/validators.ts`, `src/core/router.ts`, `src/core/bare.ts`):
  - Added native sync & async fail-closed support for any Standard Schema v1 library (**Valibot**, **ArkType**, **Zod 4**, **Effect**, etc.) across `params`, `query`, `headers`, `body`, and `response`, plus `isStandardSchema()` and `standard()` helpers.
- **Upgraded `bareClient` & `bareTreaty` Chained RPC / Typed WebSockets** (`src/client/index.ts`):
  - Added discriminated `BareClientResult<T, E>` union with non-throwing `client.safe.*` methods.
  - Added chained Proxy RPC (`bareTreaty(app | url)` / `client.treaty`) supporting `.get()`, `.post()`, `.put()`, `.patch()`, `.delete()`, and `.subscribe()` with automatic path-param URL encoding.
  - Added typed WebSocket client (`client.ws()` / `treaty.subscribe()`) supporting both `ws://` network servers and zero-network in-memory `BareJS` `wsRoutes`.
- **GitHub Pages Documentation Site** (`docs/index.html`, `docs/docs.html`, `.github/workflows/docs.yml`):
  - Added landing page, in-site Markdown documentation reader (`guide.md`, `reference.md`, `integrations.md`, `llms.txt`), and automated `gh-pages` deployment preserving `dev/benchmarks/`.

### Security & Fixed
- **HTTP Response Splitting / CRLF Injection Protection** (`src/core/context.ts`, `src/edge.ts`):
  - Stripped `\r`/`\n` in `Context.setHeader()`, `EdgeContext.setHeader()`, `EdgeContext.setCookie()`, and `EdgeContext.redirect()` with a zero-allocation fast path when values are clean.
- **Edge Malformed JSON Handling** (`src/edge.ts`):
  - `EdgeContext.jsonBody()` now throws `{ status: 400 }` on malformed JSON instead of returning `500`.
- **Auth & Context Ergonomics** (`src/security/auth.ts`, `src/core/context.ts`):
  - `basicAuth()` now sends RFC 7617 `WWW-Authenticate: Basic realm="Restricted"` on `401` responses.
  - Added `set user(value)` setter on `Context` (backed by `ctx.store`) and updated `hasRole()` to check `ctx.get('user') ?? ctx.user`.

### Tests
- Added 7 comprehensive feature & security audit test suites (`tests/tls-and-edge.test.ts`, `tests/standard-schema-and-treaty.test.ts`, `tests/security-regression.test.ts`, `tests/security-fuzz-edgecases.test.ts`, `tests/security-deep-audit.test.ts`, `tests/security-protocol-audit.test.ts`, `tests/security-edge-and-lifecycle.test.ts`) covering RCE codegen safety, async fail-closed validation, CRLF/SSE injection, prototype pollution, symlink traversal, CORS/CSRF/JWT/cookie tampering, and Edge/lifecycle isolation (**483 tests / 6,740 assertions** across 34 files).

## [0.2.4] - 2026-11-29

### Fixed
- **`uWebSockets.js` Driver (`src/runtime/uws.ts`)**:
  - Copy ephemeral `ArrayBuffer` chunks in `res.onData` (`Buffer.from(new Uint8Array(ab))`) instead of creating a zero-copy view, fixing corrupted/empty bodies and crashes on chunked or TCP-fragmented `POST`/`PUT`/`PATCH` requests.
  - Skip `content-length` and `transfer-encoding` in `writeUwsHeaders` so `uWebSockets.js` manages framing headers cleanly when streaming `ReadableStream` responses (e.g. `staticFile()`).

## [0.2.3] - 2026-11-25

### Added & Improved
- **`uWebSockets.js` Driver Enhancements** (`src/runtime/uws.ts`, `src/runtime/node.ts`):
  - Added streaming `ReadableStream` responses (SSE / large files) with `res.onWritable()` backpressure handling.
  - Added native `uWS` WebSocket support (`app.ws()`) with `ws.subscribe()`, `ws.unsubscribe()`, and `ws.publish()`.
  - Added in-flight request tracking and graceful `drain()` support.
- **Security & Observability** (`src/core/context.ts`, `src/core/bare.ts`):
  - `trustProxy()` now accepts a CIDR/IP allowlist (`app.trustProxy(['10.0.0.0/8', '127.0.0.1'])`) to prevent `x-forwarded-for` spoofing.
  - `app.useLog({ format: 'json', onLog })` adds structured JSON request logging.
  - Added `app.onRequest()` and `app.onResponse()` lifecycle hooks with zero overhead when unused.
- **DX, Clustering & OpenAPI** (`src/core/bare.ts`, `src/utils/static.ts`, `src/utils/openapi.ts`, `src/security/auth.ts`, `src/runtime/bun.ts`, `src/runtime/node.ts`):
  - Added `app.listenCluster()` for one-line multi-core clustering on Bun (`reusePort`) and Node.js (`node:cluster`).
  - Added `spa: true` (`spaFallback`) option and production default `cacheMetadata` to `staticFile()`.
  - Auto-detected `bareAuth()` (`bearerAuth`) and `basicAuth()` (`basicAuth`) in `generateOpenAPISpec()`, plus `app.docs(options)` overload.
  - Added friendly `EADDRINUSE` port-conflict errors on Bun and Node.js, `examples/rest-api.ts`, and `.github/workflows/publish.yml`.
- **Tests**: Added `tests/uws-driver.test.ts` (**434 tests / 6,321 assertions**).

## [0.2.1] - 2026-11-25

### Added
- **Optional `uWebSockets.js` High-Performance Node.js Driver** (`src/runtime/uws.ts`, `src/runtime/node.ts`, `src/core/bare.ts`, `src/runtime/types.ts`, `scripts/build.ts`):
  - `nodeDriver.serve()` now auto-detects `uWebSockets.js` when installed in the user's project (or via `app.listen(port, host, reusePort, { engine: 'uws' })`, with `{ engine: 'http' }` to force `node:http`). Zero dependencies added to `package.json`.
  - **Tier 1 Direct `uWS` Fast-Path**: Offloads eligible middleware-free `GET`/`HEAD`/`DELETE`/`OPTIONS` static and `:param` routes directly to `uWS.App()`, writing to `uWS.HttpResponse` via pooled `UwsContext` (with `res.onAborted()` + `res.cork()` for `async` handlers, lazy `ctx.req`/`ctx.query`/`ctx.getHeader`, and pre-encoded static `Buffer` responses in `NODE_ENV=production`).
  - **Tier 2 Full Web Standard Fallback**: Handles `POST`/`PUT`/`PATCH` (`res.onData` with `maxRequestBodySize` `413` enforcement), middlewares, and `404` JSON responses through `app.fetch()`.

## [0.1.63] - 2026-11-25

### Added & Optimized
- **Bun Native `Bun.serve({ routes })` Offloading** (`src/core/bare.ts`, `src/runtime/bun.ts`, `src/runtime/types.ts`):
  - `BareJS.listen()` on Bun now offloads eligible middleware-free static and `:param` routes directly to Bun's native router (`Bun.serve({ routes })`), while automatically falling back to `app.fetch()` for unmatched methods, trailing-slash normalization, wildcards, WebSockets, and routes with middlewares.
  - Added strict eligibility guards (automatically disables `routes` offloading when global middleware, `logger`, custom `onError`, `trustProxy`, `derive`, or route-level middleware is active).
  - In `NODE_ENV=production`, pure static string arrow handlers (`() => 'pong'`) are pre-built as native `Response` objects and verified zero-arg handlers (`isTrulyZeroArg`, rejecting `...args` and `arguments`) bypass `Context` pool checkout safely.
- **Tests**: Added `tests/bun-native-routes.test.ts` verifying Bun native routes parity, rest-args safety, 404/error parity, and middleware guards across Bun and Node.js (**427 tests / 6,279 assertions**).

## [0.1.62] - 2026-11-24

### Fixed & Added
- **Node.js `app.listen()` Server Handle Parity** (`src/runtime/node.ts`):
  - Attached dynamic `.port` getter, `.stop(closeActiveConnections)`, and `.ready` promise onto the Node.js `http.Server` returned by `app.listen()`, matching Bun's `server.port` and `server.stop()` API.
- **Node.js `zstd` Compression Support** (`src/runtime/node.ts`):
  - Wired `zlib.zstdCompressSync` automatically when running on Node.js `>= 22.15`, falling back cleanly to `br`/`gzip` on Node.js 20.
- **`Hash.make()` & `Hash.needsRehash()` Consistency** (`src/security/hash.ts`):
  - Rejected empty passwords consistently in `Hash.make("")` across all runtimes and supported `$scrypt$` parameter checking in `Hash.needsRehash()`.
- **Full Multi-Runtime CI Test Suite** (`.github/workflows/ci.yml`, `vitest.config.ts`, `deno.test.json`):
  - Expanded CI so **Bun** (`bun test`), **Node.js 20 & 22** (`vitest run` + `tests/node-smoke.mjs`), and **Deno 2** (`deno test` + `tests/deno-smoke.ts`) all run the full test suite.
- **Benchmark Verification & Documentation**:
  - Added pre-flight `200` status/body checks and post-run SQLite `INSERT` row-count verification in `benchmarks/production-bench.ts`, raised the `BENCHMARKS.md`/`README.md` clear-winner threshold to `10%`, and expanded `README.md` and `llms.txt`.

## [0.1.61] - 2026-11-23

### Added
- **Node.js Built-in RFC 6455 WebSocket Fallback** (`src/runtime/node.ts`):
  - `app.ws()` now works out of the box on Node.js (`>= 20`) without installing `ws`, using a built-in `node:crypto` + `net.Socket` RFC 6455 handler (supporting handshake, text/binary frames, fragmented frames, ping/pong, and close frames). When `ws` is installed, `nodeDriver` continues to use `ws` automatically.
- **Tests**: Added live WebSocket E2E test on `nodeDriver` without `ws` in `tests/runtime-node.test.ts` (**425 tests / 6,257 assertions**).

## [0.1.60] - 2026-11-23

### Added
- **Deno Native WebSockets (`Deno.upgradeWebSocket`)** (`src/core/bare.ts`):
  - `app.ws()` routes now upgrade natively on Deno via `Deno.upgradeWebSocket(req)` with zero extra dependencies and zero overhead on Bun and Node.js.
- **Zero-Dependency Native `scrypt` Password Hashing on Node.js & Deno** (`src/runtime/node.ts`):
  - `Hash.make()` and `Hash.verify()` automatically fall back to `node:crypto.scrypt` + `timingSafeEqual` (`$scrypt$...`) when `@node-rs/argon2` is not installed.
- **Tests**: Added tests for native `scrypt` fallback and `Deno.upgradeWebSocket` (**424 tests / 6,253 assertions**).

### Documentation
- Restructured `README.md` for multi-runtime clarity (Bun, Node.js, Deno), moved deep guides to `docs/guide.md` and `docs/reference.md`, and created `BENCHMARKS.md` with full 7-scenario results and automated CI updates.

## [0.1.59] - 2026-11-23

### Added
- **Multi-Runtime Architecture (`Bun`, `Node.js >= 20`, `Deno`) & `barejs/node` Entrypoint** (`src/runtime/`, `src/node.ts`, `package.json`, `scripts/build.ts`):
  - Introduced pluggable startup runtime drivers (`src/runtime/bun.ts`, `src/runtime/node.ts`, `src/runtime/index.ts`, `src/runtime/types.ts`) selected once at boot so Bun retains 100% native zero-overhead performance while the same application runs on Node.js (`import { BareJS } from 'barejs/node'`) and Deno (`Deno.serve`).
  - Added conditional package exports (`"."` with `"bun"` / `"node"` conditions and `"./node"`) and dual-target build support in `scripts/build.ts`.
  - Implemented `nodeDriver` using `node:http`, `node:zlib` (`gzipSync`), streaming `fs.createReadStream` static file range handles, optional `ws` WebSocket upgrade bridging (`src/core/ws-match.ts`), and `@node-rs/argon2` / `bcryptjs` / `node:crypto` scrypt fallback for `Hash`.
- **Tests**: Added `tests/runtime-node.test.ts` and `tests/node-smoke.mjs` verifying Node.js HTTP, streaming, static files, compression, WebSocket routing, and password hashing (**423 tests / 6,249 assertions**).

### Performance
- **Exact Static Route `switch (rawPath)` Fast-Path** (`src/core/bare.ts`):
  - Emitted a top-level `switch (rawPath)` dispatch table for non-parameterized static routes ahead of radix traversal in `compile()`, accelerating exact static route lookups to a single V8/JSC string-switch jump.

## [0.1.58] - 2026-11-23

### Added
- **Graceful Drain Lifecycle & IPC `DRAIN_REQUEST`** (`src/core/bare.ts`):
  - Added `app.onDrain(fn)` and idempotent `app.drain(closeActiveConnections?)` to run drain hooks before stopping the server (`stop(false)`).
  - Registered an IPC `process.on('message')` listener in `app.listen()` for `'DRAIN_REQUEST'` / `{ type: 'DRAIN_REQUEST' }` messages (automatically cleaned up in `app.stop()`).
- **True Streaming Multipart Upload (`ctx.uploadStream()`)** (`src/core/context.ts`, `src/index.ts`):
  - Added `ctx.uploadStream(options?)` async generator yielding text fields and backpressure-driven `ReadableStream<Uint8Array>` file parts with $O(\text{chunk})$ memory usage.
  - Enforces `maxFileSize`, `maxFiles`, `maxFieldSize`, `allowedTypes` (`415`), `safeName` sanitization, and safe skipping of unconsumed streams.
  - Exported `UploadStreamOptions` and `UploadStreamPart` types from `src/index.ts`.
- **Dev-Mode Context Use-After-Free Guard** (`src/core/bare.ts`):
  - Added a conditional Proxy guard in `compile()` when `NODE_ENV === 'development'` or unset that warns (`[BareJS] Use-after-free detected`) if a `Context` reference is accessed after response completion and pool release (even across subsequent pool reuse).
  - Emits zero guard code in `NODE_ENV === 'production'` or `test` (0 ns production overhead).
- **Tests**: Added `tests/enterprise-features.test.ts` (6 tests, 20 assertions) covering `onDrain()`/`DRAIN_REQUEST`, dev/prod UAF guard behavior, and `ctx.uploadStream()` (**419 tests / 6,231 assertions**).

### Fixed
- **Disturbed Response Idempotency Lock Release** (`src/security/idempotency.ts`):
  - Checked `resVal.bodyUsed` before `resVal.clone()` in `__idempotencyCommit()` so disturbed responses release the in-flight lock synchronously without leaving subsequent requests stuck at `409`.

## [0.1.57] - 2026-11-20

### Performance
- **Lazy Bounded LIFO Context Pool & Shared Recompilation State** (`src/core/bare.ts`, `src/core/router.ts`):
  - Replaced power-of-two ring-buffer pre-allocation with `normalizePoolSize(poolSize, 1024, 65_536)` and a lazy bounded LIFO stack (`0..65536`, where `new BareJS(0)` disables retention).
  - Cleared acquired pool slots (`pool[slot] = undefined`) while requests are in-flight so the backing array never retains references to active or timed-out/detached `Context` instances.
  - Moved the LIFO stack pointer into a shared mutable `_poolState = { top: 0 }` object captured across all JIT handler generations and added automatic recompilation invalidation (`_onRouteMutate`) when routes or middleware are registered after initial requests.
  - Removed `public get poolTop()` and ensured zero test instrumentation appears in emitted public `.d.ts` declarations.
- **Zero-Allocation Sync-Peek JSON Body & Validator Fast Path** (`src/core/context.ts`, `src/security/validators.ts`):
  - Added `ctx.jsonBodySyncOrAsync()` using `Bun.peek(req.text())` for in-memory/buffered requests while preserving streaming `readBodyWithLimit()` for `Transfer-Encoding: chunked` and pull-based `ReadableStream` bodies.
  - Updated `schemaValidator` (`body`) to execute synchronously without Promise allocation when the JSON body is already buffered and validated via TypeBox or Native JSON Schema (**2.17x faster** on POST JSON + Schema Validation: `8.44 µs -> 3.89 µs`, beating Elysia's `5.11 µs`).
- **Radix JIT Subtree Coalescing & Compact Release Helpers** (`src/core/radix.ts`, `src/core/bare.ts`):
  - Coalesced structurally identical static child subtrees in `RadixNode.jitCompile()` (when `staticKeys.length > 8`) and hoisted shared `_rel`/`_onErr` helpers (when `routes.length > 16`), shrinking 100-route compiled codegen by **96.3%** (`319 KB -> 11.8 KB`) and accelerating 100-route dynamic dispatch by **1.86x** (`3.50 µs -> 1.88 µs`, beating Elysia's `2.52 µs`).

### Security
- **Caller-Scoped Idempotency & Header Replay** (`src/security/idempotency.ts`, `src/security/store.ts`):
  - Scoped idempotency cache & lock keys by caller identity (SHA-256 of `Authorization` and `Cookie` headers by default, or custom `keyScope(ctx)`) so one user can never replay another user's cached response.
  - Preserved and replayed `Location`, `Content-Location`, and `ETag` headers on idempotent hits (in-memory and `redisStore`).
  - Added per-request lock ownership tokens (`acquireToken` / `release(key, token)`) and double-release guards so a timed-out request cannot release a newer request's lock.
- **ES256 Signature Malleability & Canonical JWT/Cookie Verification** (`src/security/auth.ts`, `src/core/context.ts`):
  - Computed and checked the ECDSA P-256 `(r, n - s)` low/high-S twin signature (`getEs256TwinToken`) during token revocation so revoked ES256 tokens cannot be bypassed via signature malleability.
  - Enforced canonical base64url encoding check (rejecting non-zero trailing bits) on JWT signatures and `ctx.getSignedCookie()`.
  - Replaced recursive JWT payload sanitization with an iterative `stripProtoKeys` traversal stripping `__proto__`, `constructor`, and `prototype` at any depth.
- **Streaming Body Size Enforcement** (`src/core/context.ts`):
  - Added streaming `readBodyWithLimit()` to `ctx.jsonBody()` and `ctx.upload()` so chunked requests without `Content-Length` (or with spoofed `Content-Length`) abort immediately with `413` once bytes exceed `maxBytes`.
  - Sanitized `constructor` and `prototype` keys in `ctx.jsonBody()` and enforced multipart field/file size limits on string and binary parts.
- **Flood-Resistant Rate Limiting** (`src/security/rateLimit.ts`):
  - Stopped evicting live rate-limit buckets when `maxEntries` is reached under key-flooding; overflow keys now share a bounded overflow bucket so an attacker cannot reset a victim's counter.
- **Radix Router & Request-ID Hardening** (`src/core/radix.ts`, `src/core/bare.ts`, `src/utils/requestId.ts`):
  - Replaced post-compile regex replacement on `rawRouterCode` with an `emitCall` callback in `RadixNode.jitCompile()`, eliminating codegen corruption when route paths contain handler call substrings.
  - Used `Object.create(null)` for Radix `children`/`handlers`, per-method `handlerParams`, block-scoped `{ const _p = ... }` emission, and safe `Object.defineProperty` handling for `:__proto__` parameters.
  - Stripped ASCII control characters (`\x00-\x1f`, `\x7f`) from incoming `X-Request-Id` headers.

### Added
- **Repeated Query Key Support (`ctx.queryAll`)** (`src/core/context.ts`, `src/security/validators.ts`):
  - Added `ctx.queryAll(key)` returning all values for repeated query parameters (`?a=1&a=2`) and auto-coerced repeated keys into array-typed `query` schema fields across JSON Schema, TypeBox, and Zod (including `.optional()`, `.default()`, and `.nullable()` wrappers).
- **Extended JSON Schema & OpenAPI Support** (`src/security/validators.ts`, `src/utils/openapi.ts`):
  - Added deep structural equality for `const`/`enum`, plus `multipleOf`, `uniqueItems`, `not`, `minProperties`, `maxProperties`, `patternProperties` (alongside `additionalProperties`), `dependentRequired`, and tuple `items: [...]` validation in `native()`.
  - Extended `stripUnknown` / `createResponseFilter` (`projectWithSchema`) to combine `properties`, `patternProperties`, and schema-valued `additionalProperties`, as well as TypeBox/JSON Schema tuples, `Type.Record`, `Type.Union`, and `Type.Intersect`.
  - Enhanced OpenAPI generation for Zod `nullable`, `int`, `min`/`max`, `email`/`uuid` checks, and wildcard routes (`/{wildcard}`).

### Fixed
- **Resilience & Timer Hardening** (`src/security/timeout.ts`, `src/security/resilience.ts`):
  - Clamped `timeout(ms)` delay to `[0, 2^31 - 1]` so large or `Infinity` timeouts never trigger Bun `TimeoutOverflowWarning` (1ms immediate timeout).
  - Added a probe deadline (`resetTimeoutMs`) in `circuitBreaker()` so a hung `HALF_OPEN` probe transitions back to `OPEN` instead of wedging the circuit indefinitely.
- **CORS, Compression, SSE & Bootstrap Fixes** (`src/security/cors.ts`, `src/utils/compress.ts`, `src/core/bare.ts`, `src/core/loader.ts`, `src/client/index.ts`):
  - Merged `Vary` headers without overwriting existing values, synthesized scoped `OPTIONS` preflight handlers using the most specific mounted `cors()`, and applied global CORS headers to `404` responses.
  - Made `compress()` SSE `Content-Type: text/event-stream` detection case-insensitive.
  - Fixed `app.listen(0)` ephemeral port selection (`??`), synchronous `bootstrapConfig()` loading via `createRequire`, `ctx.sse()` sync callback lifecycle, and `bareClient` `FormData` `Content-Type` boundary handling.
- **Tests**: Expanded `tests/production-signoff.test.ts` to 68 end-to-end production, pool boundary, & security sign-off tests (**413 tests / 6,205 assertions**).

---

## [0.1.55] - 2026-11-19

### Fixed
- **Short-Circuit & Timeout Headers** (`src/core/bare.ts`): Middleware that short-circuits with a `Response` (`rateLimit` 429, `bareAuth` 401, `csrf` 403) and `timeout()` 408 responses now retain `ctx._headers` (CORS, security headers, `x-request-id`) and `Set-Cookie`. Empty pipelines no longer crash `compileHandler`; replaced `require('./config')` with an ESM import.
- **`next?.()` Safety** (`auth.ts`, `csrf.ts`, `logger.ts`, `static.ts`): Prevented `TypeError` when middleware runs as the terminal handler (e.g. `OPTIONS` fallback).
- **Validators** (`src/security/validators.ts`): Standalone `typebox`/`zod`/`native` now return `413` on oversized bodies; `native()` correctly checks `array`/`integer`/`object`; response/body projector no longer emits `undefined` keys; `coerceFields` unwraps `ZodOptional`/`ZodDefault`/`ZodNullable`.
- **Idempotency** (`src/security/idempotency.ts`): Whitespace-only keys ignored; SSE streams are never cached.
- **`Hash.needsRehash`**: Guards `null`/non-string input.

### Security
- **SSE Injection** (`src/core/context.ts`): Strip CR/LF from `id`/`event`, validate `retry`, and emit `data:` per line for multi-line payloads.
- **`ctx.ip`**: Skips empty `X-Forwarded-For` segments and falls back correctly.
- **`ctx.upload()`**: `allowedTypes` matched case-insensitively/trimmed. `deleteCookie()` accepts `secure`/`sameSite`.
- **Tests**: Added `tests/qa-audit.test.ts` (**316 tests / 5,833 assertions**).

---

## [0.1.54] - 2026-11-19

### Fixed
- **Dynamic `cors()` Raw Response Headers** (`src/security/cors.ts`): Attached CORS headers (`Vary`, `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials`, `Access-Control-Expose-Headers`) to raw `Response` objects returned directly by downstream handlers or middleware in dynamic origin mode.
- **Static Fallback Middleware Chain** (`src/core/bare.ts`): Dispatched `staticFallback` through the full `groupMiddleware` pipeline so `cors()`, `securityHeaders()`, and `rateLimit()` apply to served static files.
- **Typed Client Path Param Replacement** (`src/client/index.ts`): Replaced substring `replaceAll` with boundary-aware single-pass regex replacement so overlapping param names (e.g. `:id` and `:id_sub`) never collide.
- **Tests**: Expanded `tests/security-hardening.test.ts` (**297 tests / 5,775 assertions**).

---

## [0.1.53] - 2026-11-19

### Security
- **JWKS Hardening & Claims Validation** (`src/security/auth.ts`):
  - Added `15s` cooldown for unknown-`kid` JWKS force-refresh, concurrent fetch coalescing (`inFlightJwks`), and `5s` fetch timeout to prevent cache-busting outbound DoS.
  - Filtered out encryption keys (`use === 'enc'`) and mismatched `alg` entries when selecting JWKs.
  - Added `issuer` (`iss`) and `audience` (`aud`) claim validation and rejected non-object JWT payloads.
- **Static File Symlink Defense** (`src/utils/static.ts`): Opened verified `realFile` (resolved via `realpath()`) instead of raw `filePath`, including on `cacheMetadata` hits.
- **Distributed Idempotency Lock Ordering** (`src/security/idempotency.ts`): Awaited `externalStore.set()` completion before releasing the distributed lock in `finally`.
- **Redis Rate-Limit TTL Recovery** (`src/security/store.ts`): Automatically repaired missing TTLs (`PTTL === -1`) to prevent permanent lockouts.
- **Body Size & Cookie Hardening** (`src/core/context.ts`):
  - Ignored non-numeric or negative `Content-Length` headers in `ctx.jsonBody(maxBytes)` so payloads fall back to exact `Buffer.byteLength` enforcement.
  - Rejected control characters (`\r`, `\n`) and `;` in `ctx.setCookie()` `name`, `path`, and `domain`.
- **Constant-Time CSRF Token Check** (`src/security/csrf.ts`): Used `timingSafeEqual` for double-submit CSRF token comparison.
- **Projector Prototype Guard** (`src/security/validators.ts`): Skipped `__proto__`, `constructor`, and `prototype` keys in `buildProjectorExpr()`.

### Fixed
- **Radix JIT Empty Param Matching** (`src/core/radix.ts`): Guarded `:param` matching with `slash > idxPrefix` so `/users` and `/users/` no longer falsely match `/users/:id` with an empty parameter.
- **Response `Set-Cookie` Consistency** (`src/core/context.ts`): Applied and consumed `Set-Cookie` headers across `html()`, `text()`, `redirect()`, `sse()`, and `json()` without duplication.
- **`ctx.getQuery()` Prototype Safety** (`src/core/context.ts`): Used `Object.hasOwn()` so `Object.prototype` keys like `toString` return `undefined`.
- **Compression `q=0` Negotiation** (`src/utils/compress.ts`): Respected `;q=0` in `Accept-Encoding` headers.
- **Redis Empty Body Replay** (`src/security/store.ts`): Checked `typeof parsed.rawBodyBase64 === 'string'` so empty cached responses replay accurately.
- **Docs** (`llms.txt`): Fixed `createSingleflight()` example invocation (`sf(...)`).
- **Tests**: Added `tests/security-hardening.test.ts` (**294 tests / 5,767 assertions**).

---

## [0.1.52] - 2026-11-19

### Added
- **Pluggable External Store & Redis Adapter** (`src/security/store.ts`, `rateLimit.ts`, `idempotency.ts`, `auth.ts`):
  - Exported `redisStore(client)` adapter (compatible with `Bun.redis` via `client.send()` and `ioredis`) implementing `RateLimitStore`, `IdempotencyStore`, and `RevocationStore`.
  - Added optional `store` support to `rateLimit()`, `idempotency()`, and `bareAuth()` token revocation while preserving the zero-overhead in-memory fast path by default.
- **Asymmetric JWT & JWKS in `bareAuth()`** (`src/security/auth.ts`):
  - Added `algorithms` (`HS256`, `RS256`, `ES256`), `publicKey`, and `jwksUri` (with `kid` caching and `crypto.subtle.verify`) while keeping the synchronous `HS256` fast path untouched.
- **Testing Helper `app.request(path, init?)`** (`src/core/bare.ts`):
  - Added ergonomic in-memory request helper normalizing relative paths to `http://localhost` and delegating directly to `app.fetch()`.
- **Prefix Mounting & End-to-End Type Inference** (`src/core/router.ts`, `src/core/bare.ts`):
  - Added `app.route(prefix, router)` and `app.use(prefix, router)` with `PrefixRoutes<P, R2>` type-level path prefixing so `bareClient(app)` preserves full type inference for mounted sub-routers.
- **Multi-Encoding Compression (`zstd`, `br`, `gzip`)** (`src/utils/compress.ts`):
  - Added `Accept-Encoding` negotiation supporting `zstd` (`Bun.zstdCompressSync`), Brotli (`br`), and `gzip` with configurable `encodings` priority.
- **Static File Metadata Cache** (`src/utils/static.ts`):
  - Added optional `cacheMetadata` (LRU + TTL) in `staticFile()` to cache `realpath`, `stat`, and `ETag` and avoid repeated filesystem syscalls.
- **Test Suites**: Added `tests/audit-fixes.test.ts` and `tests/enhancements-v2.test.ts`.

### Performance
- Used 1-arg `Response.json(data)` fast path for default 200 responses (`src/core/bare.ts`, `src/core/context.ts`).
- Pre-checked `+` and `%` before decoding in query string parsing (`src/core/context.ts`).
- Skipped `validateSyncParts` when routes define no `params`, `query`, or `headers` schemas (`src/security/validators.ts`).
- Cached immutable `ResponseInit` objects and guarded frozen headers (`src/core/bare.ts`, `src/core/context.ts`).
- Automated multi-scenario and head-to-head benchmarks in CI (`benchmarks/fair-suite.ts`, `benchmarks/production-bench.ts`, `scripts/update-readme.ts`).

### Fixed
- **`trustProxy(false)` Overflow & `_peerIp`** (`src/core/bare.ts`, `src/core/context.ts`): Propagated `_trustProxy` to overflow `Context` instances and wired `server.requestIP(req)?.address` into `ctx._peerIp`.
- **Error Response Headers & CRLF Guard** (`src/core/bare.ts`): Applied `ctx._headers` and `Set-Cookie` to error and `404` responses via `applyCtxHeaders` with `try/catch` protection against invalid CRLF header values.
- **`async onError()` Support** (`src/core/bare.ts`): Awaited async custom error handlers before serializing plain objects/strings into responses.
- **`idempotency()` Response Caching** (`src/security/idempotency.ts`): Cloned and cached direct `Response` returns (e.g. `ctx.status(201).json(...)`) for faithful replay.

---

## [0.1.51] - 2026-11-18

### Added
- **`logger()` Middleware** (`src/utils/logger.ts`): Lightweight structured (`json`) and `pretty` request logger with `X-Request-Id` header attachment, `skip` predicate, and custom `onLog` sink.
- **`healthcheck()` Plugin** (`src/utils/health.ts`): Built-in liveness (`/health`) and optional readiness (`/ready`) endpoints with async dependency `checks` (`200 ok` / `503 degraded`).
- **HTTP Methods**: Added `app.head()`, `app.all()`, and typed `app.options()` in `BareRouter` and `BareJS`.
- **Parameterized & Wildcard WebSockets**: `app.ws('/ws/:room', ...)` and `app.ws('/ws/files/*', ...)` with case-insensitive `Upgrade: websocket` header handling.
- **OpenAPI 3.1 Enhancements** (`src/utils/openapi.ts`): Added `servers`, `tags`, `components.securitySchemes`, and `security` support in `OpenAPIOptions`.
- **Zero-Trust Security Hardening**:
  - `app.trustProxy(false)` / `listen(..., { trustProxy })` to prevent `X-Forwarded-For` / `X-Real-IP` spoofing bypasses in `Context.ip` and `rateLimit()`.
  - Server-level `maxRequestBodySize` option in `BareJS.listen()` (default `10MB`).
  - JWT revocation support in `bareAuth()`: `revokeToken()`, `isTokenRevoked()`, and sync/async `isRevoked` hook.
  - Symlink-escape protection (`realpath` verification) in `staticFile()`.
- **Test Suites**: Added `tests/enhancements.test.ts`, `tests/bug-hunt.test.ts`, `tests/realworld-sim.test.ts`, and `tests/security-audit.test.ts` — reaching **268 tests (5,634 assertions)** and **100.00% Function & 100.00% Line Coverage**.

### Fixed
- **`bareClient` Type Inference & Edge Cases** (`src/client/index.ts`, `src/core/bare.ts`):
  - Fixed type collision when multiple HTTP methods share the same path (keyed by `` `${M} ${P}` ``).
  - Added `query` and `headers` type inference, `BareRouter` route type propagation via `app.use()`, and `replaceAll` for repeated path params.
  - Handled `204`/`205`/`304` and empty `application/json` responses safely without throwing `SyntaxError`.
- **`idempotency()` Scoping, Error Release & Pool Safety** (`src/security/idempotency.ts`, `src/core/bare.ts`):
  - Scoped idempotency keys by `${method}:${path}:${key}` so identical keys on different endpoints never collide.
  - Released `inFlight` keys on thrown errors, async rejections, and direct `Response` returns, and cleared `_idempotencyKey` across pooled `Context` reuse.
- **`circuitBreaker()` Concurrency** (`src/security/resilience.ts`): Tracked `isHalfOpenProbe` per invocation so unrelated `CLOSED` requests cannot prematurely close or clear `HALF_OPEN` state.
- **`compress()`** (`src/utils/compress.ts`): Skipped gzip compression on `HEAD` requests.
- **`Hash.verify()`** (`src/security/hash.ts`): Returned `false` safely on empty, malformed, or unsupported hash strings instead of throwing.
- **`compileHandler()`** (`src/core/bare.ts`): Passed `rFilter` and `idemCommit` in the single-handler (`len === 1`) JIT branch.

---

## [0.1.50] - 2026-11-17

### Added
- End-to-End `bareClient(app)` type inference, `stripUnknown` mass-assignment guard, `circuitBreaker()`, `compress()`, and `app.cron()`.
- Recursive JIT `response` projector, `idempotency()`, `createSingleflight()`, and `llms.txt` AI reference.
- 214 automated tests with 100% coverage.

## [0.1.49]

### Added
- `bareClient` RPC client, JSON-RPC 2.0 (`app.rpc`), OpenAPI 3.1 (`app.docs`), lazy query parsing, SSE (`ctx.sse`), `rateLimit()`, `securityHeaders()`, `onError()`, and 42 tests.
