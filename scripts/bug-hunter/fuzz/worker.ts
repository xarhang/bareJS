/**
 * Runs the cases of one area in its own process. `run.ts` starts it with Bun or Node.js and watches it, because
 * "one request ends the whole process" is one of the problems to find.
 *
 *   worker.ts loop   <area> <engine> <seed> <ms> <journal> <corpus>
 *   worker.ts replay <area> <engine> <file> <times>
 *
 * Every line on fd 3 is one JSON message. Deno cannot write to fd 3, so there a message is a line on stdout that
 * starts with \u0001fuzz:. The journal always holds the case that is running.
 */
import { closeSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import { createRng } from '../prng.ts';
import { areaById } from './areas/index.ts';
import { mutate, shrink, sleep, Violation, type Area, type Engine, type Target } from './core.ts';

const [mode, areaId, engineArg, ...rest] = process.argv.slice(2);
const area: Area = await areaById(Number(areaId));
const engine = engineArg as Engine;
const root = process.env.FUZZ_TARGET!;
const isBun = typeof (globalThis as any).Bun !== 'undefined';
const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const send = (msg: unknown) => {
  if (!isDeno) { writeSync(3, JSON.stringify(msg) + '\n'); return; }
  // The line break first: something else may have written half a line. A pipe can take a part only, or be full.
  const data = new TextEncoder().encode(`\n\u0001fuzz:${JSON.stringify(msg)}\n`);
  for (let at = 0; at < data.length;) {
    try { at += writeSync(1, data, at); } catch (e: any) { if (e?.code !== 'EAGAIN') throw e; }
  }
};
for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) if (!process.env.FUZZ_DEBUG) console[k] = () => {};

// On Deno the main entry is used, which picks its Node.js driver by itself
const lib = (name = '') => import(`${root}/dist/${name || (isBun || isDeno ? 'index' : 'node')}.js`);

/** An error message without the parts that differ from case to case. */
const plainMessage = (m: string): string => m.split('\n')[0]!.replace(/"[^"]*"|\/\^.*\/|'[^']*'/g, '…').replace(/\d+/g, 'N').slice(0, 100);

const portOf = async (app: any, handle: any): Promise<number> => {
  for (let i = 0; i < 400; i++) {
    let address: any;
    try { address = handle?.address?.(); } catch {}
    const port = Number(handle?.port || address?.port || app.server?.port || app.server?.raw?.port || 0);
    if (port > 0) return port;
    await sleep(5);
  }
  throw new Error('fuzzer: the server did not start');
};

const runCase = async (c: any): Promise<string[]> => {
  const undo: Array<() => unknown> = [];
  const target: Target = {
    engine, root, lib,
    cleanup: (fn) => { undo.push(fn); },
    async serve(app, options = {}) {
      undo.push(() => app.stop(true));
      let handle: any;
      try {
        handle = await app.listen(0, '127.0.0.1', false, { ...(engine === 'bun' || engine === 'deno' ? {} : { engine }), ...options });
      } catch (e: any) {
        const why = String(e?.message ?? e);
        throw new Violation(`listen() refuses the app: ${plainMessage(why)}`, why);
      }
      return portOf(app, handle);
    }
  };
  const limit = area.timeoutMs ?? 10_000;
  let timer: any;
  try {
    return await Promise.race([
      area.run(c, target),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Violation('hangs', `no end after ${limit} ms`)), limit); })
    ]);
  } finally {
    clearTimeout(timer);
    for (const fn of undo.reverse()) {
      try { await Promise.race([fn(), sleep(1000)]); } catch {}
    }
  }
};

/** The broken rule, or undefined. Errors of the fuzzer itself are not hidden: they get their own rule. */
const verdict = async (c: any): Promise<{ v?: Violation; seen: string[] }> => {
  try {
    return { seen: await runCase(c) };
  } catch (e: any) {
    if (e instanceof Violation) return { v: e, seen: [] };
    return { v: new Violation(`fuzzer-error ${plainMessage(String(e?.message ?? e))}`, String(e?.stack ?? e).slice(0, 600)), seen: [] };
  }
};

/** V8 can say which code a case reached for the first time. Bun and Deno have no such API, so there only `seen` is used. */
const startCoverage = async (): Promise<() => Promise<string[]>> => {
  if (isBun || isDeno) return async () => [];
  const { Session } = await import('node:inspector/promises');
  const s = new Session();
  s.connect();
  await s.post('Profiler.enable');
  await s.post('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
  return async () => {
    const { result } = await s.post('Profiler.takePreciseCoverage');
    const out: string[] = [];
    for (const file of result) {
      if (!file.url.includes('/dist/')) continue;
      const name = file.url.slice(file.url.lastIndexOf('/') + 1);
      for (const fn of file.functions) for (const r of fn.ranges) if (r.count > 0) out.push(`${name}:${r.startOffset}`);
    }
    return out;
  };
};

const loop = async () => {
  const [seedArg, msArg, journalPath, corpusPath] = rest as [string, string, string, string];
  const r = createRng(Number(seedArg));
  const end = Date.now() + Number(msArg);
  const journal = openSync(journalPath, 'w');
  const stored: any[] = existsSync(corpusPath) ? JSON.parse(readFileSync(corpusPath, 'utf8')) : [];
  const corpus: any[] = [];
  const only = process.env.FUZZ_KIND;
  const wanted = (c: any): boolean => !only || c.kind === only;
  const seeds = area.seeds.filter(wanted);
  const gen = (): any => { for (let i = 0; i < 20_000; i++) { const c = area.gen(r); if (wanted(c)) return c; } throw new Error(`area ${area.id} makes no case of the kind ${only}`); };
  const queue: any[] = [...seeds, ...r.shuffle(stored.filter(wanted))];
  const reached = new Set<string>();
  const broken = new Set<string>();
  const coverage = await startCoverage();
  await coverage();
  let runs = 0;
  let fresh: any[] = [];
  let coverageMs = 0;
  let caseMs = 0;
  while (Date.now() < end) {
    let c: any;
    let how = 'random';
    if (queue.length > 0) { c = queue.shift(); how = runs < seeds.length ? 'seed' : 'corpus'; }
    else if (corpus.length > 1 && r.bool(0.6)) { c = mutate(r, r.pick(corpus), r.pick(corpus), area.free); how = 'mutated'; }
    else c = gen();
    // One write per case, padded so that the end of a longer earlier case cannot remain
    writeSync(journal, JSON.stringify({ n: runs, how, c }) + '\n' + ' '.repeat(16) + '\n', 0);
    const at = performance.now();
    const { v, seen } = await verdict(c);
    caseMs += performance.now() - at;
    runs++;
    if (v) {
      if (!broken.has(v.rule)) {
        broken.add(v.rule);
        const left = Math.max(1000, Math.min(area.noisy ? 6000 : 12_000, end - Date.now()));
        const small = await shrink(c, area.free, async (x) => (await verdict(x)).v?.rule === v.rule, left);
        send({ type: 'finding', rule: v.rule, detail: v.detail.slice(0, 1500), case: small, original: c, how, runs });
      }
      continue;
    }
    let news = seen.filter((s) => !reached.has(s));
    if (coverageMs < caseMs * 0.5 + 200) {
      const t = performance.now();
      news = news.concat((await coverage()).filter((s) => !reached.has(s)));
      coverageMs += performance.now() - t;
    }
    if (news.length > 0 || how === 'seed') {
      for (const s of news) reached.add(s);
      corpus.push(c);
      if (how !== 'seed' && JSON.stringify(c).length < 20_000) fresh.push(c);
    }
    if (runs % 200 === 0) send({ type: 'progress', runs, reached: reached.size, corpus: corpus.length });
  }
  closeSync(journal);
  fresh = fresh.slice(-150);
  send({ type: 'done', runs, reached: reached.size, corpus: fresh });
};

const replay = async () => {
  const { cases } = JSON.parse(readFileSync(rest[0]!, 'utf8'));
  for (let i = 0; i < Number(rest[1] ?? 1); i++) {
    for (const c of cases) {
      const { v } = await verdict(c);
      // An error that escapes a moment later also counts
      await sleep(30);
      send({ type: 'replayed', rule: v?.rule ?? null, detail: v?.detail.slice(0, 1500) });
    }
  }
};

await (mode === 'loop' ? loop() : replay());
process.exit(0);
