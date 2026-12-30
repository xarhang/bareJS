/** New connections of `listenCluster()` on Linux while one of its workers is busy, or has just ended. */
import { describe, expect, it } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { connect } from 'node:http2';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lendHub } from '../src/core/lend-socket';
import { listenInTurn, steerHub } from '../src/core/steer';
import { freePort } from './shims/free-port';

const DIST = resolve(import.meta.dirname, '../dist');
const ON_BUN = Boolean(process.versions.bun);
const isReady = process.platform === 'linux' && existsSync(join(DIST, 'node.js')) && !process.versions.deno;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const start = (command: string, entry: string, port: number, dir: string, more = ''): ChildProcess => {
  const file = join(dir, `${command.replace(/\W/g, '')}.mjs`);
  writeFileSync(file, `import { BareJS } from ${JSON.stringify(pathToFileURL(join(DIST, entry)).href)};
    const app = new BareJS();
    app.get('/pid', () => String(process.pid));
    app.get('/busy', () => { for (const end = Date.now() + 1200; Date.now() < end;); return String(process.pid); });
    ${more}
    await app.listenCluster(${port}, 3, '127.0.0.1', { engine: 'http' });`);
  return spawn(command, [file], { stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: 'production' } });
};

for (const [name, command, entry, canRun] of [
  ['Bun', process.execPath, 'index.js', isReady && ON_BUN],
  ['Node.js', 'node', 'node.js', isReady]
] as const) {
  describe.skipIf(!canRun)(`a busy worker on ${name}`, () => {
    const withApps = async (count: number, run: (t: { send(path: string): Promise<string>; mains: ChildProcess[]; pids: Set<string> }) => Promise<void>) => {
      const dir = mkdtempSync(join(tmpdir(), 'bare-busy-'));
      const port = await freePort();
      const send = (path: string) => new Promise<string>((done, fail) => {
        get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
          let text = '';
          res.on('data', (d) => { text += d; });
          res.on('end', () => done(text));
        }).on('error', fail);
      });
      const mains = Array.from({ length: count }, () => start(command, entry, port, dir));
      try {
        const pids = new Set<string>();
        for (const end = Date.now() + 15_000; pids.size < 3 * count && Date.now() < end;) await send('/pid').then((pid) => pids.add(pid), () => wait(30));
        expect(pids.size).toBe(3 * count);
        await run({ send, mains, pids });
      } finally {
        await Promise.all(mains.map(async (main) => {
          const ended = main.exitCode ?? new Promise((r) => main.once('exit', r));
          main.kill('SIGCONT');
          main.kill('SIGTERM');
          await Promise.race([ended, wait(6000)]);
          main.kill('SIGKILL');
        }));
        rmSync(dir, { recursive: true, force: true });
      }
    };
    /** Who answered 60 connections, one after the other started, and how many of them had to wait. */
    const sendMany = async (send: (path: string) => Promise<string>) => {
      const got: Promise<string>[] = [];
      for (let i = 0; i < 60; i++) {
        got.push(Promise.race([send('/pid').catch(() => 'failed'), wait(500).then(() => 'late')]));
        await wait(5);
      }
      return Promise.all(got);
    };

    it('gets no new connections, also after a worker was replaced', async () => {
      await withApps(1, async ({ send, pids }) => {
        for (const isReplaced of [false, true]) {
          if (isReplaced) {
            const [old] = pids;
            process.kill(Number(old), 'SIGKILL');
            // On Node.js, another worker takes the connections of the one that is gone
            if (name === 'Node.js') expect((await sendMany(send)).filter((by) => by === 'late' || by === 'failed')).toEqual([]);
            const now = new Set<string>();
            for (const end = Date.now() + 15_000; now.size < 3 && Date.now() < end;) await send('/pid').then((pid) => pid !== old && now.add(pid), () => {}).then(() => wait(5));
            expect(now.size).toBe(3);
          }
          // From rest, and from work
          for (let round = 0; round < 2; round++) {
            const busy = send('/busy');
            await wait(200);
            const got = await sendMany(send);
            const pid = await busy;
            // A third of them without this. One may come while the filter is being changed.
            expect(got.filter((by) => by === 'late' || by === 'failed' || by === pid).length).toBeLessThan(3);
            // It takes connections again
            await wait(100);
            expect(await sendMany(send)).toContain(pid);
          }
        }
      });
    }, 60_000);

    it('lets two apps share the port', async () => {
      await withApps(2, async ({ send, mains }) => {
        const busy = send('/busy');
        await wait(100);
        mains[1]!.kill('SIGTERM');
        await busy;
        await wait(1000);
        const got = await sendMany(send);
        expect(got.filter((by) => by === 'late' || by === 'failed')).toEqual([]);
        expect(new Set(got).size).toBe(3);
      });
    }, 60_000);
  });
}

// Its workers come from node:cluster, as on Node.js
it.skipIf(!isReady || !ON_BUN)('barejs/node on Bun starts its workers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bare-busy-'));
  const port = await freePort();
  const main = start(process.execPath, 'node.js', port, dir);
  try {
    let pid = '';
    for (const end = Date.now() + 10_000; !pid && Date.now() < end;) await fetch(`http://127.0.0.1:${port}/pid`).then(async (r) => { pid = await r.text(); }, () => wait(30));
    expect(Number(pid)).toBeGreaterThan(0);
    expect(main.exitCode).toBe(null);
  } finally {
    const ended = main.exitCode ?? new Promise((r) => main.once('exit', r));
    main.kill('SIGTERM');
    await Promise.race([ended, wait(6000)]);
    main.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.skipIf(!isReady)('a busy worker on Node.js gets no new gRPC connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bare-busy-'));
  const [port, grpcPort] = [await freePort(), await freePort()];
  const main = start('node', 'node.js', port, dir, `const { grpc, defineService, proto } = await import(${JSON.stringify(pathToFileURL(join(DIST, 'grpc.js')).href)});
    const Pid = proto.message({ pid: proto.string(1) }, 'Pid');
    app.use(grpc({ port: ${grpcPort}, services: [defineService('t.S', { Id: { request: Pid, response: Pid, handler: () => ({ pid: String(process.pid) }) } })] }));`);
  const call = () => new Promise<string>((done, fail) => {
    const session = connect(`http://127.0.0.1:${grpcPort}`).on('error', fail);
    const stream = session.request({ ':method': 'POST', ':path': '/t.S/Id', 'content-type': 'application/grpc', te: 'trailers' });
    const got: Buffer[] = [];
    stream.on('error', fail);
    stream.on('data', (d) => got.push(d));
    stream.on('end', () => {
      session.close();
      // 5 bytes of the frame, then the tag and the length of the field
      done(Buffer.concat(got).subarray(7).toString());
    });
    stream.end(Buffer.alloc(5));
  });
  try {
    const pids = new Set<string>();
    for (const end = Date.now() + 15_000; pids.size < 3 && Date.now() < end;) await call().then((pid) => pids.add(pid), () => wait(30));
    expect(pids.size).toBe(3);
    const busy = fetch(`http://127.0.0.1:${port}/busy`).then((r) => r.text());
    await wait(200);
    const got = await Promise.all(Array.from({ length: 60 }, () => Promise.race([call(), wait(500).then(() => 'late')])));
    const pid = await busy;
    expect(pids.has(pid)).toBe(true);
    // A third of them without this
    expect(got.filter((by) => by === 'late' || by === pid).length).toBeLessThan(3);
  } finally {
    const ended = main.exitCode ?? new Promise((r) => main.once('exit', r));
    main.kill('SIGTERM');
    await Promise.race([ended, wait(6000)]);
    main.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

describe('the main process, when workers come and go', () => {
  const member = () => {
    const got: any[] = [];
    return { got, post: (message: any) => { got.push(message); }, last: () => got.filter((m) => !m.ask).at(-1) };
  };

  it('lets the workers on Bun listen one after the other, also when one of them ends', () => {
    const hub = steerHub();
    const [a, b, c] = [member(), member(), member()];
    const [ha, hb, hc] = [a, b, c].map((m) => hub.join(m.post)) as [any, any, any];
    const type = 'BARE_WATCH';
    for (const h of [ha, hb, hc]) h.receive({ type, turn: true });
    expect([a, b, c].map((m) => m.got.length)).toEqual([1, 0, 0]);
    ha.receive({ type, listens: [1] });
    expect(b.last().turn).toBe(true);
    hb.leave();
    expect(c.last().turn).toBe(true);
    hub.close();
  });

  it('gives a server no socket after the end', () => {
    const hub = lendHub();
    const a = member();
    const ha = hub.join(0, a.post);
    hub.close();
    ha.receive({ type: 'BARE_WATCH', listen: { host: '127.0.0.1', port: 1 } });
    expect(a.last()).toEqual({ type: 'BARE_WATCH', bound: '127.0.0.1 1' });
  });

  it('skips BPF steering cleanly on non-64-bit arch and without getBuiltinModule', async () => {
    const origArch = Object.getOwnPropertyDescriptor(process, 'arch');
    const origGetBuiltin = Object.getOwnPropertyDescriptor(process, 'getBuiltinModule');
    const beforeListeners = new Set(process.listeners('message'));
    let called = 0;
    try {
      let calledGetBuiltin = false;
      Object.defineProperty(process, 'arch', { value: 'arm', configurable: true });
      Object.defineProperty(process, 'getBuiltinModule', {
        value: () => {
          calledGetBuiltin = true;
          throw new Error('should not be called on 32-bit arch');
        },
        configurable: true
      });
      await listenInTurn(async () => { called++; });
      expect(called).toBe(1);
      expect(calledGetBuiltin).toBe(false);

      if (origArch) Object.defineProperty(process, 'arch', origArch);
      Object.defineProperty(process, 'getBuiltinModule', { value: undefined, configurable: true });
      await listenInTurn(async () => { called++; });
      expect(called).toBe(2);
    } finally {
      if (origArch) Object.defineProperty(process, 'arch', origArch);
      if (origGetBuiltin) Object.defineProperty(process, 'getBuiltinModule', origGetBuiltin);
      else delete (process as any).getBuiltinModule;
      for (const listener of process.listeners('message')) {
        if (!beforeListeners.has(listener)) process.removeListener('message', listener);
      }
    }
  });
});

describe.skipIf(!process.versions.bun || process.platform !== 'linux')('the filter of listenCluster() on Bun', () => {
  const type = 'BARE_WATCH';

  /** Two workers that take their messages when the test says so, and the filter that they set and remove. */
  const twoWorkers = async (run: (a: any, b: any, filter: () => unknown) => Promise<void>) => {
    const servers = [Bun.serve({ port: 0, reusePort: true, fetch: () => new Response() })];
    servers.push(Bun.serve({ port: servers[0]!.port, reusePort: true, fetch: () => new Response() }));
    const hub = steerHub();
    let filter: { to: number[] } | undefined;
    const worker = () => {
      const queue: any[] = [];
      let removal: { to: number[] } | undefined;
      const me = {
        answers: true,
        waiting: () => queue.filter((m) => !m.turn).length,
        take: () => {
          for (const m of queue.splice(0)) {
            if (m.forget) removal = undefined;
            else if (m.to) filter = removal = m.to.length > 0 ? { to: m.to } : undefined;
          }
        },
        /** The timer that removes a filter which is not confirmed */
        expire: () => { if (removal) filter = removal = undefined; },
        free: () => side.receive({ type, free: true }),
        leave: () => side.leave()
      };
      const side = hub.join((message: any) => {
        if (!message.ask) queue.push(message);
        else if (me.answers) queueMicrotask(me.free);
      });
      side.receive({ type, listens: [servers[0]!.port] });
      return me;
    };
    try {
      await run(worker(), worker(), () => filter);
    } finally {
      hub.close();
      for (const s of servers) await s.stop(true);
    }
  };
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; !done() && Date.now() < end; ) await wait(1);
    expect(done()).toBe(true);
  };

  it('does not stay when the worker that sets it is slower than the one that removes it', () => twoWorkers(async (a, b, filter) => {
    a.answers = false;
    await until(() => b.waiting() > 0);
    // B has not read its message when A is free again
    a.answers = true;
    a.free();
    a.take();
    b.take();
    a.expire();
    b.expire();
    expect(filter()).toBeUndefined();
  }));

  it('does not stay when the worker that has set it ends before it reads that it must go', () => twoWorkers(async (a, b, filter) => {
    a.answers = false;
    await until(() => b.waiting() > 0);
    a.answers = true;
    a.free();
    a.take();
    const late = b.waiting();
    expect(late).toBeGreaterThan(0);
    b.take();
    b.leave();
    a.take();
    expect(filter()).toBeUndefined();
  }));
});
