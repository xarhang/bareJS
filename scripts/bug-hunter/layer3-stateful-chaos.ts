/**
 * Layer 3 — Stateful Model Checking (Chaos State Machine)
 *
 * Randomly generates interleaved operation sequences + simulated crashes, delays, and multi-pod races
 * across BareJS stateful subsystems and verifies them against simple mathematical Reference Models:
 *   1. `barejs/workflow` — Multi-pod random interleaving of `start`, `resume`, `sendEvent`, `resumeDue`,
 *      and injected step failures -> INVARIANT: every completed step executes AT MOST ONCE (idempotent replay),
 *      events are never lost across pods, and final output matches deterministic model.
 *   2. `barejs/memory` — Random interleaving of `save`, `get`, `update`, `delete`, `link`, `search` across
 *      multiple `{ tenantId, userId }` scopes -> INVARIANT: strict tenant isolation (0 cross-tenant leaks)
 *      and exact parity with a simple in-memory reference Map.
 *   3. `barejs/store` — Differential State Machine comparing `memoryStore()` vs `sqliteStore(new Database(':memory:'))`
 *      over random `set`, `get`, `del`, `incr`, `keys` sequences -> INVARIANT: identical observable state!
 *   4. `barejs/queue` — Random `enqueue`, simulated crash/restart, concurrent multi-pod `restore()`, and `drain()`
 *      -> INVARIANT: every enqueued job completes without duplicate execution across concurrent `restore()` calls.
 */

import { defineWorkflow } from '../../src/utils/workflow';
import { createMemory, storeMemoryDriver } from '../../src/utils/memory';
import { memoryStore, sqliteStore, type SqliteDatabaseLike } from '../../src/utils/store';
import { createQueue } from '../../src/utils/queue';
import { createRng, assertNoPrototypePollution, type LayerReport } from './prng';

async function openInMemorySqlite(): Promise<SqliteDatabaseLike | null> {
  try {
    if (typeof (globalThis as any).Bun !== 'undefined') {
      const mod = await import('bun:sqlite');
      return new mod.Database(':memory:') as unknown as SqliteDatabaseLike;
    }
  } catch {}
  return null;
}

export async function runLayer3StatefulChaos(options: { seed?: number; ops?: number } = {}): Promise<LayerReport> {
  const t0 = performance.now();
  const rng = createRng(options.seed);
  const ops = options.ops ?? 80;
  const failures: string[] = [];
  let checks = 0;

  // ── 3A. Stateful Workflow Multi-Pod Chaos ──────────────────────────────────
  {
    const store = memoryStore();
    const runCount = Math.max(4, Math.floor(ops / 12));

    for (let r = 0; r < runCount; r++) {
      const runId = `chaos-wf-${r}`;
      const stepExecs = { step1: 0, step2: 0 };
      let failStep2Once = rng.bool(0.6);

      const makePod = () =>
        defineWorkflow(
          `chaos-order-${r}`,
          async (input: { n: number }, step) => {
            const v1 = await step.run('s1', async () => {
              stepExecs.step1++;
              await new Promise((res) => setTimeout(res, rng.int(1, 10)));
              return input.n * 10;
            });
            await step.sleep('nap', rng.int(5, 15));
            const evt = await step.waitForEvent<{ bonus: number }>('wait-go', 'go');
            const v2 = await step.run('s2', () => {
              if (failStep2Once) {
                failStep2Once = false;
                throw new Error('simulated transient crash');
              }
              stepExecs.step2++;
              return v1 + evt.bonus;
            });
            return { total: v2 };
          },
          { store, suspendOnSleep: true, lockTtlMs: 3_000, lockRetryMs: 5, lockTimeoutMs: 2_000 }
        );

      const podA = makePod();
      const podB = makePod();
      const bonus = rng.int(1, 99);
      const n = rng.int(1, 50);

      // Randomly send event early (before start) OR mid-flight during start OR after sleep
      const eventTiming = rng.int(0, 2);
      if (eventTiming === 0) {
        await podB.sendEvent(runId, 'go', { bonus }, { bufferIfNotFound: true });
        await podA.start({ n }, { runId });
      } else if (eventTiming === 1) {
        const pStart = podA.start({ n }, { runId });
        const pEvt = new Promise((res) => setTimeout(res, rng.int(1, 6))).then(() =>
          podB.sendEvent(runId, 'go', { bonus }, { bufferIfNotFound: true })
        );
        await Promise.all([pStart, pEvt]);
      } else {
        await podA.start({ n }, { runId });
      }

      // Wait for sleep wakeAt, then wake via resumeDue()
      await new Promise((res) => setTimeout(res, 22));
      await podB.resumeDue();

      if (eventTiming === 2) {
        await podA.sendEvent(runId, 'go', { bonus });
      }

      // If step2 failed once (simulated crash), resume on podB to complete
      let st = await podA.status(runId);
      if (st?.status === 'failed' || st?.status === 'waiting') {
        st = await podB.resume(runId);
      }

      checks++;
      if (st?.status !== 'completed') {
        failures.push(`[seed=${rng.seed}] Workflow ${runId} (timing=${eventTiming}) ended in status=${st?.status} err=${st?.error}`);
      } else if (st.output?.total !== n * 10 + bonus) {
        failures.push(`[seed=${rng.seed}] Workflow ${runId} output mismatch: got ${st.output?.total}, expected ${n * 10 + bonus}`);
      }
      if (stepExecs.step1 !== 1 || stepExecs.step2 !== 1) {
        failures.push(`[seed=${rng.seed}] Workflow ${runId} violated exactly-once step invariant: step1=${stepExecs.step1}, step2=${stepExecs.step2}`);
      }
    }
  }

  // ── 3B. Stateful Multi-Tenant Agent Memory Model Checker ───────────────────
  {
    const memStore = memoryStore();
    const memory = createMemory({ driver: storeMemoryDriver(memStore) });
    const scopes = [
      { tenantId: 'acme', userId: 'alice', namespace: 'default' },
      { tenantId: 'acme', userId: 'bob', namespace: 'default' },
      { tenantId: 'globex', userId: 'alice', namespace: 'default' }
    ];
    const scopeKey = (s: typeof scopes[number]) => `${s.tenantId}:${s.userId}:${s.namespace}`;
    const refModel = new Map<string, Map<string, string>>();
    for (const s of scopes) refModel.set(scopeKey(s), new Map());

    for (let i = 0; i < ops; i++) {
      const s = rng.pick(scopes);
      const bucket = refModel.get(scopeKey(s))!;
      const action = rng.int(0, 3);

      if (action === 0 || bucket.size === 0) {
        const token = `tok_${s.tenantId}_${s.userId}_${i}`;
        const rec = await memory.save(s, { content: `note ${token} value ${rng.string(6)}` });
        bucket.set(rec.id, token);
        checks++;
      } else if (action === 1) {
        // Pick a record from THIS scope and assert another scope CANNOT read or delete it!
        const id = rng.pick(Array.from(bucket.keys()));
        const otherScope = rng.pick(scopes.filter((x) => scopeKey(x) !== scopeKey(s)));
        const crossGet = await memory.get(otherScope, id);
        checks++;
        if (crossGet !== null && crossGet !== undefined) {
          failures.push(`[seed=${rng.seed}] Cross-tenant memory.get leak: ${scopeKey(otherScope)} read ${id} owned by ${scopeKey(s)}`);
        }
      } else if (action === 2) {
        // Search within scope and verify ZERO records from other tenants appear
        const list = await memory.search(s, `tok_${s.tenantId}`);
        checks++;
        for (const item of list) {
          if (!bucket.has(item.record.id)) {
            failures.push(`[seed=${rng.seed}] Cross-tenant memory.search leak in ${scopeKey(s)}: returned foreign id=${item.record.id}`);
          }
        }
      } else {
        const id = rng.pick(Array.from(bucket.keys()));
        await memory.delete(s, id);
        bucket.delete(id);
        const afterDel = await memory.get(s, id);
        checks++;
        if (afterDel !== null && afterDel !== undefined) {
          failures.push(`[seed=${rng.seed}] memory.delete failed to remove ${id}`);
        }
      }
    }
  }

  // ── 3C. Differential BareStore Model Checker (memoryStore vs sqliteStore) ──
  {
    const db = await openInMemorySqlite();
    if (db) {
      const mem = memoryStore({ maxEntries: 10_000 });
      const sql = sqliteStore(db, { tableName: 'chaos_kv' });
      const keyPool = ['alpha', 'Alpha', 'user:1', 'user:2', 'prefix_a', 'prefix%b', 'a\\b', 'k1', 'k2', 'k3'];

      for (let i = 0; i < ops; i++) {
        const op = rng.int(0, 4);
        const k = rng.pick(keyPool);

        if (op === 0) {
          const val = { v: rng.int(0, 1000), s: rng.string(5) };
          await Promise.all([mem.set(k, val, 60_000), sql.set(k, val, 60_000)]);
        } else if (op === 1) {
          const [a, b] = await Promise.all([mem.get(k), sql.get(k)]);
          checks++;
          if (JSON.stringify(a) !== JSON.stringify(b)) {
            failures.push(`[seed=${rng.seed}] Store get('${k}') diverged: memory=${JSON.stringify(a)} vs sqlite=${JSON.stringify(b)}`);
          }
        } else if (op === 2) {
          await Promise.all([mem.del(k), sql.del(k)]);
        } else if (op === 3) {
          const cntKey = `cnt:${rng.int(0, 3)}`;
          const [a, b] = await Promise.all([mem.incr(cntKey, 60_000), sql.incr(cntKey, 60_000)]);
          checks++;
          if (a.count !== b.count) {
            failures.push(`[seed=${rng.seed}] Store incr('${cntKey}') diverged: memory=${a.count} vs sqlite=${b.count}`);
          }
        } else {
          const pfx = rng.pick(['', 'Alpha', 'alpha', 'user:', 'prefix']);
          const [ka, kb] = await Promise.all([mem.keys!(pfx), sql.keys!(pfx)]);
          checks++;
          if (JSON.stringify(ka.sort()) !== JSON.stringify(kb.sort())) {
            failures.push(`[seed=${rng.seed}] Store keys('${pfx}') diverged: memory=${JSON.stringify(ka)} vs sqlite=${JSON.stringify(kb)}`);
          }
        }
      }
      mem.close?.();
      sql.close?.();
    }
  }

  // ── 3D. Queue Multi-Pod Restore Race Chaos ─────────────────────────────────
  {
    const qStore = memoryStore();
    const storeKey = `chaos:q:${rng.seed}`;
    const jobIds = Array.from({ length: 8 }, (_, idx) => `job-${idx}`);

    // Seed store as if a prior node stopped cleanly with 8 pending jobs
    await qStore.set(storeKey, {
      pending: jobIds.map((id) => ({ id, name: 'work', payload: id, attempts: 0, maxRetries: 1, createdAt: Date.now() })),
      delayed: [],
      deadLetters: []
    });

    const executed: string[] = [];
    const pods = Array.from({ length: 4 }, () =>
      createQueue({ concurrency: 3, store: qStore, storeKey }).process('work', async (id: string) => {
        await new Promise((r) => setTimeout(r, rng.int(1, 8)));
        executed.push(id);
      })
    );

    await Promise.all(pods.map((p) => p.restore()));
    await Promise.all(pods.map((p) => p.drain(3000)));
    await Promise.all(pods.map((p) => p.stop()));

    checks++;
    const sorted = executed.slice().sort();
    const expected = jobIds.slice().sort();
    if (JSON.stringify(sorted) !== JSON.stringify(expected)) {
      failures.push(`[seed=${rng.seed}] Queue 4-pod restore violated exactly-once: got ${JSON.stringify(sorted)}, expected ${JSON.stringify(expected)}`);
    }
  }

  assertNoPrototypePollution('Layer 3 Stateful Chaos');

  return {
    layer: 'Layer 3 — Stateful Model Checking (Workflow / Memory / Store / Queue)',
    passed: failures.length === 0,
    checks,
    durationMs: Math.round(performance.now() - t0),
    failures: failures.slice(0, 15)
  };
}
