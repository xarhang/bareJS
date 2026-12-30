/**
 * BareJS area fuzzer (`bun run test:fuzz`)
 *
 *   bun scripts/bug-hunter/fuzz/run.ts --areas=1,2 --seconds=60        fuzz the build in ./dist
 *   bun scripts/bug-hunter/fuzz/run.ts --replay=finding.json           run one stored case again
 *
 *   --target=<dir>   directory with the `dist/` to test (default: this repository)
 *   --baseline=<dir> baseline package directory for Area 22 (default: auto-install barejs@latest under <out>/npm-latest)
 *   --engines=a,b    bun, http (node:http), uws (needs --uws=<dir with node_modules/uWebSockets.js>) and/or deno
 *   --deno=<path>    the Deno program (default: DENO from the environment, then `deno` on the PATH). Without it, deno is skipped
 *   --out=<dir>      findings.json, report.md and the corpus for the next run (default: .fuzz)
 *   --kind=<name>    only the cases of this `kind`, in areas that have kinds
 *   FUZZ_REDIS_URL   in the environment: the Redis for area 25, such as redis://127.0.0.1:6379. Without it, that area is skipped
 *   --seed=<n>       repeat the random choices of an earlier run
 *
 * Ends with exit code 1 when a problem was found that breaks again in a new process.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { areaById, areaIds } from './areas/index.ts';
import { shrink, type Area, type Engine } from './core.ts';

const here = dirname(fileURLToPath(import.meta.url));
const args = new Map(process.argv.slice(2).map((a) => { const i = a.indexOf('='); return i === -1 ? [a.slice(2), 'true'] : [a.slice(2, i), a.slice(i + 1)]; }));
const target = resolve(args.get('target') ?? join(here, '../../..'));
const out = resolve(args.get('out') ?? '.fuzz');
const uwsDir = args.get('uws') ? resolve(args.get('uws')!) : undefined;
const seconds = Number(args.get('seconds') ?? 60);
const seed = Number(args.get('seed') || 0) >>> 0 || ((Date.now() ^ (Math.random() * 0x1_0000_0000)) >>> 0);
const wantedEngines = args.get('engines')?.split(',');
const hasUws = uwsDir !== undefined && existsSync(join(uwsDir, 'node_modules/uWebSockets.js'));
const denoArg = args.get('deno') || process.env.DENO;
const deno = denoArg ? resolve(denoArg) : (process.env.PATH ?? '').split(delimiter).map((d) => join(d, 'deno')).find((p) => existsSync(p));
const hasDeno = deno !== undefined && existsSync(deno);
mkdirSync(out, { recursive: true });

const resolveBaseline = (needBaseline: boolean): string | undefined => {
  if (!needBaseline) return undefined;
  const given = args.get('baseline') || process.env.FUZZ_BASELINE;
  if (given) {
    const p = resolve(given);
    if (existsSync(join(p, 'dist'))) return p;
    if (existsSync(join(p, 'node_modules/barejs/dist'))) return join(p, 'node_modules/barejs');
    throw new Error(`--baseline: no dist/ found in ${p}`);
  }
  const cacheDir = join(out, 'npm-latest');
  const pkgDir = join(cacheDir, 'node_modules/barejs');
  if (!existsSync(join(pkgDir, 'dist'))) {
    mkdirSync(cacheDir, { recursive: true });
    const res = spawnSync(
      'npm',
      ['install', '--prefix', cacheDir, '--no-audit', '--no-fund', '--ignore-scripts', 'barejs@latest'],
      { stdio: 'inherit' }
    );
    if (res.status !== 0 || !existsSync(join(pkgDir, 'dist'))) {
      throw new Error(`Failed to install barejs@latest into ${cacheDir}; pass --baseline=<dir> when offline`);
    }
  }
  return pkgDir;
};

let activeBaseline: string | undefined;

/** Areas that also run on Deno, so that area files do not have to name it. */
const DENO_AREAS = new Set<number>([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 21, 22, 23, 26, 27, 28, 29, 30, 31]);
const enginesOf = (area: Area): Engine[] => (DENO_AREAS.has(area.id) ? [...area.engines, 'deno' as const] : area.engines);

export interface Finding {
  area: number;
  name: string;
  title: string;
  rule: string;
  detail: string;
  engine: Engine;
  /** Breaks again in a new process, out of 3 runs. */
  confirmed: number;
  how: string;
  runs: number;
  case: unknown;
}

interface WorkerResult { messages: any[]; code: number | null; signal: string | null; stderr: string; hung: boolean }

const start = (area: Area, engine: Engine, mode: string, rest: string[], limitMs: number, journal?: string): Promise<WorkerResult> =>
  new Promise((done) => {
    const script = [join(here, 'worker.ts'), mode, String(area.id), engine, ...rest];
    const nodeFlags = ['--expose-gc', '--max-old-space-size=1500'];
    // No lock file is written into the tested repository and nothing is downloaded
    const [program, programArgs] = engine === 'deno'
      ? [deno!, ['run', '-A', '--no-lock', '--no-remote', '--no-config', '--node-modules-dir=manual', `--v8-flags=${nodeFlags.join(',')}`, ...script]]
      : engine === 'bun'
        ? [process.versions.bun ? process.execPath : 'bun', script]
        : [process.versions.bun ? 'node' : process.execPath, [...nodeFlags, '--disable-warning=ExperimentalWarning', ...script]];
    const child = spawn(program, programArgs, {
      cwd: engine === 'uws' ? uwsDir : target,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, FUZZ_TARGET: target, FUZZ_DEBUG: process.env.FUZZ_DEBUG,
        FUZZ_REDIS_URL: process.env.FUZZ_REDIS_URL, FUZZ_CLUSTER_SHARED: process.env.FUZZ_CLUSTER_SHARED, FUZZ_KIND: args.get('kind'),
        ...(activeBaseline ? { FUZZ_BASELINE: activeBaseline } : {}),
        ...(engine === 'deno' ? { DENO_DIR: process.env.DENO_DIR, NO_COLOR: '1', DENO_NO_UPDATE_CHECK: '1' } : {})
      },
      stdio: ['ignore', engine === 'deno' ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    let buffer = '';
    let stderr = '';
    let hung = false;
    const messages: any[] = [];
    // Deno: see worker.ts. Lines without the mark are output of the app under test.
    const mark = engine === 'deno' ? '\u0001fuzz:' : '';
    const channel = (engine === 'deno' ? child.stdout! : child.stdio[3]!) as NodeJS.ReadableStream;
    channel.setEncoding('utf8');
    channel.on('data', (d: string) => {
      buffer += d;
      for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (line.startsWith(mark) && line.length > 0) messages.push(JSON.parse(line.slice(mark.length)));
      }
    });
    child.stderr!.on('data', (d: Buffer) => { if (stderr.length < 20_000) stderr += d; });
    const began = Date.now();
    const stuckMs = (area.timeoutMs ?? 10_000) + 25_000;
    const watch = setInterval(() => {
      const beat = journal && existsSync(journal) ? Math.max(began, statSync(journal).mtimeMs) : began;
      if (Date.now() - began > limitMs || (journal && Date.now() - beat > stuckMs)) { hung = true; child.kill('SIGKILL'); }
    }, 500);
    child.on('close', (code, signal) => { clearInterval(watch); done({ messages, code, signal, stderr, hung }); });
  });

/** One name per kind of crash, without numbers and paths, so that the same crash is reported once. */
const crashRule = (r: WorkerResult): string => {
  if (r.hung) return 'process-blocked';
  const line = r.stderr.split('\n').map((l) => l.trim()).find((l) => /^(?:\w*error\b|uncaught|terminate|fatal|panic|error:)/i.test(l) && !/^node:|triggerUncaught/.test(l));
  if (/heap out of memory/i.test(r.stderr)) return 'process-ends out of memory';
  return `process-ends ${(line ?? r.signal ?? `exit code ${r.code}`).replace(/\S*\/\S*/g, '').replace(/0x[0-9a-f]+|\d+/gi, 'N').replace(/\s+/g, ' ').slice(0, 100).trim()}`;
};

const replayFile = join(out, 'replay.json');
const replayRules = async (area: Area, engine: Engine, cases: unknown[], times = 1): Promise<Array<{ rule: string; detail: string }>> => {
  writeFileSync(replayFile, JSON.stringify({ cases }));
  const r = await start(area, engine, 'replay', [replayFile, String(times)], ((area.timeoutMs ?? 10_000) + 3000) * times * cases.length + 10_000);
  const rules = r.messages.filter((m) => m.rule).map((m) => ({ rule: m.rule, detail: m.detail }));
  if (r.code !== 0) rules.push({ rule: crashRule(r), detail: r.stderr.slice(0, 1500) });
  return rules;
};

const readJournal = (path: string): any => {
  try { return JSON.parse(readFileSync(path, 'utf8').split('\n')[0]!); } catch { return undefined; }
};

const fuzzArea = async (area: Area, ms: number): Promise<{ findings: Finding[]; unconfirmed: Finding[]; runs: number; reached: number }> => {
  const engines = enginesOf(area).filter((e) => (!wantedEngines || wantedEngines.includes(e)) && (e !== 'uws' || hasUws) && (e !== 'deno' || hasDeno));
  const found = new Map<string, Finding>();
  const unconfirmed = new Map<string, Finding>();
  const corpusPath = join(out, `corpus-${String(area.id).padStart(2, '0')}.json`);
  const journal = join(out, `journal-${area.id}`);
  const end = Date.now() + ms;
  let runs = 0;
  let reached = 0;
  let round = 0;
  // Every engine gets a turn, and a crash only costs the rest of one turn
  const slice = Math.max(4000, Math.min(45_000, ms / Math.max(1, engines.length)));
  while (engines.length > 0 && end - Date.now() > 2500) {
    const engine = engines[round % engines.length]!;
    const turn = Math.min(slice, end - Date.now());
    writeFileSync(journal, '');
    const r = await start(area, engine, 'loop', [String((seed + area.id * 7919 + round * 104_729) >>> 0), String(turn), journal, corpusPath], turn + 60_000, journal);
    round++;
    const done = r.messages.find((m) => m.type === 'done');
    const last = readJournal(journal);
    const count = done?.runs ?? (last?.n ?? 0) + 1;
    runs += count;
    reached = Math.max(reached, done?.reached ?? 0);
    if (done && done.corpus.length > 0) {
      const old = existsSync(corpusPath) ? JSON.parse(readFileSync(corpusPath, 'utf8')) : [];
      const seen = new Set<string>();
      const merged = [...done.corpus, ...old].filter((c) => { const k = JSON.stringify(c); return seen.has(k) ? false : (seen.add(k), true); });
      writeFileSync(corpusPath, JSON.stringify(merged.slice(0, 400)));
    }
    const candidates = r.messages.filter((m) => m.type === 'finding');
    if (!done && last) candidates.push({ rule: crashRule(r), detail: r.stderr.slice(0, 1500), case: last.c, original: last.c, how: last.how, runs: count, crash: true });
    for (const m of candidates) {
      if (found.has(m.rule)) continue;
      let kept = m.case;
      let hits = await replayRules(area, engine, [kept], 3);
      let same = hits.filter((h) => h.rule === m.rule);
      if (same.length === 0 && m.original) {
        kept = m.original;
        hits = await replayRules(area, engine, [kept], 3);
        same = hits.filter((h) => h.rule === m.rule);
      }
      // A process ends once, so one hit is all that a crash can give
      const crashed = m.rule.startsWith('process-');
      const confirmed = crashed ? Math.min(3, same.length * 3) : Math.min(3, same.length);
      if (crashed && confirmed > 0 && end - Date.now() > 5000) {
        const budget = Math.min(20_000, (end - Date.now()) / 3);
        kept = await shrink(kept, area.free, async (c) => (await replayRules(area, engine, [c])).some((h) => h.rule === m.rule), budget);
      }
      const finding: Finding = {
        area: area.id, name: area.name, title: area.title, rule: m.rule, detail: same[0]?.detail ?? m.detail, engine, confirmed, how: m.how, runs: m.runs, case: kept
      };
      if (confirmed >= 2) { found.set(m.rule, finding); unconfirmed.delete(m.rule); console.log(`  ❌ [${area.name}/${engine}] ${m.rule} (${m.how}, case ${m.runs})\n     ${JSON.stringify({ area: area.id, engine, case: kept }).slice(0, 8000)}`); }
      else unconfirmed.set(m.rule, finding);
    }
  }
  return { findings: [...found.values()], unconfirmed: [...unconfirmed.values()], runs, reached };
};

if (args.has('replay')) {
  const f: Finding = JSON.parse(readFileSync(args.get('replay')!, 'utf8'));
  activeBaseline = resolveBaseline(f.area === 22);
  const hits = await replayRules(await areaById(f.area), (wantedEngines?.[0] as Engine) ?? f.engine, [f.case], 3);
  for (const h of hits) console.log(`❌ ${h.rule}\n   ${h.detail}`);
  if (hits.length === 0) console.log('✅ The case passes');
  process.exit(hits.length > 0 ? 1 : 0);
}

const wanted = args.get('areas') && args.get('areas') !== 'all' ? args.get('areas')!.split(',').map(Number) : areaIds;
activeBaseline = resolveBaseline(wanted.includes(22));
const findings: Finding[] = [];
const unconfirmed: Finding[] = [];
const rows: string[] = [];
let broken = false;
console.log(`🔎 BareJS area fuzzer, seed ${seed}, ${seconds}s per area, target ${target}`);
for (const id of wanted) {
  const area = await areaById(id);
  if (area.needs === 'redis' && !process.env.FUZZ_REDIS_URL) { console.log(`➖ ${id} ${area.name}: skipped, it needs FUZZ_REDIS_URL`); continue; }
  const r = await fuzzArea(area, seconds * 1000);
  findings.push(...r.findings);
  unconfirmed.push(...r.unconfirmed);
  if (r.runs === 0) broken = true;
  const line = `${r.findings.length > 0 ? '❌' : '✅'} ${String(id).padStart(2)} ${area.name}: ${r.runs} cases, ${r.reached} behaviours, ${r.findings.length} problems, ${r.unconfirmed.length} not confirmed`;
  console.log(line);
  rows.push(`| ${id} | ${area.title} | ${r.runs} | ${r.reached} | ${r.findings.length} | ${r.unconfirmed.length} |`);
}
const list = (fs: Finding[]) => fs.map((f) => `- **${f.name} / ${f.rule}** (${f.engine}, ${f.confirmed}/3)\n  \`\`\`\n  ${f.detail.split('\n').slice(0, 6).join('\n  ')}\n  \`\`\``).join('\n');
const report = [
  '## 🔎 BareJS area fuzzer', '', `Seed \`${seed}\`, ${seconds} s per area`, '',
  '| # | Area | Cases | Behaviours reached | Problems | Not confirmed |', '| ---: | --- | ---: | ---: | ---: | ---: |', ...rows,
  ...(findings.length > 0 ? ['', '### Problems', list(findings)] : []),
  ...(unconfirmed.length > 0 ? ['', '### Seen once, not reproduced (no issue is opened)', list(unconfirmed)] : [])
].join('\n') + '\n';
writeFileSync(join(out, 'findings.json'), JSON.stringify({ seed, findings, unconfirmed }, null, 1));
writeFileSync(join(out, 'report.md'), report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
if (broken) console.error('❌ An area ran no case at all');
process.exit(findings.length > 0 || broken ? 1 : 0);
