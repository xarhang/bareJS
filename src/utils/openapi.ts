import { SharedSchemas } from './schema-refs';
import { objectSchemaProps, unwrapZod, zodArrayElement, zodTypeName } from '../security/zod-compat';

const STATUS_CODE_RE = /^[1-5][0-9]{2}$/;
const isStatusResponseMap = (schema: any): boolean => {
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

/** Configuration and type contract for `OpenAPIOptions`. */
export interface OpenAPIOptions {
  title?: string;
  version?: string;
  description?: string;
  servers?: Array<{ url: string; description?: string }>;
  tags?: Array<{ name: string; description?: string }>;
  securitySchemes?: Record<string, Record<string, any>>;
  security?: Array<Record<string, string[]>>;
  excludePaths?: string[];
}

/** Objects that are being read, with the name that each one gets when it holds itself, and the ones that got one. */
interface ZodWalk {
  open: Map<any, string | null>;
  defs: Record<string, any>;
}

const zodToJsonSchema = (schema: any): Record<string, any> => {
  const walk: ZodWalk = { open: new Map(), defs: {} };
  const out = zodNode(schema, walk);
  return Object.keys(walk.defs).length > 0 ? { ...out, $defs: walk.defs } : out;
};

const zodNode = (schema: any, walk: ZodWalk): Record<string, any> => {
  if (!schema || !schema._def) return { type: 'object' };
  const def = schema._def;
  const typeName = zodTypeName(schema);

  if (typeName === 'ZodObject') {
    const open = walk.open.get(schema);
    if (open !== undefined) {
      const name = open ?? `Recursive${[...walk.open.values()].filter(Boolean).length + Object.keys(walk.defs).length}`;
      walk.open.set(schema, name);
      return { $ref: `#/$defs/${name}` };
    }
    walk.open.set(schema, null);
    const shape = objectSchemaProps(schema);
    const properties: Record<string, any> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(shape || {})) {
      const child = v as any;
      properties[k] = zodNode(child, walk);
      const childType = zodTypeName(child);
      if (childType !== 'ZodOptional' && childType !== 'ZodDefault') {
        required.push(k);
      }
    }
    const out = { type: 'object', properties, ...(required.length ? { required } : {}) };
    const name = walk.open.get(schema);
    walk.open.delete(schema);
    if (!name) return out;
    walk.defs[name] = out;
    return { $ref: `#/$defs/${name}` };
  }
  if (typeName === 'ZodString') {
    const out: Record<string, any> = { type: 'string' };
    if (def.format === 'email' || def.format === 'uuid') out.format = def.format; // Zod 4 z.email() / z.uuid()
    for (const c of def.checks || []) {
      const v4 = c._zod?.def;
      if (c.kind === 'min') out.minLength = c.value;
      else if (c.kind === 'max') out.maxLength = c.value;
      else if (c.kind === 'email') out.format = 'email';
      else if (c.kind === 'uuid') out.format = 'uuid';
      else if (v4?.check === 'min_length') out.minLength = v4.minimum;
      else if (v4?.check === 'max_length') out.maxLength = v4.maximum;
      else if (v4?.check === 'string_format' && (v4.format === 'email' || v4.format === 'uuid')) out.format = v4.format;
    }
    return out;
  }
  if (typeName === 'ZodNumber') {
    const out: Record<string, any> = { type: 'number' };
    if (typeof def.format === 'string' && def.format.includes('int')) out.type = 'integer'; // Zod 4 z.int()
    for (const c of def.checks || []) {
      const v4 = c._zod?.def;
      if (c.kind === 'int') out.type = 'integer';
      else if (c.kind === 'min') out[c.inclusive === false ? 'exclusiveMinimum' : 'minimum'] = c.value;
      else if (c.kind === 'max') out[c.inclusive === false ? 'exclusiveMaximum' : 'maximum'] = c.value;
      else if (v4?.check === 'number_format' && String(v4.format).includes('int')) out.type = 'integer';
      else if (v4?.check === 'greater_than') out[v4.inclusive ? 'minimum' : 'exclusiveMinimum'] = v4.value;
      else if (v4?.check === 'less_than') out[v4.inclusive ? 'maximum' : 'exclusiveMaximum'] = v4.value;
    }
    return out;
  }
  if (typeName === 'ZodNullable') return { anyOf: [zodNode(def.innerType, walk), { type: 'null' }] };
  if (typeName === 'ZodBoolean') return { type: 'boolean' };
  if (typeName === 'ZodArray') return { type: 'array', items: zodNode(zodArrayElement(schema), walk) };
  if (typeName === 'ZodLiteral') {
    return Array.isArray(def.values) && def.values.length !== 1 ? { enum: def.values } : { const: def.values?.[0] ?? def.value };
  }
  if (typeName === 'ZodDate') return { type: 'string', format: 'date-time' };
  if (typeName === 'ZodRecord') return { type: 'object', additionalProperties: zodNode(def.valueType, walk) };
  if (typeName === 'ZodUnion' && Array.isArray(def.options)) return { anyOf: def.options.map((o: any) => zodNode(o, walk)) };
  if (typeName === 'ZodEnum') return { type: 'string', enum: def.values ?? Object.values(def.entries ?? {}) };
  const inner = unwrapZod(schema);
  return inner !== schema ? zodNode(inner, walk) : { type: 'object' };
};

const extractSchema = (schema: any): Record<string, any> => {
  if (!schema) return { type: 'object' };
  if (typeof schema === 'function') {
    if ((schema as any).__schema) return extractSchema((schema as any).__schema);
    if (!('~standard' in schema)) return { type: 'object' };
  } else if (typeof schema !== 'object') return { type: 'object' };
  if ('~standard' in schema) {
    const std = (schema as any)['~standard'];
    if (typeof std?.jsonSchema?.input === 'function') {
      try {
        const out = std.jsonSchema.input({ target: 'draft-2020-12' });
        if (out && typeof out === 'object') return out;
      } catch {}
    }
    if ('_def' in schema) return zodToJsonSchema(schema);
    return { type: 'object' };
  }
  if ('_def' in schema) return zodToJsonSchema(schema);
  // TypeBox or plain JSON Schema
  const serialized = JSON.stringify(schema);
  return serialized ? JSON.parse(serialized) : { type: 'object' };
};

/** BareJS exported `generateOpenAPISpec`. */
export const generateOpenAPISpec = (routes: any[], options: OpenAPIOptions = {}): Record<string, any> => {
  const paths: Record<string, Record<string, any>> = {};
  const normEx = (p: string): string => ('/' + p).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
  const excluded = new Set<string>(['/docs', '/docs/json', ...(options.excludePaths || [])].map(normEx));
  const shared = new SharedSchemas();
  // Parameters are listed one by one, so these need the object itself and not a reference to it
  const objectSchema = (schema: any): Record<string, any> => shared.follow(shared.add(extractSchema(schema)));
  const operationIds = new Set<string | undefined>();
  let usesBearer = false;
  let usesBasic = false;

  for (const route of routes) {
    if (excluded.has(normEx(route.path))) continue;

    const normRoutePath = ('/' + route.path).replace(/\/+/g, '/');
    const openApiPath = normRoutePath
      .replace(/(^|\/):([a-zA-Z0-9_]+)(?:\{[^}]+\})?\??(?=\/|$)/g, '$1{$2}')
      .replace(/\/\*$/, '/{wildcard}');

    if (!paths[openApiPath]) paths[openApiPath] = {};

    const method = route.method.toLowerCase();
    const params: any[] = [];
    let requestBody: any = undefined;
    let responseSchema: any = undefined;
    let detail: any = undefined;
    let paramSchemaObj: Record<string, any> | null = null;
    const routeSecurity: any[] = [];

    if (Array.isArray(route.handlers)) for (const h of route.handlers) {
      if (!h) continue;
      if ((h as any).__isBareAuth) {
        usesBearer = true;
        routeSecurity.push({ bearerAuth: [] });
      }
      if ((h as any).__isBasicAuth) {
        usesBasic = true;
        routeSecurity.push({ basicAuth: [] });
      }
      const rs = (h as any).__routeSchemas;
      if (rs) {
        if (rs.detail) detail = rs.detail;
        if (rs.params) paramSchemaObj = objectSchema(rs.params);
        if (rs.query) {
          const qSchema = objectSchema(rs.query);
          const qReq = new Set<string>(qSchema.required || []);
          for (const [k, prop] of Object.entries(qSchema.properties || {})) {
            params.push({ name: k, in: 'query', required: qReq.has(k), schema: prop });
          }
        }
        if (rs.headers) {
          const hSchema = objectSchema(rs.headers);
          const hReq = new Set<string>(hSchema.required || []);
          for (const [k, prop] of Object.entries(hSchema.properties || {})) {
            params.push({ name: k, in: 'header', required: hReq.has(k), schema: prop });
          }
        }
        if (rs.cookies) {
          const cSchema = objectSchema(rs.cookies);
          const cReq = new Set<string>(cSchema.required || []);
          for (const [k, prop] of Object.entries(cSchema.properties || {})) {
            params.push({ name: k, in: 'cookie', required: cReq.has(k), schema: prop });
          }
        }
        if (rs.response) {
          responseSchema = rs.response;
        }
      }
      if ((h as any).__schema && !requestBody) {
        requestBody = {
          required: true,
          content: {
            'application/json': {
              schema: shared.add(extractSchema((h as any).__schema))
            }
          }
        };
      }
    }

    const pathParams: any[] = [];
    const paramMatches = normRoutePath.matchAll(/(?:^|\/):([a-zA-Z0-9_]+)(?:\{[^}]+\})?\??(?=\/|$)/g);
    for (const m of paramMatches) {
      const pName = m[1]!;
      const pProp = paramSchemaObj?.properties?.[pName] || { type: 'string' };
      pathParams.push({
        name: pName,
        in: 'path',
        required: true,
        schema: pProp
      });
    }
    if (/\/\*$/.test(normRoutePath)) {
      pathParams.push({ name: 'wildcard', in: 'path', required: true, schema: { type: 'string' } });
    }
    const allParams = [...pathParams, ...params];

    const STATUS_DESCRIPTIONS: Record<string, string> = {
      '200': 'Success',
      '201': 'Created',
      '202': 'Accepted',
      '204': 'No Content',
      '400': 'Bad Request',
      '401': 'Unauthorized',
      '403': 'Forbidden',
      '404': 'Not Found',
      '409': 'Conflict',
      '413': 'Payload Too Large',
      '415': 'Unsupported Media Type',
      '422': 'Unprocessable Entity',
      '429': 'Too Many Requests',
      '500': 'Internal Server Error',
      '503': 'Service Unavailable'
    };

    const responses: Record<string, any> = {};
    if (responseSchema && isStatusResponseMap(responseSchema)) {
      for (const [code, subSchema] of Object.entries(responseSchema)) {
        responses[code] = {
          description: STATUS_DESCRIPTIONS[code] || `Response ${code}`,
          content: { 'application/json': { schema: shared.add(extractSchema(subSchema)) } }
        };
      }
    } else {
      responses['200'] = {
        description: 'Success',
        ...(responseSchema
          ? { content: { 'application/json': { schema: shared.add(extractSchema(responseSchema)) } } }
          : {})
      };
    }

    // Unique in OpenAPI, and `all()` or an optional parameter makes several routes of one
    const operationId = operationIds.has(detail?.operationId) ? undefined : detail?.operationId;
    operationIds.add(operationId);
    paths[openApiPath][method] = {
      ...(operationId ? { operationId } : {}),
      summary: detail?.summary || `${route.method} ${openApiPath}`,
      ...(detail?.description ? { description: detail.description } : {}),
      ...(detail?.tags ? { tags: detail.tags } : {}),
      ...(routeSecurity.length ? { security: routeSecurity } : {}),
      ...(allParams.length ? { parameters: allParams } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses
    };
  }

  const autoSchemes: Record<string, any> = {};
  if (usesBearer) autoSchemes.bearerAuth = { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' };
  if (usesBasic) autoSchemes.basicAuth = { type: 'http', scheme: 'basic' };
  const mergedSchemes = { ...autoSchemes, ...(options.securitySchemes || {}) };
  const components = {
    ...(Object.keys(mergedSchemes).length > 0 ? { securitySchemes: mergedSchemes } : {}),
    ...(Object.keys(shared.schemas).length > 0 ? { schemas: { ...shared.schemas } } : {})
  };

  return {
    openapi: '3.1.0',
    info: {
      title: options.title || 'BareJS API',
      version: options.version || '1.0.0',
      ...(options.description ? { description: options.description } : {})
    },
    ...(options.servers?.length ? { servers: options.servers } : {}),
    ...(options.tags?.length ? { tags: options.tags } : {}),
    ...(Object.keys(components).length > 0 ? { components } : {}),
    ...(options.security?.length ? { security: options.security } : {}),
    paths
  };
};

const escapeHtmlAttr = (s: string): string =>
  s.replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** BareJS exported `renderDocsHTML`. */
export const renderDocsHTML = (specUrl: string, title: string = 'BareJS API Docs'): string => {
  const safeTitle = title.replace(/[<>&"]/g, '');
  const safeSpecUrl = escapeHtmlAttr(specUrl);
  return `<!doctype html>
<html>
  <head>
    <title>${safeTitle}</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script id="api-reference" data-url="${safeSpecUrl}"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`;
};
