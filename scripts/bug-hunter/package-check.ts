/**
 * Checks the npm package from outside, as a user gets it: `npm pack`, then a clean install in new temp folders.
 *
 *   bun scripts/bug-hunter/package-check.ts (--target=<dir with dist> | --tarball=<file>) [--only=contents,types,runtimes] [--out=dir]
 *
 * contents: the files of the tarball, and an ESM import of every export without the optional peers.
 * types: every export has a type, for several TypeScript versions and module settings.
 * runtimes: the checks of coverage.ts on the oldest and the newest Node.js and Bun.
 * It exits with 1 on a new problem, and `--out` writes findings.json for report-issues.ts. Needs `npm`, `tar` and the network.
 * For types and runtimes see also scripts/verify-consumer.ts, which checks one consumer app on the current versions.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, posix, relative, resolve } from 'node:path';

/** The first of each runtime is the oldest that `engines` allows. `stable` is the newest release of Node.js. */
const VERSIONS = {
  node: ['20.0.0', 'stable'],
  bun: ['1.4.4', 'latest'],
  typescript: ['~5.0', '5', '6', '7']
};

/**
 * What fails only because an old runtime lacks something. `lacks` is plain JavaScript without BareJS that runs on the same
 * runtime and returns true when the runtime has the limit, so an entry stops counting on a runtime without it.
 */
interface Limit { runtime: 'node' | 'bun'; check: RegExp; error: RegExp; why: string; lacks: string }
const KNOWN_LIMITS: Limit[] = [
  { runtime: 'bun', check: /^grpc\|/, error: /requires Bun 1\.5\.0 or newer/, why: 'barejs/grpc needs Bun 1.5.0', lacks: 'return Bun.semver.order(Bun.version, "1.5.0") < 0' },
  { runtime: 'node', check: /socket|typed messages|drain\(\)/, error: /WebSocket is not defined/, why: 'no global WebSocket (the check is the client)', lacks: 'return typeof WebSocket === "undefined"' },
  { runtime: 'node', check: /^store\|/, error: /No such built-in module: node:sqlite/, why: 'no node:sqlite', lacks: 'try { await import("node:sqlite"); return false; } catch { return true; }' },
  { runtime: 'node', check: /derived values/, error: /disposed === 3/, why: 'no Symbol.dispose', lacks: 'return Symbol.dispose === undefined' },
  { runtime: 'node', check: /file names never leave/, error: /Malformed multipart/, why: 'its formData() refuses a file name with a NUL byte', lacks: 'const f = new FormData(); f.append("a", new Blob(["x"]), "a\\0b"); try { await new Request("http://x", { method: "POST", body: f }).formData(); return false; } catch { return true; }' },
  { runtime: 'node', check: /^ssg\|writes each static GET route/, error: /deep-equal/, why: 'readdirSync() ignores `recursive` (used by the check)', lacks: 'const fs = await import("node:fs"); const os = await import("node:os"); const d = fs.mkdtempSync(os.tmpdir() + "/r-"); fs.mkdirSync(d + "/a/b", { recursive: true }); const n = fs.readdirSync(d, { recursive: true }).length; fs.rmSync(d, { recursive: true }); return n < 2;' },
  { runtime: 'node', check: /^ai\|values without JSON/, error: /no error/, why: 'new Response() takes a header value with a line break', lacks: 'try { new Response("", { headers: { a: "x\\r\\ny: z" } }); return true; } catch { return false; }' }
];

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const repo = resolve(import.meta.dirname, '../..');
const here = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), 'barejs-package-'));
const only = arg('only')?.split(',');
const wanted = (part: string): boolean => !only || only.includes(part);

interface Finding { area: number; name: string; rule: string; engine: string; detail: string; case: null; confirmed: number }
const findings: Finding[] = [];
const summary: string[] = [];
const report = (status: 'ok' | 'FAIL' | 'known', text: string): void => {
  console.log(`${status.padEnd(5)} ${text}`);
  summary.push(`| ${status} | ${text.replace(/\|/g, '\\|').replace(/@/g, '@\u200b').replace(/</g, '&lt;')} |`);
};
/** One line per check. `rule` must be the same from run to run: it is the identity of the GitHub issue. */
const check = (rule: string, errors: string[], engine = 'npm'): void => {
  if (errors.length === 0) return report('ok', rule);
  const shown = errors.slice(0, 5).map((e) => e.replaceAll(work, '<tmp>').slice(0, 300));
  report('FAIL', `${rule}: ${shown[0]!.replace(/\s+/g, ' ')}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}`);
  findings.push({ area: 0, name: 'package', rule, engine, detail: `${shown.join('\n')}\n\nReproduce: bun run test:package --target=.`, case: null, confirmed: 2 });
};

interface Ran { code: number | null; signal: string | null; out: string; err: string }
const run = (cmd: string, args: string[], cwd: string, { env = {}, ms = 300_000 } = {}): Promise<Ran> => new Promise((done) => {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: ms, killSignal: 'SIGKILL' });
  let out = '';
  let err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  p.on('error', (e) => done({ code: -1, signal: null, out, err: e.message }));
  p.on('close', (code, signal) => done({ code, signal, out, err }));
});
/** For steps without which nothing can be checked. */
const must = async (cmd: string, args: string[], cwd: string): Promise<string> => {
  const r = await run(cmd, args, cwd);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.out}\n${r.err}`);
  return r.out;
};
/** A new project with these packages. npm does not add optional peers by itself. */
const project = async (name: string, packages: string[]): Promise<string> => {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await must('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...packages], dir);
  return dir;
};
const filesOf = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).filter((f) => statSync(join(dir, f)).isFile()).map((f) => f.replaceAll('\\', '/')).sort();

// ── contents ────────────────────────────────────────────────────────────────
const checkFiles = (dir: string, manifest: any): void => {
  const files = filesOf(dir);
  const has = new Set(files);
  const strings = (v: unknown): string[] => typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];
  const named = [manifest.exports, manifest.main, manifest.module, manifest.types, manifest.typings, manifest.bin].flatMap(strings).filter((f) => !f.includes('*'));
  check('contents: every file of exports, main, module, types and bin is in the tarball', [...new Set(named)].filter((f) => !has.has(posix.normalize(f))).map((f) => `missing: ${f}`));
  check('contents: no test or .env file', files.filter((f) => /(^|\/)(tests?|__tests__|__mocks__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)\.env(\.|$)/.test(f)));
  // npm always adds these
  const listed: string[] = (manifest.files ?? []).map((f: string) => posix.normalize(f).replace(/\/(\*\*?)?$/, ''));
  check('contents: nothing outside `files`', listed.length === 0 ? [] : files.filter((f) => !/^(package\.json|(README|LICEN[CS]E|CHANGELOG)[^/]*)$/i.test(f) && !listed.some((l) => f === l || f.startsWith(`${l}/`))));

  const maps: string[] = [];
  const paths: string[] = [];
  const own = arg('target') ? resolve(arg('target')!) : repo;
  for (const f of files.filter((f) => /\.([cm]?js|ts|map|json)$/.test(f))) {
    const text = readFileSync(join(dir, f), 'utf8');
    const url = /^\/\/# sourceMappingURL=(?!data:)(\S+)\s*$/m.exec(text)?.[1];
    if (url && !has.has(posix.join(posix.dirname(f), url))) maps.push(`${f} names a source map that is not there: ${url}`);
    if (f.endsWith('.map')) try {
      const m = JSON.parse(text);
      for (const [i, s] of (m.sources ?? []).entries()) if (m.sourcesContent?.[i] == null && !has.has(posix.join(posix.dirname(f), m.sourceRoot ?? '', s))) maps.push(`${f} points to a missing source: ${s}`);
    } catch { maps.push(`${f} is not JSON`); }
    const path = text.includes(own) ? own : /(?<![\w.:/-])(\/home\/[\w.-]+\/|\/Users\/[\w.-]+\/|\/root\/|\/github\/workspace\/|[A-Z]:\\{1,2}Users\\)[^\s"'`]*/.exec(text)?.[0];
    if (path) paths.push(`${f}: ${path}`);
  }
  check('contents: no source map with a missing file', maps);
  check('contents: no absolute path of the build machine', paths);
};

/** Imports every export and prints its names, or the error. */
const IMPORTS = `const out = {};
for (const s of JSON.parse(process.argv[2])) {
  try { out[s] = { names: Object.keys(await import(s)).sort() }; } catch (e) { out[s] = { error: String(e?.message ?? e).split('\\n')[0] }; }
}
process.stdout.write('@@' + JSON.stringify(out) + '\\n', () => process.exit(0));
`;
/** Features that need a package which is not installed: the error must name it. */
const NEEDS = `import { mkdtempSync, writeFileSync } from 'node:fs';
const { BareJS, Hash } = await import(process.argv[2]);
console.log = console.warn = () => {};
const out = [];
const tries = {
'bcryptjs': async () => {
    process.chdir(mkdtempSync('config-'));
    // CommonJS: Node.js before 20.19 cannot require() an ES module, which BareJS does with this file
    writeFileSync('package.json', '{}');
    writeFileSync('bare.config.js', "module.exports = { hash: { algorithm: 'bcrypt', memoryCost: 1024, timeCost: 4 } };");
    const app = new BareJS(); await app.listen(0, '127.0.0.1'); await app.stop(true); await Hash.make('secret');
  },
  'uWebSockets.js': async () => { const app = new BareJS(); app.get('/', () => 1); await app.listen(0, '127.0.0.1', false, { engine: 'uws' }); await app.stop(true); }
};
for (const [pkg, f] of Object.entries(tries)) {
  try { await f(); out.push(pkg + ': no error without it'); } catch (e) { if (!String(e.message).includes(pkg)) out.push(pkg + ': ' + e.message); }
}
process.stdout.write('@@' + JSON.stringify(out) + '\\n', () => process.exit(0));
`;
const answer = (r: Ran): any => {
  const line = r.out.split('\n').find((l) => l.startsWith('@@'));
  return line ? JSON.parse(line.slice(2)) : undefined;
};

// ── runtimes: install ───────────────────────────────────────────────────────
interface Runtime { kind: 'node' | 'bun'; version: string; bin: string }
const newestNode = async (): Promise<string> => {
  const all: string[] = JSON.parse(await must('npm', ['view', 'node', 'versions', '--json'], work));
  // The `latest` tag of this package can be an alpha
  const n = (v: string) => v.split('.').reduce((a, x) => a * 10_000 + Number(x), 0);
  return all.filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => n(b) - n(a))[0]!;
};
const installRuntimes = async (): Promise<Runtime[]> => {
  const out: Runtime[] = [];
  for (const kind of ['node', 'bun'] as const) for (const asked of VERSIONS[kind]) {
    const version = asked === 'stable' ? await newestNode() : asked;
    const dir = join(work, `${kind}-${version}`);
    mkdirSync(dir, { recursive: true });
    // These two need their install script, which fetches the binary
    await must('npm', ['install', '--no-audit', '--no-fund', '--prefix', dir, `${kind}@${version}`], dir);
    const bin = join(dir, 'node_modules/.bin', kind);
    out.push({ kind, version: (await must(bin, ['--version'], dir)).trim().replace(/^v/, ''), bin });
  }
  return out;
};

// ── types ───────────────────────────────────────────────────────────────────
const checkTypes = async (tarball: string, name: string, names: Record<string, string[]>): Promise<void> => {
  const peers = ['@sinclair/typebox', 'zod'];
  const source = [
    'type Typed<T> = 0 extends 1 & T ? never : true;',
    ...Object.entries(names).flatMap(([specifier, list], i) => [
      `import * as m${i} from '${specifier}';`,
      `export const t${i}: [${list.map((n) => `Typed<typeof m${i}[${JSON.stringify(n)}]>`).join(', ')}] = [${list.map(() => 'true').join(', ')}];`
    ])
  ].join('\n');
  for (const version of VERSIONS.typescript) {
    // Newer @types/node cannot be read by old TypeScript
    const nodeTypes = version === '~5.0' ? '@types/node@ts5.0' : '@types/node';
    const dir = await project(`ts-${version.replace('~', '')}`, [tarball, ...peers, `typescript@${version}`, nodeTypes]);
    writeFileSync(join(dir, 'consumer.ts'), source);
    const real = JSON.parse(readFileSync(join(dir, 'node_modules/typescript/package.json'), 'utf8')).version;
    const tsc = join(dir, 'node_modules/typescript/bin/tsc');
    const cases = [['ESNext', 'Bundler'], ['NodeNext', 'NodeNext']].flatMap(([module, resolution]) => [true, false].map((skipLibCheck) => ({ module, resolution, skipLibCheck })));
    const results = await Promise.all(cases.map(async (c, i) => {
      writeFileSync(join(dir, `tsconfig.${i}.json`), JSON.stringify({
        compilerOptions: { target: 'ES2022', module: c.module, moduleResolution: c.resolution, skipLibCheck: c.skipLibCheck, strict: true, noEmit: true, types: ['node'] },
        files: ['consumer.ts']
      }));
      return run('node', [tsc, '--pretty', 'false', '-p', `tsconfig.${i}.json`], dir);
    }));
    cases.forEach((c, i) => {
      const r = results[i]!;
      // A mistake inside the types of another package is not ours
      const errors = r.code === 0 ? [] : r.out.split('\n').filter((l) => /error TS/.test(l) && !/^node_modules\/(?!barejs\/)/.test(l));
      // The full version is not part of the rule, so that an issue stays the same one after an update
      const label = `types: TypeScript ${version.replace('~', '')}, ${c.resolution}, skipLibCheck ${c.skipLibCheck}`;
      const isOthers = errors.length === 0 && /error TS/.test(r.out);
      check(label, r.code === 0 || isOthers ? [] : [...(errors.length ? errors : [r.out + r.err]), `(TypeScript ${real}, ${name})`]);
    });
  }
};

// ── runtimes: coverage checks ───────────────────────────────────────────────
/** coverage.ts and what it imports, as JavaScript that old runtimes can run. */
const buildHarness = (out: string): void => {
  const transpiler = new (globalThis as any).Bun.Transpiler({ loader: 'ts', target: 'node' });
  const basics = readdirSync(join(here, 'basics')).filter((f) => f.endsWith('.ts')).map((f) => `basics/${f}`);
  const todo = ['coverage.ts', ...basics];
  for (let i = 0; i < todo.length; i++) {
    const file = todo[i]!;
    const to = join(out, file.replace(/\.ts$/, '.js'));
    let code: string = transpiler.transformSync(readFileSync(join(here, file), 'utf8'));
    for (const m of code.matchAll(/(?:from|import\()\s*["'](\.[^"']*\.ts)["']/g)) {
      const next = posix.join(posix.dirname(file), m[1]!);
      if (!todo.includes(next)) todo.push(next);
    }
    code = code.replace(/(["'`][^"'`\n]*)\.ts(["'`])/g, '$1.js$2')
      .replaceAll('import.meta.dirname', JSON.stringify(dirname(to))).replaceAll('import.meta.filename', JSON.stringify(to));
    if (file === 'coverage.ts') {
      // To run only some checks, and to know which one was running when the process crashed
      const loop = 'for (const c of checks) {';
      if (!code.includes(loop)) throw new Error(`coverage.ts has no "${loop}" any more: update buildHarness()`);
      code = 'import { appendFileSync as trace } from "node:fs";\nconst picked = JSON.parse(process.env.PKG_PICK ?? "{}");\n'
        + code.replace(loop, `${loop}\nconst key = c.module + "|" + c.name;\nif (picked.only && !picked.only.includes(key) || picked.skip?.includes(key)) continue;\nif (process.env.PKG_TRACE) trace(process.env.PKG_TRACE, JSON.stringify(key) + "\\n");`);
    }
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, code);
  }
};

interface Result { module: string; name: string; status: 'ok' | 'failed' | 'known'; error?: string }
const keyOf = (r: Result): string => `${r.module}|${r.name}`;
/** All checks on one runtime. A check that ends the process counts as failed, and the rest runs again without it. */
const coverage = async (rt: Runtime, dir: string, root: string, only?: string[]): Promise<Result[]> => {
  const crashed: Result[] = [];
  const skip: string[] = [];
  for (;;) {
    const trace = join(work, 'trace');
    rmSync(trace, { force: true });
    const r = await run(rt.bin, [join(dir, 'h/coverage.js'), `--target=${root}`, '--child'], dir, {
      ms: 420_000,
      env: { PKG_PICK: JSON.stringify({ only, skip }), PKG_TRACE: trace, NODE_NO_WARNINGS: '1', PATH: `${dirname(rt.bin)}${delimiter}${process.env.PATH}` }
    });
    const results: Result[] | undefined = answer(r);
    if (results) return [...results, ...crashed];
    const last = existsSync(trace) ? JSON.parse(readFileSync(trace, 'utf8').trim().split('\n').pop()!) as string : undefined;
    const how = `the process ended (${r.signal ?? `exit ${r.code}`}) without a result`;
    if (last === undefined || skip.length >= 4) return [...crashed, { module: '', name: 'the checks could not run', status: 'failed', error: `${how}\n${r.err.slice(-600)}` }];
    skip.push(last);
    crashed.push({ module: last.slice(0, last.indexOf('|')), name: last.slice(last.indexOf('|') + 1), status: 'failed', error: how });
  }
};

/** Which limits this runtime has, asked without BareJS. */
const limitsOf = async (rt: Runtime, dir: string): Promise<Limit[]> => {
  const mine = KNOWN_LIMITS.filter((l) => l.runtime === rt.kind);
  writeFileSync(join(dir, 'limits.mjs'), `const out = [];\n${mine.map((l) => `out.push(await (async () => { ${l.lacks} })().catch(() => false));`).join('\n')}\nprocess.stdout.write('@@' + JSON.stringify(out) + '\\n', () => process.exit(0));\n`);
  const has: boolean[] = answer(await run(rt.bin, ['limits.mjs'], dir, { ms: 60_000 })) ?? [];
  return mine.filter((_, i) => has[i]);
};

const checkRuntimes = async (runtimes: Runtime[], tarball: string, name: string): Promise<void> => {
  const dir = await project('coverage', [tarball, '@sinclair/typebox', 'zod', 'typescript6@npm:typescript@6']);
  buildHarness(join(dir, 'h'));
  const root = join(dir, 'node_modules', name);
  // One after the other, so that they do not share CPU and times stay honest
  for (const [i, rt] of runtimes.entries()) {
    const label = `runtimes: ${rt.kind === 'node' ? 'Node.js' : 'Bun'} ${i % 2 === 0 ? 'oldest' : 'newest'}`;
    const started = performance.now();
    const limits = await limitsOf(rt, dir);
    const results = await coverage(rt, dir, root);
    const limitOf = (r: Result) => limits.find((l) => l.check.test(keyOf(r)) && l.error.test(r.error ?? ''));
    let failed = results.filter((r) => r.status === 'failed' && !limitOf(r));
    // Again, so that a slow or busy machine does not open an issue
    if (failed.length > 0 && failed.length <= 30) {
      const again = await coverage(rt, dir, root, failed.map(keyOf));
      failed = again.filter((r) => r.status === 'failed' && !limitOf(r));
    }
    const known = results.filter(limitOf);
    for (const limit of new Set(known.map((r) => limitOf(r)!))) report('known', `${label} (${rt.version}): ${known.filter((r) => limitOf(r) === limit).length} checks, ${limit.why}`);
    for (const r of failed) check(`${label}: ${r.module || 'main'}: ${r.name}`, [`${r.error}\n(${rt.kind} ${rt.version})`], rt.kind === 'bun' ? 'bun' : 'http');
    report(failed.length ? 'FAIL' : 'ok', `${label} (${rt.version}): ${results.length} checks, ${failed.length} new failures, ${known.length} known limits, ${Math.round((performance.now() - started) / 1000)} s`);
  }
};

// ── main ────────────────────────────────────────────────────────────────────
const main = async (): Promise<void> => {
  if (!arg('target') === !arg('tarball')) throw new Error('give one of --target=<dir with dist> or --tarball=<file>');
  let tarball = arg('tarball') ? resolve(arg('tarball')!) : '';
  if (!tarball) {
    const target = resolve(arg('target')!);
    if (!existsSync(join(target, 'dist'))) throw new Error(`${target} has no dist: build it first`);
    const packed = JSON.parse(await must('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work], target));
    // npm 12 gives an object by package name
    tarball = join(work, (Object.values(packed)[0] as any).filename);
  }
  mkdirSync(join(work, 'unpacked'));
  await must('tar', ['-xzf', tarball, '-C', join(work, 'unpacked')], work);
  const unpacked = join(work, 'unpacked', readdirSync(join(work, 'unpacked'))[0]!);
  const manifest = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'));
  const name: string = manifest.name;
  const specifiers = Object.keys(manifest.exports).filter((k) => !k.includes('*') && !k.endsWith('.json')).map((k) => name + k.slice(1));
  console.log(`${name}@${manifest.version}, ${specifiers.length} exports`);

  if (wanted('contents')) {
    checkFiles(unpacked, manifest);
    const oldest = { node: `>=${VERSIONS.node[0]}`, bun: `>=${VERSIONS.bun[0]}` };
    check('contents: the oldest runtimes checked here are the ones of `engines`', (['node', 'bun'] as const).filter((k) => manifest.engines?.[k] !== oldest[k]).map((k) => `engines.${k} is ${manifest.engines?.[k]}, VERSIONS says ${oldest[k]}`));
  }

  const runtimes = wanted('contents') || wanted('runtimes') ? await installRuntimes() : [];
  // The names of the exports: what the types must cover
  const names: Record<string, string[]> = {};
  const plain = await project('plain', [tarball]);
  writeFileSync(join(plain, 'imports.mjs'), IMPORTS);
  writeFileSync(join(plain, 'needs.mjs'), NEEDS);
  for (const [i, rt] of (runtimes.length ? runtimes : [{ kind: 'node' as const, version: 'of this machine', bin: 'node' }]).entries()) {
    const r = await run(rt.bin, ['imports.mjs', JSON.stringify(specifiers)], plain, { ms: 60_000 });
    const got: Record<string, { names?: string[]; error?: string }> = answer(r) ?? Object.fromEntries(specifiers.map((s) => [s, { error: `${r.signal ?? r.code} ${r.err.slice(-200)}` }]));
    for (const [s, v] of Object.entries(got)) if (v.names) names[s] = [...new Set([...(names[s] ?? []), ...v.names])];
    if (!wanted('contents')) continue;
    const where = `${rt.kind === 'node' ? 'Node.js' : 'Bun'} ${i % 2 === 0 ? 'oldest' : 'newest'}`;
    check(`contents: every export imports without optional peers, ${where}`, Object.entries(got).filter(([, v]) => v.error || !v.names?.length).map(([s, v]) => `${s}: ${v.error ?? 'no exports'} (${rt.kind} ${rt.version})`), rt.kind === 'bun' ? 'bun' : 'http');
    if (rt.kind === 'node') {
      const n = await run(rt.bin, ['needs.mjs', name], plain, { ms: 60_000 });
      check(`contents: a feature that needs an optional package names it, ${where}`, answer(n) ?? [`${n.signal ?? n.code} ${n.err.slice(-300)}`], 'http');
    }
  }

  if (wanted('types')) {
    // An export that does not import still needs a type
    for (const s of specifiers) names[s] ??= [];
    await checkTypes(tarball, `${name}@${manifest.version}`, names);
  }
  if (wanted('runtimes')) await checkRuntimes(runtimes, tarball, name);
};

const started = performance.now();
try {
  await main();
} catch (e: any) {
  report('FAIL', `the package check itself failed: ${String(e?.message ?? e).slice(0, 1500)}`);
  process.exitCode = 2;
} finally {
  rmSync(work, { recursive: true, force: true });
}
const failures = summary.filter((l) => l.startsWith('| FAIL')).length;
const end = `${failures ? 'FAILED' : 'OK'}: ${failures} failed lines, ${findings.length} findings (${Math.round((performance.now() - started) / 1000)} s)`;
console.log(`\n${end}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['## npm package check', '', end, '', '| Result | Check |', '| --- | --- |', ...summary, ''].join('\n'));
if (arg('out')) {
  const out = resolve(arg('out')!);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'findings.json'), JSON.stringify({ findings }, null, 1));
}
if (failures && !process.exitCode) process.exitCode = 1;
