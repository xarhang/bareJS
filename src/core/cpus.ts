/** Returns the text of a file, or `undefined` when it cannot be read. */
type ReadText = (path: string) => string | undefined;

const lines = (text: string | undefined): string[] => text?.split('\n') ?? [];

/** The smallest limit in `dir` and in the groups above it, up to `mount`. A group cannot use more than the one it is in. */
const smallestLimit = (mount: string, dir: string, limitOf: (dir: string) => number): number => {
  let limit = Infinity;
  for (;;) {
    const here = limitOf(mount + dir);
    // -1 and `max` mean no limit
    if (here > 0) limit = Math.min(limit, here);
    if (!dir) return limit;
    dir = dir.slice(0, dir.lastIndexOf('/'));
  }
};

/** CPU time that this process may use, in cores, such as `1.5` for `docker run --cpus=1.5`. `Infinity` without a limit. */
const cpuQuota = (read: ReadText): number => {
  // Lines such as `1:cpu,cpuacct:/docker/1a2b`, and `0::/` for version 2
  const groups = lines(read('/proc/self/cgroup')).map((line) => /^\d+:([^:]*):(.*)$/.exec(line));
  let quota = Infinity;
  for (const line of lines(read('/proc/self/mountinfo'))) {
    const [mounted, fs] = line.split(' - ');
    const [, , , root = '', mount = ''] = mounted!.split(' ');
    const [type, , options = ''] = fs?.split(' ') ?? [];
    const v2 = type === 'cgroup2';
    if (!v2 && !(type === 'cgroup' && options.split(',').includes('cpu'))) continue;
    const path = groups.find((group) => (v2 ? group?.[1] === '' : group?.[1]!.split(',').includes('cpu')))?.[2] ?? '/';
    // A container sees its own group as the root of the mount, while `path` may still be the full one
    const base = root === '/' ? '' : root;
    const dir = path.startsWith(`${base}/`) && !path.includes('/..') ? path.slice(base.length).replace(/\/$/, '') : '';
    quota = Math.min(quota, smallestLimit(mount, dir, (at) => {
      const [max, period] = v2
        ? (read(`${at}/cpu.max`) ?? '').split(' ')
        : [read(`${at}/cpu.cfs_quota_us`), read(`${at}/cpu.cfs_period_us`)];
      return Number(max) / Number(period);
    }));
  }
  return quota;
};

/** How many cores a list such as `0-2,5` names. */
const countCores = (list: string): number =>
  list.split(',').reduce((sum, range) => {
    const [first, last = first] = range.split('-').map(Number);
    return sum + last! - first! + 1;
  }, 0);

/**
 * How many processes can really work at the same time, at least 1. `fallback` is the number that the runtime reports.
 * Bun and Node.js miss the CPU limit of many containers, and round 1.9 cores down to 1. Here, half a core or more
 * counts as one, because an app that needs its CPU time would otherwise leave that part unused.
 */
export const usableCpus = (fallback: number, read: ReadText): number => {
  const quota = cpuQuota(read);
  if (quota === Infinity) return fallback;
  // `fallback` may already hold the quota, rounded down
  const allowed = /^Cpus_allowed_list:\s*([\d,-]+)$/m.exec(read('/proc/self/status') ?? '');
  return Math.max(1, Math.min(allowed ? countCores(allowed[1]!) : fallback, Math.round(quota)));
};
