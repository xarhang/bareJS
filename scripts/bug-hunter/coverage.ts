/**
 * Runs the basic checks and writes which public name and option has which kind of check, on which runtime.
 *
 *   bun|node scripts/bug-hunter/coverage.ts [--target=dir] [--out=dir] [--report] [--runtime=bun|node] [--only=text]
 *
 * It runs on Bun and on Node.js (the other one in a child process; `--runtime` keeps one). It exits with 1 when a check fails,
 * when a public name or option has no 'basic' check, when it has neither a fuzz area that uses it nor a reason in
 * `fuzz/no-rule.txt`, or when a check or that list names something that does not exist any more.
 * `--out` writes coverage.md and coverage.json, `--report` prints the whole table.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checks, tempDir, type CheckKind, type Runtime, type Tools } from './basics/lib.ts';
import { arg, defaultTarget, isBun, moduleFiles, readSurface } from './surface.ts';

/** Names without a basic check, each with the reason. Keep it short: everything else must have one. */
const EXEMPT: Array<{ id: RegExp; why: string; runtime?: Runtime }> = [
  { id: /^store\/(kvStore\(\)\.(lock|unlock|keys|close)|(d1|upstash)Store\(\)\.close)\(\)$/, why: 'optional member of BareStore that this one does not have' },
  { id: /^BareJS\.listen\.http[23]$/, why: 'needs Bun 1.5' },
  { id: /^BareJS\.listen\.idleTimeout$/, why: 'an option for Bun', runtime: 'node' },
  { id: /^BareJS\.listen\.wsMaxPayloadLength$/, why: 'used by uWebSockets.js only, which is optional; area 6 runs that engine' },
  { id: /^agent\/tokenBudgetInterceptor\(\)\.(beforeModel|beforeTool|afterTool)\(\)$/, why: 'optional member of AgentInterceptor that this one does not have' },
  { id: /^agent\/toolApprovalInterceptor\(\)\.(beforeModel|afterModel|afterTool)\(\)$/, why: 'optional member of AgentInterceptor that this one does not have' }
];
const CHECK_LIMIT_MS = 15_000;
const KINDS: CheckKind[] = ['basic', 'wrong-input', 'attack'];

interface Result { name: string; kind: CheckKind; covers: string[]; module: string; status: 'ok' | 'failed' | 'known'; error?: string; known?: string; ms: number }

const root = resolve(arg('target') ?? defaultTarget());
const here = import.meta.dirname;
const runtime: Runtime = isBun ? 'bun' : 'node';

const runChecks = async (): Promise<Result[]> => {
  for (const f of readdirSync(join(here, 'basics')).filter((n) => n.endsWith('.ts') && n !== 'lib.ts').sort()) await import(pathToFileURL(join(here, 'basics', f)).href);
  const files = moduleFiles(root);
  const load = (module: string) => import(pathToFileURL(files[module]!.js).href);
  const out: Result[] = [];
  const restore: Array<() => void> = [];
  const only = arg('only');
  // `listen()` prints a banner
  if (!process.env.FUZZ_DEBUG) for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) { const own = console[k]; console[k] = () => {}; restore.push(() => { console[k] = own; }); }
  // An error that nobody catches would end a server: it fails the check that is running
  let stray: any;
  const onStray = (e: unknown) => { stray ??= new Error(`uncaught, ends the process: ${(e as any)?.message ?? e}`, { cause: e }); };
  for (const event of ['uncaughtException', 'unhandledRejection']) { process.on(event, onStray); restore.push(() => { process.off(event, onStray); }); }
  for (const c of checks) {
    stray = undefined;
    if (c.runtimes && !c.runtimes.includes(runtime)) continue;
    if (only && !`${c.module} ${c.name} ${c.covers.join(' ')}`.includes(only)) continue;
    const undo: Array<() => unknown> = [];
    const at = performance.now();
    let error: any;
    let timer: any;
    try {
      const lib = await load(c.module);
      const t: Tools = {
        lib, module: c.module, edge: c.module === 'edge', runtime, root, load,
        App: c.module === 'edge' ? lib.BareEdge : (await load('')).BareJS,
        cleanup: (fn) => { undo.push(fn); },
        tmp: () => { const d = tempDir(); undo.push(d.remove); return d.dir; },
        async serve(app, options = {}) {
          undo.push(() => app.stop(true));
          const handle = await app.listen(0, '127.0.0.1', false, { ...(isBun ? {} : { engine: 'http' }), ...options });
          for (let i = 0; i < 400; i++) {
            const port = Number(handle?.port || handle?.address?.()?.port || app.server?.port || 0);
            if (port > 0) return `${options.tls ? 'https' : 'http'}://127.0.0.1:${port}`;
            await new Promise((r) => setTimeout(r, 5));
          }
          throw new Error('the server did not start');
        }
      };
      await Promise.race([
        (async () => c.fn(t))(),
        new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no end after ${CHECK_LIMIT_MS} ms`)), CHECK_LIMIT_MS); })
      ]);
    } catch (e) { error = e ?? new Error('threw nothing'); }
    clearTimeout(timer);
    for (const fn of undo.reverse()) try { await fn(); } catch {}
    // One turn, so that a rejection of this check is not counted for the next one
    await new Promise((r) => setImmediate(r));
    error ??= stray;
    const place = /basics\/[\w-]+\.ts:\d+/.exec(String(error?.cause?.stack ?? '') + String(error?.stack ?? ''))?.[0];
    out.push({
      name: c.name, kind: c.kind, covers: c.covers, module: c.module, ms: Math.round(performance.now() - at),
      status: error ? (c.known ? 'known' : 'failed') : 'ok', known: c.known,
      error: error && `${String(error.message ?? error).split('\n').filter(Boolean).slice(0, 12).join('\n').slice(0, 900)}${place ? ` (${place})` : ''}`
    });
  }
  for (const f of restore) f();
  return out;
};

/**
 * Fuzz areas (and `guided`) that use a name: all its words are in the code of the file, and so is the name of its sub-path
 * in quotes, as in `lib('grpc')`. Comments do not count. It cannot see whether the rule is a good one.
 */
const mentions = (): ((id: string, module: string) => string[]) => {
  const dir = join(here, 'fuzz/areas');
  const files = [...readdirSync(dir).filter((f) => /^\d\d-.*\.ts$/.test(f)).map((f) => ({ area: f.slice(0, 2), path: join(dir, f) })), { area: 'guided', path: join(here, 'guided/targets.ts') }].map(({ area, path }) => {
    const own = readFileSync(path, 'utf8');
    // The stores that several areas share
    const code = (own.includes("'../stores.ts'") ? `${readFileSync(join(here, 'fuzz/stores.ts'), 'utf8')}\n${own}` : own).replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/(^|\s)\/\/ .*$/gm, '');
    return { area, words: new Set(code.match(/[A-Za-z_]\w*/g)), modules: new Set([...code.matchAll(/['"`]([\w-]+)['"`]/g)].map((m) => m[1]!)) };
  });
  return (id, module) => {
    const words = id.replace(/^[\w-]+\//, '').split(/\W+/).filter((w) => w && !['emit', 'step'].includes(w));
    // Method calls in areas are written on a variable, so the class name of a context does not have to appear
    const wanted = /^(Context|EdgeContext)$/.test(words[0]!) ? words.slice(1) : words;
    return files.filter((f) => (!module || f.modules.has(module)) && wanted.every((w) => f.words.has(w))).map((f) => f.area);
  };
};

/** Names without a fuzz rule, each with its reason: the line that starts with `##` above it. */
const readNoRule = (): Map<string, string> => {
  const out = new Map<string, string>();
  let why = '';
  for (const line of readFileSync(join(here, 'fuzz/no-rule.txt'), 'utf8').split('\n')) {
    if (line.startsWith('##')) why = line.slice(2).trim();
    else if (!line.startsWith('#')) for (const id of line.split(/\s+/).filter(Boolean)) out.set(id, why);
  }
  return out;
};

const other: Runtime = isBun ? 'node' : 'bun';
const child = (): Promise<Result[] | undefined> => new Promise((done) => {
  if (spawnSync(other, ['--version']).status !== 0) return done(undefined);
  const p = spawn(other, [import.meta.filename, `--target=${root}`, '--child', ...process.argv.filter((a) => a.startsWith('--only='))], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  let text = '';
  p.stdout.on('data', (d) => { text += d; });
  p.on('close', (code) => {
    const line = text.split('\n').find((l) => l.startsWith('@@'));
    if (line) return done(JSON.parse(line.slice(2)));
    done([{ name: `the run on ${other} ended early (exit ${code})`, kind: 'basic', covers: [], module: '', status: 'failed', error: text.slice(-500), ms: 0 }]);
  });
});

if (process.argv.includes('--child')) {
  const results = await runChecks();
  process.stdout.write(`@@${JSON.stringify(results)}\n`, () => process.exit(0));
} else {
  const started = performance.now();
  const results: Partial<Record<Runtime, Result[]>> = {};
  const wanted = arg('runtime');
  const surface = await readSurface(root);
  // The two runs do not share CPU, so that times stay honest
  if (wanted !== other) results[runtime] = await runChecks();
  if (wanted !== runtime) { const r = await child(); if (r) results[other] = r; else console.log(`${other} is not installed: only ${runtime} was checked`); }
  const runtimes = (['bun', 'node'] as Runtime[]).filter((r) => results[r]);
  const ids = new Set(surface.items.map((i) => i.id));
  const areasOf = mentions();
  const noRule = readNoRule();
  const problems = [...surface.problems];
  const rows = surface.items.map((i) => {
    const count = (k: CheckKind) => Object.fromEntries(runtimes.map((r) => [r, results[r]!.filter((x) => x.kind === k && x.status !== 'failed' && x.covers.includes(i.id)).length])) as Record<Runtime, number>;
    const row = { ...i, basic: count('basic'), 'wrong-input': count('wrong-input'), attack: count('attack'), areas: areasOf(i.id, i.module), exempt: undefined as string | undefined };
    const missing = runtimes.filter((r) => row.basic[r] === 0);
    const reason = EXEMPT.find((e) => e.id.test(i.id) && (!e.runtime || missing.every((r) => r === e.runtime)));
    if (missing.length > 0 && reason) row.exempt = reason.why;
    else if (missing.length > 0 && !arg('only')) problems.push(`no basic check on ${missing.join(' and ')}: ${i.id} [${i.what}]`);
    if (row.areas.length === 0 && !noRule.get(i.id) && !arg('only')) problems.push(`no fuzz rule: ${i.id} [${i.what}]: use it in an area of scripts/bug-hunter/fuzz/areas, or write the reason in fuzz/no-rule.txt`);
    return row;
  });
  const failed = runtimes.flatMap((r) => results[r]!.filter((x) => x.status === 'failed').map((x) => `${r}: ${x.kind} check failed: ${x.module || 'main'}: ${x.name}\n    ${x.error?.replaceAll('\n', '\n    ')}`));
  const known = runtimes.flatMap((r) => results[r]!.filter((x) => x.status === 'known').map((x) => `${r}: ${x.module || 'main'}: ${x.name}: ${x.known}\n    ${x.error?.split('\n')[0]}`));
  // The older names of an alias lead to the same item
  const stale = new Set(runtimes.flatMap((r) => results[r]!.flatMap((x) => x.covers)).filter((id) => !ids.has(id) && !(id in surface.aliases)));
  for (const s of stale) problems.push(`a check covers a name that does not exist: ${s}`);
  for (const id of noRule.keys()) if (!ids.has(id)) problems.push(`fuzz/no-rule.txt has a name that does not exist: ${id}`);
  const fixed = [...new Set(runtimes.flatMap((r) => results[r]!.filter((x) => x.known && x.status === 'ok').map((x) => x.name)))].filter((n) => !runtimes.some((r) => results[r]!.some((x) => x.name === n && x.status === 'known')));

  const mark = (n: Record<Runtime, number>) => runtimes.map((r) => (n[r] ? String(n[r]) : '-')).join(' / ');
  const summary = runtimes.flatMap((r) => (['export', 'method', 'option'] as const).map((kind) => {
    const of = rows.filter((x) => x.kind === kind);
    return { runtime: r, kind, total: of.length, ...Object.fromEntries(KINDS.map((k) => [k, of.filter((x) => x[k][r] > 0 || (k === 'attack' && x.areas.length > 0)).length])), exempt: of.filter((x) => x.exempt).length };
  }));
  const head = ['| Runtime | Kind | Total | Basic | Wrong input | Attack (checks or areas) | Exempt |', '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ...summary.map((s: any) => `| ${s.runtime} | ${s.kind} | ${s.total} | ${s.basic} | ${s['wrong-input']} | ${s.attack} | ${s.exempt} |`)];
  const md = ['# Coverage of the public names and options', '', ...head, '',
    `Columns show the number of checks on ${runtimes.join(' / ')}. "Areas" are the fuzz areas that use the name.`, '',
    ...(known.length ? ['## Known problems', '', ...known.map((k) => `- ${k.split('\n')[0]}`), ''] : []),
    '| Name | Kind | Basic | Wrong input | Attack | Areas | Note |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((x) => `| \`${x.id}\` | ${x.kind} | ${mark(x.basic)} | ${mark(x['wrong-input'])} | ${mark(x.attack)} | ${x.areas.join(' ')} | ${x.exempt ?? ''} |`), ''];
  if (arg('out')) {
    const dir = resolve(arg('out')!);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'coverage.md'), md.join('\n'));
    writeFileSync(join(dir, 'coverage.json'), JSON.stringify({ target: root, runtimes, summary, problems, rows, results }, null, 1));
  }
  console.log((process.argv.includes('--report') ? md : head).join('\n'));
  if (known.length) console.log(`\nKnown problems (they do not fail the run):\n  ${known.join('\n  ')}`);
  if (fixed.length) console.log(`\nFixed, remove \`known\`:\n  ${fixed.join('\n  ')}`);
  const ruled = rows.filter((x) => x.areas.length > 0 && noRule.has(x.id)).map((x) => x.id);
  if (ruled.length) console.log(`\nIn fuzz/no-rule.txt, but an area uses them now: ${ruled.join(' ')}`);
  if (failed.length) console.log(`\nFailed:\n  ${failed.join('\n  ')}`);
  if (problems.length) console.log(`\nProblems:\n  ${problems.join('\n  ')}`);
  const n = runtimes.map((r) => `${results[r]!.length} on ${r}`).join(', ');
  console.log(`\n${failed.length + problems.length ? 'FAILED' : 'OK'}: checks ${n}; ${failed.length} failed, ${known.length} known, ${problems.length} problems (${((performance.now() - started) / 1000).toFixed(1)} s)`);
  process.exit(failed.length + problems.length ? 1 : 0);
}
