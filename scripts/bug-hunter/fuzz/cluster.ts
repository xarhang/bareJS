/**
 * Several workers under listenCluster(): a real cluster of 2 or 3 processes, started from a generated app file.
 *
 * Lifecycle rules (a killed worker, a killed main process, stop() and SIGTERM) are always on. Rules that need state shared
 * between workers only run for the features named in FUZZ_CLUSTER_SHARED (comma list, or `all`):
 * ratelimit, idempotency, revoke, cron, ws, store, workflow, queue, metrics.
 */
import type { Rng } from '../prng.ts';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, sleep, text, type Target } from './core.ts';
import { exchange, header, rawRequest, wsFrame, wsHandshake, wsParse } from './net.ts';

export type ClusterOp = { op: string; n: number; max: number; ms: number; text: string };
export type Cluster = { kind: 'cluster'; workers: number; ops: ClusterOp[]; end: string; reqs: Array<{ ms: number; stream: boolean }> };

const FEATURES = ['ratelimit', 'idempotency', 'revoke', 'cron', 'ws', 'store', 'workflow', 'queue', 'metrics'];
const ENDS = ['none', 'stop', 'sigterm', 'sigtermAll', 'sigkill'];
const DRAIN_MS = 3000;
const isBun = typeof (globalThis as any).Bun !== 'undefined';
const shared = (feature: string): boolean => {
  const list = (process.env.FUZZ_CLUSTER_SHARED ?? '').split(',').map((s) => s.trim());
  return list.includes('all') || list.includes(feature);
};

const op = (name: string, more: Partial<ClusterOp> = {}): ClusterOp => ({ op: name, n: 16, max: 3, ms: 30, text: 'k', ...more });
const cl = (ops: ClusterOp[], end = 'none', reqs: Cluster['reqs'] = [], workers = 2): Cluster => ({ kind: 'cluster', workers, ops, end, reqs });
const SLOW = [{ ms: 500, stream: false }, { ms: 500, stream: true }, { ms: 500, stream: false }, { ms: 500, stream: false }];
/** One start for everything, so that a short run also gets through it. */
export const clusterSeed: Cluster = cl([...FEATURES.map((f) => op(f)), op('kill')], 'stop', SLOW);
export const clusterSeeds: Cluster[] = [
  cl([], 'sigkill', SLOW),
  ...FEATURES.map((f) => cl([op(f, { text: f === 'ws' ? 'ລາວ 😀' : 'k' })])),
  cl([op('kill')]), cl([op('ratelimit', { ms: 0 }), op('idempotency', { ms: 0 })]), cl([], 'sigterm', SLOW), cl([], 'sigtermAll', SLOW), cl([], 'sigtermAll', [...SLOW, SLOW[0]!]), cl([], 'stop', SLOW, 3)
];

export const genCluster = (r: Rng): Cluster => cl(
  Array.from({ length: r.int(0, 3) }, () => op(r.pick([...FEATURES, 'kill']), { n: r.int(2, 40), max: r.int(1, 8), ms: r.pick([0, 5, 30, 100, 250]), text: text(r) })),
  r.pick(ENDS), Array.from({ length: r.int(2, 6) }, () => ({ ms: r.pick([150, 300, 600]), stream: r.bool(0.3) })), r.int(2, 3)
);

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.floor(n) || 0));
const until = async (ok: () => unknown, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await sleep(10);
  return Boolean(ok());
};
/** A zombie is dead: an orphan may stay one for as long as nobody reaps it. */
const alive = (pid: number): boolean => {
  try { return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch {
    if (process.platform === 'linux') return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
};
/** All processes under `root`, also those that never said a word. */
const descendants = (root: number): number[] => {
  const parent = new Map<number, number>();
  try {
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try { parent.set(Number(d), Number(/\) \S (\d+)/.exec(readFileSync(`/proc/${d}/stat`, 'utf8'))![1])); } catch {}
    }
  } catch {}
  const found = [root];
  for (let i = 0; i < found.length; i++) for (const [pid, up] of parent) if (up === found[i] && !found.includes(pid)) found.push(pid);
  return found.slice(1);
};

// ---- the app: every process of the cluster runs this file
const appCode = (t: Target, port: number, workers: number, ops: ClusterOp[]): string => {
  const need = new Set(ops.map((o) => o.op));
  const lib = (n: string) => JSON.stringify(`${t.root}/dist/${n}.js`);
  let body = '';
  ops.forEach((o, i) => {
    const ms = clamp(o.ms, 0, 250);
    if (o.op === 'ratelimit') body += `app.get('/rl${i}', M.rateLimit({ max: ${clamp(o.max, 1, 20)}, windowMs: ${ms ? 60000 : 'Infinity'}, keyGenerator: (c) => c.req.headers.get('x-key') ?? '' }), () => 'ok');\n`;
    if (o.op === 'idempotency') body += `app.post('/idem${i}', M.idempotency(${ms ? '' : '{ ttlMs: Infinity }'}), async () => { say('RUN ${i} ' + process.pid); await sleep(${ms}); return 'r' + process.pid + '-' + Math.random(); });\n`;
    if (o.op === 'cron') body += `app.cron('c${i}', ${100 + (ms % 150)}, () => { say('TICK ${i} ' + process.pid + ' ' + Date.now()); });\n`;
    if (o.op === 'workflow') body += `const wf${i} = defineWorkflow('w${i}', async (input, step) => { await step.run('a', async () => { say('STEP ${i} ' + process.pid); await sleep(${ms}); return 1; }); return await step.waitForEvent('e', 'go'); });
app.get('/wf${i}/:do', async (ctx) => { const id = 'r' + q(ctx, 'id'); const d = ctx.params.do;
  const s = d === 'start' ? await wf${i}.start(1, { runId: id }) : d === 'send' ? await wf${i}.sendEvent(id, 'go', 'done').catch((e) => ({ status: 'error ' + e.message })) : await wf${i}.status(id);
  return { status: s?.status ?? 'none' }; });\n`;
    if (o.op === 'queue') body += `const q${i} = createQueue({ store: S, storeKey: 'q${i}' }).process('j', (p) => { say('JOB ${i} ' + p + ' ' + process.pid); });
app.get('/q${i}/add', (ctx) => { q${i}.enqueue('j', Number(q(ctx, 'id')), { delayMs: Number(q(ctx, 'delay')) }); return 'ok'; });
app.get('/q${i}/restore', async () => ({ restored: await q${i}.restore({ claimLockMs: 0 }), delayed: q${i}.stats().delayed }));\n`;
  });
  return `${need.has('store') || need.has('queue') ? `const { memoryStore } = await import(${lib('store')}); const S = memoryStore();` : ''}
${need.has('workflow') ? `const { defineWorkflow } = await import(${lib('workflow')});` : ''}
${need.has('queue') ? `const { createQueue } = await import(${lib('queue')});` : ''}
const q = (ctx, k) => new URL(ctx.req.url).searchParams.get(k) ?? '';
app.use((ctx, next) => { ctx.setHeader('x-pid', String(process.pid)); return next(); });
${need.has('metrics') ? `const { metrics } = await import(${lib('metrics')}); const mx = metrics(); app.use(mx); app.get('/m', () => { mx.incCounter('hits', 'h'); return 'm'; });` : ''}
app.get('/pid', () => 'p');
app.get('/slow/:ms', async (ctx) => { const ms = Number(ctx.params.ms); say('ENTER ' + process.pid); await sleep(ms); return 'done' + ms; });
app.get('/stream/:ms', (ctx) => { const ms = Number(ctx.params.ms); say('ENTER ' + process.pid); return new Response(new ReadableStream({ async start(k) { const e = new TextEncoder(); for (let i = 0; i < 5; i++) { k.enqueue(e.encode('part')); await sleep(ms / 5); } k.enqueue(e.encode('done' + ms)); k.close(); } })); });
${need.has('revoke') ? `const SECRET = 'cluster-secret-of-32-characters!!';
app.get('/token', async (ctx) => await M.createToken({ sub: 'u', jti: 'j' + q(ctx, 'jti') }, SECRET));
app.get('/private', M.bareAuth(SECRET), () => 'in');
app.get('/revoke', (ctx) => { M.revokeToken(q(ctx, 'what')); return 'ok'; });` : ''}
${need.has('ws') ? `app.ws('/ws', { open(ws) { ws.subscribe('room'); ws.send(String(process.pid)); }, message(ws, m) { ws.publish('room', 'pub:' + String(m)); } });` : ''}
${need.has('store') ? `app.get('/s/:do', async (ctx) => { const k = 'x' + q(ctx, 'k'), v = q(ctx, 'v'), d = ctx.params.do;
  if (d === 'set') { await S.set(k, v); return { ok: true }; }
  if (d === 'del') { await S.del(k); return { ok: true }; }
  if (d === 'incr') return await S.incr('n' + v, 60000);
  if (d === 'lock') return { got: await S.lock('l' + k, v, 60000) };
  return { value: (await S.get(k)) ?? null }; });` : ''}
${body}
// Nothing is left running for long, also when the fuzzer itself is killed
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 60000).unref();
process.on('SIGUSR2', async () => { await cluster.stop(); process.exit(0); });
say('UP ' + process.pid);
const cluster = await app.listenCluster(${port}, ${workers}, '127.0.0.1', { ...OPTIONS, drainTimeoutMs: ${DRAIN_MS} });
`;
};

interface Kid { port: number; pid: number; lines: () => string[][]; out: () => string; ended: () => string | undefined; pids: () => number[] }
const freePort = async (): Promise<number> => {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise((r) => probe.close(r));
  return port;
};
const start = async (t: Target, workers: number, ops: ClusterOp[]): Promise<Kid> => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), 'fuzz-cluster-'));
  const file = join(dir, 'app.mjs');
  writeFileSync(file, `const M = await import(${JSON.stringify(`${t.root}/dist/${isBun ? 'index' : 'node'}.js`)});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => process.stdout.write(s + '\\n');
const OPTIONS = ${JSON.stringify(isBun ? {} : { engine: t.engine })};
const app = new M.BareJS();
${appCode(t, port, workers, ops)}`);
  const p = spawn(process.execPath, [file], { env: { ...process.env, NODE_ENV: 'production', NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let ended: string | undefined;
  const seen = new Set<number>();
  p.stdout.on('data', (d) => { if (out.length < 200_000) out += d; });
  p.stderr.on('data', (d) => { if (err.length < 20_000) err += d; });
  p.on('exit', (code, signal) => { ended = signal ?? `code ${code}`; });
  const lines = () => out.split('\n').slice(0, -1).map((l) => l.split(' '));
  const pids = () => {
    for (const l of lines()) if (l[0] === 'UP') seen.add(Number(l[1]));
    if (ended === undefined) for (const x of descendants(p.pid!)) seen.add(x);
    seen.delete(p.pid!);
    return [...seen].filter((x) => x > 1);
  };
  t.cleanup(() => {
    // The list first: after the main process is gone, its children cannot be found
    const all = [...pids(), p.pid!];
    for (const x of all) if (x !== process.pid && alive(x)) { try { process.kill(x, 'SIGKILL'); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  });
  return { port, pid: p.pid!, lines, out: () => `${err.slice(-500)} | ${out.slice(-200)}`, ended: () => ended, pids };
};

// ---- requests, each on a new connection so that the workers take turns
interface Reply { status: number; body: string; pid: number }
const get = async (port: number, path: string, headers: Array<[string, string]> = [], method = 'GET'): Promise<Reply> => {
  const x = await exchange(port, [rawRequest(method, path, headers, method === 'POST' ? 'b' : undefined, true)], [method], { ms: 4000 });
  const r = x.list[0];
  return r ? { status: r.status, body: r.body.toString(), pid: Number(header(r, 'x-pid') ?? 0) } : { status: 0, body: '', pid: 0 };
};
const many = (n: number, one: (i: number) => Promise<Reply>): Promise<Reply[]> => Promise.all(Array.from({ length: n }, (_, i) => one(i)));
const distinct = (list: Array<{ pid: number }>): number => new Set(list.map((r) => r.pid).filter((p) => p > 0)).size;
const json = (r: Reply): any => { try { return JSON.parse(r.body); } catch { return {}; } };
const clip = (s: string): string => s.slice(0, 60).toWellFormed();
const param = (s: string): string => encodeURIComponent(clip(s));
/** Waits until `count` different workers have answered. */
const workersUp = async (kid: Kid, count: number, ms: number, not = 0): Promise<Set<number>> => {
  const found = new Set<number>();
  for (const end = Date.now() + ms; found.size < count && Date.now() < end && kid.ended() === undefined;) {
    for (const r of await many(6, () => get(kid.port, '/pid'))) if (r.status === 200 && r.pid > 0 && r.pid !== not) found.add(r.pid);
    if (found.size < count) await sleep(40);
  }
  return found;
};
const listening = (port: number) => new Promise<boolean>((r) => {
  const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); });
  s.on('error', () => r(false));
});
const slow = (port: number, q: { ms: number; stream: boolean }) => {
  const ms = clamp(q.ms, 150, 600);
  return exchange(port, [rawRequest('GET', `/${q.stream ? 'stream' : 'slow'}/${ms}`, [], undefined, true)], ['GET'], { ms: ms + 5000 })
    .then((x) => ({ ok: x.list[0]?.complete === true && x.list[0].body.toString().endsWith(`done${ms}`), got: x.data.toString().slice(-60) }));
};

// ---- one step of a case
type Step = (kid: Kid, o: ClusterOp, i: number, workers: number) => Promise<string>;
const STEPS: Record<string, Step> = {
  async ratelimit(kid, o, i) {
    const max = clamp(o.max, 1, 20);
    const n = clamp(o.n, 2, 60);
    const got = await many(n, () => get(kid.port, `/rl${i}`, [['x-key', param(o.text)]]));
    const info = { max, n, statuses: got.map((r) => `${r.status}@${r.pid}`).join(' ') };
    if (got.some((r) => r.status !== 200 && r.status !== 429)) fail('cluster: a request fails under load', info);
    const allowed = got.filter((r) => r.status === 200).length;
    if (allowed < Math.min(n, max)) fail('cluster: rateLimit() refuses requests below the limit', info);
    if (distinct(got) < 2) return 'ratelimit:one-worker';
    if (shared('ratelimit') && allowed > max) fail('cluster: rateLimit() lets more than max requests of one key through', info);
    return `ratelimit:${allowed > max}`;
  },
  async idempotency(kid, o, i) {
    const headers: Array<[string, string]> = [['idempotency-key', `k${param(o.text)}`], ['content-type', 'text/plain']];
    const one = () => get(kid.port, `/idem${i}`, headers, 'POST');
    const got = await many(clamp(o.n, 2, 40), one);
    // Retries that arrive after the first answer
    for (let k = 0; k < 6; k++) got.push(await one());
    const runs = () => kid.lines().filter((l) => l[0] === 'RUN' && l[1] === String(i)).map((l) => Number(l[2]));
    await until(() => runs().length > 0, 1000);
    await sleep(30);
    const ran = runs();
    const info = { ran, replies: got.map((r) => `${r.status}@${r.pid}`).join(' ') };
    if (got.some((r) => r.status !== 200 && r.status !== 409)) fail('cluster: a request with an idempotency key fails', info);
    if (new Set(ran).size < ran.length) fail('cluster: idempotency() runs the handler twice for one key in one worker', info);
    if (distinct(got) < 2) return 'idempotency:one-worker';
    if (shared('idempotency')) {
      if (ran.length !== 1) fail('cluster: idempotency() runs the handler once per worker, not once per key', info);
      if (new Set(got.filter((r) => r.status === 200).map((r) => r.body)).size > 1) fail('cluster: idempotency() replays different answers for one key', info);
    }
    return `idempotency:${ran.length > 1}`;
  },
  async revoke(kid, o, i) {
    // An id of its own, because an earlier step can have revoked the same one
    const token = (await get(kid.port, `/token?jti=${param(o.text)}${i}`)).body;
    const auth: Array<[string, string]> = [['authorization', `Bearer ${token}`]];
    const before = await many(10, () => get(kid.port, '/private', auth));
    if (before.some((r) => r.status !== 200)) fail('cluster: a token of one worker is refused by another', before.map((r) => `${r.status}@${r.pid}`).join(' '));
    // Odd `max` revokes the jti instead of the token
    const byJti = o.max % 2 !== 0;
    const what = byJti ? `j${clip(o.text)}${i}` : token;
    const revoker = await get(kid.port, `/revoke?what=${encodeURIComponent(what)}`);
    if (revoker.status !== 200) fail('cluster: revokeToken() fails in a worker', revoker);
    await sleep(100);
    const after = await many(clamp(o.n, 8, 30), () => get(kid.port, '/private', auth));
    const info = { revokedBy: revoker.pid, byJti, after: after.map((r) => `${r.status}@${r.pid}`).join(' ') };
    if (after.some((r) => r.pid === revoker.pid && r.status !== 401)) fail('cluster: a revoked token is accepted by the worker that revoked it', info);
    const others = after.filter((r) => r.pid !== revoker.pid);
    if (others.length === 0) return 'revoke:one-worker';
    if (shared('revoke') && others.some((r) => r.status !== 401)) fail('cluster: a token revoked through one worker is accepted by the others', info);
    return `revoke:${others[0]!.status}`;
  },
  async cron(kid, o, i) {
    const every = 100 + (clamp(o.ms, 0, 250) % 150);
    const from = Date.now();
    const length = every * 6;
    await sleep(length + 60);
    const mine = () => kid.lines().filter((l) => l[0] === 'TICK' && l[1] === String(i) && Number(l[3]) >= from);
    const ticks = mine().filter((l) => Number(l[3]) < from + length);
    const by = new Set(ticks.map((l) => l[2]));
    // A shared lock may be held for a second or longer, so fewer runs are fine
    if (ticks.length === 0 && !(await until(() => mine().length > 0, 2500))) fail('cluster: cron() never runs', { every, out: kid.out() });
    if (shared('cron') && ticks.length > 8) fail('cluster: cron() runs once per worker, not once per tick', { every, 'window ms': length, runs: ticks.length, processes: [...by] });
    return `cron:${by.size > 1}`;
  },
  async ws(kid, o) {
    const socks: Array<{ s: net.Socket; frames: () => string[] }> = [];
    const open = () => new Promise<void>((resolve) => {
      let data = Buffer.alloc(0);
      let up = false;
      const s = net.connect(kid.port, '127.0.0.1', () => s.write(wsHandshake('/ws')));
      const frames = () => wsParse(data).filter((f) => f.op === 1).map((f) => f.data.toString());
      socks.push({ s, frames });
      s.on('error', () => resolve());
      s.on('data', (d) => {
        data = Buffer.concat([data, d as Buffer]);
        const end = data.indexOf('\r\n\r\n');
        if (!up && end !== -1) { up = true; data = data.subarray(end + 4); }
        if (up && frames().length > 0) resolve();
      });
      setTimeout(resolve, 2000);
    });
    try {
      await Promise.all(Array.from({ length: clamp(o.n, 6, 16) }, open));
      const live = socks.filter((x) => Number(x.frames()[0]) > 0);
      if (live.length < socks.length) fail('cluster: a WebSocket does not open', { opened: live.length, of: socks.length });
      const message = `m${clip(o.text)}`;
      const from = live[0]!;
      from.s.write(wsFrame(1, message));
      const others = live.slice(1);
      const got = (x: (typeof live)[number]) => x.frames().includes(`pub:${message}`);
      const same = others.filter((x) => x.frames()[0] === from.frames()[0]);
      const far = others.filter((x) => x.frames()[0] !== from.frames()[0]);
      await until(() => (shared('ws') ? others : same).every(got), 1500);
      await sleep(100);
      const info = { publisher: from.frames()[0], subscribers: others.map((x) => `${x.frames()[0]}:${got(x)}`).join(' ') };
      if (!same.every(got)) fail('cluster: publish() misses a subscriber of the same worker', info);
      if (others.some((x) => x.frames().filter((f) => f === `pub:${message}`).length > 1)) fail('cluster: publish() delivers a message twice', info);
      if (far.length === 0) return 'ws:one-worker';
      if (shared('ws') && !far.every(got)) fail('cluster: publish() does not reach subscribers on other workers', info);
      return `ws:${far.every(got)}`;
    } finally {
      for (const x of socks) x.s.destroy();
    }
  },
  async store(kid, o, i) {
    const k = param(o.text);
    const want = `v${clip(o.text)}`;
    const n = clamp(o.n, 6, 30);
    const show = (l: Reply[]) => l.map((r) => `${r.body}@${r.pid}`).join(' ').slice(0, 800);
    const writer = await get(kid.port, `/s/set?k=${k}&v=v${k}`);
    const read = await many(n, () => get(kid.port, `/s/get?k=${k}`));
    if (writer.status !== 200 || read.some((r) => r.status !== 200)) fail('cluster: memoryStore() fails in a worker', show([writer, ...read]));
    if (read.some((r) => r.pid === writer.pid && json(r).value !== want)) fail('cluster: memoryStore() loses a value in the worker that stored it', show(read));
    if (distinct([writer, ...read]) < 2) return 'store:one-worker';
    if (shared('store') && read.some((r) => json(r).value !== want)) fail('cluster: memoryStore() values are not shared between workers', { writer: writer.pid, read: show(read) });
    await get(kid.port, `/s/del?k=${k}`);
    const gone = await many(n, () => get(kid.port, `/s/get?k=${k}`));
    if (shared('store') && gone.some((r) => json(r).value !== null)) fail('cluster: memoryStore() del() does not reach all workers', show(gone));
    const counted = await many(n, () => get(kid.port, `/s/incr?k=${k}&v=${i}`));
    const counts = counted.map((r) => Number(json(r).count));
    if (new Set(counted.map((r) => `${r.pid}:${json(r).count}`)).size < n) fail('cluster: memoryStore() incr() gives one worker the same number twice', show(counted));
    if (shared('store') && distinct(counted) > 1 && (new Set(counts).size !== n || Math.max(...counts) !== n)) fail('cluster: memoryStore() incr() counts per worker', show(counted));
    const locks = await many(n, (j) => get(kid.port, `/s/lock?k=${k}&v=t${j}`));
    const won = locks.filter((r) => json(r).got === true);
    if (won.length === 0) fail('cluster: memoryStore() lock() is granted to nobody', show(locks));
    if (new Set(won.map((r) => r.pid)).size < won.length) fail('cluster: memoryStore() lock() is granted twice in one worker', show(locks));
    if (shared('store') && won.length > 1) fail('cluster: memoryStore() lock() is granted in more than one worker', show(locks));
    return `store:${won.length > 1}`;
  },
  async workflow(kid, o, i) {
    const id = param(o.text);
    const call = (what: string) => get(kid.port, `/wf${i}/${what}?id=${id}`);
    const started = await many(clamp(o.n, 4, 20), () => call('start'));
    const steps = () => kid.lines().filter((l) => l[0] === 'STEP' && l[1] === String(i)).map((l) => Number(l[2]));
    await until(() => steps().length > 0, 1000);
    await sleep(30);
    const ran = steps();
    const show = (l: Reply[]) => l.map((r) => `${r.status}:${json(r).status}@${r.pid}`).join(' ');
    if (started.some((r) => r.status !== 200)) fail('cluster: workflow start() fails when called at once', show(started));
    if (new Set(ran).size < ran.length) fail('cluster: a workflow step runs twice in one worker', { ran });
    if (distinct(started) < 2) return 'workflow:one-worker';
    if (shared('workflow') && ran.length !== 1) fail('cluster: a workflow step runs once per worker, not once per run', { ran, started: show(started) });
    const seen = await many(8, () => call('status'));
    if (shared('workflow') && seen.some((r) => json(r).status !== 'waiting')) fail('cluster: the state of a workflow run is not seen by all workers', show(seen));
    const sent = await call('send');
    const done = await many(8, () => call('status'));
    if (shared('workflow') && (json(sent).status !== 'completed' || done.some((r) => json(r).status !== 'completed'))) {
      fail('cluster: a workflow event sent through one worker does not finish the run for all', { sent: show([sent]), after: show(done) });
    }
    return `workflow:${ran.length > 1}:${String(json(sent).status).split(' ')[0]}`;
  },
  async queue(kid, o, i, workers) {
    const n = clamp(o.n, 2, 30);
    const added = await many(n, (j) => get(kid.port, `/q${i}/add?id=${j}&delay=0`));
    if (added.some((r) => r.status !== 200)) fail('cluster: enqueue() fails in a worker', added.map((r) => r.status).join(' '));
    const jobs = () => kid.lines().filter((l) => l[0] === 'JOB' && l[1] === String(i)).map((l) => Number(l[2]));
    await until(() => jobs().length >= n, 2000);
    await sleep(50);
    const ran = jobs().sort((a, b) => a - b);
    if (ran.join() !== Array.from({ length: n }, (_, j) => j).join()) fail('cluster: a queued job does not run exactly once', { n, ran });
    if (!shared('queue')) return `queue:${distinct(added)}`;
    // A delayed job is saved in the store. Its worker dies, another one takes the jobs over.
    let at = 0;
    for (let j = 0; j < 30 && !at; j++) {
      const r = await get(kid.port, `/q${i}/add?id=999&delay=50000`);
      if (r.pid !== kid.pid) at = r.pid;
    }
    if (!at) return 'queue:no-victim';
    await sleep(300);
    process.kill(at, 'SIGKILL');
    await workersUp(kid, workers, 12_000, at);
    // The worker that replaces it has its number, and takes them over when it uses the queue
    let back = await get(kid.port, `/q${i}/restore`);
    for (let j = 0; j < 40 && !(json(back).delayed >= 1); j++) { await sleep(50); back = await get(kid.port, `/q${i}/restore`); }
    if (!(json(back).delayed >= 1)) fail('cluster: jobs saved in memoryStore() are lost when their worker dies', { killed: at, restore: back.body, by: back.pid });
    return 'queue:restored';
  },
  async metrics(kid, o) {
    const n = clamp(o.n, 6, 40);
    const sent = await many(n, () => get(kid.port, '/m'));
    if (sent.some((r) => r.status !== 200)) fail('cluster: a request fails under load', sent.map((r) => r.status).join(' '));
    const read = async () => (await many(6, () => get(kid.port, '/metrics'))).map((r) => ({
      pid: r.pid,
      requests: [...r.body.matchAll(/http_requests_total\{[^}]*path="\/m"[^}]*\} (\d+)/g)].reduce((s, m) => s + Number(m[1]), 0),
      hits: Number(/^(?:barejs_)?hits(?:\{[^}]*\})? (\d+)/m.exec(r.body)?.[1] ?? 0)
    }));
    let got = await read();
    const total = () => got.every((x) => x.requests === n && x.hits === n);
    // Sharing may take a moment
    for (let j = 0; j < 8 && shared('metrics') && !total(); j++) { await sleep(150); got = await read(); }
    const info = { sent: n, scrapes: got };
    if (got.some((x) => x.requests > n || x.hits > n)) fail('cluster: metrics count more requests than were sent', info);
    if (distinct(sent) < 2) return 'metrics:one-worker';
    if (shared('metrics')) {
      if (got.some((x) => x.requests !== n)) fail('cluster: /metrics shows only the requests of one worker', info);
      if (got.some((x) => x.hits !== n)) fail('cluster: a custom metrics counter holds only the counts of one worker', info);
    }
    return `metrics:${total()}`;
  },
  async kill(kid, o, _, workers) {
    const victims = (await many(12, () => get(kid.port, '/pid'))).map((r) => r.pid).filter((p) => p > 0 && p !== kid.pid);
    if (victims.length === 0) return 'kill:no-victim';
    const victim = victims[clamp(o.n, 0, 1000) % victims.length]!;
    const running = many(clamp(o.n, 2, 8), () => get(kid.port, `/slow/${clamp(o.ms, 0, 250)}`));
    await sleep(10);
    process.kill(victim, 'SIGKILL');
    await running;
    const back = await workersUp(kid, workers, 12_000, victim);
    if (kid.ended() !== undefined) fail('cluster: the cluster ends when one worker is killed', { ended: kid.ended(), out: kid.out() });
    if (back.size < workers) fail('cluster: a killed worker is not replaced', { killed: victim, answering: [...back], workers, out: kid.out() });
    const after = await many(16, () => get(kid.port, '/pid'));
    if (after.some((r) => r.status !== 200)) fail('cluster: requests fail after a killed worker was replaced', after.map((r) => `${r.status}@${r.pid}`).join(' '));
    return 'kill:replaced';
  }
};

// With reusePort the system can take connections for some milliseconds after the last process is gone
const staysOpen = async (port: number): Promise<boolean> => {
  for (const end = Date.now() + 2000; await listening(port); await sleep(20)) if (Date.now() > end) return true;
  return false;
};

const ending = async (c: Cluster, kid: Kid): Promise<string> => {
  if (!ENDS.includes(c.end) || c.end === 'none') return 'none';
  const reqs = c.reqs.slice(0, 6);
  while (reqs.length < 4) reqs.push({ ms: 500, stream: false });
  const entered = () => kid.lines().filter((l) => l[0] === 'ENTER').map((l) => Number(l[1]));
  const before = entered().length;
  const pending = reqs.map((q) => slow(kid.port, q));
  await until(() => entered().length >= before + reqs.length, 3000);
  const busy = new Set(entered().slice(before)).size;
  const workers = kid.pids();
  const how = c.end === 'stop' ? 'stop()' : c.end === 'sigterm' ? 'SIGTERM to the main process' : c.end === 'sigtermAll' ? 'SIGTERM to all processes' : 'SIGKILL of the main process';
  const signal = (pid: number, s: string) => { try { process.kill(pid, s as any); } catch {} };
  // Ctrl-C and systemd signal every process, in any order
  const all = () => { for (const w of workers) signal(w, 'SIGTERM'); };
  const gap = reqs[0]!.ms % 40;
  if (c.end === 'sigtermAll' && reqs.length % 2 === 0) { all(); await sleep(gap); }
  signal(kid.pid, c.end === 'stop' ? 'SIGUSR2' : c.end === 'sigkill' ? 'SIGKILL' : 'SIGTERM');
  if (c.end === 'sigtermAll' && reqs.length % 2 === 1) { await sleep(gap); all(); }
  const answers = await Promise.all(pending);
  await until(() => kid.ended() !== undefined, DRAIN_MS + 4000);
  await until(() => workers.every((w) => !alive(w)), DRAIN_MS + 4000);
  const left = [...new Set([...workers, ...kid.pids()])].filter(alive);
  const info = { main: kid.pid, ended: kid.ended(), workers, left, answers, out: kid.out() };
  if (c.end === 'sigkill') {
    if (left.length > 0) fail('cluster: workers stay behind when the main process is killed', info);
    if (await staysOpen(kid.port)) fail('cluster: the port is not free after the main process was killed', info);
    return `sigkill:${busy > 1}`;
  }
  // Without requests on two workers, nothing is said about a cluster
  if (busy > 1 && answers.some((a) => !a.ok)) fail(`cluster: a running request is cut by ${how}`, info);
  if (kid.ended() === undefined) fail(`cluster: the main process does not end after ${how}`, info);
  if (left.length > 0) fail(`cluster: a worker stays behind after ${how}`, info);
  if (await staysOpen(kid.port)) fail(`cluster: the port stays open after ${how}`, info);
  return `${c.end}:${busy > 1}:${kid.ended()}`;
};

export const runCluster = async (c: Cluster, t: Target): Promise<string[]> => {
  if (process.platform === 'win32') return ['skip:cluster'];
  const workers = clamp(c.workers, 2, 3);
  // /metrics exists once
  const ops = c.ops.filter((o) => Object.hasOwn(STEPS, o.op)).filter((o, i, all) => o.op !== 'metrics' || all.findIndex((x) => x.op === 'metrics') === i).slice(0, 12);
  const kid = await start(t, workers, ops);
  let answered = false;
  for (const end = Date.now() + 8000; !answered && Date.now() < end && kid.ended() === undefined;) {
    answered = (await get(kid.port, '/pid')).status === 200;
    if (!answered) await sleep(40);
  }
  if (!answered) fail('cluster: listenCluster() does not answer', { ended: kid.ended(), out: kid.out() });
  if ((await workersUp(kid, workers, 8000)).size < 2) return ['skip:cluster-one-worker'];
  const seen: string[] = [];
  for (let i = 0; i < ops.length; i++) seen.push(`cluster:${await STEPS[ops[i]!.op]!(kid, ops[i]!, i, workers)}`);
  seen.push(`cluster:end:${await ending(c, kid)}`);
  return seen;
};
