/**
 * Lists the public surface of a build: every export, every method of a public class or returned object, and every option.
 * The names come from the built modules (what a user can import) and from `dist/types` (what a user can pass).
 *
 *   bun|node scripts/bug-hunter/surface.ts [--target=dir]
 *
 * Ids: `cors`, `cors.origin`, `Context.json()`, `BareJS.listen.tls.key`. A sub-path comes first: `edge/cors.origin`, `queue/createQueue().add()`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript6';

export type Kind = 'export' | 'method' | 'option';
export interface Item { id: string; kind: Kind; module: string; what: string; type?: string }
export interface Surface { items: Item[]; problems: string[]; aliases: Record<string, string>; files: Record<string, string> }

export const isBun = typeof (globalThis as any).Bun !== 'undefined';
export const defaultTarget = (): string => resolve(import.meta.dirname, '../..');
export const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const OPTION_TYPE = /(Options|Config|Definition|Schemas|Handler|Input|Details?|Tool|Resource|Prompt|PromptArgument)$/;
/** What a callback of the user receives to work with. */
const CALLBACK_TYPE = /(Emitter|StepContext)$/;
const OPTION_PARAM = /^(options?|opts|cfg|config|def|init|schemas|credentials|o)$/i;

/** The file of each sub-path on this runtime. */
export const moduleFiles = (root: string): Record<string, { js: string; types: string }> => {
  const { exports } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const out: Record<string, { js: string; types: string }> = {};
  for (const [key, v] of Object.entries<any>(exports)) {
    const js = (isBun ? v.bun : v.node) ?? v.import ?? v.default;
    out[key === '.' ? '' : key.slice(2)] = { js: join(root, js), types: join(root, v.types) };
  }
  return out;
};

export const readSurface = async (root: string): Promise<Surface> => {
  const modules = moduleFiles(root);
  const problems: string[] = [];
  const aliases: Record<string, string> = {};
  const files: Record<string, string> = {};
  const items = new Map<string, Item>();
  const typesDir = resolve(root, 'dist/types');
  for (const m of Object.values(modules)) for (const f of [m.js, m.types]) if (!existsSync(f)) problems.push(`package.json points to a missing file: ${f.slice(root.length + 1)}`);

  const program = ts.createProgram(Object.values(modules).map((m) => m.types).filter(existsSync), {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], types: [], skipLibCheck: true, noEmit: true, strict: true
  });
  const checker = program.getTypeChecker();
  const ours = (s: ts.Symbol | undefined): boolean => !!s?.declarations?.some((d) => resolve(d.getSourceFile().fileName).startsWith(typesDir));
  const isPublic = (s: ts.Symbol): boolean => {
    if (s.name.startsWith('_')) return false;
    return !(s.declarations ?? []).some((d) => (ts.getCombinedModifierFlags(d as any) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0
      || ts.getJSDocTags(d).some((t) => t.tagName.text === 'internal'));
  };
  const typeOf = (s: ts.Symbol): ts.Type => checker.getTypeOfSymbolAtLocation(s, s.valueDeclaration ?? s.declarations![0]!);
  const seenOptionTypes = new Set<string>();
  const add = (id: string, kind: Kind, module: string, what: string, type?: string) => { if (!items.has(id)) items.set(id, { id, kind, module, what, type }); };

  /** The object types that a parameter or property accepts, without strings, arrays and functions. */
  const objects = (t: ts.Type, deep = 0): ts.Type[] => {
    if (deep > 4) return []; // recursive types
    const next = (x: ts.Type) => objects(x, deep + 1);
    if (t.isUnion()) return t.types.flatMap(next);
    if (t.isIntersection()) return t.types.flatMap(next);
    if (checker.isArrayType(t) || checker.isTupleType(t)) return checker.getTypeArguments(t as ts.TypeReference).flatMap(next);
    // A map of definitions, such as `tools: Record<string, McpToolDefinition>`
    const index = t.getStringIndexType();
    if (index && t.getProperties().length === 0) return next(index);
    return t.flags & ts.TypeFlags.Object && t.getCallSignatures().length === 0 && t.getConstructSignatures().length === 0 ? [t] : [];
  };
  const nameOf = (t: ts.Type): string => t.aliasSymbol?.name ?? t.symbol?.name ?? '';
  const addOptions = (prefix: string, module: string, t: ts.Type, depth: number, trail: string[]) => {
    for (const o of objects(t)) {
      const name = nameOf(o);
      if (trail.includes(name) && name !== '__type') continue;
      seenOptionTypes.add(name);
      for (const p of o.getProperties()) {
        if (!isPublic(p) || !ours(p)) continue;
        const id = `${prefix}.${p.name}`;
        const pt = checker.getNonNullableType(typeOf(p));
        add(id, 'option', module, `${name === '__type' ? 'inline' : name}.${p.name}`, checker.typeToString(pt).slice(0, 80));
        if (depth < 3) for (const n of objects(pt)) if (OPTION_TYPE.test(nameOf(n)) || nameOf(n) === '__type') addOptions(id, module, n, depth + 1, [...trail, name]);
      }
    }
  };
  const addCall = (id: string, module: string, sigs: readonly ts.Signature[], depth: number) => {
    for (const sig of sigs) {
      for (const p of sig.getParameters()) {
        const pt = checker.getNonNullableType(typeOf(p));
        for (const o of objects(pt)) if (OPTION_TYPE.test(nameOf(o)) || (OPTION_PARAM.test(p.name) && nameOf(o) === '__type') || /WebSocketRouteHandler/.test(checker.typeToString(pt))) addOptions(id, module, o, 0, []);
        for (const cb of pt.getCallSignatures()) for (const q of cb.getParameters()) {
          const qt = typeOf(q);
          if (CALLBACK_TYPE.test(nameOf(qt))) for (const m of qt.getProperties()) if (isPublic(m)) add(`${id}(${q.name}).${m.name}${typeOf(m).getCallSignatures().length ? '()' : ''}`, 'method', module, `${nameOf(qt)}.${m.name}`);
        }
      }
      if (depth === 0) addReturned(`${id}()`, module, sig.getReturnType(), 0);
    }
  };
  /** Methods of what a factory returns: a queue, a store, a workflow. */
  const addReturned = (id: string, module: string, t: ts.Type, depth: number) => {
    const awaited = checker.getAwaitedType(t) ?? t;
    for (const one of awaited.isUnion() ? awaited.types : [awaited]) {
      if (/^(BareJS|BareEdge|BareRouter|Context|EdgeContext)$/.test(nameOf(one))) continue;
      const props = one.getProperties().filter((p) => isPublic(p) && ours(p) && p.name !== 'install');
      const calls = (p: ts.Symbol) => checker.getNonNullableType(typeOf(p)).getCallSignatures();
      // Only objects to work with, not plain results
      if (!props.some((p) => calls(p).length > 0) && one.getCallSignatures().length === 0) continue;
      const plugin = one.getProperty('install') !== undefined;
      for (const p of props) {
        const n = calls(p).length;
        if (plugin && n === 0) continue;
        add(`${id}.${p.name}${n ? '()' : ''}`, 'method', module, `${nameOf(one)}.${p.name}`);
        if (n) addCall(`${id}.${p.name}`, module, calls(p), depth + 1);
      }
    }
  };

  const loaded = new Map<string, string>();
  let mainNames = '';
  for (const [module, m] of Object.entries(modules)) {
    if (!existsSync(m.js) || !existsSync(m.types)) continue;
    files[module] = m.js;
    let lib: any;
    try { lib = await import(pathToFileURL(m.js).href); }
    catch (e: any) { problems.push(`${module || 'main'} cannot be loaded: ${e?.message}`); continue; }
    const names = Object.keys(lib).sort();
    // `barejs/node` is the main module with another driver; the jsx runtimes are one file
    if (module === '') mainNames = names.join();
    else if (module === 'node') { if (names.join() !== mainNames) problems.push('barejs/node and barejs do not export the same names'); aliases[module] = ''; continue; }
    if (loaded.has(m.js)) { aliases[module] = loaded.get(m.js)!; continue; }
    loaded.set(m.js, module);
    const source = program.getSourceFile(m.types)!;
    const typed = new Map(checker.getExportsOfModule(checker.getSymbolAtLocation(source)!).map((s) => [s.name, s]));
    const at = module ? `${module}/` : '';
    const byValue = new Map<unknown, string>();
    const symbolOf = (name: string): ts.Symbol | undefined => { const s = typed.get(name); return s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s; };
    // The declared name comes first, so that `Password` is the alias of `Hash`
    const own = (name: string): number => (symbolOf(name)?.name === name ? 0 : 1);
    for (const name of names.sort((a, b) => own(a) - own(b) || (a < b ? -1 : 1))) {
      const value = lib[name];
      const id = at + name;
      const first = typeof value === 'function' || (typeof value === 'object' && value) ? byValue.get(value) : undefined;
      if (first) { aliases[id] = first; continue; }
      byValue.set(value, id);
      const s = symbolOf(name);
      if (!s) { problems.push(`${id} is exported at run time but has no type`); add(id, 'export', module, typeof value); continue; }
      add(id, 'export', module, s.flags & ts.SymbolFlags.Class ? 'class' : typeof value);
      if (!ours(s)) continue; // TypeBox's own builder
      const t = typeOf(s);
      if (s.flags & ts.SymbolFlags.Class) {
        const inst = checker.getDeclaredTypeOfSymbol(s);
        addCall(id, module, t.getConstructSignatures(), 1);
        for (const p of inst.getProperties()) {
          if (!isPublic(p) || !ours(p)) continue;
          const pt = checker.getNonNullableType(typeOf(p));
          const calls = pt.getCallSignatures();
          add(`${id}.${p.name}${calls.length ? '()' : ''}`, 'method', module, calls.length ? 'method' : 'property');
          if (calls.length) addCall(`${id}.${p.name}`, module, calls, 1);
        }
        // Methods that exist but are not in the types
        for (let proto = value.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
          for (const k of Object.getOwnPropertyNames(proto)) {
            if (k !== 'constructor' && !k.startsWith('_') && !inst.getProperty(k)) problems.push(`${id}.${k} exists at run time but not in the types`);
          }
        }
      } else if (t.getCallSignatures().length > 0) {
        addCall(id, module, t.getCallSignatures(), 0);
        for (const p of t.getProperties()) if (isPublic(p) && ours(p) && typeOf(p).getCallSignatures().length) { add(`${id}.${p.name}()`, 'method', module, 'static'); addCall(`${id}.${p.name}`, module, typeOf(p).getCallSignatures(), 1); }
      } else if (typeof value === 'object') {
        for (const p of t.getProperties()) if (isPublic(p) && ours(p) && typeOf(p).getCallSignatures().length) { add(`${id}.${p.name}()`, 'method', module, 'method'); addCall(`${id}.${p.name}`, module, typeOf(p).getCallSignatures(), 1); }
      }
    }
    for (const name of typed.keys()) {
      const s = symbolOf(name)!;
      if (s.flags & ts.SymbolFlags.Value && !(name in lib)) problems.push(`${at}${name} has a type but is not exported at run time`);
      // An option type that no function above takes
      if (/Options$/.test(name) && s.flags & ts.SymbolFlags.Interface && !seenOptionTypes.has(name)) addOptions(at + name, module, checker.getDeclaredTypeOfSymbol(s), 0, []);
    }
  }
  return { items: [...items.values()], problems, aliases, files };
};

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const t = performance.now();
  const s = await readSurface(resolve(arg('target') ?? defaultTarget()));
  for (const i of s.items) console.log(`${i.kind.padEnd(7)} ${i.id}  [${i.what}]${i.type ? ` ${i.type}` : ''}`);
  for (const p of s.problems) console.log(`problem ${p}`);
  const n = (k: Kind) => s.items.filter((i) => i.kind === k).length;
  console.log(`${n('export')} exports, ${n('method')} methods, ${n('option')} options, ${Object.keys(s.aliases).length} aliases, ${s.problems.length} problems (${Math.round(performance.now() - t)} ms)`);
}
