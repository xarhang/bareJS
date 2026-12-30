/** What `metrics()`, `createQueue()`, `memoryDriver()` and `devtools()` share between real workers of `listenCluster()`. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createQueue } from '../src/utils/queue';
import { memoryStore } from '../src/utils/store';

const ON_BUN = Boolean(process.versions.bun);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (check: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await wait(25);
  }
  return false;
};

it('createQueue() waits for a worker that is still ending before it takes its jobs', async () => {
  const store = memoryStore();
  const job = (id: string) => ({ id, name: 'job', payload: id, attempts: 0, maxRetries: 0, createdAt: 1 });
  await store.set('bare:queue:workers', 2);
  await store.set('bare:queue:w0', { writer: 'a', savedAt: 1, pending: [job('left')] });
  await store.set('bare:queue:w1', { writer: 'b', savedAt: 1, pending: [job('early'), job('late')] });
  const done: string[] = [];
  const queue = createQueue({ store }).process('job', async (id: string) => { done.push(id); });
  await queue.restore({ claimLockMs: 150 });
  await wait(50);
  await store.set('bare:queue:w1', { writer: 'b', savedAt: 2, pending: [job('late')] });
  expect(await until(() => done.length === 2, 3000)).toBe(true);
  await wait(200);
  expect(done).toEqual(['left', 'late']);
  expect(await store.get('bare:queue:w1')).toBeUndefined();
  await queue.stop();
});

// Elsewhere, one worker gets all connections on Bun
describe.skipIf(!ON_BUN || process.platform !== 'linux')('state shared by the workers of listenCluster()', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bare-shared-utils-'));
  const log = join(dir, 'log');
  // Below the ports of outgoing connections, or a request of `until()` can take it before the server does
  const port = 20_000 + (process.pid % 10_000);
  const src = (path: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../src', path)).href);
  let main: ChildProcess | undefined;

  const get = async (path: string): Promise<string> =>
    (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { connection: 'close' }, keepalive: false, signal: AbortSignal.timeout(8000) } as RequestInit)).text();
  const lines = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  /** Asks for `path` until both workers have answered. */
  const onBoth = async (path: string): Promise<void> => {
    const seen = new Set<string>();
    expect(await until(async () => seen.add(await get(path)).size >= 2)).toBe(true);
  };
  const start = async (workers: number): Promise<void> => {
    main = spawn(process.execPath, [join(dir, 'app.ts')], {
      stdio: 'ignore', env: { ...process.env, NODE_ENV: 'test', WORKERS: String(workers) }
    });
    expect(await until(() => get('/pid').then(Boolean, () => false))).toBe(true);
    if (workers > 1) await onBoth('/pid');
  };
  const stop = async (): Promise<void> => {
    const ended = new Promise((r) => main!.once('exit', r));
    main!.kill('SIGKILL');
    await ended;
    expect(await until(() => get('/pid').then(() => false, () => true))).toBe(true);
  };

  beforeAll(async () => {
    writeFileSync(log, '');
    writeFileSync(join(dir, 'app.ts'), `
      import { appendFileSync } from 'node:fs';
      import { Database } from 'bun:sqlite';
      import { BareJS } from ${src('index.ts')};
      import { metrics } from ${src('utils/metrics.ts')};
      import { devtools } from ${src('utils/devtools.ts')};
      import { createMemory } from ${src('utils/memory.ts')};
      import { createQueue } from ${src('utils/queue.ts')};
      import { sqliteStore } from ${src('utils/store.ts')};
      const app = new BareJS();
      const m = metrics();
      app.use(m).use(devtools({ enabled: true }));
      app.get('/pid', () => String(process.pid));
      app.get('/count', () => { m.incCounter('orders_total', 'Orders'); m.setGauge('room', 'Room', 20); return String(process.pid); });
      const memory = createMemory();
      const scope = { tenantId: 't', userId: 'u' };
      app.get('/save/:id', async (ctx) => String((await memory.save(scope, { id: ctx.params.id, content: 'text' })).createdAt));
      app.get('/list', async () => String((await memory.list(scope)).length));
      const queue = createQueue({ concurrency: 1, store: sqliteStore(new Database(${JSON.stringify(join(dir, 'jobs.sqlite'))})) })
        .process('job', async (id: string) => {
          if (id.startsWith('hang')) return process.env.WORKERS === '1' ? undefined : new Promise(() => {});
          appendFileSync(${JSON.stringify(log)}, id + '\\n');
        });
      await queue.restore({ claimLockMs: 300 });
      app.get('/hang', () => { queue.enqueue('job', 'hang' + process.pid, { retries: 0 }); return String(process.pid); });
      app.get('/enqueue/:id', (ctx) => { queue.enqueue('job', ctx.params.id); return String(process.pid); });
      app.get('/kill', () => { setTimeout(() => process.kill(process.pid, 'SIGKILL'), 5); return 'x'; });
      await app.listenCluster(${port}, Number(process.env.WORKERS), '127.0.0.1');`);
    await start(2);
  }, 30_000);
  afterAll(() => { main?.kill('SIGKILL'); });

  it('memoryDriver() keeps one set of records, and loses no update', async () => {
    for (let i = 0; i < 12; i++) await get(`/save/n${i}`);
    for (let i = 0; i < 8; i++) expect(await get('/list')).toBe('12');
    // Each save keeps the time of the first one, which it has to read before it writes
    const created = await Promise.all(Array.from({ length: 20 }, () => get('/save/same')));
    expect(new Set(created).size).toBe(1);
  }, 30_000);

  it('devtools() shows the requests of all workers', async () => {
    for (let i = 0; i < 10; i++) await get('/seen');
    await wait(100);
    for (let i = 0; i < 6; i++) {
      const { requests } = JSON.parse(await get('/__bare/api/state'));
      expect(requests.filter((r: any) => r.path === '/seen').length).toBe(10);
    }
  }, 30_000);

  it('/metrics adds up all workers and does not go back when one dies', async () => {
    let sent = 0;
    const pids = new Set<string>();
    while (sent < 10 || pids.size < 2) { pids.add(await get('/count')); sent++; }
    const orders = (text: string) => Number(/^orders_total (\d+)$/m.exec(text)?.[1]);
    const text = await get('/metrics');
    expect(orders(text)).toBe(sent);
    expect(text).toContain(`http_requests_total{method="GET",path="/count",status="200"} ${sent}\n`);
    expect(text).toContain(`http_request_duration_seconds_count{method="GET",path="/count"} ${sent}\n`);
    expect(text).toContain('room{worker="0"} 20\n');
    expect(text).toContain('room{worker="1"} 20\n');
    await get('/kill');
    for (let i = 0; i < 10; i++) {
      // The connection may still go to the worker that is ending
      const now = await get('/metrics').catch(() => undefined);
      if (now !== undefined) expect(orders(now)).toBe(sent);
      await wait(30);
    }
    await onBoth('/pid');
  }, 30_000);

  it('createQueue() keeps the jobs of every worker, also with fewer workers after a restart', async () => {
    // Both workers wait for a job that never ends, so all later jobs stay in the store
    await onBoth('/hang');
    const ids = Array.from({ length: 12 }, (_, i) => `job${i}`);
    const pids = new Set<string>();
    for (const id of ids) pids.add(await get(`/enqueue/${id}`));
    while (pids.size < 2) { ids.push(`job${ids.length}`); pids.add(await get(`/enqueue/${ids.at(-1)}`)); }
    await wait(200);
    expect(lines()).toEqual([]);
    await stop();
    await start(1);
    await until(() => lines().length >= ids.length);
    await wait(300);
    expect(lines().sort()).toEqual([...ids].sort());
  }, 40_000);
});
