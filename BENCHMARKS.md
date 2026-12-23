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
| **1. 100 Routes + Dynamic Params** | **`881 ns`**<br><sub>`p99: 4.16 µs`</sub> | `1.20 µs`<br><sub>`p99: 6.00 µs`</sub> | `2.33 µs`<br><sub>`p99: 10.15 µs`</sub> |
| **2. 10 Middlewares + Deep Path** | **`811 ns`**<br><sub>`p99: 3.27 µs`</sub> | `1.15 µs`<br><sub>`p99: 4.62 µs`</sub> | `3.28 µs`<br><sub>`p99: 10.95 µs`</sub> |
| **3. POST JSON + Schema Validation** | `4.46 µs`<br><sub>`p99: 17.68 µs`</sub> | `2.78 µs`<br><sub>`p99: 13.87 µs`</sub> | `2.66 µs`<br><sub>`p99: 10.18 µs`</sub> |
| **4. Async Handler + Query Parsing** | **`1.07 µs`**<br><sub>`p99: 4.27 µs`</sub> | `1.21 µs`<br><sub>`p99: 4.18 µs`</sub> | `1.92 µs`<br><sub>`p99: 7.33 µs`</sub> |
| **5. Response Schema Secret Stripping** | `762 ns`<br><sub>`p99: 3.58 µs`</sub> | `781 ns`<br><sub>`p99: 3.17 µs`</sub> | — |
| **6. SQLite Report (`SUM`/`AVG`/`GROUP BY`)** | `13.33 µs`<br><sub>`p99: 13.46 µs`</sub> | `13.30 µs`<br><sub>`p99: 13.40 µs`</sub> | `16.58 µs`<br><sub>`p99: 17.16 µs`</sub> |
| **7. SQLite Write (`POST` + Validate + `INSERT`)** | `8.52 µs`<br><sub>`p99: 8.83 µs`</sub> | `16.38 µs`<br><sub>`p99: 55.09 µs`</sub> | `8.84 µs`<br><sub>`p99: 9.47 µs`</sub> |

> Last Updated: 2026-12-23 (github action — `linux`, AMD EPYC 9V74 80-Core Processor, Bun `1.5.0`, Elysia `1.4.34`, Hono `5.0.5`)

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
| **1. GET /ping (Plaintext)** | `133,281 req/s`<br><sub>`avg: 239.9 µs · p99: 463.6 µs`</sub> | `124,694 req/s`<br><sub>`avg: 256.5 µs · p99: 660.0 µs`</sub> | `120,064 req/s`<br><sub>`avg: 265.7 µs · p99: 624.2 µs`</sub> |
| **2. GET /users/:id (Dynamic Param + JSON)** | `119,734 req/s`<br><sub>`avg: 267.5 µs · p99: 672.1 µs`</sub> | `117,405 req/s`<br><sub>`avg: 272.2 µs · p99: 722.3 µs`</sub> | `105,914 req/s`<br><sub>`avg: 302.4 µs · p99: 715.9 µs`</sub> |
| **3. POST /users (JSON + Schema Validation)** | `86,675 req/s`<br><sub>`avg: 369.0 µs · p99: 905.0 µs`</sub> | `81,459 req/s`<br><sub>`avg: 392.9 µs · p99: 1.04 ms`</sub> | `78,537 req/s`<br><sub>`avg: 407.6 µs · p99: 894.7 µs`</sub> |
| **4. GET /search (Query Parsing + JSON)** | `111,151 req/s`<br><sub>`avg: 287.8 µs · p99: 782.7 µs`</sub> | `112,010 req/s`<br><sub>`avg: 285.4 µs · p99: 689.5 µs`</sub> | `100,685 req/s`<br><sub>`avg: 317.5 µs · p99: 701.6 µs`</sub> |

> Last Updated: 2026-12-23 (github action — `linux`, AMD EPYC 9V74 80-Core Processor, Bun `1.5.0`, Elysia `1.4.34`, Hono `5.0.5`)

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
- **Node.js (`>= 22`):** When `uWebSockets.js` is installed (or `{ engine: 'uws' }`), `nodeDriver` offloads eligible bodyless routes directly to `uWS.HttpResponse` via pooled `UwsContext` while falling back to `app.fetch()` for `POST`/middlewares/SSE/404.


View historical trends on the [Continuous Benchmark Dashboard](https://xarhang.github.io/bareJS/dev/benchmarks/).
