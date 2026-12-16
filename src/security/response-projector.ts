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

const schemaNeedsFallbackProjector = (schema: any, depth = 0): boolean => {
  if (!schema || typeof schema !== 'object') return false;
  if (depth > 20) return true;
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

const _branchValidatorCache = new WeakMap<object, (val: any) => CheckResult>();
const getCachedBranchValidator = (branch: object): ((val: any) => CheckResult) => {
  let fn = _branchValidatorCache.get(branch);
  if (!fn) {
    fn = compileSingleSchema(branch) as (val: any) => CheckResult;
    _branchValidatorCache.set(branch, fn);
  }
  return fn;
};

const branchMatches = (branch: any, val: any): boolean => {
  if (!branch || typeof branch !== 'object') return false;
  const r = getCachedBranchValidator(branch)(val);
  return Boolean(r && typeof r === 'object' && (r as CheckResult).ok === true);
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

const collectAllOfObjectProps = (
  schema: any,
  val: any,
  outProps: Record<string, any>,
  state: { invalidOneOf: boolean }
): boolean => {
  if (!schema || typeof schema !== 'object') return false;
  let hasProps = false;
  if (schema.properties && typeof schema.properties === 'object') {
    mergePropSchemas(outProps, schema.properties);
    hasProps = true;
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (collectAllOfObjectProps(sub, val, outProps, state)) hasProps = true;
      if (state.invalidOneOf) return false;
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    for (const b of schema.anyOf) {
      if (branchMatches(b, val)) {
        if (collectAllOfObjectProps(b, val, outProps, state)) hasProps = true;
        if (state.invalidOneOf) return false;
      }
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matched: any[] = [];
    for (const b of schema.oneOf) {
      if (branchMatches(b, val)) matched.push(b);
    }
    if (matched.length !== 1) {
      state.invalidOneOf = true;
      return false;
    }
    if (collectAllOfObjectProps(matched[0], val, outProps, state)) hasProps = true;
  }
  return hasProps;
};

const projectWithSchema = (val: any, schema: any): any => {
  if (!schema || typeof schema !== 'object' || val === null || typeof val !== 'object') return val;

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matchingBranches: any[] = [];
    for (const b of schema.oneOf) {
      if (branchMatches(b, val)) matchingBranches.push(b);
    }
    if (matchingBranches.length !== 1) {
      return val;
    }
    const matchedBranch = matchingBranches[0];
    if (!Array.isArray(val) && schema.properties && typeof schema.properties === 'object') {
      const merged: Record<string, any> = {};
      const state = { invalidOneOf: false };
      mergePropSchemas(merged, schema.properties);
      collectAllOfObjectProps(matchedBranch, val, merged, state);
      if (state.invalidOneOf) return val;
      const out: Record<string, any> = {};
      for (const [k, sub] of Object.entries<any>(merged)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (Object.hasOwn(val, k) && val[k] !== undefined) {
          out[k] = projectWithSchema(val[k], sub);
        }
      }
      return out;
    }
    return projectWithSchema(val, matchedBranch);
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    let matchedBranch: any = null;
    for (const b of schema.anyOf) {
      if (branchMatches(b, val)) {
        matchedBranch = b;
        break;
      }
    }
    if (matchedBranch) {
      if (!Array.isArray(val) && schema.properties && typeof schema.properties === 'object') {
        const merged: Record<string, any> = {};
        const state = { invalidOneOf: false };
        mergePropSchemas(merged, schema.properties);
        collectAllOfObjectProps(matchedBranch, val, merged, state);
        if (state.invalidOneOf) return val;
        const out: Record<string, any> = {};
        for (const [k, sub] of Object.entries<any>(merged)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (Object.hasOwn(val, k) && val[k] !== undefined) {
            out[k] = projectWithSchema(val[k], sub);
          }
        }
        return out;
      }
      return projectWithSchema(val, matchedBranch);
    }
    if (!schema.properties && !Array.isArray(val)) return val;
  }

  if (Array.isArray(schema.allOf)) {
    if (Array.isArray(val)) {
      const itemSchemas: any[] = [];
      if (schema.items) itemSchemas.push(schema.items);
      const collectAllOfItems = (s: any): void => {
        if (!s || typeof s !== 'object') return;
        if (s.items) itemSchemas.push(s.items);
        if (Array.isArray(s.allOf)) {
          for (const sub of s.allOf) collectAllOfItems(sub);
        }
      };
      for (const sub of schema.allOf) collectAllOfItems(sub);
      if (itemSchemas.length === 1) {
        return projectWithSchema(val, { type: 'array', items: itemSchemas[0] });
      }
      if (itemSchemas.length > 1) {
        const allNonTuple = itemSchemas.every((it) => it && typeof it === 'object' && !Array.isArray(it));
        if (allNonTuple) {
          return val.map((item) => projectWithSchema(item, { allOf: itemSchemas }));
        }
        return projectWithSchema(val, { type: 'array', items: itemSchemas[0] });
      }
      return val;
    }

    const mergedProps: Record<string, any> = {};
    const state = { invalidOneOf: false };
    const hasProps = collectAllOfObjectProps(schema, val, mergedProps, state);
    if (state.invalidOneOf) return val;
    if (hasProps) {
      const out: Record<string, any> = {};
      for (const [k, sub] of Object.entries<any>(mergedProps)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (Object.hasOwn(val, k) && val[k] !== undefined) {
          out[k] = projectWithSchema(val[k], sub);
        }
      }
      return out;
    }
  }

  if (Array.isArray(val)) {
    if (Array.isArray(schema.items)) {
      return val.map((item, i) => (schema.items[i] ? projectWithSchema(item, schema.items[i]) : item));
    }
    if (schema.items && typeof schema.items === 'object') {
      return val.map((item) => projectWithSchema(item, schema.items));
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
          out[k] = projectWithSchema(val[k], sub);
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
            out[k] = projectWithSchema(val[k], patterns[i]!.sub);
            matched = true;
            break;
          }
        }
        if (!matched && hasAddProps) {
          out[k] = projectWithSchema(val[k], schema.additionalProperties);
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
    return (val: any) => projectWithSchema(val, schema);
  }
  if (isArraySchema(schema)) {
    if (isArraySchema(schema.items)) {
      return (val: any) => projectWithSchema(val, schema);
    }
    const itemStmts = buildProjectorStatements(schema.items, 'item', 'outItem');
    if (itemStmts === null) return (val: any) => projectWithSchema(val, schema);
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
      return (val: any) => projectWithSchema(val, schema);
    }
  }
  const objStmts = buildProjectorStatements(schema, 'o', 'out');
  if (objStmts === null) return (val: any) => projectWithSchema(val, schema);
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
    return (val: any) => projectWithSchema(val, schema);
  }
};

  return { compileProjector };
}
