# Security coverage

What OWASP, CWE and the advisories of other frameworks ask for, and what checks it in BareJS. Made on 2026-12-27.

- **Area N** is a fuzz area: `fuzz/areas/NN-*.ts`. It runs every night on Bun, node:http, uWebSockets.js and Deno.
- **test** is a file in `tests/`. All of them run in CI on Bun, Node.js and Deno.
- **App** means that only your app can do it, for example because BareJS has no user accounts. BareJS gives you the tools, but no test of BareJS can prove it.
- **n/a** means that BareJS has nothing of the kind.

## Advisories of other projects

981 advisories of 114 npm packages: web frameworks, servers, and libraries that do one of the jobs that BareJS does itself, such as tokens, cookies, uploads, WebSocket, caching and SSR. In addition, 192 advisories of gRPC, protobuf and HTTP/2 in 64 packages of all languages, from [OSV](https://osv.dev) on 2026-12-28. The list, sorted by cause, is in [security-advisories.txt](./security-advisories.txt). Advisories with one cause share one check.

| Group | Advisories | What goes wrong | In BareJS |
| --- | --- | --- | --- |
| `path` | 24 | Another spelling of a path (`//`, `%2e`, `\`, double decoding) passes a login check | Areas 1, 6, 18; `dot-segments`, `audit-a01`, `grpc` |
| `files` | 47 | Files outside the folder, dotfiles, symlinks, file names in other spellings | Area 7; `static-symlink-swap`. Names on Windows and macOS: `audit-a09` |
| `html` | 83 | Text of a user becomes HTML, a script or CSS | Areas 7, 17; `security-catalogue` (style) |
| `prototype` | 27 | `__proto__` or `constructor` in JSON, a form, a query or a cookie | Areas 4, 8, 18; `phase13-core-redteam-audit`, `grpc` |
| `cookies` | 7 | A name, path or domain that a browser reads as something else | Areas 9, 17; `security-catalogue` |
| `tokens` | 31 | Wrong algorithm, unsigned or expired tokens, public key as secret, `crit`, claims of a wrong type | Area 9; `audit-fuzz-tokens`, `round15-hardening` |
| `csrf` | 14 | An odd content type or a missing `Origin` passes | Areas 1, 15, 18; `security-catalogue`, `grpc` (internal Symbol gate) |
| `cors` | 3 | Any origin with credentials | Area 1 |
| `grpc` | 192 | Floods of resets, PING, SETTINGS and CONTINUATION, tiny DATA frames, deep or cut messages, two hosts, calls that never end | Area 18; `grpc`, `mutation-grpc-server`. HTTP/2 itself is the one of the runtime. Clients, compression, JSON of protobuf and gRPC-Web: n/a |
| `headers` | 12 | Line breaks in headers, `Vary` or server-sent events; `Host` that is no host | Areas 4, 5, 11, 18; `security-catalogue`, `grpc` (`encodeGrpcMessage`, metadata, `:authority`) |
| `smuggling` | 5 | Two readings of the length of a body | Areas 5, 6 |
| `cache` | 32 | A private answer is stored, or a cache key is too short | Areas 7, 15; `audit-fuzz-cache` |
| `isolation` | 13 | Data of one request shows up in another | Areas 2, 15, 18; `never-forget`, `grpc` |
| `validation` | 16 | An odd `Content-Type`, header case or body shape goes around the schema | Areas 4, 8, 18, 20, 22; `security-catalogue`, `grpc` (Proto3 UTF-8, varint, depth, service/method names) |
| `dos` | 76 | A small request that uses much memory or time, or stops the process | Areas 4, 13, 14, 18, 21; `grpc` (4 MiB header check, Rapid Reset, stream/session/header limits, backpressure) |
| `redos` | 32 | A regular expression that is slow for some text | Area 13. A `pattern` in your schema: App |
| `upload` | 20 | Too many or strangely named parts, uploads that stop halfway | Areas 4, 21; `multipart-many-chunks`. BareJS writes no temporary files |
| `websocket` | 35 | Broken frames, floods, a socket that closes during the upgrade | Areas 3, 14, 21; `security-catalogue` |
| `proxy` | 12 | `X-Forwarded-*` from an unknown client, one IP in several spellings | Areas 11, 18; `grpc` |
| `adapters` | 6 | AWS Lambda: lost or merged headers, a false length or client address | Area 11 |
| `redirect` | 30 | `//host` or `\host` where a local path was meant | Areas 5, 11. `ctx.redirect()` sends the address that you give: App |
| `ssrf-ip` | 18 | A private address in an odd spelling, DNS that changes its answer | Area 12, for `sendWebhook()`; `mcp()` checks `Origin` |
| `outgoing` | 127 | HTTP clients and proxies: secrets sent to another host after a redirect, wrong TLS settings | Area 12, for `sendWebhook()`. The rest n/a: BareJS uses the `fetch()` of the runtime and has no proxy |
| `code` | 26 | Text of a user is run as code or read as an object with methods | Areas 7, 8. No `eval()` of request data, and only JSON is read |
| `exposure` | 3 | A path or secret in an error, a log or a file listing | Areas 17, 18; `security-catalogue`, `grpc` |
| `pages` | 49 | Page frameworks: server actions, islands, image services, route rules | n/a. The path tricks in them are covered under `path` |
| `product` | 184 | Accounts, roles, OAuth and databases of Parse Server, Directus, Strapi, Auth.js and others | n/a: BareJS has no accounts |
| `devtools` | 46 | Development servers and build tools | n/a: BareJS has no development server or bundler |
| `engine` | 3 | Faults in Bun or workerd | n/a here, see below |

### Public test suites

Run by hand on 2026-12-28 on a development version of 0.90.0, on Linux. BareJS was compared with the plain runtime each time. They are not part of CI.

| Suite | Result |
| --- | --- |
| [h2spec](https://github.com/summerwind/h2spec), 145 cases of HTTP/2 | The HTTP/2 of `barejs/grpc` passes all of them, on Bun and Node.js. `app.listen()` gives the same as plain Bun |
| [Autobahn](https://github.com/crossbario/autobahn-testsuite), 247 cases of WebSocket | No failure on Bun, `node:http` (with and without `ws`) and uWebSockets.js. Not run: large messages (9) and compression (12, 13), which BareJS does not offer |
| `find-my-way`, the router of Fastify | The same route and parameters for 655,572 random requests |
| Bugs that Express, Fastify, Hono and Elysia had and fixed | `other-frameworks`. All kinds of bugs of about 40 projects, open ones too: [KNOWN-BUGS.md](./KNOWN-BUGS.md) |

### One idea in many spellings

`attack-variants` sends each of these to a real server of every engine, in many spellings: paths around a login, line breaks in a parameter, headers that change the method, the path, the address or the host, headers named in `Connection`, folded or cut header lines, requests inside a body, tokens without a good signature, origins that look like yours, and file names of other computers and drives. Add new spellings there. The fuzz areas make up others.

A guard counts only when a test fails without it: `test:mutate` checks this for the modules in its list.

### Faults, clocks and timing

- Every single call to a store fails once, for `idempotency()`, `cache()`, workflows, the queue and `barejs/memory`: `store-faults`. A cut network and a client that leaves: areas 13 to 15 and 18.
- A clock that is set back, and times longer than a timer holds: `clock`.
- `timing.ts` found no difference in time between a wrong password or signature that is wrong at its start and one that is wrong at its end (2026-12-28, `basicAuth()`, `bareAuth()` with HS256, `getSignedCookie()`).

### What BareJS itself uses

- The npm package has no dependencies.
- The packages for development and tests, and those of `create-barejs`, were compared with the advisory database on the same day. One was affected (`file-type`, which comes with Elysia for the tests) and is updated. Dependabot watches them.
- Bun has two advisories of its own. Both are fixed in versions older than 1.4.4, the oldest that BareJS supports. Keep Node.js and uWebSockets.js up to date yourself.

## OWASP Top 10 (2025)

| | In BareJS |
| --- | --- |
| A01 Broken access control | Areas 1, 2, 7, 15, 18. Who may see which record: App |
| A02 Security misconfiguration | Areas 1, 15, 17, 18; `basics/` tries wrong values for every option |
| A03 Software supply chain | No dependencies, frozen lockfile, `test:package`, Dependabot |
| A04 Cryptographic failures | Area 9; TLS versions in `security-catalogue` and `grpc` (`minVersion: 'TLSv1.2'`) |
| A05 Injection | Areas 5, 7, 8, 17, 18; SQL of the stores in `phase12-sql-redteam-audit` |
| A06 Insecure design | App. Limits and safe defaults: areas 10, 11, 13 |
| A07 Authentication failures | Areas 9, 11, 18 |
| A08 Integrity failures | Areas 8, 9, 12, 18 |
| A09 Logging and alerting | Log content: area 17. Alerts: App |
| A10 Exceptional conditions | Areas 3, 10, 14, 17, 18 |

## OWASP API Security Top 10 (2023)

| | In BareJS |
| --- | --- |
| API1 Object level authorization | App |
| API2 Authentication | Areas 9, 11, 18 |
| API3 Object property level authorization | Areas 8, 20, 22: undeclared fields stay out of `ctx.body` with `stripUnknown`, and out of replies with a response schema |
| API4 Resource consumption | Areas 4, 11, 13, 14, 18, 21 |
| API5 Function level authorization | Areas 1, 18 for guards and `hasRole()`; which role may do what: App |
| API6 Sensitive business flows | App, with `rateLimit()` and `idempotency()` (areas 10, 11) |
| API7 Server side request forgery | Area 12 |
| API8 Misconfiguration | Areas 1, 5, 15, 17, 18 |
| API9 Inventory | `app.docs()` lists the routes: `basics/` |
| API10 Unsafe use of other APIs | Area 12; schemas for what you read from others: App |

There is no OWASP "Top 100". The lists below go further than the Top 10.

## OWASP ASVS 5.0

By section. The single requirements in a section are not listed here.

| Sections | In BareJS |
| --- | --- |
| V1.1, V1.2 Encoding, injection | Areas 5, 7, 17, 18; `phase12-sql-redteam-audit`. LDAP, XPath, shell commands: n/a |
| V1.3 Sanitization | Areas 7, 12, 17. Cleaning of HTML from users: App, there is no sanitizer |
| V1.4 Memory, strings | n/a: JavaScript |
| V1.5 Deserialization | Areas 4, 8, 16, 18, 21, 22 |
| V2.1, V2.3 Business logic | App. Repeated requests: area 10 |
| V2.2 Input validation | Areas 4, 8, 18, 20, 22 |
| V2.4 Automation | Areas 11, 18 (`rateLimit()`) |
| V3.2 Content interpretation | Areas 7, 17 |
| V3.3 Cookies | Areas 9, 17; `security-catalogue` |
| V3.4 Browser headers | Area 17 |
| V3.5 Origins | Areas 1, 3, 15 |
| V3.1, V3.6, V3.7 Frontend documents, external resources | App |
| V4.1, V4.2 HTTP | Areas 5, 6, 16, 18 (gRPC HTTP/2), 21; HTTP/2 in `security-catalogue` |
| V4.3 GraphQL | n/a |
| V4.4 WebSocket | Areas 3, 16, 21 |
| V5.2 Upload | Areas 4, 21. Virus scan: App |
| V5.4 Download | Area 7 |
| V5.1, V5.3 File storage | App |
| V6.2, V6.3 Passwords, login | Area 9 (`Hash`, `basicAuth()`), area 11 (limits). Password rules: App |
| V6.1, V6.4 to V6.8 Recovery, second factor, identity providers | n/a: no accounts |
| V7 Sessions | n/a: no session store. Revoking tokens: area 9, `cluster-shared-state` |
| V8 Authorization | Areas 1, 2, 15, 18. Rules for your data: App |
| V9 Self-contained tokens | Area 9 |
| V10 OAuth and OIDC | Checking a token (issuer, audience, JWKS): area 9. The rest n/a |
| V11.2 to V11.6 Cryptography | Area 9; `audit-fuzz-tokens`. BareJS uses the algorithms of the runtime |
| V11.1, V11.7 Inventory, data in use | App |
| V12 TLS | `security-catalogue`, `tls-and-edge`, `grpc`; outgoing: area 12 |
| V13.2, V13.3 Backends, secrets | App. BareJS refuses empty secrets: area 9 |
| V13.4 Information leaks | Areas 7, 17, 18 |
| V14 Data protection | `cache()` and private answers: area 7. The rest App |
| V15.2 Dependencies | See above |
| V15.3 Defensive code | Areas 8, 11, 12, 18 |
| V15.4 Concurrency | Areas 2, 10, 18; layer 4 |
| V16.2 to V16.4 Logs | Area 17; `security-catalogue`. Storage and alerts: App |
| V16.5 Errors | Areas 14, 17, 18 |
| V17 WebRTC | n/a |
| V1 to V17, "documentation" sections | App |

## OWASP Web Security Testing Guide

| Chapter | In BareJS |
| --- | --- |
| Information gathering | App. Fingerprints: BareJS sends no name or version; uWebSockets.js adds a header of its own |
| Configuration and deployment | HTTP methods, HSTS, CSP, headers, path confusion: areas 1, 5, 17, 18. Hosting, DNS, cloud storage: App |
| Identity management | n/a: no accounts |
| Authentication | Going around the check: areas 1, 9, 15, 18. Lockout: area 11. Password change and reset, second factor: App |
| Authorization | Path traversal: area 7. Going around the check: areas 1, 15, 18. Object references: App. OAuth: only the token check, area 9 |
| Session management | Cookie attributes: areas 9, 17. CSRF: areas 1, 15, 18. JWT: area 9. Fixation, timeout, logout: App, no session store |
| Input validation | XSS, SQL, HTTP splitting and smuggling, Host header, SSRF, mass assignment, method tricks, repeated parameters: areas 5, 6, 7, 8, 11, 12, 18. LDAP, XML, SSI, XPath, IMAP, templates, shell: n/a |
| Error handling | Areas 17, 18 |
| Weak cryptography | TLS: `security-catalogue`, `grpc`. Padding: n/a, no block cipher. Weak algorithms: area 9 |
| Business logic | App. Upload types and sizes: area 4. Repeated and limited use: areas 10, 11 |
| Client side | HTML and CSS from SSR: areas 7, 17. CORS: area 1. WebSocket: area 3. Clickjacking headers: area 17. Code of your pages: App |
| API testing | Areas 1, 8, 16, 18. GraphQL: n/a |
| WebAssembly | n/a |

## CWE

The 163 CWE numbers of the advisories above, and the CWE Top 25. A number stands where its check is.

| CWE | In BareJS |
| --- | --- |
| 22, 23, 41, 50, 59, 73, 177, 178, 180, 219, 548, 552, 626, 647 paths and files | Areas 1, 6, 7, 18. 178 on Windows and macOS: `audit-a09` |
| 79, 80, 83, 116, 184, 1021 HTML and scripts | Areas 7, 17 |
| 74, 93, 113, 117, 436, 444 headers, logs, two readings | Areas 5, 6, 17, 18 |
| 89, 90, 943 databases | SQL: `phase12-sql-redteam-audit`. The others n/a |
| 77, 78, 88, 94, 95, 470, 98, 502, 843, 1336 commands, code, objects | Areas 7, 8; no shell and no `eval()` of request data |
| 915, 1321 prototypes, extra fields | Areas 4, 8, 18, 22 |
| 20, 172, 173, 174, 179, 625, 697, 1286, 1287, 1289 validation | Areas 4, 8, 11, 18, 22 |
| 128, 190, 191, 670, 681, 682, 704 numbers and logic | Areas 7, 8 |
| 185, 407, 1333 slow patterns | Areas 13, 18 |
| 248, 252, 392, 476, 617, 636, 703, 754, 755 errors that nobody handles | Areas 3, 14, 17, 18 |
| 400, 401, 404, 405, 409, 440, 459, 460, 674, 770, 772, 789, 799, 834, 835, 1050 memory and time | Areas 4, 13, 14, 18, 21 |
| 200, 201, 203, 204, 209, 212, 226, 497, 524, 525, 532, 538, 540 leaks | Areas 2, 7, 8, 17, 18 |
| 208, 385 timing | Secrets are compared in constant time (`advanced`, `core`). The time itself is not measured |
| 287, 288, 289, 290, 294, 302, 303, 304, 305, 306, 307, 639, 807, 862, 863 login and access | Areas 1, 9, 10, 11, 15, 18. 639: App |
| 269, 276, 284, 285, 732, 1220 rights | Areas 1, 7. Rules for your data: App |
| 312, 319, 326, 327, 328, 330, 338, 345, 346, 347, 354, 384, 522, 523, 598, 613, 614, 672, 798, 916, 1004, 1275 secrets, tokens, sessions | Areas 9, 12, 17; TLS in `security-catalogue` and `grpc`. 384: n/a |
| 295, 297, 300, 350, 441, 601, 918 other hosts | Area 12. 601: App |
| 348, 349, 451, 639 proxies, false origin | Areas 7, 11, 18 |
| 352, 359, 453, 668, 669, 693, 829, 942, 1188, 1385 browsers and defaults | Areas 1, 15, 17 |
| 362, 366, 367, 488, 821 several requests at once | Areas 2, 10, 18; `static-symlink-swap` |
| 434, 616, 1284 uploads | Areas 4, 21. What the file may be: App |
| 640, 620, 521, 1391 accounts and passwords | App |
| 119, 120, 121, 122, 125, 126, 127, 131, 416, 787, 908 memory of the process | n/a: JavaScript. Faults of Bun, Node.js and uWebSockets.js belong to them |
| 183, 187, 323, 358, 364, 471, 494, 484, 506, 565, 641, 644, 683, 694, 696, 706, 749, 757, 759, 760, 792, 838, 913, 922, 940, 1022, 1113, 1259, 1295, 1395, 1471 single cases | Each belongs to one or two advisories: the group of the advisory above says what covers it |

## Not covered yet

- HTTP/3, and general HTTP/2 routes with random input. gRPC HTTP/2 is fuzzed in Area 18 (Bun 1.5+ and Node.js) and tested against `grpc-go` and `protoc` in `tests/grpc-interop/`; general HTTP/2 has a fixed test on Bun; node:http and uWebSockets.js do not serve it.
- Measuring the time of secret comparisons.
- The single ASVS requirements, one by one.
- Your app: accounts, roles and which user may see which record.

When you add a feature that reads text of a client, add it to a fuzz area and to this page.
