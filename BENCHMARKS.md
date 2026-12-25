# BareJS Benchmarks

All numbers below are measured with [`mitata`](https://github.com/evanwash/mitata) on **Bun** using [`benchmarks/fair-suite.ts`](./benchmarks/fair-suite.ts) and [`benchmarks/production-bench.ts`](./benchmarks/production-bench.ts).

> **Scope & Limitations:** These are in-process micro-benchmarks of framework routing, middleware, validation, and serialization overhead (`app.fetch(req)` / `app.handle(req)`), **not** end-to-end network HTTP throughput. GitHub Actions shared runners (`ubuntu-latest`) also have higher variance than dedicated bare-metal hardware. Node.js and Deno use the `nodeDriver` / Web-Standard `fetch` path and will have different latency profiles.

**External Network Benchmarks:** [HttpArena (`barejs` & `barejs-uws`)](https://http-arena.com/frameworks/barejs/) · [Web Frameworks Benchmark (`javascript`)](https://web-frameworks-benchmark.netlify.app/result?l=javascript)

---

## Full 7-Scenario Results (Bun)

Bold values indicate a **mean** latency more than 10% faster than the runner-up; differences within ~10% vary between GitHub Actions runs and are unbolded (treated as ties).

<!-- MARKER: MULTI_BENCH_START -->

| Scenario | **BareJS** | **ElysiaJS** | **Hono** |
| :--- | :---: | :---: | :---: |
| **1. 100 Routes + Dynamic Params** | **`754 ns`**<br><sub>`p99: 3.29 µs`</sub> | `902 ns`<br><sub>`p99: 3.97 µs`</sub> | `2.18 µs`<br><sub>`p99: 7.67 µs`</sub> |
| **2. 10 Middlewares + Deep Path** | **`722 ns`**<br><sub>`p99: 2.71 µs`</sub> | `922 ns`<br><sub>`p99: 4.36 µs`</sub> | `3.29 µs`<br><sub>`p99: 8.89 µs`</sub> |
| **3. POST JSON + Schema Validation** | `3.97 µs`<br><sub>`p99: 18.96 µs`</sub> | `2.37 µs`<br><sub>`p99: 13.35 µs`</sub> | `2.45 µs`<br><sub>`p99: 11.74 µs`</sub> |
| **4. Async Handler + Query Parsing** | `968 ns`<br><sub>`p99: 3.62 µs`</sub> | `993 ns`<br><sub>`p99: 3.88 µs`</sub> | `1.75 µs`<br><sub>`p99: 7.31 µs`</sub> |
| **5. Response Schema Secret Stripping** | `678 ns`<br><sub>`p99: 2.47 µs`</sub> | **`584 ns`**<br><sub>`p99: 2.11 µs`</sub> | — |
| **6. SQLite Report (`SUM`/`AVG`/`GROUP BY`)** | `17.87 µs`<br><sub>`p99: 18.59 µs`</sub> | `17.47 µs`<br><sub>`p99: 17.91 µs`</sub> | `21.42 µs`<br><sub>`p99: 22.49 µs`</sub> |
| **7. SQLite Write (`POST` + Validate + `INSERT`)** | `8.41 µs`<br><sub>`p99: 9.14 µs`</sub> | `13.80 µs`<br><sub>`p99: 42.44 µs`</sub> | `9.05 µs`<br><sub>`p99: 9.23 µs`</sub> |

> Last Updated: 2026-12-25 (github action — `linux`, INTEL(R) XEON(R) PLATINUM 8573C, Bun `1.5.0`, Elysia `1.4.34`, Hono `5.0.5`)

<!-- MARKER: MULTI_BENCH_END -->

### Notes on the Results & Where Competitors Are Faster or Tied
- **Variance & Ties (< 10%):** Shared CI runners exhibit up to ~10% run-to-run variance on micro-benchmarks. Any unbolded row is within the 10% threshold and should be treated as a tie.
- **Scenario 3 (`POST JSON + Schema Validation`):** `fair-suite.ts` calls `app.fetch(new Request(...))` directly without an HTTP server, so BareJS enforces streaming `ReadableStream` byte-limit checking (`readBodyWithLimit()`) against forged `Content-Length` DoS. Over real HTTP (`Bun.serve` / `nodeDriver` / `uWS`), BareJS enables its `TRUSTED_FRAMING` fast-path (see the End-to-End HTTP `Bun.serve` section below).
- **Where Elysia Is Faster or Tied:** In **Scenario 6 (SQLite Report)**, SQLite aggregation time dominates framework overhead so Elysia and BareJS are effectively tied (and Elysia often leads slightly on mean). On individual runs, Elysia can also show lower `p99` tail latency in routing/stripping scenarios or tie within variance on **Scenario 4 (Async Handler + Query Parsing)**.
- **Scenario 5 (`—` for Hono):** Hono does not ship built-in response schema filtering / secret-field stripping out of the box, so it is omitted (`—`) in this scenario.
- **Single-Run Consistency & Verification:** All three frameworks are benchmarked in the same process inside [`benchmarks/fair-suite.ts`](./benchmarks/fair-suite.ts) and [`benchmarks/production-bench.ts`](./benchmarks/production-bench.ts) using identical fresh `Request` objects, with pre-flight 200 status checks and post-run SQLite `INSERT` row-count verification.

---

## End-to-End HTTP Benchmark (`Bun.serve` — BareJS vs Elysia vs Hono)

Measured over real loopback HTTP/1.1 keep-alive TCP sockets using [`benchmarks/http-bun-bench.ts`](./benchmarks/http-bun-bench.ts): each framework runs in its own isolated child process (`NODE_ENV=production`, separate JSC heap/GC/event loop), 32 concurrent keep-alive connections (1 request in-flight per socket, no pipelining), pre-flight `200` + `400`/`422` schema validation checks, and 0 errors. Bold values indicate mean **req/s** more than 10% higher than the runner-up; differences within ~10% are unbolded (treated as ties).

<!-- MARKER: HTTP_BUN_BENCH_START -->

| Endpoint | **BareJS** | **ElysiaJS** | **Hono** |
| :--- | :---: | :---: | :---: |
| **1. GET /ping (Plaintext)** | **`179,874 req/s`**<br><sub>`avg: 177.9 µs · p99: 346.4 µs`</sub> | `159,773 req/s`<br><sub>`avg: 201.0 µs · p99: 693.6 µs`</sub> | `152,477 req/s`<br><sub>`avg: 210.0 µs · p99: 750.6 µs`</sub> |
| **2. GET /users/:id (Dynamic Param + JSON)** | `154,036 req/s`<br><sub>`avg: 207.7 µs · p99: 731.6 µs`</sub> | `154,032 req/s`<br><sub>`avg: 207.5 µs · p99: 670.1 µs`</sub> | `137,350 req/s`<br><sub>`avg: 233.5 µs · p99: 772.8 µs`</sub> |
| **3. POST /users (JSON + Schema Validation)** | `109,991 req/s`<br><sub>`avg: 291.5 µs · p99: 890.9 µs`</sub> | `109,547 req/s`<br><sub>`avg: 292.3 µs · p99: 853.5 µs`</sub> | `100,660 req/s`<br><sub>`avg: 317.8 µs · p99: 930.0 µs`</sub> |
| **4. GET /search (Query Parsing + JSON)** | `142,955 req/s`<br><sub>`avg: 223.2 µs · p99: 692.2 µs`</sub> | `141,103 req/s`<br><sub>`avg: 226.5 µs · p99: 714.7 µs`</sub> | `120,692 req/s`<br><sub>`avg: 264.9 µs · p99: 830.4 µs`</sub> |

> Last Updated: 2026-12-25 (github action — `linux`, INTEL(R) XEON(R) PLATINUM 8573C, Bun `1.5.0`, Elysia `1.4.34`, Hono `5.0.5`)

<!-- MARKER: HTTP_BUN_BENCH_END -->

---

## Scenario Descriptions

1. **100 Routes + Dynamic Params (`fair-suite.ts`)**: Registers 100 parameterized routes (`/api/v1/resource{i}/:id/sub/:subId`) and dispatches to route #77. Tests radix/router scaling.
2. **10 Middlewares + Deep Path (`fair-suite.ts`)**: Chains 10 pass-through middlewares before a parameterized route (`/api/v1/user/:id/profile/settings/:category`).
3. **POST JSON + Schema Validation (`fair-suite.ts`)**: Sends a fresh `POST /users` JSON `Request` and validates `{ name: string, age: number }` (TypeBox on BareJS/Elysia, manual type checks on Hono).
4. **Async Handler + Query Parsing (`fair-suite.ts`)**: Async handler parsing multiple query parameters (`?page=2&limit=25&sort=desc`).
5. **Response Schema Secret Stripping (`fair-suite.ts`)**: Returns an object containing undeclared internal fields (`password_hash`, `internal_secret`) and strips them via the declared response schema.
6. **SQLite Report (`production-bench.ts`)**: In-memory `bun:sqlite` `SUM`/`AVG`/`GROUP BY` aggregation query.
7. **SQLite Write (`production-bench.ts`)**: `POST` JSON validation + parameterized `INSERT` into `bun:sqlite`.

---

## Reproducing Locally

```bash
bun install
bun run benchmarks/fair-suite.ts
bun run benchmarks/production-bench.ts
bun run benchmarks/http-bun-bench.ts
```

---

## Historical Pipelined HTTP Throughput (`v0.2.1` — `Bun.serve({ routes })` & Optional `uWebSockets.js`)

Measured on the same Linux x64 cloud VM (single process, 32 concurrent HTTP/1.1 keep-alive connections, 16-request pipeline, `NODE_ENV=production`):

| Endpoint | **BareJS `0.2.1` (Bun)** | Elysia `1.4.32` (Bun) | **BareJS `0.2.1` (Node + uWS)** | Fulmine.js (Node + uWS) |
| :--- | ---: | ---: | ---: | ---: |
| `GET /ping` (`() => 'pong'`) | **118,993 – 131,141 req/s** | 57,891 req/s | **322,529 req/s** | 134,712 req/s |
| `GET /json` | **52,739 – 53,004 req/s** | 44,905 req/s | **259,470 req/s** | 123,838 req/s |
| `GET /user/:id` | **54,646 – 57,142 req/s** | 43,705 req/s | **252,401 req/s** | 124,870 req/s |

- **Bun:** Eligible middleware-free routes offload to `Bun.serve({ routes })` with pure-static `Response` and `isTrulyZeroArg` fast-paths in `NODE_ENV=production`.
- **Node.js (`>= 22`):** When `uWebSockets.js` is installed (or `{ engine: 'uws' }`), `nodeDriver` answers eligible routes directly through `uWS.HttpResponse` and falls back to `app.fetch()` for middlewares, SSE and 404.


View historical trends on the [Continuous Benchmark Dashboard](https://xarhang.github.io/bareJS/dev/benchmarks/).
