import { describe, expect, test } from 'bun:test';
import { BareJS, bareTreaty, bareTransformer, rateLimit, idempotency } from '../src/index';
import { BareJS as BareEdge } from '../src/edge';
import { otel } from '../src/utils/otel';
import { cache } from '../src/utils/cache';
import { memoryStore, sqliteStore, upstashStore, kvStore, toRateLimitStore, toCacheStore, toIdempotencyStore } from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';

describe('RPC Streaming/Transformer, ctx.signal, barejs/otel, barejs/store, barejs/workflow', () => {
  test('ctx.signal and ctx.onAbort() propagate client AbortSignal on BareJS and BareEdge', async () => {
    let bareAborted = false;
    let edgeAborted = false;

    const app = new BareJS().get('/abort', (ctx) => {
      ctx.onAbort(() => { bareAborted = true; });
      return ctx.json({ aborted: ctx.signal.aborted });
    });

    const edge = new BareEdge().get('/abort', (ctx) => {
      ctx.onAbort(() => { edgeAborted = true; });
      return ctx.json({ aborted: ctx.signal.aborted });
    });

    const ac1 = new AbortController();
    ac1.abort();
    const res1 = await app.fetch(new Request('http://localhost/abort', { signal: ac1.signal }));
    expect(await res1.json()).toEqual({ aborted: true });
    expect(bareAborted).toBe(true);

    const ac2 = new AbortController();
    ac2.abort();
    const res2 = await edge.fetch(new Request('http://localhost/abort', { signal: ac2.signal }));
    expect(await res2.json()).toEqual({ aborted: true });
    expect(edgeAborted).toBe(true);
  });

  test('bareTreaty streams typed SSE as AsyncIterable<T> and round-trips Date/Map/Set/BigInt via bareTransformer', async () => {
    const createdAt = new Date('2026-12-02T10:00:00.000Z');
    const app = new BareJS()
      .post('/echo', async (ctx) => {
        const decoded = bareTransformer.deserialize(await ctx.req.json());
        return ctx.json(
          bareTransformer.serialize({
            at: decoded.at,
            total: decoded.total + 1n,
            tags: new Set([...decoded.tags, 'server']),
            meta: new Map([['ok', true]]),
            re: /^bare$/i,
            link: new URL('https://barejs.dev')
          })
        );
      })
      .get('/events', (ctx) =>
        ctx.sse<{ step: number; at: Date }>((async function* () {
          yield { data: bareTransformer.serialize({ step: 1, at: createdAt }) };
          yield { data: bareTransformer.serialize({ step: 2, at: createdAt }) };
        })())
      );

    const client = bareTreaty<typeof app>(app, { transformer: bareTransformer });

    // 1. Rich type transformer round-trip
    const echoRes = await client.echo.post({
      body: { at: createdAt, total: 99n, tags: new Set(['client']) }
    });
    expect(echoRes.ok).toBe(true);
    if (echoRes.ok) {
      expect(echoRes.data.at instanceof Date).toBe(true);
      expect(echoRes.data.at.toISOString()).toBe('2026-12-02T10:00:00.000Z');
      expect(echoRes.data.total).toBe(100n);
      expect(echoRes.data.tags instanceof Set).toBe(true);
      expect(echoRes.data.tags.has('server')).toBe(true);
      expect(echoRes.data.meta instanceof Map).toBe(true);
      expect(echoRes.data.meta.get('ok')).toBe(true);
      expect(echoRes.data.re instanceof RegExp).toBe(true);
      expect(echoRes.data.link instanceof URL).toBe(true);
    }

    // 2. Compile-time typed SSE AsyncIterable<{ step: number; at: Date }> (ZERO casts!)
    const sseRes = await client.events.get();
    expect(sseRes.ok).toBe(true);
    if (sseRes.ok) {
      const items: Array<{ step: number; at: Date }> = [];
      for await (const chunk of sseRes.data) {
        items.push(chunk);
      }
      expect(items.length).toBe(2);
      expect(items[0]!.step).toBe(1);
      expect(items[0]!.at instanceof Date).toBe(true);
      expect(items[1]!.step).toBe(2);
    }
  });

  test('barejs/otel exports W3C Trace Context spans in OTLP/HTTP JSON format', async () => {
    const exportedPayloads: any[] = [];
    const otelMw = otel({
      url: 'https://otlp.example.com/v1/traces',
      serviceName: 'barejs-api',
      serviceVersion: '0.2.12',
      headers: { authorization: 'Bearer otlp-key' },
      batchSize: 10,
      flushIntervalMs: 0,
      fetchImpl: (async (url, init) => {
        expect(String(url)).toBe('https://otlp.example.com/v1/traces');
        expect((init?.headers as any).authorization).toBe('Bearer otlp-key');
        exportedPayloads.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 200 });
      }) as typeof fetch
    });

    const app = new BareJS()
      .use(otelMw)
      .get('/ping', (ctx) => ctx.json({ ok: true }));

    const res = await app.request('/ping');
    expect(res.status).toBe(200);
    expect(res.headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(otelMw.exporter.buffered).toBe(1);

    expect(await otelMw.flush()).toBe(true);
    expect(otelMw.exporter.buffered).toBe(0);
    expect(exportedPayloads.length).toBe(1);
    const span = exportedPayloads[0].resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.name).toBe('GET /ping');
    expect(span.status.code).toBe(1);
    expect(exportedPayloads[0].resourceSpans[0].resource.attributes[0].value.stringValue).toBe('barejs-api');

    await otelMw.stop();
  });

  test('barejs/store supports memoryStore, sqliteStore, upstashStore, kvStore and bridges into rateLimit, cache, and idempotency', async () => {
    // 1. memoryStore bridged into rateLimit(), cache(), and idempotency()
    const mem = memoryStore({ maxEntries: 100 });
    await mem.set('k1', { hello: 'world' }, 5000);
    expect(await mem.get('k1')).toEqual({ hello: 'world' });

    let cacheHits = 0;
    let chargeCalls = 0;
    const app = new BareJS()
      .use(rateLimit({ max: 10, windowMs: 10_000, store: toRateLimitStore(mem) }))
      .get('/cached', cache({ cache: toCacheStore(mem, 60_000), cacheControl: 'public, max-age=60', wait: true }), (ctx) => {
        cacheHits++;
        return ctx.json({ n: cacheHits });
      })
      .post('/charge', idempotency({ store: toIdempotencyStore(mem), ttlMs: 60_000 }), (ctx) => {
        chargeCalls++;
        return ctx.json({ charged: chargeCalls });
      });

    // cache() backed by BareStore
    expect(await (await app.request('/cached')).json()).toEqual({ n: 1 });
    expect(await (await app.request('/cached')).json()).toEqual({ n: 1 });
    expect(cacheHits).toBe(1);

    // idempotency() backed by BareStore
    const r1 = await app.request('/charge', { method: 'POST', headers: { 'idempotency-key': 'pay-1' } });
    const r2 = await app.request('/charge', { method: 'POST', headers: { 'idempotency-key': 'pay-1' } });
    expect(await r1.json()).toEqual({ charged: 1 });
    expect(await r2.json()).toEqual({ charged: 1 });
    expect(r2.headers.get('X-Idempotent-Replayed')).toBe('true');
    expect(chargeCalls).toBe(1);

    // 2. sqliteStore (mock compatible with bun:sqlite / node:sqlite / better-sqlite3)
    const rows = new Map<string, { v: string; expires_at: number }>();
    const sql = sqliteStore({
      exec() {},
      prepare(query: string) {
        return {
          get(k: string) { return rows.get(k); },
          run(...args: any[]) {
            if (query.startsWith('DELETE')) rows.delete(args[0]);
            else rows.set(args[0], { v: args[1], expires_at: args[2] });
          }
        };
      }
    });
    await sql.set('session:1', { user: 'alice' }, 60_000);
    expect(await sql.get('session:1')).toEqual({ user: 'alice' });
    expect((await sql.incr('hits', 60_000)).count).toBe(1);
    expect((await sql.incr('hits', 60_000)).count).toBe(2);

    // 3. upstashStore REST adapter
    const backing = new Map<string, string>();
    const upstash = upstashStore({
      url: 'https://redis.upstash.io',
      token: 'tok_123',
      fetchImpl: (async (_url, init) => {
        const [cmd, key, val] = JSON.parse(String(init?.body));
        if (cmd === 'SET') { backing.set(key, val); return new Response(JSON.stringify({ result: 'OK' })); }
        if (cmd === 'GET') { return new Response(JSON.stringify({ result: backing.get(key) ?? null })); }
        if (cmd === 'DEL') { backing.delete(key); return new Response(JSON.stringify({ result: 1 })); }
        return new Response(JSON.stringify({ result: 1 }));
      }) as typeof fetch
    });
    await upstash.set('user:1', { role: 'admin' }, 1000);
    expect(await upstash.get('user:1')).toEqual({ role: 'admin' });
    await upstash.del('user:1');
    expect(await upstash.get('user:1')).toBeUndefined();

    // 4. kvStore (Cloudflare KV compatible)
    const kvBacking = new Map<string, string>();
    const kv = kvStore({
      async get(k, type) {
        const v = kvBacking.get(k);
        if (v === undefined) return null;
        return type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvBacking.set(k, v); },
      async delete(k) { kvBacking.delete(k); }
    });
    await kv.set('flag', { enabled: true }, 60_000);
    expect(await kv.get('flag')).toEqual({ enabled: true });
    mem.close?.();
  });

  test('barejs/workflow replays completed steps idempotently across crash/resume and supports waitForEvent + sleep', async () => {
    const store = memoryStore();
    let chargeCount = 0;
    let shouldFailDelivery = true;

    const orderFlow = defineWorkflow(
      'process-order',
      async (input: { orderId: string; amount: number }, step) => {
        const receipt = await step.run('charge-card', () => {
          chargeCount++;
          return { receiptId: `rcpt_${input.orderId}`, amount: input.amount };
        });

        await step.sleep('cooldown', 5);

        const approval = await step.waitForEvent<{ approvedBy: string }>('wait-approval', 'manager.approved');

        const shipment = await step.run('ship-order', () => {
          if (shouldFailDelivery) {
            shouldFailDelivery = false;
            throw new Error('carrier timeout');
          }
          return { tracking: `TRK_${input.orderId}`, approvedBy: approval.approvedBy };
        });

        return { receipt, shipment };
      },
      { store }
    );

    // 1. Start workflow -> runs charge-card + sleep, then pauses at wait-approval
    const paused = await orderFlow.start({ orderId: 'ORD-1', amount: 500 }, { runId: 'run-1' });
    expect(paused.status).toBe('waiting');
    expect(paused.waitingFor).toEqual({ stepId: 'wait-approval', eventName: 'manager.approved' });
    expect(chargeCount).toBe(1);

    // 2. Deliver approval event -> resumes, replays charge-card (NOT re-executed!), fails at ship-order
    const failed = await orderFlow.sendEvent('run-1', 'manager.approved', { approvedBy: 'alice' });
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('carrier timeout');
    expect(chargeCount).toBe(1); // idempotent replay!

    // 3. Resume after crash -> replays charge-card + approval, completes ship-order!
    const done = await orderFlow.resume('run-1');
    expect(done.status).toBe('completed');
    expect(chargeCount).toBe(1); // still charged ONLY ONCE!
    expect(done.output).toEqual({
      receipt: { receiptId: 'rcpt_ORD-1', amount: 500 },
      shipment: { tracking: 'TRK_ORD-1', approvedBy: 'alice' }
    });
  });
});
