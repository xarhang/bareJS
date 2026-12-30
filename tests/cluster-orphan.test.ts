/** Workers whose main process is killed while they start must end, and not start a cluster of their own. */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SRC = resolve(import.meta.dirname, '../src/index.ts');
const canRun = process.platform !== 'win32' && !!process.versions.bun;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (done: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (done()) return true;
    await Bun.sleep(20);
  }
  return done();
};

describe.skipIf(!canRun)('listenCluster() when the main process is killed while its workers start', () => {
  let dir = '';
  const pids = () => readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').filter(Boolean).map(Number);

  /** Every process of the app writes its pid, then waits for the file `go` when it is not the first one. */
  const start = (code: string) => {
    dir = mkdtempSync(join(tmpdir(), 'bare-orphan-'));
    writeFileSync(join(dir, 'pids'), '');
    writeFileSync(join(dir, 'app.ts'), `
      import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
      import { BareJS, rateLimit } from ${JSON.stringify(SRC)};
      const dir = ${JSON.stringify(dir)};
      const app = new BareJS();
      const go = async () => { while (!existsSync(dir + '/go')) await Bun.sleep(10); };
      ${code}`);
    return Bun.spawn([process.execPath, join(dir, 'app.ts')], { stdout: 'ignore', stderr: 'ignore' });
  };

  afterEach(() => {
    for (const pid of pids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  for (const [name, code] of [
    ['before the app is made', 'if (process.env.BARE_CLUSTER_LINK) await go();'],
    ['after a middleware has joined the shared state', 'app.use(rateLimit({ max: 100 })); if (process.env.BARE_CLUSTER_LINK) await go();'],
  ] as const) {
    it(`ends the workers: ${name}`, async () => {
      const main = start(`appendFileSync(dir + '/pids', process.pid + '\\n'); ${code} await app.listenCluster(0, 2, '127.0.0.1');`);
      expect(await until(() => pids().length === 3, 15_000)).toBe(true);
      await Bun.sleep(300);
      main.kill('SIGKILL');
      await main.exited;
      writeFileSync(join(dir, 'go'), '');

      expect(await until(() => !pids().some(alive), 10_000)).toBe(true);
      expect(pids().length).toBe(3);
    }, 40_000);
  }

  it('still starts a cluster in a process that a worker started, also when the main process of that worker is gone', async () => {
    const main = start(`
      if (!process.env.BARE_CLUSTER_LINK) {
        appendFileSync(dir + '/pids', process.pid + '\\n');
        await app.listenCluster(0, 2, '127.0.0.1');
      } else if (!process.env.CHILD) {
        // Not a worker that serves: it only starts one more program, with a channel to it
        appendFileSync(dir + '/pids', process.pid + '\\n');
        Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, CHILD: '1' }, ipc() {}, stdout: 'ignore', stderr: 'ignore' });
        setInterval(() => {}, 1000);
      } else {
        appendFileSync(dir + '/pids', process.pid + '\\n');
        await go();
        await app.listenCluster(0, 2, '127.0.0.1');
        if (process.send && !process.env.BARE_CLUSTER_LINK!.startsWith(process.ppid + ':')) writeFileSync(dir + '/own', '');
      }`);
    expect(await until(() => pids().length === 5, 15_000)).toBe(true);
    main.kill('SIGKILL');
    await main.exited;
    writeFileSync(join(dir, 'go'), '');
    expect(await until(() => { try { readFileSync(join(dir, 'own')); return true; } catch { return false; } }, 10_000)).toBe(true);
  }, 40_000);
});
