const own = (o: any, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** Keywords whose value maps names to schemas, so a name such as `$ref` or `default` in it is no keyword. */
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
/** Keywords whose value is data and no schema. */
const DATA = new Set(['const', 'enum', 'default', 'example', 'examples']);

/** Copies a JSON Schema and gives each `$ref` to `rename`. A part with its own `$id` stays as it is: its references count from there. */
export const mapRefs = (schema: any, rename: (ref: string) => string): any => {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map((s) => mapRefs(s, rename));
  if (typeof schema.$id === 'string') return schema;
  return Object.fromEntries(Object.entries<any>(schema).map(([k, v]) => {
    if (k === '$ref' && typeof v === 'string') return [k, rename(v)];
    if (DATA.has(k)) return [k, v];
    if (SCHEMA_MAPS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      return [k, Object.fromEntries(Object.entries<any>(v).map(([name, s]) => [name, mapRefs(s, rename)]))];
    }
    return [k, mapRefs(v, rename)];
  }));
};

/** Whether a part with its own `$id` refers to one of `ids` around it. Such a schema only works as a whole. */
const hasInnerRef = (node: any, ids: ReadonlyMap<string, string>, isTop = false, inside = false): boolean => {
  if (!node || typeof node !== 'object') return false;
  if (inside && ids.has(node.$ref)) return true;
  const isInside = inside || (!isTop && typeof node.$id === 'string' && !ids.has(node.$id));
  return Object.values(node).some((v) => hasInnerRef(v, ids, false, isInside));
};

const COMPONENTS = '#/components/schemas/';

const decode = (part: string): string => {
  let text = part;
  try {
    text = decodeURIComponent(part);
  } catch {}
  return text.replace(/~1/g, '/').replace(/~0/g, '~');
};

/**
 * The schemas under `components.schemas` of an OpenAPI document. A `$ref` such as `#/$defs/User` or `#` counts from the
 * root of the document and not of the schema it stands in, so the schemas it leads to are moved here.
 */
export class SharedSchemas {
  public readonly schemas: Record<string, any> = Object.create(null);
  private readonly _names = new Map<string, string>();

  /** The schema with references that work inside the document. */
  public add(schema: Record<string, any>): Record<string, any> {
    const { $defs: _defs, definitions: _definitions, $id: ownId, ...root } = schema;
    // TypeBox refers to a schema by its `$id`
    const byId = new Map<string, string>();
    for (const at of ['definitions', '$defs']) {
      for (const [k, def] of Object.entries<any>(schema[at] ?? {})) if (typeof def?.$id === 'string') byId.set(def.$id, `${at}/${k}`);
    }
    if (typeof ownId === 'string') byId.set(ownId, '');
    if (byId.size > 0 && hasInnerRef(schema, byId, true)) return schema;
    // Part of the schema that a reference leads to: a definition, or '' for the schema itself
    const find = (ref: string): { key: string; rest: string } | null => {
      const known = byId.get(ref);
      if (known !== undefined) return { key: known, rest: '' };
      if (ref !== '#' && (!ref.startsWith('#/') || ref.startsWith('#/components/'))) return null;
      const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
      const defs = m && schema[m[1]!];
      if (defs && typeof defs === 'object') {
        // Zod does not escape a "/" in an id
        if (own(defs, m[2]!)) return { key: `${m[1]}/${m[2]}`, rest: '' };
        const [first = '', ...rest] = m[2]!.split('/');
        if (own(defs, decode(first))) return { key: `${m[1]}/${decode(first)}`, rest: rest.map((p) => `/${p}`).join('') };
      }
      return { key: '', rest: ref.slice(1) };
    };
    const part = (key: string): any => {
      if (key === '') return root;
      const slash = key.indexOf('/');
      const def = schema[key.slice(0, slash)][key.slice(slash + 1)];
      if (typeof def?.$id !== 'string') return def;
      const { $id: _id, ...rest } = def;
      return rest;
    };
    const refsOf = (node: any): Set<string> => {
      const keys = new Set<string>();
      mapRefs(node, (ref) => {
        const target = find(ref);
        if (target) keys.add(target.key);
        return ref;
      });
      return keys;
    };
    const used = refsOf(root);
    if (used.size === 0) return schema;

    const links = new Map<string, Set<string>>();
    const names = new Map<string, string>();
    const nameOf = (key: string): string => {
      const known = names.get(key);
      if (known !== undefined) return known;
      // The same definition of another route gets the same name: it and all that it leads to have to be equal
      const reached = new Set([key]);
      for (const k of reached) {
        if (!links.has(k)) links.set(k, refsOf(part(k)));
        for (const next of links.get(k)!) reached.add(next);
      }
      const text = JSON.stringify([...reached].map((k) => [k, part(k)]));
      const shared = this._names.get(text);
      if (shared !== undefined) {
        names.set(key, shared);
        return shared;
      }
      const base = (key === '' ? 'Schema' : key.slice(key.indexOf('/') + 1)).replace(/[^\w.-]/g, '_') || 'Schema';
      let name = base;
      for (let n = 2; name in this.schemas; n++) name = `${base}_${n}`;
      names.set(key, name);
      this._names.set(text, name);
      this.schemas[name] = true; // Taken, also while the schemas that it leads to are added
      this.schemas[name] = rewrite(part(key));
      return name;
    };
    const rewrite = (node: any): any => mapRefs(node, (ref) => {
      const target = find(ref);
      return target ? COMPONENTS + nameOf(target.key) + target.rest : ref;
    });
    const out = rewrite(root);
    return names.has('') ? { $ref: COMPONENTS + names.get('') } : out;
  }

  /** Follows the `$ref` of a schema that is only a reference to one of these. */
  public follow(schema: any): any {
    return followRef(schema, this.schemas);
  }
}

const sharedName = (ref: string, schemas: Record<string, any>): string | null => {
  if (!ref.startsWith(COMPONENTS)) return null;
  const name = ref.slice(COMPONENTS.length).split('/')[0]!;
  return own(schemas, name) ? name : null;
};

/** The schema that `schema` leads to when it is only a reference to one of `components.schemas`. */
export const followRef = (schema: any, schemas: Record<string, any>): any => {
  let cur = schema;
  const seen = new Set<any>();
  while (cur && typeof cur.$ref === 'string' && !cur.properties && !seen.has(cur)) {
    seen.add(cur);
    const name = sharedName(cur.$ref, schemas);
    if (name === null || cur.$ref !== COMPONENTS + name) break;
    cur = schemas[name];
  }
  return cur;
};

/** Makes schemas of an OpenAPI document stand alone: what they refer to is copied into `defs`, for `$defs`. */
export const standAlone = (schema: any, schemas: Record<string, any>, defs: Record<string, any>): any =>
  mapRefs(schema, (ref) => {
    const name = sharedName(ref, schemas);
    if (name === null) return ref;
    if (!own(defs, name)) {
      defs[name] = true;
      defs[name] = standAlone(schemas[name], schemas, defs);
    }
    return `#/$defs/${ref.slice(COMPONENTS.length)}`;
  });
