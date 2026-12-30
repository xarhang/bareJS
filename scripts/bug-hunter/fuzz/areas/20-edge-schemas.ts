/** Schemas on routes: `BareEdge` must answer as `BareJS`, though it checks TypeBox with a checker of its own. */
import type { Rng } from '../../prng.ts';
import { fail, text, type Area, type Target } from '../core.ts';

/** A schema as JSON. `opt` counts inside an object. */
interface Node {
  k: 'str' | 'int' | 'num' | 'bool' | 'null' | 'lit' | 'any' | 'obj' | 'arr' | 'union' | 'tuple' | 'record' | 'both' | 'not' | 'template';
  opt?: boolean;
  lit?: string | number | boolean;
  min?: number;
  max?: number;
  fmt?: string;
  pat?: string;
  extra?: 'refuse' | 'string';
  props?: Array<[string, Node]>;
  of?: Node[];
}
interface Schema { lib: 'typebox' | 'json' | 'zod' | 'zod-async'; node: Node }
type Part = 'body' | 'query' | 'params' | 'headers' | 'cookies';
type Way = 'return' | 'json' | 'cookie' | 'text' | 'send' | 'bytes' | 'throw' | 'problem' | 'response' | 'generator' | 'nothing';
interface Case {
  parts: Partial<Record<Part, Schema>>;
  /** One reply schema, or one for each status. */
  reply?: Schema;
  replies?: Array<[number, Schema]>;
  /** Another object with schemas on the same route. */
  outer?: Schema;
  strip: boolean;
  max?: number;
  middleware: boolean;
  /** The route, its middleware and `onError()` are in an app that another one mounts. */
  mounted: boolean;
  onError: boolean;
  late: boolean;
  status: number;
  way: Way;
  value: unknown;
  reqs: Array<{ id: string; query: string; cookie: string; headers: Record<string, string>; type: string; body?: string }>;
}

const KEYS = ['a', 'b', 'Ab', 'x-y', 'id'];
const FORMATS = ['email', 'uuid', 'date', 'date-time', 'ipv4', 'uri'];
/** Not in any schema: a reply schema that lists its fields must take it out. */
const SECRET = 'S3CRET';

const makeNode = (r: Rng, depth: number, inUnion = false): Node => {
  const k = r.pick<Node['k']>(depth > 0
    ? ['obj', 'obj', 'obj', 'obj', 'any', 'arr', 'union', 'tuple', 'record', 'both', 'not', 'str', 'int', 'bool']
    : ['str', 'str', 'int', 'num', 'bool', 'null', 'lit', 'any', 'template']);
  const sub = (union = false) => makeNode(r, depth - 1, union);
  switch (k) {
    case 'str': return { k, ...(r.bool(0.3) ? { min: r.int(0, 3) } : {}), ...(r.bool(0.2) ? { max: r.int(0, 4) } : {}), ...(r.bool(0.2) ? { fmt: r.pick(FORMATS) } : {}), ...(r.bool(0.1) ? { pat: '^a' } : {}) };
    case 'int': case 'num': return { k, ...(r.bool(0.4) ? { min: r.int(-1, 2) } : {}), ...(r.bool(0.2) ? { max: r.int(1, 4) } : {}) };
    case 'lit': return { k, lit: r.pick<string | number | boolean>(['a', 1, true]) };
    // TypeBox does not ask for a required key when `Type.Any()` is in the union of its value
    case 'any': return inUnion ? { k: 'null' } : { k };
    case 'obj': case 'both': return {
      k, ...(k === 'obj' && r.bool(0.3) ? { extra: r.pick(['refuse', 'string'] as const) } : {}),
      props: r.shuffle(KEYS).slice(0, r.int(0, 3)).map((name): [string, Node] => [name, { ...sub(), ...(r.bool(0.4) ? { opt: true } : {}) }])
    };
    case 'arr': return { k, of: [sub()], ...(r.bool(0.2) ? { min: 1 } : {}), ...(r.bool(0.2) ? { max: 1 } : {}) };
    case 'record': return { k, of: [sub()] };
    case 'not': return { k, of: [makeNode(r, 0)] };
    case 'union': return { k, of: [sub(true), sub(true)] };
    case 'tuple': return { k, of: [sub(), sub()] };
    default: return { k };
  }
};
const makeSchema = (r: Rng, depth = 2): Schema => {
  const lib = r.pick(['typebox', 'typebox', 'json', 'json', 'zod', 'zod-async'] as const);
  const node = makeNode(r, depth);
  return { lib, node: r.bool(0.8) && node.k !== 'obj' ? { k: 'obj', props: [['id', { k: 'str', opt: true }], ['a', { ...node, opt: r.bool(0.4) }]] } : node };
};

/** A value that often fits. */
const fit = (r: Rng, n: Node | undefined, depth = 0): any => {
  if (!n || depth > 5 || r.bool(0.05)) return r.pick<unknown>(['a', 'ab', '', 1, 2.5, -1, true, null, [], {}, [1, 'a'], { a: 1 }, text(r)]);
  const sub = (one?: Node) => fit(r, one, depth + 1);
  switch (n.k) {
    case 'str': return n.fmt === undefined ? 'a'.repeat(Math.max(n.min ?? 2, 1)) : {
      email: 'a@b.co', uuid: '6f9619ff-8b86-4011-b42d-00c04fc964ff', date: '2026-02-28', 'date-time': '2026-02-28T10:00:00Z', ipv4: '10.0.0.1', uri: 'https://a.co/'
    }[n.fmt];
    case 'int': return Math.max(n.min ?? 1, 1);
    case 'num': return n.min ?? r.pick([1, 0.5]);
    case 'bool': return r.bool();
    case 'null': return null;
    case 'lit': return n.lit;
    case 'template': return 'a-1';
    case 'arr': return [sub(n.of?.[0])];
    case 'tuple': return (n.of ?? []).map(sub);
    case 'union': return sub(r.pick(n.of?.length ? n.of : [{ k: 'null' }]));
    case 'record': return { q: sub(n.of?.[0]) };
    case 'obj': case 'both': {
      const out: any = {};
      for (const [name, one] of n.props ?? []) if (!one.opt || r.bool(0.7)) out[name] = sub(one);
      if (r.bool(0.4)) out.secret = SECRET;
      return out;
    }
    default: return r.pick<unknown>(['a', 1, { a: 1 }]);
  }
};
/** Without halves of a character, which `encodeURIComponent()` refuses. */
const escape = (v: string): string => encodeURIComponent(v.replace(/[\ud800-\udfff]/g, ''));
const pairs = (v: any, between: string): string => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.entries(v).flatMap(([k, x]) => (Array.isArray(x) ? x : [x]).map((one) => `${escape(k)}=${escape(typeof one === 'object' ? JSON.stringify(one) : String(one))}`)).join(between)
  : '');

/** TypeBox keeps its kinds in symbols, so a copy through JSON is the same schema as plain JSON Schema. */
const toTypeBox = (T: any, n: Node): any => {
  const of = (n.of ?? []).map((one) => toTypeBox(T, one));
  const size = { ...(n.min === undefined ? {} : { minLength: n.min }), ...(n.max === undefined ? {} : { maxLength: n.max }) };
  const range = { ...(n.min === undefined ? {} : { minimum: n.min }), ...(n.max === undefined ? {} : { maximum: n.max }) };
  const props = () => Object.fromEntries((n.props ?? []).map(([name, one]) => [name, one.opt ? T.Optional(toTypeBox(T, one)) : toTypeBox(T, one)]));
  switch (n.k) {
    case 'str': return T.String({ ...size, ...(n.fmt ? { format: n.fmt } : {}), ...(n.pat ? { pattern: n.pat } : {}) });
    case 'int': return T.Integer(range);
    case 'num': return T.Number(range);
    case 'bool': return T.Boolean();
    case 'null': return T.Null();
    case 'lit': return T.Literal(n.lit);
    case 'template': return T.TemplateLiteral('a${string}');
    case 'obj': return T.Object(props(), n.extra === 'refuse' ? { additionalProperties: false } : n.extra === 'string' ? { additionalProperties: T.String() } : {});
    case 'both': return T.Intersect([T.Object(props()), T.Object({ z: T.Optional(T.Number()) })]);
    case 'arr': return T.Array(of[0] ?? T.Any(), { ...(n.min === undefined ? {} : { minItems: n.min }), ...(n.max === undefined ? {} : { maxItems: n.max }) });
    case 'tuple': return T.Tuple(of);
    case 'union': return T.Union(of);
    case 'record': return T.Record(T.String(), of[0] ?? T.Any());
    case 'not': return T.Not(of[0] ?? T.Null());
    default: return T.Any();
  }
};
const toZod = (z: any, n: Node): any => {
  const of = (n.of ?? []).map((one) => toZod(z, one));
  const limit = (s: any) => { if (n.min !== undefined) s = s.min(n.min); return n.max === undefined ? s : s.max(n.max); };
  switch (n.k) {
    case 'str': return n.fmt === 'email' ? z.string().email() : n.fmt === 'uuid' ? z.string().uuid() : limit(z.string());
    case 'int': return limit(z.number().int());
    case 'num': return limit(z.number());
    case 'bool': return z.boolean();
    case 'null': return z.null();
    case 'lit': return z.literal(n.lit);
    case 'template': return z.string().transform((s: string) => s.length);
    case 'obj': case 'both': {
      const o = z.object(Object.fromEntries((n.props ?? []).map(([name, one]) => [name, one.opt ? toZod(z, one).optional() : toZod(z, one)])));
      return n.extra === 'refuse' ? o.strict() : n.extra === 'string' ? o.passthrough() : o;
    }
    case 'arr': return limit(z.array(of[0] ?? z.any()));
    case 'tuple': return of.length ? z.tuple(of) : z.array(z.any());
    case 'union': return of.length > 1 ? z.union(of) : z.any();
    case 'record': return z.record(z.string(), of[0] ?? z.any());
    default: return z.any();
  }
};
/** Whether the schema names every field that it lets through. */
const isClosed = (n: Node): boolean => n.k === 'any' || n.k === 'record' || n.k === 'not' || n.k === 'union' || n.k === 'both' || n.extra === 'string'
  // Without a schema for its items, a list takes anything
  || ((n.k === 'arr' || n.k === 'tuple') && !n.of?.length)
  ? false
  : [...(n.of ?? []), ...(n.props ?? []).map(([, one]) => one)].every(isClosed);

const KINDS = new Set(['str', 'int', 'num', 'bool', 'null', 'lit', 'any', 'obj', 'arr', 'union', 'tuple', 'record', 'both', 'not', 'template']);
/** A mutated case can hold anything where a schema should be. */
const clean = (n: any, inUnion = false): Node => {
  if (!n || typeof n !== 'object' || !KINDS.has(n.k) || (inUnion && n.k === 'any')) return { k: 'null', ...(n?.opt === true ? { opt: true } : {}) };
  return {
    ...n,
    ...(Array.isArray(n.of) ? { of: n.of.map((one: any) => clean(one, n.k === 'union')) } : { of: undefined }),
    ...(Array.isArray(n.props) ? { props: n.props.filter((p: any) => Array.isArray(p) && KEYS.includes(p[0])).map(([name, one]: any) => [name, clean(one)]) } : { props: undefined })
  };
};
const takesUndefined = (n?: Node): boolean => n?.k === 'any' || (n?.k === 'union' && (n.of ?? []).some(takesUndefined)) || (n?.k === 'not' && !takesUndefined(n.of?.[0]));
/** `ExtendsUndefinedCheck()` of TypeBox: only for these does it look whether the field is there. */
const isLookedFor = (n?: Node): boolean => (n?.k === 'union' && (n.of ?? []).some(isLookedFor)) || (n?.k === 'not' && !isLookedFor(n.of?.[0]));
/** Whether TypeBox itself accepts an object without a required field of this kind, such as `T.Not(T.Not(T.Any()))`. */
const mayBeMissing = (n: Node): boolean => n.k !== 'any' && takesUndefined(n) && !isLookedFor(n);
/** `BareEdge` asks for every required field, so one that TypeBox does not ask for is optional here. */
const asTypeBoxSees = (n: Node): Node => ({
  ...n,
  ...(n.of ? { of: n.of.map(asTypeBoxSees) } : {}),
  ...(n.props ? { props: n.props.map(([name, one]): [string, any] => [name, { ...asTypeBoxSees(one), ...(mayBeMissing(one) ? { opt: true } : {}) }]) } : {})
});
const cleanSchema = (s: any): Schema | undefined => {
  if (!s || typeof s !== 'object') return undefined;
  const node = clean(s.node);
  return { lib: s.lib, node: s.lib === 'typebox' ? asTypeBoxSees(node) : node };
};

const gen = (r: Rng): Case => {
  const parts: Case['parts'] = {};
  for (const [part, chance] of [['body', 0.6], ['query', 0.3], ['params', 0.3], ['headers', 0.2], ['cookies', 0.2]] as const) if (r.bool(chance)) parts[part] = makeSchema(r, part === 'body' ? 2 : 1);
  const c: Case = {
    parts, strip: r.bool(0.4), middleware: r.bool(0.4), mounted: r.bool(0.2), onError: r.bool(0.4), late: r.bool(), status: r.pick([200, 200, 200, 201, 404, 204]),
    way: r.pick<Way>(['return', 'return', 'return', 'json', 'json', 'cookie', 'text', 'send', 'bytes', 'throw', 'problem', 'response', 'generator', 'nothing']), value: null, reqs: []
  };
  if (r.bool(0.05)) c.max = 10;
  if (r.bool(0.5)) { if (r.bool(0.7)) c.reply = makeSchema(r); else c.replies = [[200, makeSchema(r)], [201, makeSchema(r)], [404, makeSchema(r)]]; }
  if (r.bool(0.15)) c.outer = makeSchema(r, 1);
  c.value = fit(r, (c.reply ?? c.replies?.find(([status]) => status === c.status)?.[1])?.node);
  for (let i = r.int(1, 5); i > 0; i--) c.reqs.push({
    id: r.pick(['1', 'ab', 'a', 'true', '2.5', '%41', '6f9619ff-8b86-4011-b42d-00c04fc964ff']),
    query: r.bool(0.1) ? text(r) : pairs(fit(r, parts.query?.node), '&'),
    cookie: r.bool(0.1) ? 'a=1; a=2; __proto__=x' : pairs(fit(r, parts.cookies?.node), '; '),
    headers: { 'x-y': 'ab', a: r.pick(['1', 'ab', 'true']), id: 'a' },
    type: r.bool(0.8) ? 'application/json' : r.pick(['application/json; charset=utf-8', 'text/plain', 'application/a+json', 'APPLICATION/JSON', '']),
    ...(r.bool(0.05) ? {} : { body: r.bool(0.08) ? r.pick(['', '{', '[', 'null', '{"__proto__":{"a":1}}', '\ufeff{}']) : JSON.stringify(fit(r, parts.body?.node)) })
  });
  return c;
};

const build = (App: any, lib: { Type: any; Z: any }, c: Case): any => {
  const make = (s: Schema): any => {
    if (s.lib === 'zod' || s.lib === 'zod-async') {
      const schema = toZod(lib.Z, s.node);
      return s.lib === 'zod' ? schema : schema.refine(async (v: unknown) => v !== 'refused');
    }
    const schema = toTypeBox(lib.Type, s.node);
    return s.lib === 'typebox' ? schema : JSON.parse(JSON.stringify(schema));
  };
  const schemas: any = { stripUnknown: c.strip };
  for (const [part, s] of Object.entries(c.parts)) if (s) schemas[part] = make(s);
  if (c.max !== undefined) schemas.maxBodySize = c.max;
  if (c.reply) schemas.response = make(c.reply);
  else if (c.replies) schemas.response = Object.fromEntries(c.replies.map(([status, s]) => [status, make(s)]));
  const app = new App();
  if (c.middleware) app.use((ctx: any, next: any) => { ctx.setHeader('x-mw', '1'); return next(); });
  if (c.onError) app.onError((err: any, ctx: any) => ctx.status(500).json({ failed: err.message }));
  app.post('/r/:id', ...(c.outer ? [{ response: make(c.outer) }] : []), schemas, async (ctx: any) => {
    if (c.late) await null;
    if (c.status !== 200) ctx.status(c.status);
    if (!schemas.response && !c.outer) {
      const body = ctx.body === undefined ? 'none' : ctx.body;
      return Response.json({ body, again: ctx.body ? await ctx.jsonBody() : 0, query: ctx.query, params: ctx.params, cookies: ctx.cookies });
    }
    switch (c.way) {
      case 'json': return ctx.json(c.value);
      case 'cookie': ctx.setCookie('s', 'v'); return ctx.setHeader('x-a', '1').json(c.value);
      case 'text': return 'text';
      case 'send': return ctx.send('m', { a: 'ab' });
      case 'bytes': return new Uint8Array([1, 2]);
      case 'throw': throw Object.assign(new Error('E'), { status: 418 });
      case 'problem': return ctx.problem(400, 'x');
      case 'response': return Response.json({ a: 1 }, { status: 202 });
      case 'generator': return (function* () { yield 'a'; yield c.value !== null && typeof c.value === 'object' ? c.value : { b: 1 }; })();
      case 'nothing': ctx.status(c.status === 200 ? 201 : c.status); return undefined;
      default: return c.value ?? 'a';
    }
  });
  if (!c.mounted) return app;
  const outside = new App();
  outside.route('/m', app);
  return outside;
};

const seed = (c: Partial<Case>): Case => ({ parts: {}, strip: false, middleware: false, mounted: false, onError: false, late: false, status: 200, way: 'return', value: null, reqs: [{ id: '1', query: '', cookie: '', headers: {}, type: 'application/json', body: '{}' }], ...c });
const id: Node = { k: 'obj', props: [['id', { k: 'int' }]] };

const area: Area<Case> = {
  id: 20,
  name: 'edge-schemas',
  title: 'Schemas on the routes of BareEdge and BareJS',
  engines: ['bun', 'http'],
  free: ['id', 'query', 'cookie', 'body', 'type', 'value', 'a', 'b'],
  seeds: [
    seed({ reply: { lib: 'typebox', node: id }, value: { id: 1, secret: SECRET } }),
    seed({ reply: { lib: 'typebox', node: id }, way: 'throw', onError: true }),
    seed({ reply: { lib: 'typebox', node: id }, way: 'throw', onError: true, mounted: true }),
    seed({ reply: { lib: 'json', node: id }, outer: { lib: 'json', node: { k: 'obj', props: [['id', { k: 'int' }], ['secret', { k: 'str', opt: true }]] } }, value: { id: 1, secret: SECRET } }),
    seed({ parts: { body: { lib: 'typebox', node: { k: 'obj', props: [['a', { k: 'str', fmt: 'email' }]] } } }, strip: true, reqs: [{ id: '1', query: '', cookie: '', headers: {}, type: 'application/json', body: `{"a":"a@b.co","secret":"${SECRET}"}` }] })
  ],
  gen,
  async run(raw: Case, t: Target): Promise<string[]> {
    const c: Case = {
      ...raw,
      parts: Object.fromEntries(Object.entries(raw.parts).map(([part, s]) => [part, cleanSchema(s)])),
      reply: cleanSchema(raw.reply),
      replies: raw.replies?.filter(([status]) => status >= 200 && status <= 599).map(([status, s]) => [status, cleanSchema(s) ?? { lib: 'json', node: { k: 'any' } }]),
      outer: cleanSchema(raw.outer)
    };
    const main = await t.lib();
    const { BareEdge } = await t.lib('edge');
    const apps: any[] = [];
    for (const App of [main.BareJS, BareEdge]) {
      try { apps.push(build(App, main, c)); } catch (err: any) { apps.push(String(err?.message ?? err)); }
    }
    if (apps.some((app) => typeof app === 'string')) {
      // A mutated case can hold a schema that no library builds
      if (apps.every((app) => typeof app === 'string')) return ['refused'];
      fail('edge-refuses-other-routes', apps.map((app) => (typeof app === 'string' ? app : 'added')));
    }
    const signals: string[] = [];
    for (const req of c.reqs) {
      const init: RequestInit = { method: 'POST', headers: { ...req.headers, ...(req.type ? { 'content-type': req.type } : {}), cookie: req.cookie }, ...(req.body === undefined ? {} : { body: req.body }) };
      let requests: Request[];
      // `BareJS` keeps a broken escape as it is, and `BareEdge` reads it as `URLSearchParams` does
      try { decodeURIComponent(req.query); } catch { continue; }
      try { requests = apps.map(() => new Request(`http://localhost${c.mounted ? '/m' : ''}/r/${req.id.replace(/[^\w.%-]/g, '').replace(/^(\.|%2e){1,2}$/i, '') || '1'}${req.query ? `?${req.query}` : ''}`, init)); } catch { continue; }
      const seen = await Promise.all(apps.map(async (app, i) => {
        const res: Response = await app.fetch(requests[i]);
        // A part that does not match the schema cuts a stream off
        const body = await res.text().catch((e) => { if (c.way !== 'generator') throw e; return 'cut off'; });
        // The text of an error comes from the checker, so only its code has to be the same
        let code: string | undefined;
        if (res.status >= 400) try { code = JSON.parse(body).code; } catch { /* not JSON */ }
        const headers = [...res.headers].filter(([name]) => name !== 'content-type').sort().map((h) => h.join(': '));
        // Nothing is sent as the text null by `BareJS`, and as an empty reply by `BareEdge`
        return { status: res.status, body, same: JSON.stringify([res.status, code ?? (body === 'null' ? '' : body), headers]) };
      }));
      const [a, b] = seen as [typeof seen[0], typeof seen[0]];
      if (a!.same !== b!.same) fail('edge-schema-differs', { request: req, barejs: a!.same.slice(0, 400), edge: b!.same.slice(0, 400) });
      // Of two schemas for one status, the last one counts, as in an object
      const filters = [c.reply ?? c.replies?.findLast(([status]) => status === c.status)?.[1], c.outer].filter((s) => s !== undefined);
      if (filters.some((s) => isClosed(s!.node)) && ['return', 'json', 'cookie', 'generator'].includes(c.way) && [a, b].some((x) => x!.body.includes(SECRET))) {
        fail('reply-schema-leaks', { request: req, barejs: a!.body.slice(0, 300), edge: b!.body.slice(0, 300) });
      }
      signals.push(`${a!.status} ${filters.length > 0 ? c.way : 'request'}`);
    }
    return signals;
  }
};
export default area;
