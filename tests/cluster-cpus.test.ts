/** How many workers `listenCluster()` starts by itself, and what it says when they cannot start. */
import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { usableCpus } from '../src/core/cpus';

const DIST = resolve(import.meta.dirname, '../dist/node.js');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const V2 = '30 23 0:26 / /sys/fs/cgroup rw,nosuid shared:4 - cgroup2 cgroup2 rw,nsdelegate\n';
const v1 = (root: string, controllers = 'cpu,cpuacct') =>
  '40 23 0:30 / /sys/fs/cgroup ro - tmpfs tmpfs ro,mode=755\n' +
  `41 40 0:31 ${root} /sys/fs/cgroup/memory ro master:9 - cgroup cgroup rw,memory\n` +
  `42 40 0:32 ${root} /sys/fs/cgroup/${controllers} ro master:9 - cgroup cgroup rw,${controllers}\n`;

/** With 8 cores, unless `cores` says which ones are allowed. */
const cpus = (files: Record<string, string>, cores = '0-7', fallback = 8) =>
  usableCpus(fallback, (path) => ({ '/proc/self/status': `Name:\tnode\nCpus_allowed_list:\t${cores}\nMems_allowed_list:\t0\n`, ...files })[path]);

const container = (max: string) => ({ '/proc/self/mountinfo': V2, '/proc/self/cgroup': '0::/\n', '/sys/fs/cgroup/cpu.max': `${max} 100000\n` });

describe('usableCpus()', () => {
  it('follows the limit of a container with cgroup v2', () => {
    for (const [max, count] of [['100000', 1], ['200000', 2], ['50000', 1], ['1000', 1], ['140000', 1], ['150000', 2], ['1600000', 8], ['max', 8]] as const) {
      expect([max, cpus(container(max))]).toEqual([max, count]);
    }
  });

  it('counts the cores itself when the runtime has already rounded the limit down', () => {
    expect(cpus(container('150000'), '0-7', 1)).toBe(2);
    expect(cpus(container('400000'), '0-1,5', 3)).toBe(3);
    expect(cpus(container('400000'), '3', 1)).toBe(1);
    expect(usableCpus(1, (path) => (container('400000') as Record<string, string>)[path])).toBe(1);
  });

  it('takes the smallest limit of the groups above', () => {
    const files = { '/proc/self/mountinfo': V2, '/proc/self/cgroup': '0::/app.slice/web.service\n', '/sys/fs/cgroup/app.slice/web.service/cpu.max': '600000 100000\n' };
    expect(cpus(files)).toBe(6);
    expect(cpus({ ...files, '/sys/fs/cgroup/app.slice/cpu.max': '30000 10000\n' })).toBe(3);
    expect(cpus({ ...files, '/sys/fs/cgroup/app.slice/web.service/cpu.max': 'max 100000\n' })).toBe(8);
  });

  it('follows the limit with cgroup v1, whether the group shows as the root or not', () => {
    const limit = (dir: string, quota: string) => ({ [`${dir}/cpu.cfs_quota_us`]: `${quota}\n`, [`${dir}/cpu.cfs_period_us`]: '100000\n' });
    const groups = (path: string, controllers = 'cpu,cpuacct') => `5:memory:${path}\n4:${controllers}:${path}\n0::${path}\n`;
    const dir = '/sys/fs/cgroup/cpu,cpuacct';
    expect(cpus({ '/proc/self/mountinfo': v1('/docker/1a'), '/proc/self/cgroup': groups('/docker/1a'), ...limit(dir, '200000') })).toBe(2);
    expect(cpus({ '/proc/self/mountinfo': v1('/'), '/proc/self/cgroup': groups('/'), ...limit(dir, '200000') })).toBe(2);
    expect(cpus({ '/proc/self/mountinfo': v1('/..'), '/proc/self/cgroup': groups('/../other'), ...limit(dir, '200000') })).toBe(2);
    expect(cpus({ '/proc/self/mountinfo': v1('/'), '/proc/self/cgroup': groups('/web'), ...limit(dir, '-1'), ...limit(`${dir}/web`, '300000') })).toBe(3);
    expect(cpus({ '/proc/self/mountinfo': v1('/', 'cpu'), '/proc/self/cgroup': groups('/', 'cpu'), ...limit('/sys/fs/cgroup/cpu', '100000') })).toBe(1);
    expect(cpus({ '/proc/self/mountinfo': v1('/'), '/proc/self/cgroup': groups('/'), ...limit(dir, '-1') })).toBe(8);
  });

  it('keeps the number of the runtime when nothing can be read', () => {
    expect(usableCpus(6, () => undefined)).toBe(6);
    expect(usableCpus(6, () => 'nonsense - \n::')).toBe(6);
  });
});

const canRun = process.platform === 'linux' && existsSync(DIST) && !process.versions.deno;

describe.skipIf(!canRun)('listenCluster() on Node.js', () => {
  const withApp = async (port: number, run: (output: () => string, ended: Promise<number | null>) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'bare-cpus-'));
    const file = join(dir, 'app.mjs');
    writeFileSync(file, `import { BareJS } from ${JSON.stringify(pathToFileURL(DIST).href)};
      const app = new BareJS();
      await app.listenCluster(${port}, 3, '127.0.0.1', { engine: 'http' });`);
    const main = spawn('node', [file], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: 'production' } });
    let output = '';
    main.stderr.on('data', (d) => { output += d; });
    const ended = new Promise<number | null>((r) => main.once('exit', r));
    try {
      await run(() => output, ended);
    } finally {
      main.kill('SIGTERM');
      await Promise.race([ended, wait(6000)]);
      main.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('names the port when another program has it', async () => {
    const other = createServer();
    const port = await new Promise<number>((r) => other.listen(0, '127.0.0.1', () => r((other.address() as any).port)));
    try {
      await withApp(port, async (output, ended) => {
        expect(await Promise.race([ended, wait(15_000)])).toBe(1);
        expect(output()).toContain(`Port ${port} is already in use`);
      });
    } finally {
      other.close();
    }
  });
});
