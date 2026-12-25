/** Memory that is never freed, sources that never stop, and what happens to requests while the server shuts down. */
import type { Rng } from '../../prng.ts';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, sleep, type Area, type Target } from '../core.ts';
import { exchange, rawRequest, wsFrame, wsHandshake, wsParse } from '../net.ts';
import { libWithoutWs } from './13-slow-input.ts';
import { clusterSeed, clusterSeeds, genCluster, runCluster, type Cluster } from '../cluster.ts';

type Leak = { kind: 'leak'; plugins: string[]; acts: Array<{ act: string }>; many: number };
type Live = { kind: 'live'; source: string; wrap: string; method: 'GET' | 'HEAD'; quiet: boolean; delay: number; leave: number; clients: number; reset: boolean };
type Defer = { kind: 'defer'; limit: number; work: number; defers: number; ends: string; where: string; net: boolean };
type Stop = { kind: 'stop'; ownWs: boolean; sockets: number; reqs: Array<{ ms: number; stream: boolean }>; ops: Array<{ op: string; at: number }>; badHook: boolean; again: boolean };
type Signal = { kind: 'signal'; ownWs: boolean; signal: string; twice: boolean; userHandler: boolean; drainHook: boolean; apps: number; sockets: number; idle: number; reqs: Array<{ ms: number; stream: boolean }> };
type Flood = { kind: 'flood'; ownWs: boolean; flood: string; size: number };
type Case = Leak | Live | Defer | Stop | Signal | Flood | Cluster;

const isBun = typeof (globalThis as any).Bun !== 'undefined';
const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await sleep(5);
  return ok();
};
const clamp = (n: number, max: number) => Math.max(0, Math.min(max, Math.floor(n) || 0));

// ---- leak: the same work in rounds, in memory
const PLUGINS: Record<string, (app: any, M: any, t: Target) => unknown> = {
  devtools: async (app, _, t) => app.use((await t.lib('devtools')).devtools({ enabled: true, maxEntries: 20 })),
  metrics: async (app, _, t) => app.use((await t.lib('metrics')).metrics({ maxRoutes: 20 })),
  otel: async (app, _, t) => {
    // The collector never answers, and an open request keeps its body in memory
    const sent: any[] = [];
    const o = (await t.lib('otel')).otel({ url: 'http://collector/', batchSize: 4, flushIntervalMs: 60_000, fetchImpl: (_: any, init: any) => { sent.push(init.body); return new Promise(() => {}); } });
    app.use(o);
    t.cleanup(() => Promise.race([o.stop?.(), sleep(50)]));
  },
  rateLimit: (app, M) => app.use(M.rateLimit({ max: 2, windowMs: 60_000, maxEntries: 20, keyGenerator: (c: any) => c.req.headers.get('x-id') ?? 'x' })),
  idempotency: (app, M) => app.use(M.idempotency({ maxKeys: 20, ttlMs: 5 })),
  cache: async (app, _, t) => { const s = await t.lib('store'); app.use((await t.lib('cache')).cache({ cache: s.toCacheStore(s.memoryStore({ maxEntries: 20 })) })); },
  compress: (app, M) => app.use(M.compress()),
  etag: (app, M) => app.use(M.etag()),
  tracing: (app, M) => app.use(M.tracing()),
  circuitBreaker: (app, M) => app.use(M.circuitBreaker()),
  timeout: (app, M) => app.use(M.timeout(50)),
  mcp: async (app, _, t) => app.use((await t.lib('mcp')).mcp()),
  hooks: (app) => { app.onRequest(() => {}); app.onResponse(() => {}); },
  derive: (app) => app.derive(() => ({ big: { [Symbol.dispose]() {} } })),
  log: (app) => app.useLog({ format: 'json', onLog() {} })
};
let serial = 0;
const ACTS: Record<string, (n: number) => [string, any?, string?]> = {
  plain: () => ['/ok'],
  id: (n) => [`/id/${n}`],
  missing: (n) => [`/nothing-${n}/${'x'.repeat(200)}`],
  query: (n) => [`/ok?u=${n}`],
  throw: (n) => [`/throw/${n}`],
  reject: (n) => [`/reject/${n}`],
  post: (n) => ['/post', { method: 'POST', body: JSON.stringify({ n }), headers: { 'content-type': 'application/json' } }],
  badJson: (n) => ['/post', { method: 'POST', body: `{${n}`, headers: { 'content-type': 'application/json' } }],
  unread: (n) => ['/unread', { method: 'POST', body: 'x'.repeat(5000 + (n % 7)) }],
  method: (n) => [`/ok`, { method: ['PURGE', 'OPTIONS', 'HEAD', 'DELETE'][n % 4] }],
  mcp: (n) => ['/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'get_id_by_id', arguments: { id: String(n) } } }), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' } }],
  sse: () => ['/sse', undefined, 'cancel'],
  abort: () => ['/slow', undefined, 'abort'],
  abortStream: () => ['/sse', undefined, 'abort']
};
const heap = async (): Promise<number> => {
  // Finalizers (undici uses them for abort signals) only run between turns of the event loop
  for (let i = 0; i < 3; i++) {
    if (isBun) (globalThis as any).Bun.gc(true); else (globalThis as any).gc?.();
    await sleep(4);
  }
  return process.memoryUsage().heapUsed;
};

/** Bytes that stay for every request of `c`, or 0 when memory stops growing. */
const growth = async (c: Leak, t: Target): Promise<number> => {
  const M = await t.lib();
  const app = new M.BareJS();
  const plugins = [...new Set(c.plugins)].filter((p) => PLUGINS[p] && p !== 'mcp');
  for (const p of plugins) await PLUGINS[p]!(app, M, t);
  app.get('/ok', () => 'ok');
  app.get('/id/:id', (ctx: any) => ctx.json({ id: ctx.params.id }));
  app.get('/throw/:id', () => { throw new Error('x'); });
  app.get('/reject/:id', async () => { await null; throw Object.assign(new Error('x'), { status: 418 }); });
  app.post('/post', async (ctx: any) => { const o: any = await ctx.jsonBody(); ctx.defer(() => {}); return ctx.json(o); });
  app.post('/unread', () => 'x');
  app.get('/slow', async (ctx: any) => { ctx.onAbort(() => {}); await sleep(1); return ctx.signal.aborted ? 'late' : 'ok'; });
  app.get('/sse', (ctx: any) => ctx.sse((async function* () { for (let i = 0; i < 1000; i++) { yield { i }; await sleep(1); } })()));
  if (c.plugins.includes('mcp')) await PLUGINS.mcp!(app, M, t);
  const acts = c.acts.map((a) => ACTS[a.act]).filter((a) => a !== undefined);
  if (acts.length === 0) return 0;
  const waits = c.acts.some((a) => ['sse', 'abort', 'abortStream'].includes(a.act));
  // The exporter keeps up to 2,048 spans for a collector that is down, so that many requests are needed to fill it
  const perRound = plugins.includes('otel') ? 120 : Math.max(waits ? 20 : 100, Math.min(waits ? 60 : 200, c.many));
  const one = async (i: number) => {
    const n = ++serial;
    const [path, init, how] = acts[i % acts.length]!(n);
    const ac = how === 'abort' ? new AbortController() : undefined;
    const req = new Request(`http://localhost${path}`, { ...init, headers: { ...init?.headers, 'x-id': `c${n}`, 'idempotency-key': `k${n}`, 'x-request-id': `r${n}`, 'accept-encoding': `gzip;q=0.${n}` }, signal: ac?.signal });
    try {
      const pending = Promise.resolve(app.fetch(req, `10.0.${(n >> 8) & 255}.${n & 255}`));
      if (ac && path === '/slow') { ac.abort(); await pending; return; }
      const res: Response = await pending;
      if (!how) { await res.arrayBuffer(); return; }
      const reader = res.body!.getReader();
      await reader.read();
      ac?.abort();
      await reader.cancel();
    } catch {}
  };
  const round = async () => {
    for (let i = 0; i < perRound; i += 10) {
      await Promise.all(Array.from({ length: 10 }, (_, k) => one(i + k)));
      await new Promise((r) => setImmediate(r));
    }
  };
  for (let i = 0; i < 2; i++) await round();
  // Bounded tables fill up first and compiled code also takes memory, so only growth that goes on for long counts
  let from = await heap();
  let bytes = 0;
  for (const rounds of [5, 10, 24, 60]) {
    for (let i = 0; i < rounds; i++) await round();
    const now = await heap();
    bytes = (now - from) / (rounds * perRound);
    if (bytes < LEAK_BYTES) return 0;
    from = now;
  }
  return Math.round(bytes);
};
const LEAK_BYTES = 80;
const leak = async (c: Leak, t: Target): Promise<string[]> => {
  const bytes = await growth(c, t);
  if (bytes === 0) return [`leak:${c.plugins.join('+')}:${c.acts[0]?.act}`];
  // The name of the finding says which part keeps the memory
  let who = 'no middleware';
  if (c.plugins.length > 0 && (await growth({ ...c, plugins: [] }, t)) === 0) {
    who = 'several middlewares together';
    for (const p of c.plugins) if ((await growth({ ...c, plugins: [p] }, t)) > 0) { who = p; break; }
  }
  return fail(`memory: grows with every request (${who})`, { 'bytes per request': bytes, acts: c.acts, plugins: c.plugins });
};

// ---- live: a source must hear that its client left
const live = async (c: Live, t: Target): Promise<string[]> => {
  const M = await t.lib();
  const app = new M.BareJS();
  let started = 0;
  let open = 0;
  let aborted = 0;
  const enc = new TextEncoder();
  const wrap = c.wrap;
  if (wrap === 'compress') app.use(M.compress());
  if (wrap === 'etag') app.use(M.etag());
  if (wrap === 'devtools' || wrap === 'cache' || wrap === 'metrics' || wrap === 'otel') await PLUGINS[wrap]!(app, M, t);
  if (wrap === 'timeout') app.use(M.timeout(5000));
  if (wrap === 'onResponse') app.onResponse((_: any, res: Response) => new Response(res.body, res));
  const ai = c.source === 'ai' ? await t.lib('ai') : undefined;
  const until1 = (ctx: any) => new Promise<void>((r) => { const done = () => { r(); }; if (ctx.signal.aborted) done(); else ctx.signal.addEventListener('abort', done); });
  app.get('/s', async (ctx: any) => {
    if (c.delay > 0) await sleep(clamp(c.delay, 60));
    if (c.source === 'signal') { started++; open++; await until1(ctx); open--; aborted++; return 'x'; }
    if (c.source === 'iterable') {
      return ctx.sse((async function* () { started++; open++; try { for (;;) { yield 'x'; await sleep(4); } } finally { open--; } })());
    }
    if (c.source === 'callback') return ctx.sse(async (send: any) => { started++; open++; const timer = setInterval(() => send('x'), 4); await until1(ctx); clearInterval(timer); open--; });
    if (c.source === 'ai') return ai!.aiStream(async (emit: any) => { started++; open++; try { while (!emit.signal?.aborted) { emit.text?.('x'); await sleep(4); } } finally { open--; } }, { signal: ctx.signal });
    let timer: any;
    return new Response(new ReadableStream({
      start(k) { started++; open++; k.enqueue(enc.encode('data: 0\n\n')); if (!c.quiet) timer = setInterval(() => { try { k.enqueue(enc.encode('data: x\n\n')); } catch {} }, 4); },
      cancel() { open--; clearInterval(timer); }
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  app.get('/n', () => 'n');
  if (wrap === 'mcp') await PLUGINS.mcp!(app, M, t);
  const port = await t.serve(app);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_s', arguments: {} } });
  const bytes = wrap === 'mcp'
    ? rawRequest('POST', '/mcp', [['Content-Type', 'application/json'], ['Accept', 'application/json, text/event-stream']], body)
    : rawRequest(c.method, '/s', [['Accept-Encoding', 'gzip']]);
  const n = Math.max(1, clamp(c.clients, 8));
  await Promise.all(Array.from({ length: n }, () => new Promise<void>((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(bytes);
      setTimeout(() => { if (c.reset) s.resetAndDestroy(); else s.destroy(); resolve(); }, Math.max(2, clamp(c.leave, 80)));
    });
    s.on('error', () => resolve());
    s.resume();
  })));
  await sleep(clamp(c.delay, 60) + 20);
  // A machine under load can be late
  if (!(await until(() => open <= 0, 2000))) {
    const what = c.source === 'stream' || c.source === 'iterable' ? 'a stream is not cancelled' : 'ctx.signal does not fire';
    fail(`lifecycle: ${what} after the client left (${wrap === 'mcp' ? 'mcp' : c.method})`, { running: open, started, source: c.source, wrap, delay: c.delay, leave: c.leave });
  }
  return [`live:${c.source}:${wrap}:${c.method}:${started > 0}:${aborted > 0}`];
};

// ---- defer: clean-up runs once, in reverse order, and only when the handler is done
const defer = async (c: Defer, t: Target): Promise<string[]> => {
  const M = await t.lib();
  const app = new M.BareJS();
  const events: string[] = [];
  const work = clamp(c.work, 60);
  const limit = Math.max(1, clamp(c.limit, 200));
  const n = clamp(c.defers, 5);
  const h = async (ctx: any) => {
    for (let i = 0; i < n; i++) ctx.defer(() => { events.push(`defer${i}`); if (c.ends === 'badDefer') throw new Error('d'); });
    if (work > 0) await sleep(work);
    events.push('done');
    if (c.ends === 'throw') throw new Error('x');
    return c.ends === 'null' ? null : 'x';
  };
  if (c.where === 'app') { app.use(M.timeout(limit)); app.get('/x', h); }
  else if (c.where === 'route') app.get('/x', M.timeout(limit), h);
  else if (c.where === 'both') { app.use(M.timeout(limit + 5)); app.get('/x', M.timeout(limit), h); }
  else app.get('/x', h);
  let status: number;
  if (c.net) {
    const x = await exchange(await t.serve(app), [rawRequest('GET', '/x')], ['GET'], { ms: 3000 });
    if (!x.list[0]) fail('lifecycle: no answer from a handler with timeout() and defer()', { ...c });
    status = x.list[0]!.status;
  } else {
    const res: Response = await app.fetch(new Request('http://localhost/x'));
    status = res.status;
    await res.text();
  }
  const want = ['done', ...Array.from({ length: n }, (_, i) => `defer${n - 1 - i}`)];
  await until(() => events.length >= want.length, work + 800);
  await sleep(2);
  if (n > 0 && events.indexOf('done') > 0) fail('lifecycle: defer() clean-up runs while the handler still works', { events, status, limit, work });
  if (events.join() !== want.join()) fail('lifecycle: defer() clean-up does not run once in reverse order', { events, want, status });
  return [`defer:${status}:${c.where}:${c.ends}`];
};

// ---- requests that are in flight during a shutdown
const handlers = (app: any, entered: () => void, left: () => void) => {
  app.get('/ok', () => 'ok');
  app.get('/slow/:ms', async (ctx: any) => { const ms = Number(ctx.params.ms); entered(); await sleep(ms); left(); return `done${ms}`; });
  app.get('/stream/:ms', (ctx: any) => {
    const ms = Number(ctx.params.ms);
    entered();
    return new Response(new ReadableStream({ async start(k) { for (let i = 0; i < 5; i++) { k.enqueue(new TextEncoder().encode('part')); await sleep(ms / 5); } k.enqueue(new TextEncoder().encode(`done${ms}`)); left(); k.close(); } }));
  });
};
const openSocket = (port: number, t: Target): Promise<{ s: net.Socket; code: () => number }> => new Promise((resolve, reject) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(wsHandshake('/ws')));
  let data = Buffer.alloc(0);
  let up = false;
  let code = 0;
  t.cleanup(() => s.destroy());
  s.on('error', () => {});
  s.on('close', () => reject(new Error('closed')));
  s.on('data', (d) => {
    data = Buffer.concat([data, d as Buffer]);
    const end = data.indexOf('\r\n\r\n');
    if (!up && end !== -1) { up = true; data = data.subarray(end + 4); resolve({ s, code: () => code }); }
    if (!up) return;
    // A polite client: it answers the close frame and ends the connection
    const close = wsParse(data).find((f) => f.op === 8);
    if (close && !code) { code = close.data.length > 1 ? close.data.readUInt16BE(0) : 1005; s.end(wsFrame(8, close.data)); }
  });
});
const slowRequest = (port: number, q: { ms: number; stream: boolean }) => {
  const ms = clamp(q.ms, 600);
  return exchange(port, [rawRequest('GET', `/${q.stream ? 'stream' : 'slow'}/${ms}`)], ['GET'], { ms: ms + 4000 })
    .then((x) => ({ ok: x.list[0]?.complete === true && x.list[0].body.toString().endsWith(`done${ms}`), got: x.data.toString().slice(-80) }));
};

const stop = async (c: Stop, t: Target): Promise<string[]> => {
  const { BareJS } = c.ownWs ? await libWithoutWs(t) : await t.lib();
  const app = new BareJS();
  const events: string[] = [];
  let entered = 0;
  let left = 0;
  let ticks = 0;
  handlers(app, () => { entered++; }, () => { left++; });
  app.ws('/ws', { message(ws: any, m: any) { ws.send(m); } });
  app.onStart(() => { events.push('start1'); if (c.badHook) throw new Error('hook'); });
  app.onStart(async () => { events.push('start2'); });
  app.onDrain(async () => { events.push(`drain1${app.shutdownSignal.aborted ? '' : ' before shutdownSignal'}`); await sleep(1); if (c.badHook) throw new Error('hook'); });
  app.onDrain(() => { events.push('drain2'); });
  app.onStop(async () => { events.push(`stop1${left < entered ? ' too early' : ''}`); await sleep(1); if (c.badHook) throw new Error('hook'); });
  app.onStop(() => { events.push('stop2'); });
  app.cron('c', 5, () => { ticks++; });
  const listeners = () => process.listenerCount('SIGTERM') + process.listenerCount('SIGINT') + process.listenerCount('message');
  const before = listeners();
  let port: number;
  try { port = await t.serve(app); } catch (e: any) {
    if (c.badHook && /hook/.test(String(e?.message))) return fail('lifecycle: an error in onStart ends listen(), an error in the other hooks is only logged', String(e.message));
    throw e;
  }
  const sockets = await Promise.all(Array.from({ length: clamp(c.sockets, 3) }, () => openSocket(port, t)));
  const reqs = c.reqs.slice(0, 6);
  const pending = reqs.map((q) => slowRequest(port, q));
  await until(() => entered >= reqs.length, 3000);
  const ops = c.ops.slice(0, 5);
  if (ops.length === 0) ops.push({ op: 'stop', at: 0 });
  const forced = ops.some((o) => o.op === 'stopNow');
  const at = Date.now();
  const calls = ops.map(async (o) => { await sleep(clamp(o.at, 60)); await (o.op === 'drain' ? app.drain() : app.stop(o.op === 'stopNow')); });
  const answers = await Promise.all(pending);
  if (!forced && answers.some((a) => !a.ok)) fail('lifecycle: a request in flight is cut by stop()', { answers, ops, reqs });
  if (await Promise.race([Promise.all(calls), sleep(8000).then(() => 'late')]) === 'late') fail('lifecycle: stop() does not end', { ops, reqs, sockets: c.sockets });
  const took = Date.now() - at;
  // A second call may return first, the hooks still belong to the first one
  await until(() => events.includes('stop2'), 1500);
  const longest = Math.max(0, ...reqs.map((q) => clamp(q.ms, 600)));
  const want = ['start1', 'start2', 'drain1', 'drain2', 'stop1', 'stop2'];
  const got = events.map((e) => (forced ? e.replace(' too early', '') : e));
  const info = { got, want, ops, reqs, badHook: c.badHook };
  if (got.some((e) => e.endsWith('too early'))) fail('lifecycle: onStop runs before the requests in flight are finished', info);
  if (got.length === want.length && got.indexOf('stop1') < got.indexOf('drain2')) fail('lifecycle: onStop runs while the onDrain hooks still work', info);
  if (got.join() !== want.join()) fail(`lifecycle: hooks run ${got.length > want.length ? 'more than once' : 'in another order or not at all'}`, info);
  if (forced && took > 4000) fail('lifecycle: stop(true) waits for connections', { took, ops });
  if (!forced && took > longest + 6500) fail('lifecycle: stop() takes longer than 5 seconds', { took, longest });
  if (await new Promise<boolean>((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) fail('lifecycle: new connections are accepted after stop()', { ops });
  const now = ticks;
  await sleep(12);
  if (ticks > now) fail('lifecycle: cron() still runs after stop()', { now, ticks });
  if (listeners() > before) fail('lifecycle: signal listeners stay after stop()', { before, after: listeners() });
  if (forced && sockets.length > 0 && !(await until(() => sockets.every((x) => x.s.destroyed || x.s.readableEnded), 1500))) fail('lifecycle: stop(true) leaves WebSockets open', { ops, sockets: c.sockets });
  if (c.again) {
    let p2 = 0;
    try { p2 = await t.serve(app); } catch (e: any) { fail('lifecycle: listen() fails after stop()', String(e?.stack ?? e).slice(0, 400)); }
    const x = await exchange(p2, [rawRequest('GET', '/ok')], ['GET'], { ms: 2500 });
    if (x.list[0]?.status !== 200) fail('lifecycle: no answer from an app that listens again after stop()', { got: x.data.toString().slice(0, 200) });
    if (app.shutdownSignal.aborted) fail('lifecycle: shutdownSignal is already aborted after listening again', {});
    await app.stop();
    if (events.filter((e) => e.startsWith('stop2')).length !== 2) fail('lifecycle: onStop does not run for the second listen()', { events });
  }
  return [`stop:${ops.map((o) => o.op).join('+')}:${took > 4000 ? 'slow' : 'fast'}:${sockets.map((s) => s.code())[0]}`];
};

// ---- child processes: signals and memory of the whole process
interface Child { port: number; pid: number; ended: () => string | undefined; out: () => string; rss: () => number; signal: (s: string) => void }
const child = async (t: Target, body: string, ownWs: boolean, listen = `await app.listen(0, '127.0.0.1', false, OPTIONS)`): Promise<Child> => {
  const dir = mkdtempSync(join(tmpdir(), 'fuzz-life-'));
  const file = join(dir, 'app.mjs');
  const src = `import module from 'node:module';
const OWN = ${ownWs && !isBun};
if (OWN) module.registerHooks?.({ resolve(n, c, next) { if (n === 'ws') throw Object.assign(new Error('not installed'), { code: 'ERR_MODULE_NOT_FOUND' }); return next(n, c); } });
const lib = (n) => import(${JSON.stringify(`${t.root}/dist/`)} + (n || ${JSON.stringify(isBun ? 'index' : 'node')}) + '.js');
const M = await lib(); const { BareJS } = M; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => process.stdout.write(s + '\\n');
const OPTIONS = ${JSON.stringify(isBun ? { maxRequestBodySize: 2e9 } : { engine: t.engine, maxRequestBodySize: 2e9 })};
const portOf = async (app, h) => { for (;;) { let a; try { a = h?.address?.(); } catch {} const p = Number(h?.port || a?.port || app.server?.port || 0); if (p > 0) return p; await sleep(5); } };
const app = new BareJS();
${body}
const handle = ${listen};
say('PORT=' + await portOf(app, handle));
`;
  writeFileSync(file, src);
  const p = spawn(process.execPath, [file], { env: { ...process.env, NODE_ENV: 'production', NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let ended: string | undefined;
  p.stdout.on('data', (d) => { if (out.length < 50_000) out += d; });
  p.stderr.on('data', (d) => { if (out.length < 50_000) out += d; });
  p.on('exit', (code, signal) => { ended = signal ?? `code ${code}`; });
  t.cleanup(() => { p.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  await until(() => /PORT=\d+/.test(out) || ended !== undefined, 8000);
  const port = Number(/PORT=(\d+)/.exec(out)?.[1]);
  if (!port) throw new Error(`child did not start: ${out.slice(-500)}`);
  return {
    port, pid: p.pid!, ended: () => ended, out: () => out, signal: (s) => p.kill(s as any),
    rss: () => { try { return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p.pid}/status`, 'utf8'))![1]) / 1024; } catch { return 0; } }
  };
};
const HANDLERS = `
app.get('/ok', () => 'ok');
app.get('/slow/:ms', async (ctx) => { const ms = Number(ctx.params.ms); say('ENTER'); await sleep(ms); say('LEAVE'); return 'done' + ms; });
app.get('/stream/:ms', (ctx) => { const ms = Number(ctx.params.ms); say('ENTER'); return new Response(new ReadableStream({ async start(k) { const e = new TextEncoder(); for (let i = 0; i < 5; i++) { k.enqueue(e.encode('part')); await sleep(ms / 5); } k.enqueue(e.encode('done' + ms)); say('LEAVE'); k.close(); } })); });
app.ws('/ws', { message(ws, m) { ws.send(m); } });
`;
const count = (s: string, w: string) => s.split(w).length - 1;

const signal = async (c: Signal, t: Target): Promise<string[]> => {
  const two = c.apps > 1;
  const kid = await child(t, `${two ? `const first = new BareJS(); first.get('/ok', () => 'ok'); first.onStop(() => say('FIRST')); await first.listen(0, '127.0.0.1', false, OPTIONS);` : ''}
${HANDLERS}${c.drainHook ? `app.onDrain(() => say('DRAIN')); ` : ''}app.onStop(async () => { await sleep(30); say('STOPPED'); });
${c.userHandler ? `process.on(${JSON.stringify(c.signal)}, () => { app.stop(); });` : ''}`, c.ownWs);
  // Long enough that the signal always arrives while they run
  const reqs = c.reqs.slice(0, 5).map((q) => ({ ...q, ms: Math.max(100, clamp(q.ms, 600)) }));
  await Promise.all(Array.from({ length: clamp(c.sockets, 3) }, () => openSocket(kid.port, t)));
  for (let i = clamp(c.idle, 3); i > 0; i--) {
    // A keep-alive connection without a request, such as one of a load balancer
    const s = net.connect(kid.port, '127.0.0.1', () => s.write(rawRequest('GET', '/ok')));
    s.on('error', () => {});
    t.cleanup(() => s.destroy());
    await new Promise<void>((r) => { s.once('data', () => r()); setTimeout(r, 1000); });
  }
  const pending = reqs.map((q) => slowRequest(kid.port, q));
  await until(() => count(kid.out(), 'ENTER') >= reqs.length, 3000);
  const at = Date.now();
  kid.signal(c.signal);
  if (c.twice) { await sleep(10); if (!kid.ended()) kid.signal(c.signal); }
  const answers = await Promise.all(pending);
  await until(() => kid.ended() !== undefined, 7500);
  const info = { signal: c.signal, answers, ended: kid.ended(), ms: Date.now() - at, out: kid.out().slice(-300), apps: c.apps };
  if (kid.ended() === undefined) fail('lifecycle: process does not end after SIGTERM', info);
  // The second Ctrl+C of an impatient person may end the process at once, that is the default of Node.js and Bun
  if (c.twice && kid.ended() === c.signal) return [`signal:${c.signal}:forced`];
  if (two && (answers.some((a) => !a.ok) || count(kid.out(), 'STOPPED') !== 1)) fail('lifecycle: the first app that has stopped ends the process while a second app still works', info);
  if (answers.some((a) => !a.ok)) fail('lifecycle: a request in flight is cut by a signal', info);
  if (kid.ended() !== 'code 0') fail('lifecycle: process ends with an error after a signal', info);
  if (count(kid.out(), 'STOPPED') !== 1) fail('lifecycle: onStop does not run to its end once before the process exits', info);
  if (kid.out().indexOf('DRAIN') > kid.out().indexOf('STOPPED')) fail('lifecycle: onDrain runs after onStop', info);
  return [`signal:${c.signal}:${c.apps}:${c.userHandler}:${Date.now() - at > 4000 ? 'slow' : 'fast'}`];
};

/** Clients that make the server hold data. `limit` is far above every documented buffer (16 MB). */
const FLOODS: Record<string, { engines?: string[]; server: string; client: (s: net.Socket, size: number, over: () => boolean) => Promise<void> }> = {
  sse: {
    server: `app.get('/x', (ctx) => ctx.sse(async (send) => { for (let i = 0; i < 4000; i++) { send('x'.repeat(SIZE)); if (i % Math.ceil(3e6 / SIZE) === 0) await sleep(1); } }));`,
    async client(s, _, over) { s.write(rawRequest('GET', '/x')); s.pause(); for (let i = 0; i < 40 && !over(); i++) await sleep(25); }
  },
  iterable: {
    server: `app.get('/x', (ctx) => ctx.sse((async function* () { for (let i = 0; ; i++) { yield 'x'.repeat(SIZE); if (i % 50 === 0) await sleep(1); } })()));`,
    async client(s, _, over) { s.write(rawRequest('GET', '/x')); s.pause(); for (let i = 0; i < 40 && !over(); i++) await sleep(25); }
  },
  download: {
    server: `app.get('/x', () => new Response(new ReadableStream({ async pull(k) { k.enqueue(new Uint8Array(SIZE)); if (Math.random() < 0.05) await sleep(1); } })));`,
    async client(s, _, over) { s.write(rawRequest('GET', '/x')); s.pause(); for (let i = 0; i < 40 && !over(); i++) await sleep(25); }
  },
  wsSend: {
    server: `app.ws('/x', { message(ws) { const b = Buffer.alloc(SIZE); let sent = 0; const timer = setInterval(() => { for (let k = 0; k < 2e7; k += SIZE + 200) { ws.send(b); sent += SIZE + 200; } if (sent > 4e8) clearInterval(timer); }, 10); } });`,
    async client(s, _, over) { s.write(wsHandshake('/x')); await new Promise((r) => s.once('data', r)); s.pause(); s.write(wsFrame(1, 'go')); for (let i = 0; i < 40 && !over(); i++) await sleep(25); }
  },
  wsPublish: {
    server: `app.ws('/x', { open(ws) { ws.subscribe('t'); }, message(ws) { const b = Buffer.alloc(SIZE); let sent = 0; const timer = setInterval(() => { for (let k = 0; k < 2e7; k += SIZE + 200) { ws.publish('t', b); sent += SIZE + 200; } if (sent > 4e8) clearInterval(timer); }, 10); } });`,
    async client(s, _, over) {
      const other = net.connect(s.remotePort!, '127.0.0.1');
      other.on('error', () => {});
      for (const x of [s, other]) { x.write(wsHandshake('/x')); await new Promise((r) => x.once('data', r)); }
      s.pause();
      other.write(wsFrame(1, 'go'));
      for (let i = 0; i < 40 && !over(); i++) await sleep(25);
      other.destroy();
    }
  },
  ping: {
    server: `app.ws('/x', { message() {} });`,
    async client(s, _, over) {
      s.write(wsHandshake('/x'));
      await new Promise((r) => s.once('data', r));
      s.pause();
      const f = Buffer.concat(Array(8000).fill(wsFrame(9, Buffer.alloc(125))));
      for (let i = 0; i < 110 && !s.destroyed && !over(); i++) if (!s.write(f)) await Promise.race([new Promise((r) => s.once('drain', r)), sleep(150)]);
    }
  },
  upload: {
    // Bun and uWebSockets.js hold an upload up to maxRequestBodySize (10 MB by default), which is a limit
    engines: ['http'],
    server: `app.post('/x', async (ctx) => { const r = ctx.req.body.getReader(); for (;;) { const x = await r.read(); if (x.done) break; await sleep(20); } return 'k'; });`,
    async client(s, _, over) {
      s.write('POST /x HTTP/1.1\r\nHost: a\r\nContent-Type: application/octet-stream\r\nContent-Length: 400000000\r\n\r\n');
      const b = Buffer.alloc(1e6);
      for (let i = 0; i < 400 && !s.destroyed && !over(); i++) if (!s.write(b) && (await Promise.race([new Promise((r) => s.once('drain', () => r(1))), sleep(700).then(() => 0)])) === 0) break;
    }
  },
  tinyChunks: {
    // A plain node:http server needs just as much memory for this (1 GB for 2.5 MB), so it is not checked there
    engines: ['bun', 'uws'],
    server: `app.post('/x', async (ctx) => 'n' + (await ctx.rawBytes()).length);`,
    async client(s, _, over) {
      s.write('POST /x HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n');
      const b = Buffer.from('1\r\nx\r\n'.repeat(50_000));
      for (let i = 0; i < 50 && !s.destroyed && !over(); i++) if (!s.write(b)) await Promise.race([new Promise((r) => s.once('drain', r)), sleep(1500)]);
      for (let i = 0; i < 10 && !over(); i++) await sleep(25);
    }
  },
  pipeline: {
    server: `app.get('/x', () => 'x'.repeat(SIZE));`,
    async client(s, _, over) {
      s.pause();
      const b = Buffer.concat(Array(500).fill(rawRequest('GET', '/x')));
      for (let i = 0; i < 60 && !s.destroyed && !over(); i++) if (!s.write(b)) await Promise.race([new Promise((r) => s.once('drain', r)), sleep(50)]);
    }
  },
  devtools: {
    server: `app.use((await lib('devtools')).devtools({ enabled: true, path: '/x', maxEntries: 20 })); app.get('/y', () => 'y'); app.get('/go', async () => { for (let i = 0; i < 4000; i++) { await app.fetch(new Request('http://localhost/y?' + 'q'.repeat(20000))); if (i % 50 === 0) await sleep(1); } return 'x'; });`,
    async client(s, _, over) {
      s.write(rawRequest('GET', '/x/stream'));
      await sleep(30);
      s.pause();
      const go = exchange(s.remotePort!, [rawRequest('GET', '/go')], ['GET'], { ms: 3000 });
      let done = false;
      go.then(() => { done = true; });
      while (!done && !over()) await sleep(25);
    }
  }
};
const flood = async (c: Flood, t: Target): Promise<string[]> => {
  const f = FLOODS[c.flood]!;
  if (process.platform !== 'linux' || (f.engines && !f.engines.includes(t.engine))) return [`skip:${c.flood}`];
  const LIMIT_MB = 170;
  const size = Math.max(64, Math.min(1_000_000, c.size));
  let result: any;
  for (let attempt = 0; attempt < 2; attempt++) {
    const kid = await child(t, `const SIZE = ${size};\napp.get('/ok', () => 'ok');\n${f.server}`, c.ownWs);
    for (let i = 0; i < 5; i++) await exchange(kid.port, [rawRequest('GET', '/ok')], ['GET']);
    const base = kid.rss();
    let max = base;
    const deadline = Date.now() + 3500;
    const over = () => { max = Math.max(max, kid.rss()); return max - base > LIMIT_MB * 1.3 || kid.ended() !== undefined || Date.now() > deadline; };
    const s = net.connect(kid.port, '127.0.0.1');
    s.on('error', () => {});
    await new Promise((r) => s.once('connect', r));
    await f.client(s, size, over);
    await sleep(20);
    over();
    const end = kid.ended();
    s.destroy();
    result = { 'before MB': Math.round(base), 'highest MB': Math.round(max), size, ownWs: c.ownWs };
    if (end !== undefined) fail(`memory: process ends (${c.flood})`, { end, out: kid.out().slice(-600) });
    // Memory is only a problem when it is not given back: garbage of a fast sender goes away by itself
    if (max - base <= LIMIT_MB) return [`flood:${c.flood}:${c.ownWs}`];
    kid.signal('SIGKILL');
  }
  return fail(`memory: no limit for a client that does not keep up (${c.flood})`, result);
};

const reqsOf = (r: Rng, max: number) => Array.from({ length: r.int(0, max) }, () => ({ ms: r.pick([0, 10, 40, 120, 300]), stream: r.bool(0.3) }));
const L = (source: string, more: Partial<Live> = {}): Live => ({ kind: 'live', source, wrap: 'none', method: 'GET', quiet: false, delay: 0, leave: 30, clients: 3, reset: false, ...more });
const S = (more: Partial<Stop> = {}): Stop => ({ kind: 'stop', ownWs: false, sockets: 0, reqs: [], ops: [{ op: 'stop', at: 0 }], badHook: false, again: false, ...more });
const G = (more: Partial<Signal> = {}): Signal => ({ kind: 'signal', ownWs: false, signal: 'SIGTERM', twice: false, userHandler: false, drainHook: true, apps: 1, sockets: 0, idle: 0, reqs: [{ ms: 200, stream: false }], ...more });
const SOURCES = ['stream', 'iterable', 'callback', 'ai', 'signal'];
const WRAPS = ['none', 'none', 'compress', 'etag', 'cache', 'devtools', 'metrics', 'otel', 'timeout', 'onResponse', 'mcp'];

const area: Area<Case> = {
  id: 14, name: 'memory-lifecycle', title: 'Memory that grows and requests during a shutdown', engines: ['bun', 'http', 'uws'], noisy: true, timeoutMs: 40_000,
  free: ['many', 'delay', 'leave', 'clients', 'limit', 'work', 'defers', 'ms', 'at', 'size', 'sockets', 'idle', 'n', 'text'],
  seeds: [
    ...['none', 'route', 'app', 'both'].map((where): Defer => ({ kind: 'defer', limit: 10, work: 30, defers: 2, ends: 'ok', where, net: false })),
    { kind: 'defer', limit: 100, work: 0, defers: 3, ends: 'throw', where: 'route', net: true },
    clusterSeed,
    L('stream'), L('stream', { delay: 50, leave: 10 }), L('stream', { quiet: true }), L('stream', { method: 'HEAD' }), L('stream', { wrap: 'mcp', leave: 60 }),
    L('iterable'), L('callback'), L('ai'), L('signal'), L('signal', { delay: 40, leave: 10 }), L('stream', { wrap: 'compress' }), L('iterable', { delay: 50, leave: 10 }),
    S(), S({ reqs: [{ ms: 200, stream: false }, { ms: 200, stream: true }], ops: [{ op: 'stop', at: 0 }, { op: 'stop', at: 10 }] }),
    S({ reqs: [{ ms: 100, stream: false }], ops: [{ op: 'drain', at: 0 }, { op: 'stop', at: 20 }], again: true }), S({ badHook: true }),
    S({ sockets: 2, again: true }), S({ sockets: 1, ownWs: true, reqs: [{ ms: 100, stream: false }] }), S({ sockets: 1, ops: [{ op: 'stopNow', at: 0 }] }),
    G(), G({ sockets: 2 }), G({ sockets: 1, ownWs: true }), G({ userHandler: true, drainHook: false }), G({ apps: 2 }), G({ twice: true, signal: 'SIGINT', idle: 1 }),
    S({ ops: [{ op: 'stop', at: 0 }, { op: 'stop', at: 0 }] }), G({ reqs: [{ ms: 250, stream: true }] }), L('callback', { method: 'HEAD' }),
    ...[['otel'], ['devtools', 'metrics', 'tracing', 'log'], ['rateLimit', 'idempotency', 'cache'], ['compress', 'etag', 'timeout', 'derive', 'hooks', 'circuitBreaker', 'mcp']]
      .map((plugins): Leak => ({ kind: 'leak', plugins, acts: [{ act: 'missing' }, { act: 'id' }, { act: 'post' }, { act: 'throw' }, { act: 'mcp' }], many: 200 })),
    ...[['plain', 'query', 'reject'], ['badJson', 'unread', 'method'], ['sse', 'abort', 'abortStream']].map((acts): Leak => ({ kind: 'leak', plugins: [], acts: acts.map((act) => ({ act })), many: 200 })),
    ...Object.keys(FLOODS).map((f): Flood => ({ kind: 'flood', ownWs: false, flood: f, size: 100_000 })),
    ...['wsSend', 'ping', 'wsPublish'].map((f): Flood => ({ kind: 'flood', ownWs: true, flood: f, size: 1_000_000 })),
    ...clusterSeeds
  ],
  gen(r: Rng): Case {
    const x = r.next();
    if (x < 0.3) {
      return { kind: 'leak', plugins: Object.keys(PLUGINS).filter(() => r.bool(0.15)), acts: Array.from({ length: r.int(1, 4) }, () => ({ act: r.pick(Object.keys(ACTS)) })), many: r.pick([50, 100, 200]) };
    }
    if (x < 0.55) return L(r.pick(SOURCES), { wrap: r.pick(WRAPS), method: r.bool(0.85) ? 'GET' : 'HEAD', quiet: r.bool(0.2), delay: r.pick([0, 0, 5, 20, 50]), leave: r.pick([2, 5, 10, 30, 60]), clients: r.int(1, 6), reset: r.bool() });
    if (x < 0.75) return { kind: 'defer', limit: r.pick([1, 5, 10, 20, 100]), work: r.pick([0, 1, 5, 10, 25, 40]), defers: r.int(0, 4), ends: r.pick(['ok', 'throw', 'null', 'badDefer']), where: r.pick(['none', 'route', 'app', 'both']), net: r.bool() };
    if (x < 0.93) {
      return S({ ownWs: r.bool(0.3), sockets: r.bool(0.18) ? r.int(1, 3) : 0, reqs: reqsOf(r, 4), ops: Array.from({ length: r.int(1, 3) }, () => ({ op: r.pick(['stop', 'stop', 'drain', 'stopNow']), at: r.pick([0, 0, 1, 10, 40]) })), badHook: r.bool(0.2), again: r.bool(0.4) });
    }
    if (x < 0.965) return G({ ownWs: r.bool(0.4), signal: r.pick(['SIGTERM', 'SIGTERM', 'SIGINT']), twice: r.bool(0.2), userHandler: r.bool(0.3), drainHook: r.bool(), apps: r.bool(0.25) ? 2 : 1, sockets: r.pick([0, 0, 1, 2]), idle: r.pick([0, 0, 1, 2]), reqs: reqsOf(r, 3) });
    if (x < 0.985) return { kind: 'flood', ownWs: r.bool(), flood: r.pick(Object.keys(FLOODS)), size: r.pick([100, 1000, 20_000, 100_000, 1_000_000]) };
    return genCluster(r);
  },
  async run(c, t) {
    // Leaks and defer() are in memory, so the third engine would only repeat them
    if (t.engine === 'uws' && (c.kind === 'leak' || (c.kind === 'defer' && !c.net))) return [`skip:${c.kind}`];
    // Bun has one WebSocket engine
    if (isBun && 'ownWs' in c && c.ownWs) return ['skip:ownWs'];
    switch (c.kind) {
      case 'leak': return leak(c, t);
      case 'live': return live(c, t);
      case 'defer': return defer(c, t);
      case 'stop': return stop(c, t);
      case 'signal': return signal(c, t);
      case 'cluster': return runCluster(c, t);
      default: return flood(c, t);
    }
  }
};
export default area;
