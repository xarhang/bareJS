# Bug-Hunter

Looks for bugs with random input, changed code and wrong options. It runs in GitHub Actions (`.github/workflows/bug-hunter.yml`) and on your machine. Run `bun install` and `bun run build` first.

| Command | What it does | In GitHub Actions |
| --- | --- | --- |
| `bun run test:hunt` | Layers 1 to 4: differential, property, chaos and concurrency tests | every night |
| `bun run test:mutate` | Layer 5: changes the source and checks that the tests notice (per-file CI matrix, 60 min max per job; `--list-targets` prints the matrix JSON). Equivalent/redundant survivors are recorded in [MUTATION-EQUIVALENTS.md](./MUTATION-EQUIVALENTS.md). | every night |
| `bun run test:fuzz` | Area fuzzer: areas in `fuzz/areas/` (including Area 21 chunked body parity & linear cost), each on Bun, `node:http`, uWebSockets.js and Deno | every night, and when `src/` changes on `main` |
| `bun run test:guided` | Fuzzer led by code coverage, for everything that reads data from outside: `--target=jwt,url --seconds=600` | every night, 10 minutes for each target |
| `bun run test:package` | Installs the npm package on the oldest and newest Bun and Node.js | every night |
| `bun run test:coverage-table` | One basic check for each export and option, and a fuzz area that uses it. Fails when a new one has no check, or neither a fuzz area nor a reason | in the CI of every pull request |

## Area fuzzer

Every night, each area runs for 10 minutes. After a change of `src/` on `main` it is 5 minutes. For a longer look, for example before a larger release, open the workflow under **Actions**, choose **Run workflow** and give the areas and minutes (45 when left empty). The settings are in `schedule.ts`. Area 19 (`19-cron.ts`) runs `app.cron()` with a cron text on a simulated clock and compares it with a walk over every minute; Area 20 (`20-edge-schemas.ts`) sends the same requests to routes with schemas on `BareJS` and `BareEdge`; Area 18 covers gRPC (`18-grpc.ts`), Area 21 (`21-chunked-body.ts`) checks response parity and linear CPU/memory across 16 KB, 64 B and 1 B chunks over raw `node:net`, and Area 22 (`22-release-diff.ts`) compares the latest published npm release against the current `dist/` build (intentional diffs go in `EXCLUSIONS` with a PR number and reason, and the list must be emptied after each release).

```sh
bun scripts/bug-hunter/fuzz/run.ts --areas=1,6 --seconds=60
bun scripts/bug-hunter/fuzz/run.ts --areas=21 --engines=bun,http --seconds=120
bun scripts/bug-hunter/fuzz/run.ts --areas=22 --engines=bun,http --seconds=120
bun scripts/bug-hunter/fuzz/run.ts --areas=22 --baseline=/path/to/barejs --seconds=60
```

Area 24 (`24-grpc-client.ts`) covers the gRPC client, gzip, health checking and reflection, and measures memory while one side does not read. Area 25 (`25-redis.ts`) runs the Redis stores with several machines at once. It needs a Redis: `FUZZ_REDIS_URL=redis://127.0.0.1:6379`, and is skipped without it. It writes keys that start with `fuzz:`, and fills database 9.

Areas 26 to 31 cover what had no rule before: agents, their models and tools (26), memory, stores and `circuitBreaker()` (27), the options of the built-in middleware on BareJS and the edge (28), routers, clients, docs and schemas (29), the smaller modules such as `mcp()`, `otel()`, `createQueue()` and `toSSG()` (30), and `listen()`, `listenCluster()`, TLS and gRPC (31). `fuzz/no-rule.txt` lists the names without a rule, each with its reason.

uWebSockets.js and Deno are skipped unless they are there. Give their place with `--uws=<dir>` and `--deno=<path>`. The other options are at the top of `fuzz/run.ts`, and the areas are in `fuzz/areas/`.

A problem is reported only if the same input breaks again in a new process, in at least 2 of 3 tries. The input is made as small as possible first.

[KNOWN-BUGS.md](./KNOWN-BUGS.md) lists the kinds of bugs that other frameworks and servers had, in any language, and the area that looks for each. Area 23 has the kinds that no other area covers. `--kind=range` runs one of them.

[SECURITY-COVERAGE.md](./SECURITY-COVERAGE.md) says which area or test covers each part of OWASP, CWE and the advisories of other frameworks.

### A new function needs a rule

`test:coverage-table` fails when an export, method or option is used by no area. Then do one of these:

- Write a rule: a new kind of case in the area that fits, or a new file in `fuzz/areas/`. Run it on code with a known bug, or break the code on purpose, to see that it finds something.
- Or put the name into [fuzz/no-rule.txt](./fuzz/no-rule.txt), below a line with the reason. That is right for a constant, or for a setting that goes to Node.js as it is. It is not right for code that reads data from outside, keeps state, waits, or holds memory.

The check looks for the name in the code of the areas. It cannot tell whether the rule is a good one.

## Fuzzer led by coverage

`guided/targets.ts` has one function for each reader: protobuf, gRPC frames, multipart, schemas, URLs, cookies, tokens and other headers. [Jazzer.js](https://github.com/CodeIntelligenceTesting/jazzer.js) changes the bytes, and keeps an input that reaches new code. Each function compares two ways to read the same bytes, such as `barejs` with `barejs/edge`, or one piece with many. It runs on Node.js 24. The first run installs Jazzer.js into the folder for temporary files; it is not in `package.json`.

`timing.ts` measures if a wrong password or signature takes longer the more of it is right. It is a report for people, not a test: `bun scripts/bug-hunter/timing.ts`.

## Issues

Each different problem gets one issue with the label `bug-hunter`. It has the input and the steps to reproduce it. When the problem is seen again, the issue gets a comment, at most one a day, and a closed issue is opened again. One run opens at most 10 new issues.

To repeat a problem, save the JSON block of the issue as `finding.json`:

```sh
bun scripts/bug-hunter/fuzz/run.ts --replay=finding.json
```

When you fix a problem, add a normal test for it in `tests/`.
