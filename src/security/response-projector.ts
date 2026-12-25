/**
 * Recursive JIT & Interpreted Response Projector (secret-field stripping)
 * and Per-Status Response Schema Map detection.
 */
import { createNativeMemo, resolveRef, tupleParts, type NativeCheckMemo } from './native-schema';

export type ProjectorCheckResult = { ok: boolean; data?: any; error?: any };
/** Type definition for `ProjectorSchemaChecker`. */
export type ProjectorSchemaChecker = (val: any) => ProjectorCheckResult | Promise<ProjectorCheckResult>;

/** Configuration and type contract for `ProjectorDeps`. */
export interface ProjectorDeps {
  compileSingleSchema: (rawSchema: any, root?: any) => ProjectorSchemaChecker;
  unwrapSchema: (schema: any) => any;
}

const STATUS_CODE_RE = /^[1-5]\d\d$/;
const isStandardSchema = (schema: any): boolean =>
  Boolean(schema && typeof schema === 'object' && '~standard' in schema && typeof (schema as any)['~standard']?.validate === 'function');

/**
 * Detects whether a `response` option is a per-status schema map
 * (e.g. `{ 200: UserSchema, 404: NotFoundSchema }`) rather than a single schema.
 */
export const isStatusResponseMap = (schema: any): boolean => {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  if (
    '~standard' in schema ||
    '_def' in schema ||
    typeof schema.parse === 'function' ||
    'type' in schema ||
    'properties' in schema ||
    'anyOf' in schema ||
    'oneOf' in schema ||
    'allOf' in schema ||
    '$ref' in schema ||
    Symbol.for('TypeBox.Kind') in schema
  ) {
    return false;
  }
  const keys = Object.keys(schema);
  if (keys.length === 0) return false;
  for (let i = 0; i < keys.length; i++) {
    if (!STATUS_CODE_RE.test(keys[i]!)) return false;
  }
  return true;
};

/** BareJS `createProjectorEngine` helper function. */
export function createProjectorEngine(deps: ProjectorDeps) {
  const { compileSingleSchema, unwrapSchema } = deps;
  type CheckResult = ProjectorCheckResult;

const isArraySchema = (s: any): boolean =>
  Boolean(
    s &&
    typeof s === 'object' &&
    s.items &&
    (s.type === 'array' ||
      (Array.isArray(s.type) && s.type.includes('array')) ||
      s.type === undefined)
  );

const buildArrayProjectorStmts = (
  itemsSchema: any,
  srcArrVar: string,
  dstAssignPrefix: string,
  depth: number,
  idx: number
): string | null => {
  if (!itemsSchema || depth > 20) return null;
  const arrOut = `ar_${depth}_${idx}`;
  const arrIdx = `j_${depth}_${idx}`;
  const itemVar = `ai_${depth}_${idx}`;
  if (isArraySchema(itemsSchema)) {
    const innerStmts = buildArrayProjectorStmts(itemsSchema.items, itemVar, `${arrOut}[${arrIdx}] = `, depth + 1, idx + 1);
    if (innerStmts === null) return null;
    return `if (Array.isArray(${srcArrVar})) {\n` +
      `  const ${arrOut} = new Array(${srcArrVar}.length);\n` +
      `  for (let ${arrIdx} = 0; ${arrIdx} < ${srcArrVar}.length; ${arrIdx}++) {\n` +
      `    const ${itemVar} = ${srcArrVar}[${arrIdx}];\n` +
      `    ${innerStmts}\n` +
      `  }\n` +
      `  ${dstAssignPrefix}${arrOut};\n` +
      `} else {\n  ${dstAssignPrefix}${srcArrVar};\n}`;
  }
  const itemDst = `ao_${depth}_${idx}`;
  const itemStmts = buildProjectorStatements(itemsSchema, itemVar, itemDst, depth + 1);
  if (itemStmts === null) return null;
  return `if (Array.isArray(${srcArrVar})) {\n` +
    `  const ${arrOut} = new Array(${srcArrVar}.length);\n` +
    `  for (let ${arrIdx} = 0; ${arrIdx} < ${srcArrVar}.length; ${arrIdx}++) {\n` +
    `    const ${itemVar} = ${srcArrVar}[${arrIdx}];\n` +
    `    if (${itemVar} && typeof ${itemVar} === 'object' && !Array.isArray(${itemVar})) {\n` +
    `      const ${itemDst} = {};\n${itemStmts}      ${arrOut}[${arrIdx}] = ${itemDst};\n` +
    `    } else {\n      ${arrOut}[${arrIdx}] = ${itemVar};\n    }\n` +
    `  }\n` +
    `  ${dstAssignPrefix}${arrOut};\n` +
    `} else {\n  ${dstAssignPrefix}${srcArrVar};\n}`;
};

const buildProjectorStatements = (schema: any, srcVar: string, dstVar: string, depth = 0): string | null => {
  if (depth > 20) return null;
  const props = schema?.properties;
  if (!props || typeof props !== 'object') return null;
  let stmts = '';
  let idx = 0;
  for (const [k, subSchema] of Object.entries<any>(props)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const keyLit = JSON.stringify(k);
    const valVar = `v_${depth}_${idx++}`;
    const nestedDst = `d_${depth}_${idx}`;
    stmts += `const ${valVar} = Object.hasOwn(${srcVar}, ${keyLit}) ? ${srcVar}[${keyLit}] : undefined;\n`;

    if (isArraySchema(subSchema)) {
      const arrBlock = buildArrayProjectorStmts(subSchema.items, valVar, `${dstVar}[${keyLit}] = `, depth, idx);
      if (arrBlock !== null) {
        stmts += `if (${valVar} !== undefined) {\n${arrBlock}\n}\n`;
        continue;
      }
    }

    const nestedStmts = buildProjectorStatements(subSchema, valVar, nestedDst, depth + 1);
    if (nestedStmts !== null) {
      stmts += `if (${valVar} !== undefined) {\n`;
      stmts += `  if (${valVar} && typeof ${valVar} === 'object' && !Array.isArray(${valVar})) {\n`;
      stmts += `    const ${nestedDst} = {};\n${nestedStmts}    ${dstVar}[${keyLit}] = ${nestedDst};\n`;
      stmts += `  } else {\n    ${dstVar}[${keyLit}] = ${valVar};\n  }\n}\n`;
    } else {
      stmts += `if (${valVar} !== undefined) ${dstVar}[${keyLit}] = ${valVar};\n`;
    }
  }
  return stmts;
};

const hasRefOrDefs = (schema: any, depth = 0, seen?: Set<object>): boolean => {
  if (!schema || typeof schema !== 'object') return false;
  if (depth > 20) return true;
  if (!seen) seen = new Set();
  if (seen.has(schema)) return true;
  seen.add(schema);
  if (typeof schema.$ref === 'string') return true;
  if (schema.$defs && typeof schema.$defs === 'object') return true;
  if (schema.definitions && typeof schema.definitions === 'object') return true;
  if (Array.isArray(schema.anyOf) && schema.anyOf.some((s: any) => hasRefOrDefs(s, depth + 1, seen))) return true;
  if (Array.isArray(schema.oneOf) && schema.oneOf.some((s: any) => hasRefOrDefs(s, depth + 1, seen))) return true;
  if (Array.isArray(schema.allOf) && schema.allOf.some((s: any) => hasRefOrDefs(s, depth + 1, seen))) return true;
  if (isArraySchema(schema) && hasRefOrDefs(schema.items, depth + 1, seen)) return true;
  if (schema.properties && typeof schema.properties === 'object') {
    for (const sub of Object.values<any>(schema.properties)) {
      if (hasRefOrDefs(sub, depth + 1, seen)) return true;
    }
  }
  return false;
};

const schemaNeedsFallbackProjector = (schema: any, depth = 0): boolean => {
  if (!schema || typeof schema !== 'object') return false;
  if (depth > 20) return true;
  if (hasRefOrDefs(schema, depth)) return true;
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf) || Array.isArray(schema.allOf)) return true;
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') return true;
  if (schema.patternProperties && typeof schema.patternProperties === 'object') return true;
  if (Array.isArray(schema.items) || Array.isArray(schema.prefixItems)) return true;
  if (schema.items && schema.properties) return true;
  if (isArraySchema(schema)) return schemaNeedsFallbackProjector(schema.items, depth + 1);
  if (schema.properties && typeof schema.properties === 'object') {
    for (const sub of Object.values<any>(schema.properties)) {
      if (schemaNeedsFallbackProjector(sub, depth + 1)) return true;
    }
  }
  return false;
};

/** Past this depth the projector throws, so that nothing is returned without being stripped. */
const MAX_PROJECT_DEPTH = 256;
const assertDepth = (depth: number): void => {
  if (depth > MAX_PROJECT_DEPTH) throw new RangeError('Value is nested too deeply');
};

interface MergeNode { next: WeakMap<object, MergeNode>; merged?: any }
const _merges: MergeNode = { next: new WeakMap() };
const _mergedMembers = new WeakMap<object, any[]>();
const mergeMembers = (s: any, root: any): any[] =>
  _mergedMembers.get(s) ?? [typeof s.$ref === 'string' ? (resolveRef(s.$ref, root) ?? s) : s];
/**
 * `{ allOf: [...] }` of the distinct schemas in `a` and `b`. The same schemas give the same object, so that a recursive
 * schema does not grow with every level and the result cache and the validator cache can find it again.
 */
const bothSchemas = (a: any, b: any, root: any): any => {
  if (a === b || !b || typeof b !== 'object') return a;
  if (!a || typeof a !== 'object') return b;
  const members = [...new Set([...mergeMembers(a, root), ...mergeMembers(b, root)])];
  if (members.length === 1) return members[0];
  let node = _merges;
  for (const m of members) {
    let next = node.next.get(m);
    if (!next) node.next.set(m, (next = { next: new WeakMap() }));
    node = next;
  }
  if (!node.merged) _mergedMembers.set((node.merged = { allOf: members }), members);
  return node.merged;
};

/**
 * Projections made by the current top-level call. Filled only after `pickBranches()` had to project a value to test it:
 * without it, each level of nested unions would project its children twice.
 */
let _projected: WeakMap<object, Map<any, any>> | null = null;
/** Branch checks of the current top-level call share it, so that nested unions do not check their children once per level. */
let _checked: NativeCheckMemo | null = null;

type BranchValidator = (val: any, memo: NativeCheckMemo) => CheckResult;
const _branchValidatorCache = new WeakMap<object, WeakMap<object, BranchValidator>>();
const getCachedBranchValidator = (branch: object, rootSchema: any): BranchValidator => {
  let byBranch = _branchValidatorCache.get(rootSchema);
  if (!byBranch) _branchValidatorCache.set(rootSchema, (byBranch = new WeakMap()));
  let fn = byBranch.get(branch);
  if (!fn) {
    fn = compileSingleSchema(branch, rootSchema) as BranchValidator;
    byBranch.set(branch, fn);
  }
  return fn;
};

const hasStrictObjectSchema = (s: any, rootSchema?: any, depth = 0): boolean => {
  if (!s || typeof s !== 'object' || depth > 16) return false;
  if (typeof s.$ref === 'string') {
    return hasStrictObjectSchema(resolveRef(s.$ref, rootSchema), rootSchema, depth + 1);
  }
  if (s.additionalProperties === false && (s.properties || s.patternProperties)) return true;
  if (Array.isArray(s.allOf) && s.allOf.some((sub: any) => hasStrictObjectSchema(sub, rootSchema, depth + 1))) return true;
  return false;
};

const _strictInside = new WeakMap<object, boolean>();
/** Whether `s` refuses extra fields somewhere, also in a field, an item or a branch. Only then can stripping make a value valid. */
const hasStrictInside = (s: any, root: any, seen = new Set<object>()): boolean => {
  if (!s || typeof s !== 'object') return false;
  const known = _strictInside.get(s);
  if (known !== undefined) return known;
  if (seen.has(s)) return false;
  seen.add(s);
  const some = (list: any[]): boolean => list.some((sub) => hasStrictInside(sub, root, seen));
  const inner = (): boolean => {
    if (typeof s.$ref === 'string') return hasStrictInside(resolveRef(s.$ref, root), root, seen);
    if (s.additionalProperties === false && (s.properties || s.patternProperties)) return true;
    const { prefix, rest } = tupleParts(s);
    return some([
      ...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? []), ...Object.values(s.properties ?? {}), ...Object.values(s.patternProperties ?? {}),
      s.additionalProperties, ...prefix, rest
    ]);
  };
  const result = inner();
  // In a cycle, only the outermost result is complete
  if (result || seen.values().next().value === s) _strictInside.set(s, result);
  return result;
};

const resolveBranch = (branch: any, rootSchema: any): any => {
  const resolved = typeof branch.$ref === 'string' ? resolveRef(branch.$ref, rootSchema) : branch;
  return resolved && typeof resolved === 'object' ? resolved : branch;
};

const isValidFor = (branch: any, val: any, rootSchema: any): boolean => {
  if (branch === true) return true;
  if (!branch || typeof branch !== 'object') return false;
  return getCachedBranchValidator(resolveBranch(branch, rootSchema), rootSchema)(val, (_checked ??= createNativeMemo()))?.ok === true;
};

/** `val` without what `branch` does not declare, when that is valid for `branch`. */
const stripFor = (branch: any, val: any, rootSchema: any, depth: number): any => {
  if (!branch || typeof branch !== 'object') return undefined;
  _projected ??= new WeakMap();
  const stripped = projectWithSchema(val, resolveBranch(branch, rootSchema), rootSchema, depth + 1);
  return stripped !== val && isValidFor(branch, stripped, rootSchema) ? stripped : undefined;
};

/** A name that nobody declares: a pattern that matches it stands for every name, as in `Type.Record(Type.String(), ...)`. */
const isAnyName = (re: RegExp): boolean => re.test('\u0001undeclared\u0001');

const _open = new WeakMap<object, boolean>();
/** Whether some part of `s` accepts fields without naming them, such as `Type.Any()` or a record. */
const acceptsUnnamed = (s: any, root: any, seen = new Set<object>()): boolean => {
  if (s === false) return false;
  if (!s || typeof s !== 'object') return true;
  const known = _open.get(s);
  if (known !== undefined) return known;
  if (seen.has(s)) return false;
  seen.add(s);
  const some = (list: any[]): boolean => list.some((sub) => acceptsUnnamed(sub, root, seen));
  const inner = (): boolean => {
    if (typeof s.$ref === 'string') return acceptsUnnamed(resolveRef(s.$ref, root), root, seen);
    if ('const' in s || Array.isArray(s.enum)) return [s.const, ...(s.enum ?? [])].some((v) => v !== null && typeof v === 'object');
    const parts = [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])];
    if (some(parts)) return true;
    const types: unknown[] = s.type === undefined ? (parts.length > 0 ? [] : ['object', 'array']) : [s.type].flat();
    const hasFields = s.properties || s.patternProperties || (s.additionalProperties && typeof s.additionalProperties === 'object');
    const { prefix, rest } = tupleParts(s);
    if (s.additionalProperties && s.additionalProperties !== false) return true;
    if (Object.keys(s.patternProperties ?? {}).some((p) => isAnyName(new RegExp(p)))) return true;
    if (some([...Object.values(s.properties ?? {}), ...Object.values(s.patternProperties ?? {}), ...prefix, ...(rest === undefined ? [] : [rest])])) return true;
    if (hasFields || s.items || s.prefixItems) return false;
    return types.includes('object') || types.includes('array');
  };
  const result = inner();
  // In a cycle, only the outermost result is complete
  if (result || seen.values().next().value === s) _open.set(s, result);
  return result;
};

const isPlainObject = (v: any): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A schema for the fields of `own`, which is what `schema` gives of `val`. A field that `schema` accepts without naming it
 * is left out when it is missing in one of `others`: these are the same value as other branches of the union give it.
 */
const withoutUnnamed = (schema: any, val: any, own: any, others: any[], root: any, depth: number, note: { isNarrowed: boolean }): any => {
  if (own === null || typeof own !== 'object') return {};
  assertDepth(depth);
  const isArray = Array.isArray(own);
  others = others.filter((o) => o !== val && o !== null && typeof o === 'object' && Array.isArray(o) === isArray);
  if (others.length === 0 && own === val) return {};
  const within = (key: any) => others.filter((o) => Object.hasOwn(o, key)).map((o) => o[key]);
  const outerRaw = _isRaw;
  _isRaw = true;
  try {
    if (isArray) {
      const members: Array<{ prefix: any[]; rest: any }> = [];
      collectItemSchemas(schema, val, members, root, depth);
      return {
        prefixItems: own.map((item: any, i: number) => {
          let sub: any;
          for (const m of members) sub = bothSchemas(sub, i < m.prefix.length ? m.prefix[i] : m.rest, root);
          return withoutUnnamed(sub, val[i], item, within(i), root, depth + 1, note);
        })
      };
    }
    const props: Record<string, any> = {};
    const state = newObjectMeta();
    collectAllOfObjectProps(schema, val, props, state, root, depth);
    const properties: Record<string, any> = {};
    for (const k of Object.keys(own)) {
      const patterns = Object.hasOwn(props, k) ? [] : patternsFor(state.patProps, k);
      const isNamed = Object.hasOwn(props, k) || patterns.some((p) => !isAnyName(p.re));
      if (!isNamed && !others.every((o) => Object.hasOwn(o, k))) {
        note.isNarrowed = true;
        continue;
      }
      const sub = Object.hasOwn(props, k) ? props[k] : patterns.length > 0 ? mergedPatterns(patterns, root) : state.addProps;
      properties[k] = withoutUnnamed(sub, val[k], own[k], within(k), root, depth + 1, note);
    }
    return { properties };
  } finally {
    _isRaw = outerRaw;
  }
};

/** Results of `pickBranches()` for the current top-level call. */
let _picked: WeakMap<object, Map<any[], { picked: any[]; result: any[] }>> | null = null;
/** Makes `pickBranches()` give the branches as the app wrote them, because one that was narrowed names every field it has left. */
let _isRaw = false;

/**
 * The branches of a union that say which fields of `val` are sent: those that `val` matches as it is, and those with
 * `additionalProperties: false` that it matches once its extra fields are stripped, instead of answering 500.
 *
 * A stripped match is a guess: the value may have been meant for another branch. So it may add the fields that it
 * names, but not one that it accepts without naming it (`Type.Any()`, a record) and that another branch leaves out.
 */
const pickBranches = (branches: any[], val: any, rootSchema: any, depth: number, isOneOf: boolean): any[] => {
  if (!_isRaw) return pickNarrowed(branches, val, rootSchema, depth, isOneOf).result;
  _isRaw = false;
  try {
    return pickNarrowed(branches, val, rootSchema, depth, isOneOf).picked;
  } finally {
    _isRaw = true;
  }
};

const pickNarrowed = (branches: any[], val: any, rootSchema: any, depth: number, isOneOf: boolean): { picked: any[]; result: any[] } => {
  assertDepth(depth);
  const exact = branches.filter((b) => isValidFor(b, val, rootSchema));
  if (!isPlainObject(val) || (isOneOf && exact.length > 0)) return { picked: exact, result: exact };
  const known = _picked?.get(val)?.get(branches);
  if (known) return known;
  let picked = branches.filter((b) =>
    exact.includes(b) || (isPlainObject(b) && hasStrictObjectSchema(b, rootSchema) && stripFor(b, val, rootSchema, depth) !== undefined));
  // The strict object may be further down, in a field of the branch
  if (picked.length === 0) {
    picked = branches.filter((b) => isPlainObject(b) && hasStrictInside(b, rootSchema) && stripFor(b, val, rootSchema, depth) !== undefined);
  }
  if (picked.length === exact.length || (isOneOf && picked.length > 1)) return { picked, result: picked };
  const isGuess = (b: any): boolean => !exact.includes(b) && acceptsUnnamed(b, rootSchema);
  if ((exact.length > 0 || picked.length === 1) && !picked.some(isGuess)) return { picked, result: picked };

  const isReply = (v: any): boolean => !isOneOf || branches.filter((b) => isValidFor(b, v, rootSchema)).length === 1;
  // What each branch would give on its own, as far as that is a valid reply
  let alone: Array<{ branch: any; given: any }> | undefined;
  const narrow = (b: any): any => {
    alone ??= branches.filter(isPlainObject).map((branch) => ({
      branch,
      given: exact.includes(branch)
        ? projectWithSchema(val, resolveBranch(branch, rootSchema), rootSchema, depth + 1)
        : stripFor(branch, val, rootSchema, depth)
    })).filter(({ given }) => given !== undefined && isReply(given));
    const others = alone.filter(({ branch }) => branch !== b).map(({ given }) => given);
    const note = { isNarrowed: false };
    const narrowed = withoutUnnamed(b, val, stripFor(b, val, rootSchema, depth), others, rootSchema, depth + 1, note);
    if (!note.isNarrowed) return b;
    const given = projectWithSchema(val, narrowed, rootSchema, depth + 1);
    return isValidFor(b, given, rootSchema) && isReply(given) ? narrowed : undefined;
  };
  let result = picked.map((b) => (isGuess(b) ? narrow(b) : b)).filter((b) => b !== undefined);
  // Then the value was meant for another branch. Without one, the reply is refused.
  for (const { branch } of result.length === 0 ? alone! : []) {
    const other = narrow(branch);
    if (other !== undefined) {
      result = [other];
      break;
    }
  }
  // Fields of two strict branches together can be invalid for both
  if (exact.length === 0 && result.length > 1) {
    const given = projectWithSchema(val, { allOf: result }, rootSchema, depth + 1);
    if (!branches.some((b) => isValidFor(b, given, rootSchema))) result = [result[0]];
  }
  _picked ??= new WeakMap();
  let results = _picked.get(val);
  if (!results) _picked.set(val, (results = new Map()));
  const both = { picked, result };
  results.set(branches, both);
  return both;
};

const mergePropSchemas = (outProps: Record<string, any>, srcProps: Record<string, any>, root: any): void => {
  for (const [k, v] of Object.entries<any>(srcProps)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    outProps[k] = Object.hasOwn(outProps, k) ? bothSchemas(outProps[k], v, root) : v;
  }
};

interface CollectedObjectMeta {
  hasProps: boolean;
  invalidOneOf: boolean;
  patProps: NamePattern[];
  addProps: any;
  allowAllAddProps: boolean;
}

interface NamePattern { re: RegExp; sub: any }
const patternsFor = (patterns: NamePattern[], name: string): NamePattern[] => patterns.filter(({ re }) => re.test(name));
/** Every pattern that matches a name applies to its value, also when they come from different members of an `allOf`. */
const mergedPatterns = (patterns: NamePattern[], root: any): any => patterns.reduce((sub, p) => bothSchemas(sub, p.sub, root), undefined as any);

const newObjectMeta = (): CollectedObjectMeta => ({ hasProps: false, invalidOneOf: false, patProps: [], addProps: null, allowAllAddProps: false });

const collectAllOfObjectProps = (
  schema: any,
  val: any,
  outProps: Record<string, any>,
  state: CollectedObjectMeta,
  rootSchema?: any,
  depth = 0
): boolean => {
  if (!schema || typeof schema !== 'object') return false;
  assertDepth(depth);
  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref, rootSchema);
    if (target) return collectAllOfObjectProps(target, val, outProps, state, rootSchema, depth + 1);
    return false;
  }
  let hasProps = false;
  if (schema.properties && typeof schema.properties === 'object') {
    mergePropSchemas(outProps, schema.properties, rootSchema);
    hasProps = true;
    state.hasProps = true;
  }
  if (schema.patternProperties && typeof schema.patternProperties === 'object') {
    for (const [pat, sub] of Object.entries<any>(schema.patternProperties)) {
      try {
        state.patProps.push({ re: new RegExp(pat), sub });
        hasProps = true;
        state.hasProps = true;
      } catch {
        /* ignore invalid pattern regex */
      }
    }
  }
  if (schema.additionalProperties === true) {
    state.allowAllAddProps = true;
    hasProps = true;
    state.hasProps = true;
  } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    state.addProps = bothSchemas(state.addProps, schema.additionalProperties, rootSchema);
    hasProps = true;
    state.hasProps = true;
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (collectAllOfObjectProps(sub, val, outProps, state, rootSchema, depth + 1)) hasProps = true;
      if (state.invalidOneOf) return false;
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    for (const b of pickBranches(schema.anyOf, val, rootSchema, depth + 1, false)) {
      if (collectAllOfObjectProps(b, val, outProps, state, rootSchema, depth + 1)) hasProps = true;
      if (state.invalidOneOf) return false;
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matched = pickBranches(schema.oneOf, val, rootSchema, depth + 1, true);
    if (matched.length !== 1) {
      state.invalidOneOf = true;
      return false;
    }
    if (collectAllOfObjectProps(matched[0], val, outProps, state, rootSchema, depth + 1)) hasProps = true;
  }
  return hasProps;
};

const emitCollectedObject = (val: Record<string, any>, mergedProps: Record<string, any>, state: CollectedObjectMeta, rootSchema: any, depth: number): Record<string, any> => {
  const out: Record<string, any> = {};
  for (const [k, sub] of Object.entries<any>(mergedProps)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (Object.hasOwn(val, k) && val[k] !== undefined) {
      out[k] = projectWithSchema(val[k], sub, rootSchema, depth + 1);
    }
  }
  if (state.patProps.length > 0 || state.addProps || state.allowAllAddProps) {
    for (const k of Object.keys(val)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (val[k] === undefined || Object.hasOwn(mergedProps, k)) continue;
      const patterns = patternsFor(state.patProps, k);
      if (patterns.length > 0) {
        out[k] = projectWithSchema(val[k], mergedPatterns(patterns, rootSchema), rootSchema, depth + 1);
      } else {
        if (state.addProps) {
          out[k] = projectWithSchema(val[k], state.addProps, rootSchema, depth + 1);
        } else if (state.allowAllAddProps) {
          out[k] = val[k];
        }
      }
    }
  }
  return out;
};

const projectWithSchema = (val: any, schema: any, root: any, depth: number): any => {
  if (!schema || typeof schema !== 'object' || val === null || typeof val !== 'object') return val;
  assertDepth(depth);
  const known = _projected?.get(val)?.get(schema);
  if (known !== undefined) return known;
  const out = projectUncached(val, schema, root, depth);
  if (_projected) {
    let results = _projected.get(val);
    if (!results) _projected.set(val, (results = new Map()));
    results.set(schema, out);
  }
  return out;
};

/** Adds the item schemas (`prefix` / `rest`) that apply to the array `val`, through `$ref`, `allOf` and matching union branches. */
const collectItemSchemas = (s: any, val: any[], out: Array<{ prefix: any[]; rest: any }>, root: any, depth: number): void => {
  if (!s || typeof s !== 'object') return;
  assertDepth(depth);
  if (typeof s.$ref === 'string') return collectItemSchemas(resolveRef(s.$ref, root), val, out, root, depth + 1);
  if (s.items || s.prefixItems) out.push(tupleParts(s));
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) collectItemSchemas(sub, val, out, root, depth + 1);
  if (Array.isArray(s.anyOf)) {
    for (const b of pickBranches(s.anyOf, val, root, depth + 1, false)) collectItemSchemas(b, val, out, root, depth + 1);
  }
  if (Array.isArray(s.oneOf)) {
    const matched = pickBranches(s.oneOf, val, root, depth + 1, true);
    if (matched.length === 1) collectItemSchemas(matched[0], val, out, root, depth + 1);
  }
};

const projectUncached = (val: any, schema: any, root: any, depth: number): any => {

  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref, root);
    if (target && target !== schema) {
      return projectWithSchema(val, target, root, depth + 1);
    }
    return val;
  }

  const hasCombinators =
    Array.isArray(schema.allOf) ||
    (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) ||
    (Array.isArray(schema.anyOf) && schema.anyOf.length > 0);

  if (hasCombinators && !Array.isArray(val)) {
    const mergedProps: Record<string, any> = {};
    const state = newObjectMeta();
    const collected = collectAllOfObjectProps(schema, val, mergedProps, state, root, depth);
    if (state.invalidOneOf) return val;
    if (collected || state.hasProps) {
      return emitCollectedObject(val, mergedProps, state, root, depth);
    }
  }

  if (Array.isArray(val)) {
    const members: Array<{ prefix: any[]; rest: any }> = [];
    collectItemSchemas(schema, val, members, root, depth);
    if (members.length === 0) return val;
    return val.map((item, i) => {
      let sub: any;
      for (const m of members) sub = bothSchemas(sub, i < m.prefix.length ? m.prefix[i] : m.rest, root);
      return projectWithSchema(item, sub, root, depth + 1);
    });
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matchingBranches = pickBranches(schema.oneOf, val, root, depth + 1, true);
    if (matchingBranches.length !== 1) return val;
    return projectWithSchema(val, matchingBranches[0], root, depth + 1);
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const [first] = pickBranches(schema.anyOf, val, root, depth + 1, false);
    if (first !== undefined) return projectWithSchema(val, first, root, depth + 1);
    if (!schema.properties) return val;
  }

  const hasProps = Boolean(schema.properties && typeof schema.properties === 'object');
  const hasPatProps = Boolean(schema.patternProperties && typeof schema.patternProperties === 'object');
  const hasAddProps = Boolean(schema.additionalProperties && typeof schema.additionalProperties === 'object');
  if (hasProps || hasPatProps || hasAddProps) {
    const out: Record<string, any> = {};
    const props = hasProps ? schema.properties : null;
    if (props) {
      for (const [k, sub] of Object.entries<any>(props)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (Object.hasOwn(val, k) && val[k] !== undefined) {
          out[k] = projectWithSchema(val[k], sub, root, depth + 1);
        }
      }
    }
    if (hasPatProps || hasAddProps) {
      const patterns: NamePattern[] = [];
      if (hasPatProps) {
        for (const [pat, sub] of Object.entries<any>(schema.patternProperties)) {
          try {
            patterns.push({ re: new RegExp(pat), sub });
          } catch {
            /* ignore invalid pattern regex */
          }
        }
      }
      for (const k of Object.keys(val)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (val[k] === undefined || (props && Object.hasOwn(props, k))) continue;
        const matching = patternsFor(patterns, k);
        if (matching.length > 0) {
          out[k] = projectWithSchema(val[k], mergedPatterns(matching, root), root, depth + 1);
        } else if (hasAddProps) {
          out[k] = projectWithSchema(val[k], schema.additionalProperties, root, depth + 1);
        }
      }
    }
    return out;
  }

  return val;
};

const compileProjector = (rawSchema: any): ((val: any) => any) | null => {
  let schema = unwrapSchema(rawSchema);
  if (!schema || typeof schema !== 'object' || '_def' in schema) return null; // Zod produces stripped output directly
  if (isStandardSchema(schema)) {
    const outputFn = schema['~standard']?.jsonSchema?.output;
    if (typeof outputFn !== 'function') return null;
    try {
      const jsonSchema = outputFn({ target: 'draft-2020-12' });
      if (!jsonSchema || typeof jsonSchema !== 'object' || Array.isArray(jsonSchema)) return null;
      schema = jsonSchema;
    } catch {
      return null;
    }
  }
  const interpreted = (val: any): any => {
    const outerProjected = _projected;
    const outerChecked = _checked;
    const outerPicked = _picked;
    _projected = null;
    _checked = null;
    _picked = null;
    try {
      return projectWithSchema(val, schema, schema, 0);
    } finally {
      _projected = outerProjected;
      _checked = outerChecked;
      _picked = outerPicked;
    }
  };
  if (schemaNeedsFallbackProjector(schema)) {
    compileSingleSchema(schema); // Fails at startup, not on a request, when a rule or reference cannot be enforced
    return interpreted;
  }
  if (isArraySchema(schema)) {
    if (isArraySchema(schema.items)) {
      return interpreted;
    }
    const itemStmts = buildProjectorStatements(schema.items, 'item', 'outItem');
    if (itemStmts === null) return interpreted;
    try {
      return new Function(
        `return function(arr) {
          if (!Array.isArray(arr)) return arr;
          const len = arr.length;
          const out = new Array(len);
          for (let i = 0; i < len; i++) {
            const item = arr[i];
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              const outItem = {};
              ${itemStmts}
              out[i] = outItem;
            } else {
              out[i] = item;
            }
          }
          return out;
        }`
      )();
    } catch {
      return interpreted;
    }
  }
  const objStmts = buildProjectorStatements(schema, 'o', 'out');
  if (objStmts === null) return interpreted;
  try {
    return new Function(
      `return function(o) {
        if (!o || typeof o !== 'object' || Array.isArray(o)) return o;
        const out = {};
        ${objStmts}
        return out;
      }`
    )();
  } catch {
    return interpreted;
  }
};

  return { compileProjector };
}
