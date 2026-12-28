import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { BareJS } from '../src/core/bare';
import { parseOpenAISSE } from '../src/utils/ai';
import { anthropicModel, createAgent, openaiModel, type AgentModel } from '../src/utils/agent';
import { mcp } from '../src/utils/mcp';
import { createMemory, storeMemoryDriver } from '../src/utils/memory';
import { devtools } from '../src/utils/devtools';
import { logger } from '../src/utils/logger';
import { metrics } from '../src/utils/metrics';
import { generateOpenAPISpec } from '../src/utils/openapi';
import { createOtlpExporter } from '../src/utils/otel';
import { tracing } from '../src/utils/tracing';
import { createQueue } from '../src/utils/queue';
import { memoryStore, sqliteStore, toIdempotencyStore, type BareStore } from '../src/utils/store';
import { sendWebhook } from '../src/utils/webhooks';
import { defineWorkflow } from '../src/utils/workflow';

describe('Phase 14 Squad 6: Exhaustive Audit Regression Suite (23 Findings)', () => {
  // ── 1. ai.ts (1) ──────────────────────────────────────────────────────────
  describe('1. ai.ts — parseOpenAISSE per-stream TextDecoder, EOF flush & trailing line', () => {
    test('isolates concurrent streams with split multi-byte UTF-8 and processes trailing data line without newline', async () => {
      const enc = new TextEncoder();
      const s1Full = enc.encode('data: {"choices":[{"delta":{"content":"ກາເຟ🚀"}}]}\n');
      const s2Full = enc.encode('data: {"choices":[{"delta":{"content":"ສະບາຍດີ✨"}}]}'); // no trailing newline!

      // Split right inside multi-byte UTF-8 characters
      const splitIdx1 = s1Full.indexOf(0xe0); // start of Lao char
      const splitIdx2 = s2Full.indexOf(0xe0);

      const makeStream = (bytes: Uint8Array, splitAt: number, delayMs: number) =>
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(bytes.slice(0, splitAt + 1)); // incomplete UTF-8 byte sequence
            await new Promise((r) => setTimeout(r, delayMs));
            controller.enqueue(bytes.slice(splitAt + 1));
            controller.close();
          }
        });

      const collect = async (s: ReadableStream<Uint8Array>) => {
        const out: string[] = [];
        for await (const c of parseOpenAISSE(s)) {
          if (c.text) out.push(c.text);
        }
        return out.join('');
      };

      const [r1, r2] = await Promise.all([
        collect(makeStream(s1Full, splitIdx1, 15)),
        collect(makeStream(s2Full, splitIdx2, 5))
      ]);

      expect(r1).toBe('ກາເຟ🚀');
      expect(r2).toBe('ສະບາຍດີ✨');
    });
  });

  // ── 2. agent.ts (2) ───────────────────────────────────────────────────────
  describe('2. agent.ts — deep prototype sanitization & unique workflow tool step IDs', () => {
    test('strips __proto__/constructor/prototype via reviver and drops raw objects beyond depth 16', async () => {
      // Build 20-level nested JSON string with prototype-polluting keys at depth 20
      let deepJson = '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","leaf":"ok"}';
      for (let i = 0; i < 20; i++) deepJson = `{"n":${deepJson}}`;

      const oa = openaiModel({
        apiKey: 'test',
        model: 'gpt-4o',
        fetchImpl: (async () =>
          Response.json({
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: deepJson } }]
                }
              }
            ]
          })) as any
      });
      const oaRes = await oa.generate({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
      let cur: any = oaRes.toolCalls[0]!.arguments;
      let depthReached = 0;
      while (cur && typeof cur === 'object' && 'n' in cur) {
        cur = cur.n;
        depthReached++;
      }
      expect(depthReached).toBeLessThanOrEqual(16);
      expect(cur).toBeDefined();
      expect(Object.hasOwn(cur, '__proto__')).toBe(false);
      expect(Object.hasOwn(cur, 'constructor')).toBe(false);

      // Also test object input via anthropicModel (depth > 16 raw object with __proto__)
      let deepObj: Record<string, any> = JSON.parse('{"__proto__":{"p":1},"constructor":"x","ok":1}');
      for (let i = 0; i < 20; i++) deepObj = { n: deepObj };
      const an = anthropicModel({
        apiKey: 'test',
        model: 'claude',
        fetchImpl: (async () =>
          Response.json({
            content: [{ type: 'tool_use', id: 'tu1', name: 't', input: deepObj }]
          })) as any
      });
      const anRes = await an.generate({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
      let acur: any = anRes.toolCalls[0]!.arguments;
      let aDepth = 0;
      while (acur && typeof acur === 'object' && 'n' in acur) {
        acur = acur.n;
        aDepth++;
      }
      expect(aDepth).toBeLessThanOrEqual(16);
      expect(Object.hasOwn(acur, '__proto__')).toBe(false);
      expect(({} as any).polluted).toBeUndefined();
    });

    test('asWorkflow includes call array index in tool step IDs so duplicate toolCall.id values execute independently', async () => {
      let modelCalls = 0;
      const executed: number[] = [];
      const model: AgentModel = {
        async generate() {
          modelCalls++;
          if (modelCalls === 1) {
            return {
              text: '',
              toolCalls: [
                { id: 'dup-id', name: 'record', arguments: { v: 1 } },
                { id: 'dup-id', name: 'record', arguments: { v: 2 } }
              ]
            };
          }
          return { text: 'all done', toolCalls: [] };
        }
      };

      const agent = createAgent({
        model,
        tools: [
          {
            name: 'record',
            description: 'record value',
            inputSchema: { type: 'object', properties: { v: { type: 'number' } } },
            execute: (args) => {
              executed.push(args.v);
              return `val:${args.v}`;
            }
          }
        ]
      });

      const wf = agent.asWorkflow('dup-tool-wf');
      const run = await wf.start({ input: 'go' }, { runId: 'r1' });
      expect(run.status).toBe('completed');
      expect(executed).toEqual([1, 2]);
      expect(Object.keys(run.steps)).toContain('tool:1:0:dup-id');
      expect(Object.keys(run.steps)).toContain('tool:1:1:dup-id');
      expect((run.steps['tool:1:0:dup-id'] as any).value).toBe('val:1');
      expect((run.steps['tool:1:1:dup-id'] as any).value).toBe('val:2');
    });
  });

  // ── 3. mcp.ts (3) ─────────────────────────────────────────────────────────
  describe('3. mcp.ts — path param traversal/shadowing, excludedPrefixes normalization & wildcard /*', () => {
    const rpcCall = async (app: BareJS, method: string, params?: any) =>
      (
        await app.fetch(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
          })
        )
      ).json() as Promise<any>;

    test('normalizes trailing slashes in exclude prefixes, blocks dot-segment traversal & route shadowing, and supports /* wildcards', async () => {
      const app = new BareJS()
        .get('/admin/panel', () => ({ secret: 'admin-panel' }))
        .get('/users/admin', () => ({ secret: 'static-admin' }))
        .get('/users/me', () => ({ secret: 'static-me' }))
        .get('/users/:id', (ctx) => ({ userId: ctx.params.id }))
        .get('/files/secret', () => ({ secret: 'file-secret' }))
        .get('/files/*', (ctx) => ({ file: ctx.params['*'] ?? ctx.params.wildcard ?? ctx.url.pathname }))
        .use(
          mcp({
            exclude: ['/admin/', '/users/admin/', '/files/secret/']
          })
        );

      // 1. Excluded prefixes with trailing slash are properly normalized & hidden from tools/list
      const listed = await rpcCall(app, 'tools/list');
      const toolNames = listed.result.tools.map((t: any) => t.name);
      expect(toolNames).not.toContain('get_admin_panel');
      expect(toolNames).not.toContain('get_users_admin');
      expect(toolNames).not.toContain('get_files_secret');
      expect(toolNames).toContain('get_users_by_id');
      expect(toolNames).toContain('get_files_wildcard');

      // 2. Dot-segment & traversal values in :id are rejected
      for (const badId of ['.', '..', 'a/b', 'a\\b', 'x\0y', '%2e%2e', '%2fadmin']) {
        const res = await rpcCall(app, 'tools/call', { name: 'get_users_by_id', arguments: { id: badId } });
        expect(res.error?.code).toBe(-32602);
      }

      // 3. Shadowing excluded static route (/users/admin) or higher-priority static route (/users/me) via :id is rejected
      const shadowExcluded = await rpcCall(app, 'tools/call', { name: 'get_users_by_id', arguments: { id: 'admin' } });
      expect(shadowExcluded.error?.code).toBe(-32602);

      const shadowStatic = await rpcCall(app, 'tools/call', { name: 'get_users_by_id', arguments: { id: 'me' } });
      expect(shadowStatic.error?.code).toBe(-32602);

      // Legitimate :id still works
      const goodUser = await rpcCall(app, 'tools/call', { name: 'get_users_by_id', arguments: { id: 'alice-42' } });
      expect(goodUser.result?.isError).toBe(false);
      expect(JSON.parse(goodUser.result.content[0].text)).toEqual({ userId: 'alice-42' });

      // 4. Wildcard /* substitution works for multi-segment values, rejects traversal & shadowing
      const goodWild = await rpcCall(app, 'tools/call', {
        name: 'get_files_wildcard',
        arguments: { wildcard: 'docs/guide/intro.md' }
      });
      expect(goodWild.result?.isError).toBe(false);
      expect(JSON.parse(goodWild.result.content[0].text).file).toContain('docs/guide/intro.md');

      const badWildTraversal = await rpcCall(app, 'tools/call', {
        name: 'get_files_wildcard',
        arguments: { wildcard: 'docs/../admin/panel' }
      });
      expect(badWildTraversal.error?.code).toBe(-32602);

      const badWildShadow = await rpcCall(app, 'tools/call', {
        name: 'get_files_wildcard',
        arguments: { wildcard: 'secret' }
      });
      expect(badWildShadow.error?.code).toBe(-32602);
    });
  });

  // ── 4. memory.ts (4) ──────────────────────────────────────────────────────
  describe('4. memory.ts — withLock unhandled rejection, list() race, sanitizeMeta depth > 8 & non-array tags', () => {
    test('withLock does not emit unhandledRejection when backing store fails and caller catches', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const failingStore: BareStore = {
          async get() {
            throw new Error('store read boom');
          },
          async set() {},
          async del() {},
          async incr() {
            return { count: 1, resetAt: Date.now() + 1000 };
          }
        };
        const drv = storeMemoryDriver(failingStore);
        let caught = false;
        try {
          await drv.put({
            id: 'm1',
            tenantId: 't',
            userId: 'u',
            namespace: 'default',
            content: 'hello',
            tags: [],
            links: [],
            createdAt: Date.now(),
            updatedAt: Date.now()
          });
        } catch (err: any) {
          caught = err?.message === 'store read boom';
        }
        await new Promise((r) => setTimeout(r, 25));
        expect(caught).toBe(true);
        expect(unhandled.length).toBe(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    test('storeMemoryDriver.list() re-verifies stale IDs inside lock before pruning so concurrent put() is not lost', async () => {
      const backing = memoryStore();
      const scope = { tenantId: 't1', userId: 'u1', namespace: 'default' };
      const idxKey = 'mem:t1:u1:default:idx';
      const recKey = 'mem:t1:u1:default:r:revived';

      // Seed index with 'revived' while record is initially missing
      await backing.set(idxKey, ['revived']);

      let recordGetCount = 0;
      const racingStore: BareStore = {
        async get<T>(k: string): Promise<T | undefined> {
          if (k === recKey) {
            recordGetCount++;
            if (recordGetCount === 1) {
              // Simulate a concurrent put() reviving the record right after list()'s unlocked scan sees undefined!
              await backing.set(recKey, {
                id: 'revived',
                ...scope,
                content: 'freshly written',
                tags: [],
                links: [],
                createdAt: Date.now(),
                updatedAt: Date.now()
              });
              return undefined;
            }
          }
          return backing.get<T>(k);
        },
        set: (k, v, ttl) => backing.set(k, v, ttl),
        del: (k) => backing.del(k),
        incr: (k, ttl) => backing.incr(k, ttl)
      };

      const drv = storeMemoryDriver(racingStore);
      await drv.list(scope);

      // Because list() re-checked recKey inside withLock and found the revived record, 'revived' MUST remain in idx!
      const idxAfter = await backing.get<string[]>(idxKey);
      expect(idxAfter).toContain('revived');
    });

    test('sanitizeMeta drops raw objects past depth 8 and search() safely handles non-array opts.tags', async () => {
      const mem = createMemory();
      const scope = { tenantId: 't', userId: 'u' };

      // Build depth-12 metadata with prototype pollution at leaf
      let deepMeta: Record<string, any> = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","secret":1}');
      for (let i = 0; i < 12; i++) deepMeta = { level: deepMeta };

      const saved = await mem.save(scope, { content: 'Lao espresso roast', tags: ['coffee', 'morning'], metadata: deepMeta });
      let cur: any = saved.metadata;
      let d = 0;
      while (cur && typeof cur === 'object' && 'level' in cur) {
        cur = cur.level;
        d++;
      }
      expect(d).toBeLessThanOrEqual(8);
      expect(Object.hasOwn(cur, '__proto__')).toBe(false);
      expect(Object.hasOwn(cur, 'constructor')).toBe(false);

      // Single string tag coerced safely (no TypeError)
      const byString = await mem.search(scope, 'espresso', { tags: 'coffee' as any });
      expect(byString.length).toBe(1);
      const byWrongString = await mem.search(scope, 'espresso', { tags: 'tea' as any });
      expect(byWrongString.length).toBe(0);
      // Non-string/non-array ignored safely (no TypeError)
      const byNum = await mem.search(scope, 'espresso', { tags: 42 as any });
      expect(byNum.length).toBe(1);
    });
  });

  // ── 5. devtools.ts (2) ────────────────────────────────────────────────────
  describe('5. devtools.ts — replay dot-segment resolution & CSRF same-origin guard', () => {
    test('blocks /x/../__bare/api/clear replay traversal and blocks cross-site/mismatched Origin CSRF with 403', async () => {
      const app = new BareJS()
        .use(devtools({ enabled: true, path: '/__bare' }))
        .get('/ping', () => 'pong');

      // Dot-segment traversal targeting DevTools blocked with 400
      const traversal = await app.request('/__bare/api/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'POST', path: '/x/../__bare/api/clear' })
      });
      expect(traversal.status).toBe(400);

      // CSRF: Sec-Fetch-Site: cross-site blocked with 403 on both /api/clear and /api/replay
      const clearCrossSite = await app.request('/__bare/api/clear', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site' }
      });
      expect(clearCrossSite.status).toBe(403);

      const replayCrossSite = await app.request('/__bare/api/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
        body: JSON.stringify({ method: 'GET', path: '/ping' })
      });
      expect(replayCrossSite.status).toBe(403);

      // CSRF: mismatched Origin or null Origin blocked with 403
      const clearBadOrigin = await app.request('/__bare/api/clear', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' }
      });
      expect(clearBadOrigin.status).toBe(403);

      const replayNullOrigin = await app.request('/__bare/api/replay', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: 'null' },
        body: JSON.stringify({ method: 'GET', path: '/ping' })
      });
      expect(replayNullOrigin.status).toBe(403);

      // Same-origin request succeeds
      const clearSameOrigin = await app.request('/__bare/api/clear', {
        method: 'POST',
        headers: { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' }
      });
      expect(clearSameOrigin.status).toBe(200);
    });
  });

  // ── 6. logger.ts (1) ──────────────────────────────────────────────────────
  describe('6. logger.ts — strips C0/C1 control characters (\\x9b CSI) in pretty console output', () => {
    test('strips 8-bit C1 CSI (\\x9b) and C0 control chars from path and reqId', async () => {
      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: any[]) => logs.push(args.join(' '));
      try {
        const mw = logger({ format: 'pretty' });
        const fakeCtx: any = {
          req: { method: 'GET', url: 'http://localhost/hello\x9b31m\x1b[2J\r\nworld' },
          requestId: '\x9b31mabc12345',
          setHeader: () => {}
        };
        await mw(fakeCtx, () => {});
      } finally {
        console.log = origLog;
      }
      expect(logs.length).toBe(1);
      expect(logs[0]).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      expect(logs[0]).toContain('/hello31m[2Jworld');
      expect(logs[0]).toContain('[31mabc12]');
    });
  });

  // ── 7. metrics.ts (3) ─────────────────────────────────────────────────────
  describe('7. metrics.ts — numeric labels, Prometheus sanitization/HELP escaping & WeakSet inFlight', () => {
    test('supports numeric label values, sanitizes metric/label names & HELP text, sorts labels deterministically, and guards inFlight via WeakSet', async () => {
      const m = metrics({ prefix: 'app_' });
      const app = new BareJS();

      // Register an early onRequest hook BEFORE metrics() that short-circuits /early
      app.onRequest((req: Request) => {
        if (new URL(req.url).pathname === '/early') {
          return new Response('blocked early', { status: 403 });
        }
      });

      app.use(m);

      let releaseSlow!: () => void;
      const slowStarted = new Promise<void>((r) => {
        app.get('/slow', async () => {
          r();
          await new Promise<void>((res) => {
            releaseSlow = res;
          });
          return 'done';
        });
      });

      // Custom metrics: numeric labels + unsorted keys + injection attempts in name/label/HELP
      m.incCounter('orders\n# TYPE fake counter', 'Count of\n# TYPE injected\rorders', { z: 2, a: 'one' }, 1);
      m.incCounter('orders\n# TYPE fake counter', 'ignored', { a: 'one', z: 2 }, 3);
      m.setGauge('1bad-gauge', 'Line1\nLine2\rLine3', 42, { 'bad-key}': 99, ok: 'v' });

      // Start an in-flight slow request
      const slowPromise = app.request('/slow');
      await slowStarted;

      // Trigger /early which short-circuits BEFORE metrics's onRequest runs, while onResponse may still run
      const earlyRes = await app.request('/early');
      expect(earlyRes.status).toBe(403);

      // inFlight MUST still be 1 (not decremented to 0 by /early!)
      const midMetrics = await (await app.request('/metrics')).text();
      expect(midMetrics).toContain('app_http_requests_in_flight 1');

      // Finish slow request -> inFlight drops back to 0
      releaseSlow();
      await slowPromise;

      const body = await (await app.request('/metrics')).text();
      expect(body).toContain('app_http_requests_in_flight 0');
      // Deterministic sorted labels merged both incCounter calls (1 + 3 = 4)
      expect(body).toContain('{a="one",z="2"} 4');
      // No unescaped newline injection in HELP or metric names
      expect(body).not.toContain('\n# TYPE fake counter');
      expect(body).not.toContain('\n# TYPE injected');
      expect(body).toContain('Count of\\n# TYPE injected\\\\rorders');
      expect(body).toContain('app_1bad_gauge{bad_key_="99",ok="v"} 42');
      expect(body).toContain('Line1\\nLine2\\\\rLine3');
    });
  });

  // ── 8. openapi.ts (1) ─────────────────────────────────────────────────────
  describe('8. openapi.ts — segment-leading :paramName extraction', () => {
    test('does not emit bogus params from colons inside {...} constraints or static custom verbs', () => {
      const spec = generateOpenAPISpec([
        { method: 'GET', path: '/items/:id{foo:bar}', handlers: [] },
        { method: 'POST', path: '/v1/users:batchGet', handlers: [] },
        { method: 'GET', path: '/a/:x{[0-9]+}/:y?', handlers: [] }
      ]);

      expect(spec.paths['/items/{id}']).toBeDefined();
      const itemParams = spec.paths['/items/{id}'].get.parameters;
      expect(itemParams.map((p: any) => p.name)).toEqual(['id']);

      expect(spec.paths['/v1/users:batchGet']).toBeDefined();
      expect(spec.paths['/v1/users:batchGet'].post.parameters).toBeUndefined();

      expect(spec.paths['/a/{x}/{y}']).toBeDefined();
      expect(spec.paths['/a/{x}/{y}'].get.parameters.map((p: any) => p.name)).toEqual(['x', 'y']);
    });
  });

  // ── 9. otel.ts (1) ────────────────────────────────────────────────────────
  describe('9. otel.ts — record-time endTimeMs capture & exact BigInt nanosecond math', () => {
    test('captures endTimeMs at record() time and avoids IEEE-754 precision loss', async () => {
      let exported: any = null;
      const exporter = createOtlpExporter({
        url: 'https://otlp.example/v1/traces',
        flushIntervalMs: 0,
        batchSize: 10,
        fetchImpl: (async (_u: any, init: any) => {
          exported = JSON.parse(String(init.body));
          return new Response(null, { status: 200 });
        }) as any
      });

      const beforeRecord = Date.now();
      const durationMs = 12.345;
      exporter.record({
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
        method: 'GET',
        path: '/test',
        status: 200,
        durationMs
      });
      const afterRecord = Date.now();

      // Wait 60ms before flushing to verify timestamp was captured at record() time, NOT flush() time
      await new Promise((r) => setTimeout(r, 60));
      const beforeFlush = Date.now();
      await exporter.flush();

      const span = exported.resourceSpans[0].scopeSpans[0].spans[0];
      const startNs = BigInt(span.startTimeUnixNano);
      const endNs = BigInt(span.endTimeUnixNano);

      // Exact BigInt nanosecond difference with zero float drift
      expect(endNs - startNs).toBe(BigInt(Math.round(durationMs * 1_000_000)));
      // endNs reflects record() time, strictly before beforeFlush
      expect(endNs).toBeGreaterThanOrEqual(BigInt(beforeRecord) * 1_000_000n);
      expect(endNs).toBeLessThanOrEqual(BigInt(afterRecord) * 1_000_000n);
      expect(endNs).toBeLessThan(BigInt(beforeFlush) * 1_000_000n);
    });
  });

  // ── 10. tracing.ts (2) ────────────────────────────────────────────────────
  describe('10. tracing.ts — W3C all-zero traceparent rejection & onSpan try/catch', () => {
    test('rejects entire traceparent when trace-id or parent-id is all zeros and isolates throwing onSpan()', async () => {
      const spans: any[] = [];
      const app1 = new BareJS()
        .use(tracing({ onSpan: (s) => spans.push(s) }))
        .get('/ok', () => ({ ok: true }));

      // Case A: all-zero trace-id with non-zero parent-id & flags 00 -> entire header rejected (fresh traceId, no parent, flags 01)
      const rA = await app1.request('/ok', {
        headers: { traceparent: '00-00000000000000000000000000000000-1234567890abcdef-00' }
      });
      expect(rA.status).toBe(200);
      expect(spans[0].traceId).not.toBe('00000000000000000000000000000000');
      expect(spans[0].parentSpanId).toBeUndefined();
      expect(spans[0].traceparent.endsWith('-01')).toBe(true);

      // Case B: valid trace-id with all-zero parent-id & flags 00 -> entire header rejected!
      const validTid = '4bf92f3577b34da6a3ce929d0e0e4736';
      const rB = await app1.request('/ok', {
        headers: { traceparent: `00-${validTid}-0000000000000000-00` }
      });
      expect(rB.status).toBe(200);
      expect(spans[1].traceId).not.toBe(validTid);
      expect(spans[1].parentSpanId).toBeUndefined();
      expect(spans[1].traceparent.endsWith('-01')).toBe(true);

      // Case C: throwing onSpan() must NOT turn 200 into 500
      const app2 = new BareJS()
        .use(
          tracing({
            onSpan: () => {
              throw new Error('telemetry exporter crashed');
            }
          })
        )
        .get('/ok', () => ({ ok: true }));

      const rC = await app2.request('/ok');
      expect(rC.status).toBe(200);
      expect(await rC.json()).toEqual({ ok: true });
    });
  });

  // ── 11. queue.ts (3) ──────────────────────────────────────────────────────
  describe('11. queue.ts — restore deadLetters order, retryDeadLetter guards & sequential stop() persist', () => {
    test('restore() preserves deadLetters when delayed jobs exist, retryDeadLetter enforces stopped/maxQueueSize/strict id, and stop() awaits final persist', async () => {
      const store = memoryStore();
      const key = 'test:q:restore';

      // Pre-populate store with both a future delayed job AND a dead-letter job
      await store.set(key, {
        pending: [],
        delayed: [
          {
            job: { id: 'del-1', name: 'work', payload: 1, attempts: 0, maxRetries: 0, createdAt: Date.now() },
            runAt: Date.now() + 5000
          }
        ],
        deadLetters: [
          { id: 'dl-1', name: 'work', payload: 'a', attempts: 1, maxRetries: 0, createdAt: Date.now(), error: 'fail', failedAt: Date.now() },
          { id: 'dl-2', name: 'work', payload: 'b', attempts: 1, maxRetries: 0, createdAt: Date.now(), error: 'fail', failedAt: Date.now() }
        ]
      });

      const q = createQueue({ store, storeKey: key, maxQueueSize: 2, retries: 0 });
      const count = await q.restore();
      expect(count).toBe(3);
      expect(q.deadLetter().length).toBe(2);

      // Wait briefly and check store was NOT wiped of deadLetters by delayed restore!
      await new Promise((r) => setTimeout(r, 15));
      const snapAfterRestore = await store.get<any>(key);
      expect(snapAfterRestore.deadLetters.length).toBe(2);

      // Strict id === "" must NOT match non-empty dead-letter IDs
      expect(q.retryDeadLetter('')).toBe(0);
      expect(q.deadLetter().length).toBe(2);

      // Register handler before retrying so retried job is processed instead of immediately re-DLQ'd
      const processed: string[] = [];
      q.process('work', (_payload, job) => {
        processed.push(job.id);
      });

      // maxQueueSize = 2 and 1 delayed timer exists, so retryDeadLetter() can only move 1 job (not 2)
      expect(q.retryDeadLetter()).toBe(1);
      expect(q.deadLetter().length).toBe(1);
      await new Promise((r) => setTimeout(r, 15));
      expect(processed.length).toBe(1);

      // Stopped queue refuses retryDeadLetter()
      await q.stop();
      expect(q.retryDeadLetter()).toBe(0);

      // Verify sequential persistChain and await inside stop() with an intentionally slow store.set()
      let setResolved = false;
      let writes = 0;
      const slowStore: BareStore = {
        async get() {
          return undefined;
        },
        async set() {
          writes++;
          await new Promise((r) => setTimeout(r, 30));
          setResolved = true;
        },
        async del() {},
        async incr() {
          return { count: 1, resetAt: Date.now() + 1000 };
        }
      };

      const q2 = createQueue({ store: slowStore, storeKey: 'slow:q' });
      q2.enqueue('job', { x: 1 });
      setResolved = false;
      await q2.stop();
      expect(setResolved).toBe(true);
      expect(writes).toBeGreaterThanOrEqual(2);
    });
  });

  // ── 12. store.ts (2) ──────────────────────────────────────────────────────
  describe('12. store.ts — toIdempotencyStore data namespace separation & sqliteStore undefined handling', () => {
    test('separates idem:data namespace from idem:lock/idem:owner and sqliteStore handles undefined cleanly', async () => {
      const mem = memoryStore();
      const idem = toIdempotencyStore(mem);

      // Storing cached response for key "lock:pay-1" must NOT collide with acquiring lock for "pay-1"
      await idem.set(
        'lock:pay-1',
        { status: 200, headers: [['content-type', 'application/json']], body: '{"ok":true}' },
        60_000
      );
      const token = await idem.acquireToken!('pay-1', 30_000);
      expect(token).toBeTruthy();

      const cached = await idem.get('lock:pay-1');
      expect(cached?.status).toBe(200);

      await idem.release('pay-1', token!);
      // Releasing lock for "pay-1" must NOT delete cached data for "lock:pay-1"
      expect((await idem.get('lock:pay-1'))?.status).toBe(200);

      // sqliteStore.set(key, undefined) must not throw NOT NULL constraint failed
      const db = new Database(':memory:');
      const sq = sqliteStore(db);
      await expect(sq.set('undef-key', undefined)).resolves.toBeUndefined();
      expect(await sq.get('undef-key')).toBeNull();
      sq.close?.();
    });
  });

  // ── 13. webhooks.ts (1) ───────────────────────────────────────────────────
  describe('13. webhooks.ts — sendWebhook SSRF, protocol & redirect hardening', () => {
    test('blocks non-http(s) protocols, private/loopback/metadata IPs, and defaults redirect to manual', async () => {
      // Non-HTTP(S) protocols rejected
      await expect(sendWebhook('file:///etc/passwd', { a: 1 }, { secret: 's' })).rejects.toThrow(/protocol/i);
      await expect(sendWebhook('ftp://example.com/hook', { a: 1 }, { secret: 's' })).rejects.toThrow(/protocol/i);

      // Private/loopback/metadata hosts rejected by default (no fetchImpl)
      const blockedUrls = [
        'http://localhost/hook',
        'http://127.0.0.1/hook',
        'http://10.0.0.1/hook',
        'http://172.16.0.5/hook',
        'http://192.168.1.10/hook',
        'http://169.254.169.254/latest/meta-data',
        'http://0.0.0.0/hook',
        'http://[::1]/hook',
        'http://[fc00::1]/hook',
        'http://[fe80::1]/hook',
        'http://[::ffff:127.0.0.1]/hook',
        'http://metadata.google.internal/computeMetadata/v1/'
      ];
      for (const u of blockedUrls) {
        await expect(sendWebhook(u, { a: 1 }, { secret: 's', retries: 0 })).rejects.toThrow(/private|loopback/i);
      }

      // Explicit allowPrivateIps: false blocks even with custom fetchImpl
      const mockFetch = (async () => new Response('ok', { status: 200 })) as any;
      await expect(
        sendWebhook('http://127.0.0.1/hook', { a: 1 }, { secret: 's', fetchImpl: mockFetch, allowPrivateIps: false })
      ).rejects.toThrow(/private|loopback/i);

      // Default redirect: 'manual' and returns 307 without retrying or following
      let seenRedirect: string | undefined;
      let calls = 0;
      const res307 = await sendWebhook(
        'https://hooks.example.com/events',
        { ev: 'paid' },
        {
          secret: 's',
          retries: 2,
          backoffMs: 1,
          fetchImpl: (async (_u: any, init: any) => {
            calls++;
            seenRedirect = init?.redirect;
            return new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/' } });
          }) as any
        }
      );
      expect(seenRedirect).toBe('manual');
      expect(res307).toEqual({ ok: false, status: 307, attempts: 1 });
      expect(calls).toBe(1);

      // Opt-in allowRedirects: true sets redirect: 'follow'
      let optInRedirect: string | undefined;
      await sendWebhook(
        'https://hooks.example.com/events',
        { ev: 'paid' },
        {
          secret: 's',
          allowRedirects: true,
          fetchImpl: (async (_u: any, init: any) => {
            optInRedirect = init?.redirect;
            return new Response('ok', { status: 200 });
          }) as any
        }
      );
      expect(optInRedirect).toBe('follow');
    });
  });

  // ── 14. workflow.ts (2) ───────────────────────────────────────────────────
  describe('14. workflow.ts — withRunLock unhandled rejection & waitForEvent consumption', () => {
    test('withRunLock does not emit unhandledRejection when resume() rejects and caller catches', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const wf = defineWorkflow('err-wf', () => 'ok');
        let caught = false;
        try {
          await wf.resume('does-not-exist');
        } catch (err: any) {
          caught = String(err?.message).includes('not found');
        }
        await new Promise((r) => setTimeout(r, 25));
        expect(caught).toBe(true);
        expect(unhandled.length).toBe(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    test('waitForEvent consumes delivered event so a second waitForEvent on the same eventName suspends for a fresh event', async () => {
      const wf = defineWorkflow('two-stage-approval', async (_in: any, step) => {
        const first = await step.waitForEvent<string>('stage-1', 'approval');
        const second = await step.waitForEvent<string>('stage-2', 'approval');
        return { first, second };
      });

      const s0 = await wf.start({}, { runId: 'run-1' });
      expect(s0.status).toBe('waiting');
      expect(s0.waitingFor).toEqual({ stepId: 'stage-1', eventName: 'approval' });

      // Deliver first event -> MUST complete stage-1 and suspend at stage-2 (NOT reuse stage-1's event!)
      const s1 = await wf.sendEvent('run-1', 'approval', 'approved-by-alice');
      expect(s1.status).toBe('waiting');
      expect(s1.waitingFor).toEqual({ stepId: 'stage-2', eventName: 'approval' });

      // Deliver second event -> completes workflow with distinct payloads
      const s2 = await wf.sendEvent('run-1', 'approval', 'approved-by-bob');
      expect(s2.status).toBe('completed');
      expect(s2.output).toEqual({ first: 'approved-by-alice', second: 'approved-by-bob' });
    });
  });
});
