import { describe, expect, it } from 'bun:test';
import { BareJS, Type } from '../src/index';
import { BareEdge } from '../src/edge';
import { mcp } from '../src/utils/mcp';
import { createAgent, toolsFromApp, type AgentModel } from '../src/utils/agent';
import { defineWorkflow } from '../src/utils/workflow';
import { createQueue } from '../src/utils/queue';
import { memoryStore } from '../src/utils/store';

describe('Architectural Hardening — MCP/Agent, Workflow, Queue, BareEdge', () => {
  // ── 1. MCP & Agent: Recursion Guard + Exposure / Context Bloat Controls ──
  describe('1. barejs/mcp & barejs/agent recursion guard & tool filtering', () => {
    it('blocks re-entrant app.fetch() self-recursion via x-bare-mcp-depth (maxDepth default 1)', async () => {
      let agentCalls = 0;

      const app = new BareJS();
      app.get('/orders/:id', { detail: { summary: 'Get order', mcp: true } }, (ctx) => ({
        orderId: ctx.params.id,
        depth: ctx.req.headers.get('x-bare-mcp-depth')
      }));

      // Intentionally forget to exclude /ai/chat so the LLM can try calling post_ai_chat recursively
      app.post('/ai/chat', async (ctx) => {
        agentCalls++;
        const tools = await toolsFromApp(app);
        let turn = 0;
        const model: AgentModel = {
          async generate() {
            if (turn++ === 0) {
              return { text: '', toolCalls: [{ id: 'c1', name: 'post_ai_chat', arguments: {} }] };
            }
            return { text: 'done', toolCalls: [] };
          }
        };
        const agent = createAgent({ model, tools });
        const result = await agent.run('recurse', { context: { req: ctx.req } });
        return {
          text: result.text,
          toolResult: result.messages.find((m) => m.role === 'tool')?.content ?? ''
        };
      });

      app.use(mcp({ path: '/mcp' }));

      // Depth 0 -> /ai/chat -> MCP tools/call (depth 0 -> sets depth 1) -> /ai/chat -> MCP tools/call (depth 1 >= maxDepth 1 -> BLOCKED!)
      const res = await app.request('/ai/chat', { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(agentCalls).toBe(2); // outer + 1 inner call; inner tool call blocked by maxDepth
      expect(body.toolResult).toContain('Max MCP recursion depth (1) exceeded');

      // Normal non-recursive route call still receives x-bare-mcp-depth: 1 and succeeds
      const tools = await toolsFromApp(app);
      const getOrder = tools.find((t) => t.name === 'get_orders_by_id')!;
      expect(getOrder).toBeDefined();
      const orderRes = JSON.parse(String(await getOrder.execute({ id: '42' }, { context: {} })));
      expect(orderRes).toEqual({ orderId: '42', depth: '1' });
    });

    it('rejects malformed x-bare-mcp-depth headers fail-closed', async () => {
      const app = new BareJS()
        .get('/ping', () => ({ ok: true }))
        .use(mcp());

      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bare-mcp-depth': '-5' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_ping', arguments: {} } })
      });
      const json = await res.json();
      expect(json.error?.code).toBe(-32600);
      expect(json.error?.message).toContain('Invalid x-bare-mcp-depth');
    });

    it('supports detail.mcp opt-in/opt-out, expose: "annotated", maxTools, and toolsFromApp filter/exclude', async () => {
      const app = new BareJS()
        .get('/public-a', { detail: { summary: 'A', mcp: true } }, () => ({ a: 1 }))
        .get('/public-b', { detail: { summary: 'B', mcp: true } }, () => ({ b: 2 }))
        .get('/hidden', { detail: { summary: 'Hidden', mcp: false } }, () => ({ h: 1 }))
        .get('/unannotated', () => ({ u: 1 }))
        .post('/items', { body: Type.Object({ name: Type.String() }), detail: { mcp: true } }, (ctx) => ctx.body);

      app.use(mcp({
        path: '/mcp-annotated',
        expose: 'annotated',
        tools: [{ name: 'custom_ping', description: 'Custom', inputSchema: { type: 'object', properties: {} }, handler: () => 'pong' }]
      }));

      // Annotated mode exposes ONLY detail.mcp === true routes + custom tools (never /hidden or /unannotated)
      const annotatedTools = await toolsFromApp(app, { path: '/mcp-annotated' });
      const names = annotatedTools.map((t) => t.name);
      expect(names).toContain('get_public_a');
      expect(names).toContain('get_public_b');
      expect(names).toContain('post_items');
      expect(names).toContain('custom_ping');
      expect(names).not.toContain('get_hidden');
      expect(names).not.toContain('get_unannotated');

      // toolsFromApp filter, exclude, and maxTools cap prevent context bloat
      const filtered = await toolsFromApp(app, {
        path: '/mcp-annotated',
        exclude: ['get_public_b'],
        filter: (t) => t.name.startsWith('get_') || t.name === 'custom_ping',
        maxTools: 1
      });
      expect(filtered.length).toBe(1);
      expect(filtered[0]!.name).toBe('get_public_a');

      // mcp({ maxTools }) caps discovered route tools while preserving custom tools
      const app2 = new BareJS()
        .get('/r1', () => 1)
        .get('/r2', () => 2)
        .get('/r3', () => 3)
        .get('/secret', { detail: { mcp: false } }, () => 4)
        .use(mcp({
          maxTools: 2,
          tools: [{ name: 'always_kept', description: 'kept', inputSchema: { type: 'object', properties: {} }, handler: () => true }]
        }));

      const capped = await toolsFromApp(app2);
      expect(capped.map((t) => t.name)).toEqual(['get_r1', 'get_r2', 'always_kept']);
    });
  });

  // ── 2. Workflow: Multi-Node Lock, Dedicated Event Keys, Early Buffer, resumeDue() ──
  describe('2. barejs/workflow distributed lock, dedicated event keys & resumeDue()', () => {
    it('prevents multi-node lost event updates when Pod B calls sendEvent() while Pod A is inside step.run()', async () => {
      const sharedStore = memoryStore();
      let chargeCount = 0;

      const makePodWorkflow = () =>
        defineWorkflow(
          'race-order',
          async (input: { orderId: string }, step) => {
            const charge = await step.run('charge', async () => {
              chargeCount++;
              // Simulate slow payment API call on Pod A
              await new Promise((r) => setTimeout(r, 80));
              return { charged: true, id: input.orderId };
            });
            const approval = await step.waitForEvent<{ approvedBy: string }>('wait-approval', 'order.approved');
            const ship = await step.run('ship', () => ({ shippedBy: approval.approvedBy }));
            return { charge, ship };
          },
          { store: sharedStore, lockTtlMs: 5_000, lockRetryMs: 10, lockTimeoutMs: 2_000 }
        );

      // Two separate workflow instances (simulating Pod A and Pod B sharing Redis/Upstash)
      const podA = makePodWorkflow();
      const podB = makePodWorkflow();

      const startPromise = podA.start({ orderId: 'ORD-RACE' }, { runId: 'ORD-RACE' });
      // Webhook arrives on Pod B while Pod A is still inside step.run('charge')!
      await new Promise((r) => setTimeout(r, 20));
      const eventPromise = podB.sendEvent('ORD-RACE', 'order.approved', { approvedBy: 'fast-gateway' });

      const [resA, resB] = await Promise.all([startPromise, eventPromise]);
      expect(chargeCount).toBe(1); // NEVER double-charged across pods!
      expect(resA.status).toBe('completed');
      expect(resB.status).toBe('completed');
      expect(resA.output).toEqual({
        charge: { charged: true, id: 'ORD-RACE' },
        ship: { shippedBy: 'fast-gateway' }
      });
    });

    it('supports buffering webhooks arriving before start() with bufferIfNotFound: true', async () => {
      const store = memoryStore();
      const wf = defineWorkflow(
        'early-event-flow',
        async (input: { id: string }, step) => {
          const evt = await step.waitForEvent<{ ok: boolean }>('wait-hook', 'payment.settled');
          return { id: input.id, settled: evt.ok };
        },
        { store }
      );

      // Default sendEvent on unknown run still fails fast
      await expect(wf.sendEvent('missing-run', 'payment.settled', { ok: true })).rejects.toThrow(/not found/);

      // With bufferIfNotFound: true, early webhook is buffered cleanly
      const buffered = await wf.sendEvent('ORD-EARLY', 'payment.settled', { ok: true }, { bufferIfNotFound: true });
      expect(buffered.status).toBe('waiting');

      // When start() runs afterwards, it consumes the pre-buffered event immediately without pausing
      const done = await wf.start({ id: 'ORD-EARLY' }, { runId: 'ORD-EARLY' });
      expect(done.status).toBe('completed');
      expect(done.output).toEqual({ id: 'ORD-EARLY', settled: true });
    });

    it('resumeDue() wakes only due suspendOnSleep runs for serverless/cron schedulers', async () => {
      const store = memoryStore();
      const wf = defineWorkflow(
        'sleep-scheduler',
        async (input: { label: string; delayMs: number }, step) => {
          await step.sleep('cooldown', input.delayMs);
          return { done: input.label };
        },
        { store, suspendOnSleep: true }
      );

      // Calling resumeDue on a fresh store (before any run has ever slept) returns [] cleanly
      expect(await wf.resumeDue()).toEqual([]);

      const sShort1 = await wf.start({ label: 'short-1', delayMs: 20 }, { runId: 'run-short-1' });
      const sShort2 = await wf.start({ label: 'short-2', delayMs: 20 }, { runId: 'run-short-2' });
      const sLong = await wf.start({ label: 'long', delayMs: 60_000 }, { runId: 'run-long' });
      expect(sShort1.status).toBe('waiting');
      expect(typeof sShort1.wakeAt).toBe('number');
      expect(sShort2.status).toBe('waiting');
      expect(sLong.status).toBe('waiting');

      // Resuming a sleeping run BEFORE its wakeAt must keep it waiting (must not skip remaining sleep)
      const premature = await wf.resume('run-long');
      expect(premature.status).toBe('waiting');

      await new Promise((r) => setTimeout(r, 35));
      // Batch limit=1 resumes strictly 1 due run at a time
      const batch1 = await wf.resumeDue({ limit: 1 });
      expect(batch1.length).toBe(1);
      expect(batch1[0]!.status).toBe('completed');

      const batch2 = await wf.resumeDue();
      expect(batch2.length).toBe(1);
      expect(batch2[0]!.status).toBe('completed');
      expect([batch1[0]!.runId, batch2[0]!.runId].sort()).toEqual(['run-short-1', 'run-short-2']);

      // Long run is still waiting until its wakeAt
      const stillWaiting = await wf.status('run-long');
      expect(stillWaiting?.status).toBe('waiting');

      // Calling resumeDue again right away does nothing (completed runs were removed from sleep index)
      expect(await wf.resumeDue()).toEqual([]);
    });

    it('throws when distributed run lock cannot be acquired within lockTimeoutMs', async () => {
      const store = memoryStore();
      const podA = defineWorkflow(
        'locked-wf',
        async (_in: any, step) => {
          await step.run('slow', () => new Promise((r) => setTimeout(() => r('ok'), 120)));
          return 'ok';
        },
        { store, lockTtlMs: 5_000, lockRetryMs: 10, lockTimeoutMs: 40 }
      );
      const podB = defineWorkflow(
        'locked-wf',
        async (_in: any, step) => {
          await step.run('slow', () => 'ok');
          return 'ok';
        },
        { store, lockTtlMs: 5_000, lockRetryMs: 10, lockTimeoutMs: 40 }
      );

      const pA = podA.start({}, { runId: 'busy-1' });
      await new Promise((r) => setTimeout(r, 15));
      await expect(podB.resume('busy-1')).rejects.toThrow(/locked by another worker/);
      expect((await pA).status).toBe('completed');
    });

    it('resume() returns completed runs immediately and lockTtlMs: 0 skips distributed lock acquisition', async () => {
      let handlerCalls = 0;
      let stepRuns = 0;
      const base = memoryStore();
      let incrCalls = 0;
      const writtenKeys: string[] = [];
      const spyStore = {
        get: (k: string) => base.get(k),
        set: (k: string, v: any, ttl?: number) => {
          writtenKeys.push(k);
          return base.set(k, v, ttl);
        },
        delete: (k: string) => base.delete(k),
        incr: async (k: string, ttl?: number) => {
          incrCalls++;
          return base.incr(k, ttl);
        }
      };

      const wf = defineWorkflow(
        'no-lock-completed-wf',
        async (_in: { v: number }, step) => {
          handlerCalls++;
          const val = await step.run('compute', () => {
            stepRuns++;
            return 42;
          });
          return { val };
        },
        { store: spyStore, lockTtlMs: 0 }
      );

      const first = await wf.start({ v: 1 }, { runId: 'done-1' });
      expect(first.status).toBe('completed');
      expect(first.output).toEqual({ val: 42 });
      expect(handlerCalls).toBe(1);
      expect(stepRuns).toBe(1);
      expect(incrCalls).toBe(0); // lockTtlMs: 0 skipped store.incr() completely
      // Non-sleeping workflow must not write an empty sleep-index key to the store
      expect(writtenKeys.some((k) => k.includes('sleep-idx'))).toBe(false);

      // Calling resume() on an already-completed run returns cached completed state without re-running handler
      const again = await wf.resume('done-1');
      expect(again.status).toBe('completed');
      expect(again.output).toEqual({ val: 42 });
      expect(handlerCalls).toBe(1);
      expect(stepRuns).toBe(1);

      // Calling start() again with an existing runId returns the existing run without re-executing
      const dupStart = await wf.start({ v: 999 }, { runId: 'done-1' });
      expect(dupStart.status).toBe('completed');
      expect(dupStart.output).toEqual({ val: 42 });
      expect(handlerCalls).toBe(1);
    });

    it('handles zero-ms sleep, replay of completed sleep, exact wakeAt boundary, stale sleep-idx pruning, and legacy state.events', async () => {
      const store = memoryStore();

      // 1. Zero-ms sleep with suspendOnSleep: true completes immediately without suspending (remaining > 0 boundary)
      const zeroWf = defineWorkflow(
        'zero-sleep-wf',
        async (_in: any, step) => {
          await step.sleep('zero', 0);
          return 'instant';
        },
        { store, suspendOnSleep: true }
      );
      const zRes = await zeroWf.start({}, { runId: 'z-1' });
      expect(zRes.status).toBe('completed');
      expect(zRes.output).toBe('instant');

      // 2. Completed sleep step is NOT re-slept when workflow resumes after a later waitForEvent
      const replayWf = defineWorkflow(
        'sleep-replay-wf',
        async (_in: any, step) => {
          await step.sleep('nap', 35);
          const ev = await step.waitForEvent<{ ok: boolean }>('wait', 'go');
          return ev;
        },
        { store }
      );
      const waiting = await replayWf.start({}, { runId: 'r-1' });
      expect(waiting.status).toBe('waiting');
      const t0 = performance.now();
      const resumed = await replayWf.sendEvent('r-1', 'go', { ok: true });
      const elapsed = performance.now() - t0;
      expect(resumed.status).toBe('completed');
      expect(resumed.output).toEqual({ ok: true });
      expect(elapsed).toBeLessThan(20); // Skipped the 35ms sleep because it was already completed

      // 3. Exact wakeAt === now resumes run (<= boundary) + stale missing run is pruned from sleep index
      const exactWf = defineWorkflow(
        'exact-wake-wf',
        async (_in: any, step) => {
          await step.sleep('wait', 60_000);
          return 'awake';
        },
        { store, suspendOnSleep: true }
      );
      const s1 = await exactWf.start({}, { runId: 'exact-1' });
      const s2 = await exactWf.start({}, { runId: 'stale-2' });
      expect(typeof s1.wakeAt).toBe('number');
      expect(typeof s2.wakeAt).toBe('number');

      // Resume at exact wakeAt timestamp of exact-1 (verifies wakeAt <= now, not <)
      const woke = await exactWf.resumeDue({ now: s1.wakeAt! });
      expect(woke.some((r) => r.runId === 'exact-1')).toBe(true);

      // Delete stale-2 state so resumeDue hits the 'not found' prune branch
      await store.del('wf:exact-wake-wf:stale-2');
      await exactWf.resumeDue({ now: s2.wakeAt! });
      const idxAfter = await store.get<Record<string, number>>('wf:sleep-idx:exact-wake-wf');
      expect(idxAfter && Object.hasOwn(idxAfter, 'stale-2')).toBe(false);

      // 4. Legacy inline state.events consumption on resume()
      const legacyWf = defineWorkflow(
        'legacy-evt-wf',
        async (_in: any, step) => {
          const payload = await step.waitForEvent<{ legacy: number }>('w', 'legacy.go');
          return payload;
        },
        { store }
      );
      await store.set('wf:legacy-evt-wf:leg-1', {
        runId: 'leg-1',
        name: 'legacy-evt-wf',
        status: 'waiting',
        input: {},
        steps: {},
        events: { 'legacy.go': { legacy: 7 } },
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
      const legDone = await legacyWf.resume('leg-1');
      expect(legDone.status).toBe('completed');
      expect(legDone.output).toEqual({ legacy: 7 });
    });
  });

  // ── 3. Queue: Claim-Locked restore() Prevents Multi-Pod Duplicate Execution ──
  describe('3. barejs/queue claim-locked restore() against concurrent pod boots', () => {
    it('ensures only 1 pod claims persisted jobs when 3 pods call restore() simultaneously', async () => {
      const sharedStore = memoryStore();
      const storeKey = 'app:queue:welcome';

      // Seed persisted jobs from a prior stopped instance
      await sharedStore.set(storeKey, {
        pending: [
          { id: 'j1', name: 'email', payload: 'alice@example.com', attempts: 0, maxRetries: 2, createdAt: Date.now() },
          { id: 'j2', name: 'email', payload: 'bob@example.com', attempts: 0, maxRetries: 2, createdAt: Date.now() }
        ],
        delayed: [],
        deadLetters: []
      });

      const delivered: string[] = [];
      const makePodQueue = () =>
        createQueue({ concurrency: 2, store: sharedStore, storeKey }).process('email', async (to: string) => {
          await new Promise((r) => setTimeout(r, 15));
          delivered.push(to);
        });

      const pod1 = makePodQueue();
      const pod2 = makePodQueue();
      const pod3 = makePodQueue();

      // All 3 pods boot and call restore() concurrently
      const counts = await Promise.all([pod1.restore(), pod2.restore(), pod3.restore()]);
      expect(counts.filter((c) => c > 0)).toEqual([2]);
      expect(counts.filter((c) => c === 0).length).toBe(2);

      await Promise.all([pod1.drain(), pod2.drain(), pod3.drain()]);
      expect(delivered.sort()).toEqual(['alice@example.com', 'bob@example.com']); // Executed ONCE, not 3x!

      await Promise.all([pod1.stop(), pod2.stop(), pod3.stop()]);
    });

    it('clears restore-lock on graceful stop() so a replacement pod restores immediately', async () => {
      const store = memoryStore();
      const storeKey = 'app:queue:rolling';

      let release!: () => void;
      const hold = new Promise<void>((r) => { release = r; });
      const q1 = createQueue({ concurrency: 1, store, storeKey }).process('job', async (p: string) => {
        if (p === 'first') await hold;
      });
      q1.enqueue('job', 'first');
      q1.enqueue('job', 'second');
      await q1.restore(); // acquires restore-lock on q1

      const stopP = q1.stop();
      release();
      await stopP; // graceful stop clears restore-lock and persists remaining 'second'

      const ran: string[] = [];
      const q2 = createQueue({ concurrency: 1, store, storeKey }).process('job', (p: string) => {
        ran.push(p);
      });
      const restored = await q2.restore();
      expect(restored).toBe(1);
      await q2.drain();
      expect(ran).toEqual(['second']);
    });
  });

  // ── 4. BareEdge API Parity: group(prefix, ...mws, cb) & setNotFound() ──
  describe('4. barejs/edge group(...middlewares, cb) and setNotFound() parity', () => {
    it('supports group(prefix, ...middlewares, cb) scoped strictly to the group', async () => {
      const trace: string[] = [];
      const mw1 = async (ctx: any, next: any) => {
        trace.push('mw1');
        ctx.setHeader('x-mw1', 'yes');
        return next();
      };
      const mw2 = async (ctx: any, next: any) => {
        trace.push('mw2');
        if (ctx.req.headers.get('x-admin') !== '1') {
          return ctx.status(403).json({ error: 'Forbidden' });
        }
        return next();
      };

      const app = new BareEdge()
        .get('/public', () => ({ ok: true }))
        .group('/admin', mw1, mw2, (g) => {
          g.get('/stats', () => ({ secret: 42 }));
        });

      // Public route does NOT run admin group middlewares
      const pubRes = await app.request('/public');
      expect(pubRes.status).toBe(200);
      expect(pubRes.headers.get('x-mw1')).toBeNull();
      expect(trace).toEqual([]);

      // Admin route blocked by mw2
      const denied = await app.request('/admin/stats');
      expect(denied.status).toBe(403);
      expect(denied.headers.get('x-mw1')).toBe('yes');
      expect(trace).toEqual(['mw1', 'mw2']);

      // Admin route allowed with header
      trace.length = 0;
      const allowed = await app.request('/admin/stats', { headers: { 'x-admin': '1' } });
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toEqual({ secret: 42 });
      expect(trace).toEqual(['mw1', 'mw2']);
    });

    it('supports custom setNotFound() on BareEdge while preserving global middleware headers', async () => {
      const app = new BareEdge()
        .use(async (ctx, next) => {
          ctx.setHeader('x-edge-mw', 'active');
          return next();
        })
        .setNotFound((ctx) => ctx.status(404).json({ custom404: true, path: new URL(ctx.req.url).pathname }))
        .get('/exists', () => ({ ok: true }));

      const res = await app.request('/nope');
      expect(res.status).toBe(404);
      expect(res.headers.get('x-edge-mw')).toBe('active');
      expect(await res.json()).toEqual({ custom404: true, path: '/nope' });
    });

    it('matches F12 segment-level wildcard percent-decoding across BareJS and BareEdge when one segment has malformed %ZZ', async () => {
      const bare = new BareJS().get('/files/*', (ctx) => ({ w: ctx.params['*'] }));
      const edge = new BareEdge().get('/files/*', (ctx) => ({ w: ctx.params['*'] }));

      for (const [path, expected] of [
        ['/files/%5c/stats/%ZZ', '\\/stats/%ZZ'],
        ['/files/my%20dir/%ZZ/other%20file.txt', 'my dir/%ZZ/other file.txt']
      ] as const) {
        const [rBare, rEdge] = await Promise.all([bare.request(path), edge.request(path)]);
        expect(rBare.status).toBe(200);
        expect(rEdge.status).toBe(200);
        expect(await rBare.json()).toEqual({ w: expected });
        expect(await rEdge.json()).toEqual({ w: expected });
      }
    });
  });
});
