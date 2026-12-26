/**
 * Runs the code blocks of the documentation (part of `bun run test:docs`), because a block can have the right types and
 * still answer 500.
 *
 * Each TypeScript block and each file in `examples/` runs in a process of its own, `docs-run-child.ts`, against `src/`.
 * Every route of its apps gets one request, with data that fits its schemas and with a valid token. A block fails when it
 * cannot be loaded, or when a route answers with 500 or more. Names such as `db` are stand-ins that accept every call.
 *
 * A block that imports a library that is not installed here is counted, but not run. One that cannot run for another
 * reason has the line `<!-- docs-run: skip <why> -->` right above it.
 *
 * The files of `docs/start.md` are put into one folder, and its two test files run there with Bun and Node.js.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = process.cwd();
/** Inside `node_modules`, so that the blocks find the installed libraries and git ignores the folder. */
const CACHE = join(root, 'node_modules/.cache');
const FRAGMENT_IMPORTS = ['BareJS', 'BareRouter', 'Type', 'bareAuth', 'securityHeaders'];

interface Block {
  where: string;
  name: string;
  code: string;
}

interface Result {
  errors: string[];
  ran: number;
  requests: number;
  missingLibrary: number;
  skipped: number;
}

/** What the variables of the examples get. Every other name gets a 64-character secret. */
const environment = (code: string): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [, name] of code.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
    if (/^(NODE_ENV|READ_ONLY|UNSET)$/.test(name!)) continue;
    env[name!] = name === 'PORT' ? '3000' : /URL|DSN/.test(name!) ? 'https://example.com' : name!.includes('32') ? 'x'.repeat(32) : 'x'.repeat(64);
  }
  return env;
};

const collect = (file: string, result: Result): Block[] => {
  const blocks: Block[] = [];
  const lines = readFileSync(join(root, file), 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s*)```(?:ts|typescript|tsx)\s*$/.exec(lines[i]!);
    if (!open) continue;
    let end = i + 1;
    while (end < lines.length && !/^\s*```\s*$/.test(lines[end]!)) end++;
    const marks = `${lines[i - 1] ?? ''}\n${lines[i - 2] ?? ''}`;
    if (/<!--\s*docs-(?:run|check):\s*skip\s+\S.*-->/.test(marks)) {
      result.skipped++;
    } else {
      let code = lines.slice(i + 1, end).map((l) => l.slice(open[1]!.length)).join('\n');
      if (!/^\s*import\s/m.test(code)) {
        const names = FRAGMENT_IMPORTS.filter((n) => new RegExp(`\\b${n}\\b`).test(code));
        if (names.length > 0) code = `import { ${names.join(', ')} } from 'barejs';\n${code}`;
      }
      const jsx = /<\/[A-Za-z]/.test(code) && /return\s*\(?\s*</.test(code);
      blocks.push({ where: `${file}:${i + 2}`, name: `${file.replace(/\W/g, '_')}_${i + 2}.${jsx ? 'tsx' : 'ts'}`, code });
    }
    i = end;
  }
  return blocks;
};

const run = async (cmd: string[], cwd: string, env: Record<string, string> = {}) => {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', timeout: 30_000, env: { ...process.env, NODE_ENV: 'development', ...env } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
};

/** Does what `docs/start.md` tells the reader, with the files under the names that it gives them. */
const followStart = async (dir: string, result: Result): Promise<void> => {
  const text = readFileSync(join(root, 'docs/start.md'), 'utf8');
  const blocks = [...text.matchAll(/```typescript\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const app = blocks.filter((b) => b.includes('export const app') && b.includes("app.post('/notes'")).at(-1);
  const bunTest = blocks.find((b) => b.includes("from 'bun:test'"));
  const nodeTest = blocks.find((b) => b.includes("from 'node:test'"));
  if (!app || !bunTest || !nodeTest) {
    result.errors.push('docs/start.md: the app or its tests are missing');
    return;
  }
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  // The built package, as a reader gets it
  symlinkSync(root, join(dir, 'node_modules/barejs'), 'dir');
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
  writeFileSync(join(dir, 'app.ts'), app);
  writeFileSync(join(dir, 'app.test.ts'), bunTest);
  writeFileSync(join(dir, 'node.test.ts'), nodeTest);
  const runs = await Promise.all([
    run([process.execPath, 'test', './app.test.ts'], dir),
    run(['node', '--test', 'node.test.ts'], dir)
  ]);
  for (const { out, err, code } of runs) if (code !== 0) result.errors.push(`docs/start.md: its test fails\n${(out + err).slice(-1500)}`);
  result.ran += 2;
};

export const verifyDocsRun = async (docFiles: string[]): Promise<Result> => {
  const result: Result = { errors: [], ran: 0, requests: 0, missingLibrary: 0, skipped: 0 };
  const blocks = docFiles.flatMap((file) => collect(file, result));
  for (const file of readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.ts'))) {
    blocks.push({ where: `examples/${file}`, name: `example_${file}`, code: readFileSync(join(root, 'examples', file), 'utf8').replaceAll("'../src/", `'${root}/src/`) });
  }
  // The check must be able to fail
  const canary: Block = { where: '(canary)', name: 'canary.ts', code: "import { BareJS } from 'barejs';\nnew BareJS().get('/', () => { throw new Error('x'); });" };
  blocks.push(canary);
  let canaryFailed = false;

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const paths: Record<string, string[]> = {};
  for (const [subpath, target] of Object.entries<any>(pkg.exports)) {
    paths['barejs' + subpath.slice(1)] = [resolve(root, String(target.types).replace('./dist/types/', 'src/').replace(/\.d\.ts$/, '.ts'))];
  }

  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, 'barejs-docs-run-'));
  // Node.js does not run TypeScript inside `node_modules`
  const startDir = mkdtempSync(join(tmpdir(), 'barejs-docs-start-'));
  try {
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'barejs', moduleDetection: 'force', paths } }));
    writeFileSync(join(dir, 'child.ts'), readFileSync(join(root, 'scripts/docs-run-child.ts'), 'utf8'));
    for (const block of blocks) writeFileSync(join(dir, block.name), block.code);

    const queue = [...blocks];
    const worker = async (): Promise<void> => {
      for (let block = queue.shift(); block; block = queue.shift()) {
        const { out, err } = await run([process.execPath, 'child.ts', `./${block.name}`], dir, environment(block.code));
        const line = /@@(\{.*\})/.exec(out);
        if (!line) {
          result.errors.push(`${block.where} the example ends its process: ${(err || out).trim().slice(0, 400)}`);
          continue;
        }
        const { importError, replies } = JSON.parse(line[1]!);
        if (importError !== undefined) {
          if (/^Cannot find (?:package|module) '(?!barejs['/])[^.]/.test(importError)) result.missingLibrary++;
          else result.errors.push(`${block.where} the example does not start: ${importError.slice(0, 300)}`);
          continue;
        }
        const bad = replies.filter((r: any) => r.status === 0 || r.status >= 500);
        if (block === canary) {
          canaryFailed = bad.length === 1;
          continue;
        }
        result.ran++;
        result.requests += replies.length;
        for (const r of bad) result.errors.push(`${block.where} ${r.route} answers ${r.status || 'nothing'}: ${r.body.slice(0, 300)}`);
      }
    };
    await Promise.all([...Array.from({ length: Math.min(8, availableParallelism()) }, worker), followStart(startDir, result)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(startDir, { recursive: true, force: true });
  }
  if (!canaryFailed) result.errors.push('The run accepted an example that answers 500, so it checks nothing');
  if (result.requests < 50) result.errors.push(`The run sent only ${result.requests} requests, so it checks nothing`);
  return result;
};
