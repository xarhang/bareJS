import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { freePort } from './shims/free-port';
import { createToken } from '../src/index';
import { claimCronRun, createClusterPeer, cronRuns, endCronRun, sharedId } from '../src/core/cluster-link';

const ROOT = resolve(import.meta.dirname, '..');
const ON_BUN = Boolean(process.versions.bun);
// Node.js cannot run the sources, so its tests need `bun run build`
const DIST = join(ROOT, 'dist/node.js');
const SECRET = '0123456789abcdef0123456789abcdef';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** For an import: on Windows, Node.js takes no plain path. */
const url = (path: string) => JSON.stringify(pathToFileURL(path).href);
// Elsewhere the system gives all connections to one worker on Bun, and Windows has no signals
const ON_LINUX = process.platform === 'linux';

const app = (entry: string, store: string) => `
import { appendFileSync } from 'node:fs';
import { BareJS, bareAuth, idempotency, rateLimit, revokeToken } from ${url(entry)};
import { memoryStore, toIdempotencyStore } from ${url(store)};
import { defineWorkflow } from ${url(store.replace('store.', 'workflow.'))};
const now = Date.now;
Date.now = () => now() + Number(process.env.SHIFT);
const log = (line) => appendFileSync(process.env.LOG, line + '\\n');
const app = new BareJS();
const store = memoryStore();
app.get('/pid', () => String(process.pid));
app.get('/limited', rateLimit({ max: 5, keyGenerator: () => 'one' }), () => 'ok');
app.get('/each', rateLimit({ max: 5, keyGenerator: () => 'one', perWorker: true }), () => 'ok');
app.get('/free', rateLimit({ max: 1000 }), () => 'ok');
app.post('/pay', idempotency(), async () => {
  log('pay');
  await new Promise((r) => setTimeout(r, 50));
  return { by: process.pid };
});
app.post('/fail', idempotency(), (ctx) => { log('fail'); return ctx.status(500).json({}); });
app.post('/stored', idempotency({ store: toIdempotencyStore(store) }), () => { log('stored'); return { by: process.pid }; });
const small = memoryStore({ maxEntries: 20 });
const flow = defineWorkflow('quick', async () => 'done', { store: small });
app.get('/flows', async () => { for (let i = 0; i < 15; i++) await flow.start({}); return 'ok'; });
app.get('/me', bareAuth({ secret: ${JSON.stringify(SECRET)} }), () => 'ok');
app.post('/logout', async (ctx) => { await revokeToken(ctx.req.headers.get('authorization').slice(7)); return 'ok'; });
app.get('/count', async () => (await store.incr('n', 60_000)).count);
app.get('/put', async () => { await store.set('v', { a: [1] }); await store.set('cache:x', 1); return 'ok'; });
app.get('/read', async () => ({ v: await store.get('v'), missing: (await store.get('nothing')) === undefined, cached: await store.get('cache:x') }));
app.get('/purge', async () => { await store.del('cache:x'); return 'ok'; });
app.get('/exit', () => { setTimeout(() => process.exit(3), 20); return 'ok'; });
app.cron('tick', 300, () => log('tick ' + process.pid));
app.cron('first', 3_600_000, () => log('first'), { runOnStart: true });
app.cron('own', 3_600_000, () => log('own ' + process.pid), { runOnStart: true, perWorker: true });
app.cron('text', '* * * * *', () => log('text ' + Math.floor(Date.now() / 60_000)));
app.cron('text-own', '* * * * *', () => log('mine ' + Math.floor(Date.now() / 60_000) + ' ' + process.pid), { perWorker: true });
app.cron('text-first', '0 0 1 1 *', () => log('once'), { runOnStart: true });
await app.listenCluster(Number(process.env.PORT), 2, '127.0.0.1', { engine: 'http' });
`;

for (const [name, command, entry, store, isReady] of [
  ['Bun', ON_BUN ? process.execPath : 'bun', join(ROOT, 'src/index.ts'), join(ROOT, 'src/utils/store.ts'), ON_BUN && ON_LINUX],
  ['Node.js', 'node', DIST, join(ROOT, 'dist/store.js'), existsSync(DIST)]
] as const) {
  describe.skipIf(!isReady)(`the workers of listenCluster() share state on ${name}`, () => {
    let dir: string;
    let port: number;
    let main: ChildProcess;

    /** Each on a new connection, so that both workers get some. */
    const send = (path: string, method = 'GET', headers: Record<string, string> = {}) =>
      new Promise<{ status: number; text: string; headers: Record<string, any> }>((done, fail) => {
        const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
          let text = '';
          res.on('data', (d) => { text += d; });
          res.on('end', () => done({ status: res.statusCode!, text, headers: res.headers }));
        });
        req.on('error', fail);
        req.end();
      });
    const sendMany = (n: number, ...args: Parameters<typeof send>) => Promise.all(Array.from({ length: n }, () => send(...args)));
    const lines = (start: string) => readFileSync(join(dir, 'log'), 'utf8').split('\n').filter((l) => l.startsWith(start));
    /** Until both workers serve. */
    const bothServe = async () => {
      const pids = new Set<string>();
      for (const end = Date.now() + 15_000; pids.size < 2 && Date.now() < end;) {
        await send('/pid').then((r) => pids.add(r.text), () => wait(30));
      }
      expect(pids.size).toBe(2);
      return pids;
    };

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'bare-shared-'));
      port = await freePort();
      const file = join(dir, 'app.mjs');
      writeFileSync(file, app(entry, store));
      writeFileSync(join(dir, 'log'), '');
      // The clock of the app reaches a full minute after 6 seconds, for the jobs with a cron text
      const shift = 54_000 - Date.now() % 60_000;
      main = spawn(command, [file], {
        stdio: 'ignore', env: { ...process.env, NODE_ENV: 'production', NODE_CLUSTER_SCHED_POLICY: 'rr', PORT: String(port), LOG: join(dir, 'log'), SHIFT: String(shift) }
      });
      await bothServe();
    }, 30_000);

    afterAll(async () => {
      if (main.exitCode === null && main.signalCode === null) {
        const ended = new Promise((r) => main.once('exit', r));
        if (process.platform !== 'win32') main.kill('SIGCONT');
        main.kill('SIGTERM');
        await Promise.race([ended, wait(6000)]);
        main.kill('SIGKILL');
      }
      rmSync(dir, { recursive: true, force: true });
    }, 10_000);

    it('rateLimit() counts all workers together, unless told otherwise', async () => {
      const replies = await sendMany(40, '/limited');
      expect(replies.filter((r) => r.status === 200).length).toBe(5);
      const refused = (await send('/limited')).headers;
      expect(refused['x-ratelimit-remaining']).toBe('0');
      expect(Number(refused['retry-after'])).toBeGreaterThan(0);
      let own = 0;
      for (let i = 0; i < 60; i++) if ((await send('/each')).status === 200) own++;
      expect(own).toBe(10);
    });

    it('idempotency() runs a request once, and a failed one again', async () => {
      const replies = await sendMany(20, '/pay', 'POST', { 'idempotency-key': 'a' });
      expect(replies.filter((r) => r.status === 200).length).toBeGreaterThan(0);
      expect(replies.every((r) => r.status === 200 || r.status === 409)).toBe(true);
      const again = await sendMany(12, '/pay', 'POST', { 'idempotency-key': 'a' });
      expect(new Set(again.map((r) => r.text)).size).toBe(1);
      expect(again.every((r) => r.headers['x-idempotent-replayed'] === 'true')).toBe(true);
      expect(lines('pay').length).toBe(1);
      for (let i = 0; i < 6; i++) expect((await send('/fail', 'POST', { 'idempotency-key': 'b' })).status).toBe(500);
      expect(lines('fail').length).toBe(6);
    });

    it('idempotency() with memoryStore() does too, and finished workflows leave room for others', async () => {
      const replies = await sendMany(20, '/stored', 'POST', { 'idempotency-key': 'a' });
      expect(replies.every((r) => r.status === 200 || r.status === 409)).toBe(true);
      const again = await sendMany(12, '/stored', 'POST', { 'idempotency-key': 'a' });
      expect(new Set(again.map((r) => r.text)).size).toBe(1);
      expect(again.every((r) => r.headers['x-idempotent-replayed'] === 'true')).toBe(true);
      expect(lines('stored').length).toBe(1);
      expect((await sendMany(4, '/flows')).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    });

    it('memoryStore() is one store, and del() removes cached responses everywhere', async () => {
      const counts = (await sendMany(20, '/count')).map((r) => Number(r.text)).sort((x, y) => x - y);
      expect(counts).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      await sendMany(20, '/put');
      const read = (await sendMany(12, '/read')).map((r) => JSON.parse(r.text));
      expect(read.every((r) => r.v.a[0] === 1 && r.missing)).toBe(true);
      await send('/purge');
      expect((await sendMany(12, '/read')).every((r) => JSON.parse(r.text).cached === undefined)).toBe(true);
    });

    it('cron() runs once per interval', async () => {
      const before = lines('tick').length;
      await wait(1800);
      const runs = lines('tick').length - before;
      expect(runs).toBeGreaterThanOrEqual(4);
      expect(runs).toBeLessThanOrEqual(7);
      expect(lines('first').length).toBe(1);
      expect(lines('own').length).toBe(3); // the main process runs the code of the app too
    });

    it('cron() with a cron text runs once per time', async () => {
      for (const end = Date.now() + 70_000; lines('mine').length < 2 && Date.now() < end;) await wait(100);
      await wait(500);
      const minutes = lines('text').map((l) => l.split(' ')[1]);
      expect(minutes.length).toBeGreaterThanOrEqual(1);
      expect(new Set(minutes).size).toBe(minutes.length);
      expect(new Set(lines('mine').map((l) => l.split(' ')[2])).size).toBe(2);
      expect(lines('once').length).toBe(1);
    }, 80_000);

    it('revokeToken() holds in every worker, and a new worker knows all of it', async () => {
      const headers = { authorization: `Bearer ${await createToken({ id: 1, exp: Math.floor(Date.now() / 1000) + 600 }, SECRET)}` };
      expect((await sendMany(8, '/me', 'GET', headers)).every((r) => r.status === 200)).toBe(true);
      await send('/logout', 'POST', headers);
      expect((await sendMany(12, '/me', 'GET', headers)).every((r) => r.status === 401)).toBe(true);
      // Replace both workers
      const old = await bothServe();
      for (const end = Date.now() + 15_000; old.size > 0 && Date.now() < end;) {
        const pid = await send('/pid').then((r) => r.text, () => '');
        if (old.has(pid)) await send('/exit').catch(() => {});
        await wait(60);
        for (const p of old) { try { process.kill(Number(p), 0); } catch { old.delete(p); } }
      }
      await bothServe();
      expect((await sendMany(12, '/me', 'GET', headers)).every((r) => r.status === 401)).toBe(true);
      expect((await send('/limited')).status).toBe(429);
      expect((await send('/pay', 'POST', { 'idempotency-key': 'a' })).headers['x-idempotent-replayed']).toBe('true');
    }, 40_000);

    // Elsewhere the main process of node:cluster hands out the connections, so nothing gets in
    it.skipIf(!ON_LINUX)('does not let a request through while the main process hangs', async () => {
      main.kill('SIGSTOP');
      const paid = lines('pay').length;
      const replies = await Promise.all([send('/free'), send('/pay', 'POST', { 'idempotency-key': 'c' }), send('/pid')]);
      expect(replies.map((r) => r.status)).toEqual([500, 500, 200]);
      expect(lines('pay').length).toBe(paid);
      main.kill('SIGCONT');
      await wait(1200);
      expect((await send('/free')).status).toBe(200);
      // The lock of the request that failed does not stop the retry
      expect((await send('/pay', 'POST', { 'idempotency-key': 'c' })).status).toBe(200);
    }, 20_000);
  });
}

for (const [name, command, entry, isReady] of [
  ['Bun', ON_BUN ? process.execPath : 'bun', join(ROOT, 'src/index.ts'), ON_BUN && ON_LINUX],
  ['Node.js', 'node', DIST, existsSync(DIST) && process.platform !== 'win32']
] as const) {
  describe.skipIf(!isReady)(`a signal to the main process and the workers on ${name}`, () => {
    // Ctrl-C and service managers signal all of them, in any order
    it.each(['main', 'workers'])('does not cut running requests, %s first', async (first) => {
      const dir = mkdtempSync(join(tmpdir(), 'bare-signal-'));
      const file = join(dir, 'app.mjs');
      const port = await freePort();
      writeFileSync(file, `import { BareJS } from ${url(entry)};
        const app = new BareJS();
        app.get('/pid', () => String(process.pid));
        app.get('/slow', async () => { await new Promise((r) => setTimeout(r, 800)); return 'done'; });
        await app.listenCluster(${port}, 2, '127.0.0.1', { engine: 'http' });`);
      const main = spawn(command, [file], { stdio: 'ignore' });
      const ended = new Promise((r) => main.once('exit', r));
      const get = (path: string) => new Promise<string>((done, fail) => {
        const req = request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
          let text = '';
          res.on('data', (d) => { text += d; });
          res.on('end', () => done(text));
          res.on('error', fail);
        });
        req.on('error', fail);
        req.end();
      });
      try {
        const workers = new Set<number>();
        for (const end = Date.now() + 15_000; workers.size < 2 && Date.now() < end;) {
          await get('/pid').then((pid) => workers.add(Number(pid)), () => wait(30));
        }
        expect(workers.size).toBe(2);
        const running = Array.from({ length: 12 }, () => get('/slow').catch((e) => String(e)));
        await wait(200);
        const groups = [[main.pid!], [...workers]];
        for (const group of first === 'main' ? groups : groups.reverse()) {
          for (const pid of group) {
            try {
              process.kill(pid, 'SIGTERM');
            } catch (err: any) {
              // The main process has already told the workers to stop, and one that got none of the requests ends at once
              if (first !== 'main' || err.code !== 'ESRCH') throw err;
            }
          }
          await wait(30);
        }
        expect(await Promise.all(running)).toEqual(Array(12).fill('done'));
        await ended;
        // No worker is left behind
        for (const pid of workers) expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        main.kill('SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });
}

describe.skipIf(!ON_BUN)('listenCluster() with an app that cannot start', () => {
  it('ends with an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-shared-'));
    const file = join(dir, 'app.ts');
    writeFileSync(file, `import { BareJS } from ${url(join(ROOT, 'src/index.ts'))};
      if (process.env.BARE_CLUSTER_LINK) throw new Error('no database');
      await new BareJS().listenCluster(${await freePort()}, 2, '127.0.0.1');`);
    const main = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    main.stderr!.on('data', (d) => { err += d; });
    const code = await new Promise((r) => main.once('close', r));
    rmSync(dir, { recursive: true, force: true });
    expect(code).toBe(1);
    expect(err).toContain('No cluster worker could start');
  }, 20_000);
});

describe('the parts of the shared state', () => {
  /** Two ends that are connected, until `cut` is set. */
  const connect = (handle: (op: string, args: any[]) => any) => {
    const link = { cut: false, held: [] as any[] };
    const a: ReturnType<typeof createClusterPeer> = createClusterPeer((m) => (link.cut ? link.held.push(m) : b.receive(structuredClone(m))), () => {});
    const b = createClusterPeer((m) => a.receive(structuredClone(m)), handle);
    return { a, b, link };
  };

  it('a call gets its answer, `undefined`, or the error', async () => {
    const { a } = connect((op, args) => {
      if (op === 'fail') throw new Error('broken');
      return op === 'later' ? Promise.resolve(args[0]) : undefined;
    });
    expect(await a.call('later', [{ x: 1 }])).toEqual({ x: 1 });
    expect(await a.call('nothing', [])).toBeUndefined();
    await expect(a.call('fail', [])).rejects.toThrow('broken');
    a.receive({ type: 'something else' });
    a.receive('text');
    a.close();
    await expect(a.call('later', [1])).rejects.toMatchObject({ status: 503 });
  });

  it('a call without an answer fails, later ones fail at once, a cast still arrives, and a late answer is undone', async () => {
    const silent = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const casts: any[] = [];
      const { a, b, link } = connect((op, args) => (op === 'cast' ? void casts.push(args[0]) : args[0]));
      const late: any[] = [];
      link.cut = true;
      await expect(a.call('lock', ['mine'], (v) => late.push(v))).rejects.toMatchObject({ status: 503 });
      const start = Date.now();
      await expect(a.call('lock', ['other'])).rejects.toMatchObject({ status: 503 });
      expect(Date.now() - start).toBeLessThan(500);
      a.cast('cast', ['still here']);
      await wait(20);
      link.cut = false;
      for (const m of link.held) b.receive(m);
      await wait(50);
      expect(casts).toEqual(['still here']);
      expect(late).toEqual(['mine']);
      expect(await a.call('lock', ['again'])).toBe('again');
      a.close();
    } finally {
      silent.mockRestore();
    }
  }, 15_000);

  it('keeps Infinity and NaN when messages are JSON, as with node:cluster', async () => {
    const overJson = (handle: (op: string, args: any[]) => any) => {
      const a: ReturnType<typeof createClusterPeer> = createClusterPeer((m) => b.receive(JSON.parse(JSON.stringify(m))), () => {});
      const b = createClusterPeer((m) => a.receive(JSON.parse(JSON.stringify(m))), handle);
      return a;
    };
    const seen: any[] = [];
    const a = overJson((_op, args) => { seen.push(args); return args; });
    const args = [Infinity, 'x', { ttl: -Infinity, list: [1, NaN, null] }, null];
    // Both in one message, so that the second is not at the first place
    const [first, second] = await Promise.all([a.call('echo', [1]), a.call('echo', args)]);
    expect(first).toEqual([1]);
    expect(second).toEqual(args);
    expect(seen).toEqual([[1], args]);
    // A key from outside must not reach a prototype
    a.receive({ type: 'BARE_CLUSTER', ops: [], odd: [[['constructor', 'prototype', 'polluted'], 'Infinity']] });
    expect(({} as any).polluted).toBeUndefined();
    a.close();
  });

  it('refuses only the call whose value cannot be sent, and goes on', async () => {
    const answers = { ok: true, big: 5n } as Record<string, unknown>;
    const a: ReturnType<typeof createClusterPeer> = createClusterPeer((m) => b.receive(JSON.parse(JSON.stringify(m))), () => {});
    const b = createClusterPeer((m) => a.receive(JSON.parse(JSON.stringify(m))), (op) => answers[op]);
    const cycle: any = {};
    cycle.self = cycle;
    const all = await Promise.allSettled([a.call('ok', []), a.call('ok', [5n]), a.call('ok', [cycle]), a.call('big', []), a.call('ok', [])]);
    expect(all.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected', 'fulfilled']);
    expect(await a.call('ok', [])).toBe(true);
    a.close();
  });

  it('sharedId() tells places and calls apart, and a name replaces both', () => {
    const make = (name?: string, limit = 1): string => sharedId('test', name, make as any, limit);
    const loop = [1, 2].map(() => make());
    const other = make();
    expect(new Set([...loop, other, make(undefined, 2)]).size).toBe(4);
    expect(make('same')).toBe(make('same', 2));
  });

  it('one worker keeps a cron job until it is gone', () => {
    const [a, b] = [{}, {}];
    try {
      expect(claimCronRun('job', 1000, a)).toBe(true);
      expect(claimCronRun('job', 1000, b)).toBe(false);
      endCronRun('job', b); // not the owner
      expect(claimCronRun('job', 1000, a)).toBe(false); // still runs
      endCronRun('job', a);
      const run = cronRuns.get('job')!;
      run.startedAt = run.endedAt = Date.now() - 1200;
      expect(claimCronRun('job', 1000, b)).toBe(false);
      expect(claimCronRun('job', 1000, a)).toBe(true);
      endCronRun('job', a);
      cronRuns.get('job')!.endedAt = Date.now() - 1600;
      expect(claimCronRun('job', 1000, b)).toBe(true);
    } finally {
      cronRuns.delete('job');
    }
  });
});
