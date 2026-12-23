/**
 * Recursive JIT & Interpreted Response Projector (secret-field stripping)
 * and Per-Status Response Schema Map detection.
 */

export type ProjectorCheckResult = { ok: boolean; data?: any; error?: any };
/** Type definition for `ProjectorSchemaChecker`. */
export type ProjectorSchemaChecker = (val: any) => ProjectorCheckResult | Promise<ProjectorCheckResult>;

/** Configuration and type contract for `ProjectorDeps`. */
export interface ProjectorDeps {
  compileSingleSchema: (rawSchema: any) => ProjectorSchemaChecker;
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
  if (Array.isArray(schema.items)) return true;
  if (schema.items && schema.properties) return true;
  if (isArraySchema(schema)) return schemaNeedsFallbackProjector(schema.items, depth + 1);
  if (schema.properties && typeof schema.properties === 'object') {
    for (const sub of Object.values<any>(schema.properties)) {
      if (schemaNeedsFallbackProjector(sub, depth + 1)) return true;
    }
  }
  return false;
};

const findSchemaById = (node: any, targetId: string, seen: Set<object>): any => {
  if (!node || typeof node !== 'object' || seen.has(node)) return undefined;
  seen.add(node);
  if (node.$id === targetId) return node;
  if (node.$defs && typeof node.$defs === 'object') {
    for (const v of Object.values(node.$defs)) {
      const found = findSchemaById(v, targetId, seen);
      if (found) return found;
    }
  }
  if (node.definitions && typeof node.definitions === 'object') {
    for (const v of Object.values(node.definitions)) {
      const found = findSchemaById(v, targetId, seen);
      if (found) return found;
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const v of Object.values(node.properties)) {
      const found = findSchemaById(v, targetId, seen);
      if (found) return found;
    }
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(node[key])) {
      for (const v of node[key]) {
        const found = findSchemaById(v, targetId, seen);
        if (found) return found;
      }
    }
  }
  if (node.items && typeof node.items === 'object') {
    const found = findSchemaById(node.items, targetId, seen);
    if (found) return found;
  }
  return undefined;
};

const resolveRef = (ref: string, root: any): any => {
  if (!root || typeof root !== 'object' || typeof ref !== 'string') return undefined;
  if (ref === '#') return root;
  if (ref.startsWith('#/')) {
    const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    let cur: any = root;
    for (const part of parts) {
      if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
      if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
      cur = cur[part];
    }
    return cur;
  }
  if (root.$defs && typeof root.$defs === 'object' && Object.hasOwn(root.$defs, ref)) {
    return root.$defs[ref];
  }
  if (root.definitions && typeof root.definitions === 'object' && Object.hasOwn(root.definitions, ref)) {
    return root.definitions[ref];
  }
  return findSchemaById(root, ref, new Set());
};

const _branchValidatorCache = new WeakMap<object, (val: any) => CheckResult>();
const getCachedBranchValidator = (branch: object, rootSchema?: any): ((val: any) => CheckResult) => {
  const needsRoot = Boolean(
    rootSchema &&
    rootSchema !== branch &&
    typeof rootSchema === 'object' &&
    (rootSchema.$defs || rootSchema.definitions || rootSchema.$id) &&
    hasRefOrDefs(branch)
  );
  if (needsRoot) {
    const wrapped = {
      ...(rootSchema.$defs ? { $defs: rootSchema.$defs } : {}),
      ...(rootSchema.definitions ? { definitions: rootSchema.definitions } : {}),
      ...(rootSchema.$id ? { $id: rootSchema.$id } : {}),
      ...branch
    };
    return compileSingleSchema(wrapped) as (val: any) => CheckResult;
  }
  let fn = _branchValidatorCache.get(branch);
  if (!fn) {
    fn = compileSingleSchema(branch) as (val: any) => CheckResult;
    _branchValidatorCache.set(branch, fn);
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

const branchMatches = (branch: any, val: any, rootSchema?: any, depth = 0): boolean => {
  if (!branch || typeof branch !== 'object' || depth > 64) return false;
  const resolved = typeof branch.$ref === 'string' ? resolveRef(branch.$ref, rootSchema) : branch;
  const target = resolved && typeof resolved === 'object' ? resolved : branch;
  const validator = getCachedBranchValidator(target, rootSchema);
  const r = validator(val);
  if (r && typeof r === 'object' && (r as CheckResult).ok === true) return true;
  // When a branch sets additionalProperties: false, retry against its projected shape so extra secret fields are stripped instead of causing 500s
  if (val && typeof val === 'object' && !Array.isArray(val) && hasStrictObjectSchema(target, rootSchema)) {
    const projected = projectWithSchema(val, target, rootSchema, depth + 1);
    if (projected !== val) {
      const r2 = validator(projected);
      return Boolean(r2 && typeof r2 === 'object' && (r2 as CheckResult).ok === true);
    }
  }
  return false;
};

const mergePropSchemas = (outProps: Record<string, any>, srcProps: Record<string, any>): void => {
  for (const [k, v] of Object.entries<any>(srcProps)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (Object.hasOwn(outProps, k) && outProps[k] && typeof outProps[k] === 'object' && v && typeof v === 'object') {
      outProps[k] = { allOf: [outProps[k], v] };
    } else {
      outProps[k] = v;
    }
  }
};

interface CollectedObjectMeta {
  hasProps: boolean;
  invalidOneOf: boolean;
  patProps: Array<{ re: RegExp; sub: any }>;
  addProps: any;
  allowAllAddProps: boolean;
}

const collectAllOfObjectProps = (
  schema: any,
  val: any,
  outProps: Record<string, any>,
  state: CollectedObjectMeta,
  rootSchema?: any,
  depth = 0
): boolean => {
  if (!schema || typeof schema !== 'object' || depth > 64) return false;
  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref, rootSchema);
    if (target) return collectAllOfObjectProps(target, val, outProps, state, rootSchema, depth + 1);
    return false;
  }
  let hasProps = false;
  if (schema.properties && typeof schema.properties === 'object') {
    mergePropSchemas(outProps, schema.properties);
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
    state.addProps = state.addProps ? { allOf: [state.addProps, schema.additionalProperties] } : schema.additionalProperties;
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
    for (const b of schema.anyOf) {
      if (branchMatches(b, val, rootSchema, depth + 1)) {
        if (collectAllOfObjectProps(b, val, outProps, state, rootSchema, depth + 1)) hasProps = true;
        if (state.invalidOneOf) return false;
      }
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matched: any[] = [];
    for (const b of schema.oneOf) {
      if (branchMatches(b, val, rootSchema, depth + 1)) matched.push(b);
    }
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
      let matched = false;
      for (let i = 0; i < state.patProps.length; i++) {
        if (state.patProps[i]!.re.test(k)) {
          out[k] = projectWithSchema(val[k], state.patProps[i]!.sub, rootSchema, depth + 1);
          matched = true;
          break;
        }
      }
      if (!matched) {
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

const projectWithSchema = (val: any, schema: any, rootSchema?: any, depth = 0): any => {
  if (!schema || typeof schema !== 'object' || val === null || typeof val !== 'object' || depth > 64) return val;
  const root = rootSchema ?? schema;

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
    const state: CollectedObjectMeta = { hasProps: false, invalidOneOf: false, patProps: [], addProps: null, allowAllAddProps: false };
    const collected = collectAllOfObjectProps(schema, val, mergedProps, state, root, depth);
    if (state.invalidOneOf) return val;
    if (collected || state.hasProps) {
      return emitCollectedObject(val, mergedProps, state, root, depth);
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matchingBranches: any[] = [];
    for (const b of schema.oneOf) {
      if (branchMatches(b, val, root, depth + 1)) matchingBranches.push(b);
    }
    if (matchingBranches.length !== 1) return val;
    return projectWithSchema(val, matchingBranches[0], root, depth + 1);
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    for (const b of schema.anyOf) {
      if (branchMatches(b, val, root, depth + 1)) {
        return projectWithSchema(val, b, root, depth + 1);
      }
    }
    if (!schema.properties && !Array.isArray(val)) return val;
  }

  if (Array.isArray(schema.allOf) && Array.isArray(val)) {
    const itemSchemas: any[] = [];
    if (schema.items) itemSchemas.push(schema.items);
    const collectAllOfItems = (s: any, d = 0): void => {
      if (!s || typeof s !== 'object' || d > 64) return;
      if (typeof s.$ref === 'string') {
        const target = resolveRef(s.$ref, root);
        if (target) collectAllOfItems(target, d + 1);
        return;
      }
      if (s.items) itemSchemas.push(s.items);
      if (Array.isArray(s.allOf)) {
        for (const sub of s.allOf) collectAllOfItems(sub, d + 1);
      }
    };
    for (const sub of schema.allOf) collectAllOfItems(sub);
    if (itemSchemas.length === 1) {
      return projectWithSchema(val, { type: 'array', items: itemSchemas[0] }, root, depth + 1);
    }
    if (itemSchemas.length > 1) {
      const allNonTuple = itemSchemas.every((it) => it && typeof it === 'object' && !Array.isArray(it));
      if (allNonTuple) {
        return val.map((item) => projectWithSchema(item, { allOf: itemSchemas }, root, depth + 1));
      }
      return projectWithSchema(val, { type: 'array', items: itemSchemas[0] }, root, depth + 1);
    }
    return val;
  }

  if (Array.isArray(val)) {
    if (Array.isArray(schema.items)) {
      return val.map((item, i) => (schema.items[i] ? projectWithSchema(item, schema.items[i], root, depth + 1) : item));
    }
    if (schema.items && typeof schema.items === 'object') {
      return val.map((item) => projectWithSchema(item, schema.items, root, depth + 1));
    }
    return val;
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
      const patterns: Array<{ re: RegExp; sub: any }> = [];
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
        let matched = false;
        for (let i = 0; i < patterns.length; i++) {
          if (patterns[i]!.re.test(k)) {
            out[k] = projectWithSchema(val[k], patterns[i]!.sub, root, depth + 1);
            matched = true;
            break;
          }
        }
        if (!matched && hasAddProps) {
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
  if (schemaNeedsFallbackProjector(schema)) {
    return (val: any) => projectWithSchema(val, schema, schema, 0);
  }
  if (isArraySchema(schema)) {
    if (isArraySchema(schema.items)) {
      return (val: any) => projectWithSchema(val, schema, schema, 0);
    }
    const itemStmts = buildProjectorStatements(schema.items, 'item', 'outItem');
    if (itemStmts === null) return (val: any) => projectWithSchema(val, schema, schema, 0);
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
      return (val: any) => projectWithSchema(val, schema, schema, 0);
    }
  }
  const objStmts = buildProjectorStatements(schema, 'o', 'out');
  if (objStmts === null) return (val: any) => projectWithSchema(val, schema, schema, 0);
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
    return (val: any) => projectWithSchema(val, schema, schema, 0);
  }
};

  return { compileProjector };
}
