/**
 * Structural helpers that read Zod 3 (`_def.typeName`) and Zod 4 (`_def.type`) schemas the same way.
 * Zero `zod` import so it is safe for any bundle.
 */

const V4_TYPE_NAMES: Record<string, string> = {
  object: 'ZodObject',
  string: 'ZodString',
  number: 'ZodNumber',
  boolean: 'ZodBoolean',
  array: 'ZodArray',
  union: 'ZodUnion',
  enum: 'ZodEnum',
  literal: 'ZodLiteral',
  date: 'ZodDate',
  record: 'ZodRecord',
  optional: 'ZodOptional',
  default: 'ZodDefault',
  prefault: 'ZodDefault',
  nullable: 'ZodNullable',
  nonoptional: 'ZodNonOptional',
  readonly: 'ZodReadonly',
  catch: 'ZodCatch',
  pipe: 'ZodPipe',
  transform: 'ZodTransform'
};

/** Zod 3 style type name of a Zod 3 or Zod 4 schema, or `undefined` when it is not a known Zod type. */
export const zodTypeName = (schema: any): string | undefined => {
  const def = schema?._def;
  if (!def) return undefined;
  if (typeof def.typeName === 'string') return def.typeName;
  return typeof def.type === 'string' ? (V4_TYPE_NAMES[def.type] ?? def.type) : undefined;
};

/** Strips refinements, transforms and preprocessors down to the schema that describes the input. */
export const unwrapZodEffects = (schema: any): any => {
  let cur = schema;
  while (cur?._def) {
    const tn = zodTypeName(cur);
    if (tn === 'ZodEffects') cur = cur._def.schema;
    // `z.preprocess()` pipes a bare transform into the real schema; `.transform()` / `.pipe()` start from it.
    else if (tn === 'ZodPipe') cur = zodTypeName(cur._def.in) === 'ZodTransform' ? cur._def.out : cur._def.in;
    else break;
  }
  return cur;
};

const WRAPPERS = new Set(['ZodOptional', 'ZodDefault', 'ZodNullable', 'ZodNonOptional', 'ZodReadonly', 'ZodCatch']);

/** Like `unwrapZodEffects`, and also strips optional/default/nullable-style wrappers. */
export const unwrapZod = (schema: any): any => {
  let cur = schema;
  while (cur?._def) {
    const inner = WRAPPERS.has(zodTypeName(cur)!) ? cur._def.innerType : unwrapZodEffects(cur);
    if (inner === cur) break;
    cur = inner;
  }
  return cur;
};

/** Property schemas of an object schema: Zod 3, Zod 4, or JSON Schema / TypeBox `properties`. */
export const objectSchemaProps = (schema: any): Record<string, any> | null => {
  const cur = unwrapZodEffects(schema);
  if (cur?.properties) return cur.properties;
  const shape = cur?._def?.shape;
  return shape ? (typeof shape === 'function' ? shape() : shape) : null;
};

/** Element schema of a Zod array. */
export const zodArrayElement = (schema: any): any => schema?._def?.element ?? schema?._def?.type;
