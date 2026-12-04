import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { BareJS } from '../src/core/bare';
import { createQueue } from '../src/utils/queue';
import { memoryStore } from '../src/utils/store';

describe('Enterprise Scale: Distributed Cron, Persistent Queue, Shutdown Signal & No-JIT Fallback', () => {
  it('app.cron() with shared BareStore executes only once per tick across multiple instances', async () => {
    const sharedStore = memoryStore();
    let runs = 0;

    const app1 = new BareJS();
    const app2 = new BareJS();

    app1.cron('sync-metrics', 30, () => {
      runs++;
    }, { store: sharedStore, lockTtlMs: 200 });

    app2.cron('sync-metrics', 30, () => {
      runs++;
    }, { store: sharedStore, lockTtlMs: 200 });

    // Start both cron timers directly via the internal helper by calling listen(0) or awaiting a tick
    // Cron timers start immediately when app.cron() is called.
    await new Promise((r) => setTimeout(r, 85));

    await Promise.all([app1.stop(), app2.stop()]);

    // Lock TTL is 200ms, window is 85ms: across BOTH instances combined, only 1 execution should occur.
    expect(runs).toBe(1);
  });

  it('createQueue({ store }) persists pending jobs and restores them across restarts', async () => {
    const store = memoryStore();

    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => { markFirstStarted = r; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    // Instance 1: concurrency 1, job-1 is in-flight so job-2 and job-3 remain pending in store
    const q1 = createQueue({ concurrency: 1, store, storeKey: 'test:queue:emails' });
    q1.process('email', async (payload: string) => {
      if (payload === 'job-1') {
        markFirstStarted();
        await firstGate;
      }
    });

    q1.enqueue('email', 'job-1');
    q1.enqueue('email', 'job-2');
    q1.enqueue('email', 'job-3');

    await firstStarted;
    await new Promise((r) => setTimeout(r, 15));

    // Simulate a restart: create a brand-new queue backed by the same store
    const processed: string[] = [];
    const q2 = createQueue({ concurrency: 2, store, storeKey: 'test:queue:emails' });
    q2.process('email', async (payload: string) => {
      processed.push(payload);
    });

    const restoredCount = await q2.restore();
    expect(restoredCount).toBe(2);
    await q2.drain();
    expect(processed.sort()).toEqual(['job-2', 'job-3']);

    // Once drained, persisted queue should be empty — another restore should return 0
    const q3 = createQueue({ store, storeKey: 'test:queue:emails' });
    expect(await q3.restore()).toBe(0);

    // Clean up q1
    releaseFirst();
    await q1.drain();
  });

  it('app.shutdownSignal aborts and onDrain runs before onStop during app.stop()', async () => {
    const app = new BareJS();
    const order: string[] = [];

    const signal = app.shutdownSignal;
    expect(signal.aborted).toBe(false);

    signal.addEventListener('abort', () => {
      order.push('shutdownSignal');
    });

    app.onDrain(() => {
      order.push('onDrain');
    });

    app.onStop(() => {
      order.push('onStop');
    });

    await app.stop();

    expect(signal.aborted).toBe(true);
    expect(order).toEqual(['shutdownSignal', 'onDrain', 'onStop']);
  });

  it('automatically falls back to interpreted mode under Node --disallow-code-generation-from-strings', async () => {
    const script = `
      import { BareJS } from './dist/node.js';
      const app = new BareJS();
      app.use((ctx, next) => {
        ctx.setHeader('x-csp-safe', '1');
        return next();
      });
      app.get('/users/:id', {
        response: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      }, (ctx) => ({ id: ctx.params.id, name: 'Alice', passwordHash: 'SECRET' }));
      app.get('/boom', () => { throw new Error('kaboom'); });
      app.onError((err, ctx) => ctx.status(500).json({ handled: err.message }));

      const r1 = await app.request('/users/42');
      const d1 = await r1.json();
      if (r1.status !== 200 || r1.headers.get('x-csp-safe') !== '1' || d1.id !== '42' || d1.passwordHash !== undefined) {
        throw new Error('Route/response-filter failed: ' + JSON.stringify({ status: r1.status, d1 }));
      }
      const r2 = await app.request('/missing');
      if (r2.status !== 404) throw new Error('404 failed: ' + r2.status);
      const r3 = await app.request('/boom');
      const d3 = await r3.json();
      if (r3.status !== 500 || d3.handled !== 'kaboom') throw new Error('Error handler failed: ' + JSON.stringify(d3));
      console.log('NO_JIT_OK');
    `;
    const proc = spawnSync('node', ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const stdout = (proc.stdout || '').trim();
    const stderr = (proc.stderr || '').trim();
    expect(stderr).toBe('');
    expect(proc.status).toBe(0);
    expect(stdout).toBe('NO_JIT_OK');
  });
});
