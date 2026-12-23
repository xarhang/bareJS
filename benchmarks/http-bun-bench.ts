import { writeFileSync } from "fs";
import { BareJS, Type, type Context } from "../src/index";
import { Elysia, t } from "elysia";
import { Hono } from "hono";

// ============================================================================
// Fair End-to-End HTTP Benchmark (Bun.serve)
// - Each framework runs in its own isolated child process (separate JSC heap,
//   GC, and event loop) on 127.0.0.1:0.
// - Identical 4 idiomatic endpoints across BareJS, Elysia, and Hono.
// - Pre-flight verifies 200 JSON/text responses and 400/422 validation errors.
// - Load generator uses 32 concurrent HTTP/1.1 keep-alive connections
//   (1 request in-flight per socket, zero pipelining tricks) with 0 errors.
// ============================================================================

type FrameworkId = "barejs" | "elysia" | "hono";

interface EndpointSpec {
  id: string;
  scenario: string;
  rawRequest: Uint8Array;
}

interface BenchMetric {
  name: string;
  rps: number;
  avg: number;
  p99: number;
}

const FRAMEWORKS: ReadonlyArray<{ id: FrameworkId; label: string }> = [
  { id: "barejs", label: "BareJS" },
  { id: "elysia", label: "Elysia" },
  { id: "hono", label: "Hono" },
];

const CONNS = Number(process.env.HTTP_BENCH_CONNS || 32);
const WARMUP_MS = Number(process.env.HTTP_BENCH_WARMUP_MS || 500);
const MEASURE_MS = Number(process.env.HTTP_BENCH_MS || 2000);
const MAX_SAMPLES = 65_536;
const POST_BODY = JSON.stringify({ name: "Alice", age: 25 });

const encoder = new TextEncoder();
const headerDecoder = new TextDecoder();

function buildHttpReq(method: string, path: string, body?: string): Uint8Array {
  if (body !== undefined) {
    const byteLen = Buffer.byteLength(body, "utf8");
    return encoder.encode(
      `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${byteLen}\r\nConnection: keep-alive\r\n\r\n${body}`
    );
  }
  return encoder.encode(
    `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n`
  );
}

const ENDPOINTS: EndpointSpec[] = [
  {
    id: "ping",
    scenario: "1. GET /ping (Plaintext)",
    rawRequest: buildHttpReq("GET", "/ping"),
  },
  {
    id: "users_id",
    scenario: "2. GET /users/:id (Dynamic Param + JSON)",
    rawRequest: buildHttpReq("GET", "/users/42"),
  },
  {
    id: "users_post",
    scenario: "3. POST /users (JSON + Schema Validation)",
    rawRequest: buildHttpReq("POST", "/users", POST_BODY),
  },
  {
    id: "search",
    scenario: "4. GET /search (Query Parsing + JSON)",
    rawRequest: buildHttpReq("GET", "/search?q=barejs&page=2&sort=desc"),
  },
];

function startServer(fw: FrameworkId): void {
  let stopFn: () => void;
  let port: number;

  if (fw === "barejs") {
    const app = new BareJS()
      .get("/ping", () => "pong")
      .get("/users/:id", (ctx: Context) => ctx.json({ id: ctx.params.id, ok: true }))
      .post(
        "/users",
        { body: Type.Object({ name: Type.String(), age: Type.Number() }) },
        (ctx: Context) => ctx.json({ ok: true, name: ctx.body.name, age: ctx.body.age })
      )
      .get("/search", (ctx: Context) =>
        ctx.json({ q: ctx.query.q, page: ctx.query.page, sort: ctx.query.sort })
      );
    const server = app.listen(0, "127.0.0.1");
    port = server.port;
    stopFn = () => server.stop(true);
  } else if (fw === "elysia") {
    const app = new Elysia()
      .get("/ping", () => "pong")
      .get("/users/:id", ({ params }) => ({ id: params.id, ok: true }))
      .post(
        "/users",
        ({ body }) => ({ ok: true, name: body.name, age: body.age }),
        { body: t.Object({ name: t.String(), age: t.Number() }) }
      )
      .get("/search", ({ query }) => ({ q: query.q, page: query.page, sort: query.sort }));
    app.listen({ port: 0, hostname: "127.0.0.1" });
    if (!app.server || !app.server.port) {
      throw new Error("Elysia failed to bind port 0");
    }
    port = app.server.port;
    stopFn = () => {
      app.stop(true);
    };
  } else {
    const app = new Hono()
      .get("/ping", (c) => c.text("pong"))
      .get("/users/:id", (c) => c.json({ id: c.req.param("id"), ok: true }))
      .post("/users", async (c) => {
        const body = await c.req.json();
        if (typeof body?.name !== "string" || typeof body?.age !== "number") {
          return c.json({ error: "Invalid" }, 400);
        }
        return c.json({ ok: true, name: body.name, age: body.age });
      })
      .get("/search", (c) =>
        c.json({
          q: c.req.query("q"),
          page: c.req.query("page"),
          sort: c.req.query("sort"),
        })
      );
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    port = server.port ?? 0;
    stopFn = () => {
      server.stop(true);
    };
  }

  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`${fw} returned invalid port: ${port}`);
  }

  const shutdown = () => {
    try {
      stopFn();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  process.stdout.write(`PORT=${port}\n`);
}

async function readPort(proc: Bun.Subprocess<"ignore", "pipe", "inherit">, fw: FrameworkId): Promise<number> {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const timeoutPromise = new Promise<never>((_, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out waiting for ${fw} server port`)), 10_000);
    if (typeof (t as any).unref === "function") (t as any).unref();
  });

  const readPromise = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        throw new Error(`${fw} subprocess exited before printing PORT= (output: ${JSON.stringify(buf)})`);
      }
      buf += decoder.decode(value, { stream: true });
      const match = /PORT=(\d+)/.exec(buf);
      if (match) {
        return Number(match[1]);
      }
    }
  })();

  try {
    return await Promise.race([readPromise, timeoutPromise]);
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

async function verifyPreFlight(port: number, label: string): Promise<void> {
  const base = `http://127.0.0.1:${port}`;

  const pingRes = await fetch(`${base}/ping`);
  const pingText = await pingRes.text();
  if (pingRes.status !== 200 || pingText !== "pong") {
    throw new Error(`${label} GET /ping failed: status=${pingRes.status} body=${JSON.stringify(pingText)}`);
  }

  const userRes = await fetch(`${base}/users/42`);
  const userJson: any = await userRes.json();
  if (userRes.status !== 200 || userJson?.id !== "42" || userJson?.ok !== true) {
    throw new Error(`${label} GET /users/42 failed: status=${userRes.status} body=${JSON.stringify(userJson)}`);
  }

  const postRes = await fetch(`${base}/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: POST_BODY,
  });
  const postJson: any = await postRes.json();
  if (postRes.status !== 200 || postJson?.ok !== true || postJson?.name !== "Alice" || postJson?.age !== 25) {
    throw new Error(`${label} POST /users failed: status=${postRes.status} body=${JSON.stringify(postJson)}`);
  }

  const badRes = await fetch(`${base}/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Alice", age: "bad" }),
  });
  await badRes.text();
  if (badRes.status !== 400 && badRes.status !== 422) {
    throw new Error(`${label} invalid POST /users expected 400/422, got ${badRes.status}`);
  }

  const searchRes = await fetch(`${base}/search?q=barejs&page=2&sort=desc`);
  const searchJson: any = await searchRes.json();
  if (
    searchRes.status !== 200 ||
    searchJson?.q !== "barejs" ||
    searchJson?.page !== "2" ||
    searchJson?.sort !== "desc"
  ) {
    throw new Error(`${label} GET /search failed: status=${searchRes.status} body=${JSON.stringify(searchJson)}`);
  }
}

function findHeaderEnd(buf: Uint8Array, len: number): number {
  for (let i = 0; i <= len - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return i + 4;
    }
  }
  return -1;
}

async function runHttpLoad(
  port: number,
  rawReq: Uint8Array,
  label: string,
  scenario: string
): Promise<{ rps: number; avg: number; p99: number }> {
  let measuring = false;
  let stopped = false;
  let okCount = 0;
  let errCount = 0;

  const samples = new Float64Array(MAX_SAMPLES);
  let sampleIdx = 0;
  let sampleTotal = 0;

  const sockets: any[] = [];
  let closedCount = 0;
  let resolveDone!: () => void;
  const allDone = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  for (let c = 0; c < CONNS; c++) {
    let acc = new Uint8Array(4096);
    let accLen = 0;
    let reqStartNs = 0;
    let inFlight = false;

    const sock = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(s) {
          inFlight = true;
          reqStartNs = Bun.nanoseconds();
          s.write(rawReq);
        },
        data(s, chunk) {
          if (accLen + chunk.byteLength > acc.byteLength) {
            const next = new Uint8Array(Math.max(acc.byteLength * 2, accLen + chunk.byteLength));
            next.set(acc.subarray(0, accLen));
            acc = next;
          }
          acc.set(chunk, accLen);
          accLen += chunk.byteLength;

          let completedResponse = false;
          while (accLen > 0) {
            const headerEnd = findHeaderEnd(acc, accLen);
            if (headerEnd === -1) break;

            const hdrStr = headerDecoder.decode(acc.subarray(0, headerEnd));
            const lenMatch = /content-length:\s*(\d+)/i.exec(hdrStr);
            const bodyLen = lenMatch ? Number(lenMatch[1]) : 0;
            const msgEnd = headerEnd + bodyLen;
            if (accLen < msgEnd) break;

            const is200 =
              headerEnd >= 12 && acc[9] === 50 && acc[10] === 48 && acc[11] === 48; // "200"

            if (measuring) {
              if (is200) {
                okCount++;
                if (inFlight) {
                  const latNs = Bun.nanoseconds() - reqStartNs;
                  sampleTotal++;
                  if (sampleIdx < MAX_SAMPLES) {
                    samples[sampleIdx++] = latNs;
                  } else {
                    const j = Math.floor(Math.random() * sampleTotal);
                    if (j < MAX_SAMPLES) samples[j] = latNs;
                  }
                }
              } else {
                errCount++;
              }
            }

            if (msgEnd < accLen) {
              acc.copyWithin(0, msgEnd, accLen);
            }
            accLen -= msgEnd;
            inFlight = false;
            completedResponse = true;
          }

          if (stopped) {
            s.end();
            return;
          }

          if (completedResponse && !inFlight) {
            inFlight = true;
            reqStartNs = Bun.nanoseconds();
            s.write(rawReq);
          }
        },
        close() {
          if (++closedCount === CONNS) resolveDone();
        },
        error() {
          errCount++;
        },
      },
    });
    sockets.push(sock);
  }

  await Bun.sleep(WARMUP_MS);
  measuring = true;
  const t0 = Bun.nanoseconds();
  await Bun.sleep(MEASURE_MS);
  const elapsedSec = (Bun.nanoseconds() - t0) / 1e9;
  measuring = false;
  stopped = true;

  await Promise.race([allDone, Bun.sleep(1000)]);
  for (const s of sockets) {
    try {
      s.end();
    } catch {}
  }

  if (errCount > 0) {
    throw new Error(`${label} ${scenario} encountered ${errCount} HTTP/socket error(s)`);
  }
  if (okCount === 0) {
    throw new Error(`${label} ${scenario} recorded 0 successful responses`);
  }

  const used = samples.subarray(0, sampleIdx).slice().sort();
  let sum = 0;
  for (let i = 0; i < used.length; i++) sum += used[i]!;
  const avg = used.length ? sum / used.length : 0;
  const p99 = used.length
    ? used[Math.min(used.length - 1, Math.floor(used.length * 0.99))]!
    : 0;

  return {
    rps: Math.round(okCount / elapsedSec),
    avg,
    p99,
  };
}

function fmtNs(ns: number): string {
  if (ns >= 1_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`;
  if (ns >= 1_000) return `${(ns / 1_000).toFixed(1)} µs`;
  return `${Math.round(ns)} ns`;
}

async function runOrchestrator(): Promise<void> {
  console.log(
    `🚀 End-to-End HTTP Bun.serve Benchmark (${CONNS} keep-alive conns, ${WARMUP_MS}ms warmup, ${MEASURE_MS}ms measure, isolated subprocesses)\n`
  );

  const resultsByScenario = new Map<string, BenchMetric[]>();
  for (const ep of ENDPOINTS) {
    resultsByScenario.set(ep.scenario, []);
  }

  for (const fw of FRAMEWORKS) {
    const proc = Bun.spawn([process.execPath, "run", import.meta.path, "--server", fw.id], {
      env: { ...process.env, NODE_ENV: "production" },
      stdout: "pipe",
      stderr: "inherit",
    });

    try {
      const port = await readPort(proc, fw.id);
      await verifyPreFlight(port, fw.label);
      console.log(`▸ ${fw.label} (pid=${proc.pid}, port=${port}) — pre-flight OK`);

      for (const ep of ENDPOINTS) {
        const res = await runHttpLoad(port, ep.rawRequest, fw.label, ep.scenario);
        resultsByScenario.get(ep.scenario)!.push({
          name: fw.label,
          rps: res.rps,
          avg: res.avg,
          p99: res.p99,
        });
        console.log(
          `  ${ep.scenario.padEnd(44)} ${res.rps.toLocaleString().padStart(9)} req/s  (avg ${fmtNs(res.avg)}, p99 ${fmtNs(res.p99)})`
        );
      }
      console.log("");
    } finally {
      try {
        proc.kill();
      } catch {}
      await Promise.race([proc.exited, Bun.sleep(2000)]);
    }
  }

  const output = ENDPOINTS.map((ep) => ({
    scenario: ep.scenario,
    results: resultsByScenario.get(ep.scenario)!,
  }));

  writeFileSync("http-bun-result.json", JSON.stringify(output, null, 2));
  console.log("✅ http-bun-result.json generated with 0 errors across all runs.");
}

const serverArgIdx = process.argv.indexOf("--server");
if (serverArgIdx !== -1) {
  const fw = process.argv[serverArgIdx + 1] as FrameworkId | undefined;
  if (fw !== "barejs" && fw !== "elysia" && fw !== "hono") {
    console.error(`Invalid --server argument: ${fw}`);
    process.exit(1);
  }
  startServer(fw);
} else {
  await runOrchestrator();
}
