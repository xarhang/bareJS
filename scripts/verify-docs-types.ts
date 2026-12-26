/**
 * Type-checks the documentation against `src/` (part of `bun run test:docs`).
 *
 * 1. Every `ts` / `typescript` / `tsx` block in the Markdown files, every `<pre>` of the website, and every file
 *    in `examples/`.
 * 2. Every option named in inline code such as `cache({ vary?, wait? })` and in the option tables of
 *    `docs/reference.md`.
 *
 * A block that cannot compile on its own (for example a list of alternatives) is skipped with a line
 * `<!-- docs-check: skip <why> -->` right above it. Fragments that only need names such as `app` or `db`
 * get them from `scripts/docs-prelude.d.ts`.
 *
 * It runs the installed `tsc`, not the compiler API: TypeScript 7 has another API than 5 and 6, and the
 * documentation must compile with the version that is installed.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.cwd();
/** Inside `node_modules`, so that the blocks find the installed libraries and git ignores the folder. */
const CACHE = join(root, 'node_modules/.cache');
const PRELUDE = join(root, 'scripts/docs-prelude.d.ts');

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** `barejs/...` resolves to the source of the subpath, so the docs are checked against `src/` and not against a build. */
const SOURCES: Record<string, string> = {};
for (const [subpath, target] of Object.entries<any>(pkg.exports)) {
  const source = String(target.types).replace('./dist/types/', 'src/').replace(/\.d\.ts$/, '.ts');
  SOURCES['barejs' + subpath.slice(1)] = resolve(root, source);
}

const TSCONFIG = {
  compilerOptions: {
    target: 'ESNext',
    module: 'ESNext',
    moduleResolution: 'bundler',
    moduleDetection: 'force',
    lib: ['ESNext', 'DOM', 'DOM.Iterable'],
    types: ['bun'],
    typeRoots: [join(root, 'node_modules/@types')],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    jsx: 'react-jsx',
    jsxImportSource: 'barejs',
    paths: Object.fromEntries(Object.entries(SOURCES).map(([specifier, source]) => [specifier, [source]]))
  }
};

/** A block without any `import` is a fragment: it gets these, unless it declares the name itself. */
const FRAGMENT_IMPORTS = ['BareJS', 'BareRouter', 'Type', 'Context', 'bareAuth', 'securityHeaders'];

const withImports = (code: string): { code: string; added: number } => {
  if (/^\s*import\s/m.test(code)) return { code, added: 0 };
  const names = FRAGMENT_IMPORTS.filter((n) =>
    new RegExp(`\\b${n}\\b`).test(code) && !new RegExp(`\\b(?:const|let|class|function|type|interface)\\s+${n}\\b`).test(code));
  return names.length ? { code: `import { ${names.join(', ')} } from 'barejs';\n${code}`, added: 1 } : { code, added: 0 };
};

interface Unit {
  code: string;
  /** Where line 1 of `code` is in the documentation. */
  file: string;
  line: number;
}

interface Result {
  errors: string[];
  blocks: number;
  skipped: number;
  options: number;
  /** Option names in `docs/reference.md`, by the name of their function. */
  reference: Map<string, Set<string>>;
}

const collectBlocks = (file: string, text: string, units: Map<string, Unit>, result: Result): void => {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s*)```(\S*)/.exec(lines[i]!);
    if (!open) continue;
    let end = i + 1;
    while (end < lines.length && !/^\s*```\s*$/.test(lines[end]!)) end++;
    const lang = open[2]!.toLowerCase();
    if (lang === 'ts' || lang === 'typescript' || lang === 'tsx') {
      if (/<!--\s*docs-check:\s*skip\s+\S.*-->/.test(lines[i - 1] ?? '')) {
        result.skipped++;
      } else {
        const indent = open[1]!.length;
        const code = lines.slice(i + 1, end).map((l) => l.slice(indent)).join('\n');
        const name = `${file.replace(/[^a-z0-9]/gi, '_')}_${i + 2}.${lang === 'tsx' || /<\/[A-Za-z]/.test(code) && /return\s*\(?\s*</.test(code) ? 'tsx' : 'ts'}`;
        const full = withImports(code);
        units.set(name, { code: full.code, file, line: i + 2 - full.added });
        result.blocks++;
      }
    }
    i = end;
  }
};

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' };

/** The code examples of the website. */
const collectHtmlBlocks = (file: string, text: string, units: Map<string, Unit>, result: Result): void => {
  for (const pre of text.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)) {
    const code = pre[1]!.replace(/<[^>]+>/g, '').replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => ENTITIES[name]!);
    const line = text.slice(0, pre.index).split('\n').length;
    units.set(`${file.replace(/[^a-z0-9]/gi, '_')}_${line}.ts`, { code, file, line });
    result.blocks++;
  }
};

// ---------------------------------------------------------------------------
// Option names in inline code and tables
// ---------------------------------------------------------------------------

/** Splits at commas that are not inside brackets or quotes. */
const splitTopLevel = (text: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if ('([{<'.includes(c)) depth++;
    else if (')]}>'.includes(c) && !(c === '>' && text[i - 1] === '=')) depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(last, i));
      last = i + 1;
    }
  }
  parts.push(text.slice(last));
  return parts.map((p) => p.trim()).filter(Boolean);
};

/** The text between the bracket at `start` and its partner. */
const bracketed = (text: string, start: number): string | undefined => {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if ('([{'.includes(text[i]!)) depth++;
    else if (')]}'.includes(text[i]!) && --depth === 0) return text.slice(start + 1, i);
  }
  return undefined;
};

interface Claim {
  /** A type expression for the options object. */
  type: string;
  keys: string[];
  file: string;
  line: number;
}

/** `{ a?, b?: 1, c: { d } }` into claims about `type` and about the nested types. */
const claimKeys = (type: string, body: string, at: { file: string; line: number }, claims: Claim[]): void => {
  const keys: string[] = [];
  for (const part of splitTopLevel(body)) {
    const m = /^['"]?([A-Za-z_$][\w$]*)['"]?\??\s*(?::\s*([\s\S]*))?$/.exec(part);
    if (!m) continue;
    keys.push(m[1]!);
    if (m[2]?.startsWith('{')) {
      const inner = bracketed(m[2], 0);
      if (inner !== undefined) claimKeys(`Prop<${type}, '${m[1]}'>`, inner, at, claims);
    }
  }
  if (keys.length > 0) claims.push({ type, keys, ...at });
};

/** Rows of the `BareJS` method table whose second column lists the options. */
const APP_ROWS: Record<string, string> = {
  'new BareJS(': 'ConstructorParameters<typeof barejs.BareJS>[0]',
  'app.ws(': "Parameters<barejs.BareJS['ws']>[1]",
  'app.rpc(': "Parameters<barejs.BareJS['rpc']>[2]",
  'app.docs(': "Parameters<barejs.BareJS['docs']>[1]",
  'app.useLog(': "Parameters<barejs.BareJS['useLog']>[0]",
  'app.listen(': "Parameters<barejs.BareJS['listen']>[3]"
};

const collectClaims = (file: string, text: string, functions: Map<string, string>, claims: Claim[], errors: string[]): void => {
  let fenced = false;
  // A "Don't | Do" table shows wrong code on purpose
  let wrongColumn = false;
  let section: string | undefined;
  /** Which parameter of `section` is `options`. */
  let position = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\\\|/g, '|');
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    if (fenced) continue;
    const at = { file, line: i + 1 };

    if (!line.startsWith('|')) wrongColumn = false;
    else if (/^\|\s*Don't\b/.test(line)) wrongColumn = true;
    const checked = wrongColumn ? line.slice(line.indexOf('|', 1)) : line;

    if (line.startsWith('#')) {
      const h = /^###\s+`(\w+)\(([\w, ]*\boptions)\)`\s*$/.exec(line);
      section = h ? h[1] : undefined;
      position = h ? h[2]!.split(',').length - 1 : 0;
    }
    // | `option` | type | default | description |  under  ### `name(options)` or ### `name(path, options)`
    const row = section && /^\|\s*`(\w+)`(?:\s*\/\s*`(\w+)`)?\s*\|/.exec(line);
    if (row) {
      const from = functions.get(section!);
      if (from) claims.push({ type: `Parameters<typeof ${from}>[${position}]`, keys: [row[1]!, row[2]].filter(Boolean) as string[], ...at });
      else errors.push(`${file}:${i + 1} "${section}" is not exported by any subpath`);
    }
    const appRow = /^\|\s*`((?:new BareJS|app\.\w+)\()[^`]*`\s*\|\s*`(\{[^`]*\})`/.exec(line);
    if (appRow) {
      const type = APP_ROWS[appRow[1]!];
      if (type) claimKeys(type, bracketed(appRow[2]!, 0) ?? '', at, claims);
      else errors.push(`${file}:${i + 1} add "${appRow[1]}" to APP_ROWS in scripts/verify-docs-types.ts, so its options are checked`);
    }

    // Inline code such as `cache({ vary? })` or `sendWebhook(url, payload, { secret })`
    for (const span of checked.matchAll(/`([^`]+)`/g)) {
      const code = span[1]!;
      for (const call of code.matchAll(/(?<![.\w$])(new\s+)?([a-zA-Z]\w*)(?:<[^<>()]*>)?\(/g)) {
        const name = call[2]!;
        const args = bracketed(code, call.index! + call[0].length - 1);
        const from = functions.get(name);
        if (args === undefined || !from) continue;
        const parameters = call[1] ? `ConstructorParameters<typeof ${from}>` : `Parameters<typeof ${from}>`;
        splitTopLevel(args).forEach((arg, n) => {
          const body = arg.startsWith('{') ? bracketed(arg, 0) : undefined;
          if (body === undefined) return;
          claimKeys(`${parameters}[${n}]`, body, at, claims);
        });
      }
    }
  }
};

// ---------------------------------------------------------------------------

interface Diagnostic {
  /** Absolute path; undefined for an error that belongs to no file. */
  file?: string;
  line: number;
  code: number;
  message: string;
}

/** Runs the installed `tsc` on `files`. */
const typeCheck = (dir: string, files: string[]): Diagnostic[] => {
  const project = join(dir, 'tsconfig.json');
  writeFileSync(project, JSON.stringify({ ...TSCONFIG, files }));
  const proc = Bun.spawnSync([process.execPath, join(root, 'node_modules/typescript/bin/tsc'), '-p', project, '--pretty', 'false'], {
    cwd: dir,
    stdout: 'pipe',
    stderr: 'pipe'
  });
  const diagnostics: Diagnostic[] = [];
  for (const line of proc.stdout.toString().split(/\r?\n/)) {
    const m = /^(?:(.+?)\((\d+),\d+\): )?error TS(\d+): (.*)$/.exec(line);
    if (m) {
      diagnostics.push({ file: m[1] && resolve(dir, m[1]), line: Number(m[2] ?? 1), code: Number(m[3]), message: m[4]! });
    } else if (line.startsWith(' ') && diagnostics.length > 0) {
      diagnostics.at(-1)!.message += `\n  ${line}`;
    }
  }
  if (diagnostics.length === 0 && proc.exitCode !== 0) {
    throw new Error(`tsc ended with exit code ${proc.exitCode}: ${proc.stderr.toString() || proc.stdout.toString()}`);
  }
  return diagnostics;
};

export const verifyDocTypes = async (docFiles: string[], htmlFiles: string[] = []): Promise<Result> => {
  const result: Result = { errors: [], blocks: 0, skipped: 0, options: 0, reference: new Map() };
  // By file name in the temporary folder
  const units = new Map<string, Unit>();
  const texts = docFiles.map((file) => [file, readFileSync(join(root, file), 'utf8')] as const);
  for (const [file, text] of texts) collectBlocks(file, text, units, result);
  for (const file of htmlFiles) {
    const before = result.blocks;
    collectHtmlBlocks(file, readFileSync(join(root, file), 'utf8'), units, result);
    if (result.blocks === before) result.errors.push(`${file}: the type check found no code examples`);
  }

  const examples = readdirSync(join(root, 'examples'), { recursive: true })
    .map(String)
    .filter((f) => /\.tsx?$/.test(f) && !f.includes('node_modules'))
    .map((f) => join(root, 'examples', f));

  // Which function each documented name means: the first subpath that exports it
  const names = new Map<string, string>();
  const imports: string[] = [];
  let n = 0;
  for (const [specifier, source] of Object.entries(SOURCES)) {
    const ns = specifier === 'barejs' ? 'barejs' : `sub${n++}`;
    imports.push(`import * as ${ns} from '${specifier}';`);
    for (const name of Object.keys(await import(source))) {
      if (!names.has(name)) names.set(name, `${ns}.${name}`);
    }
  }

  const claims: Claim[] = [];
  for (const [file, text] of texts) collectClaims(file, text, names, claims, result.errors);

  for (const { file, type, keys } of claims) {
    const name = file === 'docs/reference.md' && /^(?:Constructor)?Parameters<typeof \w+\.(\w+)>\[\d+\]$/.exec(type)?.[1];
    if (!name) continue;
    const known = result.reference.get(name) ?? new Set();
    for (const key of keys) known.add(key);
    result.reference.set(name, known);
  }

  // One line per claim, so a diagnostic points at its claim
  const header = [
    ...imports,
    'type Keys<T> = 0 extends (1 & T) ? string : T extends (...a: any[]) => any ? never : T extends object ? keyof T : never;',
    'type Prop<T, K extends PropertyKey> = T extends object ? (K extends keyof T ? NonNullable<T[K]> : never) : never;'
  ];
  const claimLines = claims.map((c, i) => {
    result.options += c.keys.length;
    return `export const c${i}: Array<Keys<NonNullable<${c.type}>>> = ${JSON.stringify(c.keys)};`;
  });
  const claimFile = 'claims.ts';
  units.set(claimFile, { code: [...header, ...claimLines].join('\n'), file: '(options)', line: 1 });

  // The checker must be able to fail: an unknown option in code and in a table
  const canary = 'canary.ts';
  units.set(canary, {
    code: "import { BareJS, cors } from 'barejs';\nnew BareJS().use(cors({ noSuchOption: true }));",
    file: '(canary)',
    line: 1
  });

  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, 'barejs-docs-'));
  let diagnostics: Diagnostic[];
  try {
    for (const [name, unit] of units) writeFileSync(join(dir, name), unit.code);
    diagnostics = typeCheck(dir, [PRELUDE, ...[...units.keys()].map((name) => join(dir, name)), ...examples]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Libraries that the docs show but that are not installed here are `any`
  const isMissingLibrary = (d: Diagnostic): boolean =>
    // 2882 is what TypeScript 6 and later say for `import 'library'`
    (d.code === 2307 || d.code === 2792 || d.code === 2882) && !/'barejs[/']/.test(d.message);
  const usesMissing = new Set(diagnostics.filter(isMissingLibrary).map((d) => d.file));
  let canaryFailed = false;
  for (const d of diagnostics) {
    if (isMissingLibrary(d)) continue;
    const { code, message } = d;
    if (!d.file) {
      result.errors.push(`TS${code}: ${message}`);
      continue;
    }
    const name = d.file.startsWith(dir) ? d.file.slice(dir.length + 1) : d.file;
    if (name === canary) {
      canaryFailed = true;
      continue;
    }
    const unit = units.get(name);
    // Errors inside src/ belong to `bun run typecheck`
    if (!unit && !name.startsWith(join(root, 'examples')) && name !== PRELUDE) continue;
    // A callback typed by a library that is not installed has no types for its parameters
    if ((code === 7006 || code === 7031) && unit && usesMissing.has(d.file)) continue;
    if (name === claimFile) {
      const claim = claims[d.line - 1 - header.length];
      result.errors.push(claim
        ? `${claim.file}:${claim.line} documented option does not exist in the types (${claim.type}): ${message.split('\n')[0]}`
        : `(options) TS${code}: ${message}`);
    } else if (unit) {
      result.errors.push(`${unit.file}:${unit.line + d.line - 1} TS${code}: ${message}`);
    } else {
      result.errors.push(`${name.slice(root.length + 1)}:${d.line} TS${code}: ${message}`);
    }
  }
  // After a syntax error, tsc does not check any types, and that error is in the result already
  if (!canaryFailed && result.errors.length === 0) result.errors.push('The type check accepted an option that does not exist, so it checks nothing');
  if (result.blocks === 0 || result.options === 0) result.errors.push('The type check found no code blocks or no options');
  return result;
};
