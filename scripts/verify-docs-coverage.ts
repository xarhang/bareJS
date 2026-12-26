/**
 * Checks that `docs/reference.md` leaves nothing out (part of `bun run test:docs`):
 *
 * 1. Every option of every exported function is in its option table, or in inline code such as `cache({ vary? })`.
 * 2. Every public member of `BareJS`, `BareEdge`, `Context` and `EdgeContext` is named, with the options of its methods.
 *
 * 3. `docs/errors.md` explains every error code in `src/`, and no other.
 *
 * `llms.txt` takes its options and error codes from these two files, so it is complete when they are.
 *
 * `verify-docs-types.ts` checks the other direction. This one needs the compiler API, which TypeScript 7 does not have,
 * so it uses TypeScript 5.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript5';

const root = process.cwd();
const REFERENCE = 'docs/reference.md';

/** Public in the types, but not meant for apps, and `bareTreaty`, the old name of `bareRpc`. */
const INTERNAL = new Set([
  'bareTreaty', 'createResponseFilter', 'isStatusResponseMap', 'renderDocsHTML', 'RAW_BRAND', 'JSX_BRAND', 'jsxDEV',
  'groupMiddleware', 'pluginName', 'pluginSeed', 'jsonBodySyncOrAsync', 'reset'
]);

const ERRORS = 'docs/errors.md';
const SKILL = 'skills/barejs/SKILL.md';

const CLASSES: Record<string, string[]> = { '.': ['BareJS', 'Context'], './edge': ['BareEdge', 'EdgeContext'] };

/** Every `code` of an error reply. */
const errorCodes = (dir: string): Set<string> => {
  const found = new Set<string>();
  for (const file of readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.ts'))) {
    const code = readFileSync(join(dir, file), 'utf8');
    // `code: 'X'`, `reportErr('X', …)`, `rejectUpgrade(403, 'X', …)`, `close(1008, 'X')` and `r?.code || 'X'`
    for (const m of code.matchAll(/(?:\bcode: ?|\breportErr\(|\b(?:rejectUpgrade|close)\(\d+, |\bcode \|\| )'([A-Z]+(?:_[A-Z]+)+)'/g)) found.add(m[1]!);
  }
  return found;
};

export const verifyCoverage = (documented: Map<string, Set<string>>): { errors: string[]; checked: number } => {
  const errors: string[] = [];
  let checked = 0;
  const text = readFileSync(join(root, REFERENCE), 'utf8');
  const lines = text.split('\n');
  const skill = readFileSync(join(root, SKILL), 'utf8');
  const names = (part: string, name: string): boolean => new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(part);

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const entries = Object.entries<any>(pkg.exports).map(([subpath, target]) =>
    [subpath, resolve(root, String(target.types).replace('./dist/types/', 'src/').replace(/\.d\.ts$/, '.ts'))] as const);
  const program = ts.createProgram(entries.map(([, file]) => file), {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: ['bun'],
    typeRoots: [join(root, 'node_modules/@types')],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true
  });
  const checker = program.getTypeChecker();

  const isOurs = (symbol: ts.Symbol): boolean => {
    const file = symbol.valueDeclaration?.getSourceFile().fileName;
    return file !== undefined && !file.includes('node_modules');
  };
  const isPublic = (symbol: ts.Symbol): boolean =>
    !/^[_#]/.test(symbol.name) &&
    (ts.getCombinedModifierFlags(symbol.valueDeclaration!) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0;

  /** Names of the options in the parameters called `options`, `opts` or `config`. */
  const optionsOf = (symbol: ts.Symbol): Set<string> => {
    const found = new Set<string>();
    for (const signature of checker.getTypeOfSymbol(symbol).getCallSignatures()) {
      for (const parameter of signature.getParameters()) {
        if (!/opt(ion)?s$|^config$/i.test(parameter.name)) continue;
        const type = checker.getNonNullableType(checker.getTypeOfSymbol(parameter));
        for (const part of type.isUnion() ? type.types : [type]) {
          if (!(part.flags & ts.TypeFlags.Object) || part.getCallSignatures().length > 0) continue;
          for (const option of part.getProperties()) if (isOurs(option) && isPublic(option)) found.add(option.name);
        }
      }
    }
    return found;
  };

  for (const [subpath] of entries) {
    // `barejs/jsx-runtime` is what the compiler imports for `barejs/jsx`
    if (subpath === '.' || subpath === './node' || subpath.startsWith('./jsx-')) continue;
    checked++;
    if (!lines.some((line) => line.startsWith(`| \`barejs${subpath.slice(1)}\` |`))) errors.push(`${REFERENCE}: barejs${subpath.slice(1)} has no row in the table of subpaths`);
    if (!skill.includes(`| \`barejs${subpath.slice(1)}\` |`)) errors.push(`${SKILL}: barejs${subpath.slice(1)} has no row in the table of subpaths`);
  }

  const seen = new Set<ts.Symbol>();
  for (const [subpath, file] of entries) {
    const source = program.getSourceFile(file);
    const module = source && checker.getSymbolAtLocation(source);
    if (!module) {
      errors.push(`${REFERENCE}: cannot read the exports of ${file}`);
      continue;
    }
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      if (!(symbol.flags & ts.SymbolFlags.Value) || seen.has(symbol) || INTERNAL.has(exported.name)) continue;
      seen.add(symbol);

      const missing = [...optionsOf(symbol)].filter((option) => {
        checked++;
        return !documented.get(exported.name)?.has(option);
      });
      if (!names(text, exported.name)) errors.push(`${REFERENCE}: ${exported.name} of barejs${subpath.slice(1)} is not documented`);
      if (missing.length > 0) errors.push(`${REFERENCE}: ${exported.name}() has undocumented options: ${missing.join(', ')}`);

      if (!CLASSES[subpath]?.includes(exported.name)) continue;
      for (const member of checker.getDeclaredTypeOfSymbol(symbol).getProperties()) {
        if (!isOurs(member) || !isPublic(member) || INTERNAL.has(member.name)) continue;
        checked++;
        if (!names(text, member.name)) {
          errors.push(`${REFERENCE}: ${exported.name}.${member.name} is not documented`);
          continue;
        }
        const rows = lines.filter((line) => new RegExp(`\\b(?:app|ctx)\\.${member.name}\\(|\`${member.name}\\(\\)\``).test(line)).join('\n');
        const table = member.name.startsWith('listen') ? text.slice(text.indexOf('Options of `listen()`'), text.indexOf('### `generateOpenAPISpec')) : rows;
        const gaps = [...optionsOf(member)].filter((option) => !names(table, option));
        if (gaps.length > 0) errors.push(`${REFERENCE}: ${exported.name}.${member.name}() has undocumented options: ${gaps.join(', ')}`);
      }
    }
  }
  const codes = errorCodes(join(root, 'src'));
  const explained = new Set([...readFileSync(join(root, ERRORS), 'utf8').matchAll(/^### `([A-Z_]+)`$/gm)].map((m) => m[1]!));
  for (const code of codes) if (!explained.has(code)) errors.push(`${ERRORS}: ${code} is not explained`);
  for (const code of explained) if (!codes.has(code)) errors.push(`${ERRORS}: ${code} does not exist in src/`);
  checked += codes.size;

  if (checked < 200) errors.push(`${REFERENCE}: the coverage check found only ${checked} names, so it checks nothing`);
  return { errors, checked };
};
