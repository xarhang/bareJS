/**
 * Release-diff fuzzer (Area 22): builds identical random apps, schemas, middleware stacks and requests
 * on the latest published npm release (`FUZZ_BASELINE`) and the current `dist/` build, then compares
 * HTTP status, headers and body bytes / deep JSON equality.
 *
 * Intentional changes belong in `EXCLUSIONS` below with a PR number and reason. Empty `EXCLUSIONS`
 * after each release so regressions can never hide behind stale entries.
 */
import http from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { Rng } from '../../prng.ts';
import { fail, type Area, type Target } from '../core.ts';

export interface DiffContext {
  kind: CaseKind;
  part: 'status' | 'headers' | 'body';
  method: string;
  path: string;
  oldStatus: number;
  newStatus: number;
  oldHeaders: Record<string, string | string[]>;
  newHeaders: Record<string, string | string[]>;
  oldBody: string;
  newBody: string;
}

export interface ReleaseDiffExclusion {
  id: string;
  pr: number;
  reason: string;
  match: (diff: DiffContext) => boolean;
}

/**
 * Intentional differences between the latest npm release and `main`.
 * Every entry MUST cite a PR number and reason. Empty this list after each release.
 */
export const EXCLUSIONS: ReleaseDiffExclusion[] = [
  {
    id: 'text-charset',
    pr: 150,
    reason: 'A string that a handler returns has a charset (issue 143). Any other header must stay the same.',
    match: (d) => d.part === 'headers' && d.oldHeaders['content-type'] === 'text/plain' && d.newHeaders['content-type'] === 'text/plain; charset=utf-8'
      && [...new Set([...Object.keys(d.oldHeaders), ...Object.keys(d.newHeaders)])].every((k) => k === 'content-type' || k === 'date' || String(d.oldHeaders[k]) === String(d.newHeaders[k]))
  }
];

type CaseKind = 'schema' | 'routing' | 'middleware' | 'body';
type SchemaEngine = 'plain' | 'typebox' | 'native';
type SchemaMode = 'response-return' | 'response-json' | 'strip' | 'body';

interface Prop { name: string; opt: boolean; s: S }
interface S {
  t: 'any' | 'string' | 'number' | 'int' | 'bool' | 'null' | 'const' | 'enum' | 'arr' | 'tuple' | 'obj' | 'rec' | 'pats' | 'names' | 'union' | 'inter' | 'ref';
  s?: S;
  list?: S[];
  props?: Prop[];
  vals?: any[];
  strict?: boolean;
  one?: boolean;
  ref?: number;
  pat?: string;
}

type Case =
  | {
      kind: 'schema';
      engine: SchemaEngine;
      mode: SchemaMode;
      defs: S[];
      schema: S;
      docs: Array<{ json: string }>;
    }
  | {
      kind: 'routing';
      routes: Array<{ method: string; path: string; reply: 'text' | 'json' | 'html' | 'bytes' | 'redirect' | 'cookie' | 'header' | 'status' | 'error' }>;
      useRouter: boolean;
      dupParam: boolean;
      reqs: Array<{ method: string; path: string }>;
    }
  | {
      kind: 'middleware';
      cors: boolean;
      securityHeaders: boolean;
      compress: boolean;
      etag: boolean;
      csrf: boolean;
      rateLimit: boolean;
      idempotency: boolean;
      auth: 'none' | 'jwt' | 'basic';
      role: boolean;
      reqs: Array<{ method: string; path: string; headers: Record<string, string>; body: string }>;
    }
  | {
      kind: 'body';
      reader: 'req.text' | 'req.json' | 'req.arrayBuffer' | 'req.blob' | 'req.formData' | 'clone' | 'jsonBody' | 'rawBytes' | 'rawText' | 'upload';
      payloadKind: 'json' | 'bad-json' | 'text' | 'utf8-bom' | 'form' | 'form-valueless' | 'multipart' | 'empty' | 'oversize';
      maxBytes: number;
      salt: number;
    };

const isBun = typeof (globalThis as any).Bun?.version === 'string';
const isDeno = typeof (globalThis as any).Deno !== 'undefined';

let cachedOldLib: Promise<any> | undefined;
const loadOldLib = (): Promise<any> => {
  if (!cachedOldLib) {
    const dir = process.env.FUZZ_BASELINE;
    if (!dir) throw new Error('Area 22 requires FUZZ_BASELINE (run with --areas=22 or --baseline=<dir>)');
    const entry = join(dir, 'dist', `${isBun || isDeno ? 'index' : 'node'}.js`);
    cachedOldLib = import(pathToFileURL(entry).href);
  }
  return cachedOldLib;
};

interface HttpResult {
  status: number;
  headers: Record<string, string | string[]>;
  body: Buffer;
}

const IGNORED_HEADERS = new Set([
  'date',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'x-request-id',
  'x-response-time',
  'server-timing',
  'x-ratelimit-reset'
]);

const sendReq = (
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer | string
): Promise<HttpResult> =>
  new Promise((resolve, reject) => {
    const buf = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const reqHeaders: Record<string, string | number> = { ...headers };
    if (buf !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['content-length'] = buf.byteLength;
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: reqHeaders }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d));
      res.on('end', () => {
        const normHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          const key = k.toLowerCase();
          if (IGNORED_HEADERS.has(key)) continue;
          if (key === 'set-cookie') {
            normHeaders[key] = (Array.isArray(v) ? v : [v]).slice().sort();
          } else {
            normHeaders[key] = Array.isArray(v) ? v.join(', ') : v;
          }
        }
        resolve({ status: res.statusCode ?? 0, headers: normHeaders, body: Buffer.concat(parts) });
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error('HTTP timeout')));
    req.on('error', reject);
    if (buf !== undefined) req.write(buf);
    req.end();
  });

const normalizeHeaderVal = (key: string, val: string | string[]): string => {
  if (Array.isArray(val)) return JSON.stringify(val);
  if (key === 'content-type') return val.toLowerCase().replace(/;\s*/g, '; ').trim();
  return val.trim();
};

const deepEqualJson = (a: any, b: any): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqualJson(a[i], b[i])) return false;
    return true;
  }
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    if (ak[i] !== bk[i]) return false;
    if (!deepEqualJson(a[ak[i]!], b[bk[i]!])) return false;
  }
  return true;
};

const isExcluded = (ctx: DiffContext): boolean => EXCLUSIONS.some((ex) => ex.match(ctx));

const decodeBody = (res: HttpResult): { bytes: Buffer; gunzipped: boolean } => {
  const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
  if (enc === 'gzip' && res.body.length > 0) {
    try { return { bytes: gunzipSync(res.body), gunzipped: true }; } catch { /* compare raw */ }
  }
  return { bytes: res.body, gunzipped: false };
};

const compareResponses = (
  kind: CaseKind,
  method: string,
  path: string,
  oldRes: HttpResult,
  newRes: HttpResult,
  extra: Record<string, unknown> = {}
): void => {
  const oldDec = decodeBody(oldRes);
  const newDec = decodeBody(newRes);
  const oldText = oldDec.bytes.toString('utf8');
  const newText = newDec.bytes.toString('utf8');

  const baseCtx = {
    kind,
    method,
    path,
    oldStatus: oldRes.status,
    newStatus: newRes.status,
    oldHeaders: oldRes.headers,
    newHeaders: newRes.headers,
    oldBody: oldText.slice(0, 600),
    newBody: newText.slice(0, 600)
  };

  if (oldRes.status !== newRes.status) {
    if (!isExcluded({ ...baseCtx, part: 'status' })) {
      fail(`release-diff: status differs on ${kind}`, {
        ...extra, method, path, oldStatus: oldRes.status, newStatus: newRes.status,
        oldBody: oldText.slice(0, 300), newBody: newText.slice(0, 300)
      });
    }
    return;
  }

  const ct = String(newRes.headers['content-type'] ?? '').toLowerCase();
  let bodyDiffers = false;
  if (ct.includes('application/json') && oldDec.bytes.length > 0 && newDec.bytes.length > 0) {
    let parsed: [any, any] | undefined;
    try { parsed = [JSON.parse(oldText), JSON.parse(newText)]; } catch { parsed = undefined; }
    bodyDiffers = parsed ? !deepEqualJson(parsed[0], parsed[1]) : Buffer.compare(oldDec.bytes, newDec.bytes) !== 0;
  } else {
    bodyDiffers = Buffer.compare(oldDec.bytes, newDec.bytes) !== 0;
  }
  if (bodyDiffers) {
    if (!isExcluded({ ...baseCtx, part: 'body' })) {
      fail(`release-diff: body differs on ${kind}`, {
        ...extra, method, path, status: newRes.status,
        oldLen: oldDec.bytes.length, newLen: newDec.bytes.length,
        oldBody: oldText.slice(0, 400), newBody: newText.slice(0, 400)
      });
    }
    return;
  }

  const headerKeys = new Set([...Object.keys(oldRes.headers), ...Object.keys(newRes.headers)]);
  if (oldDec.gunzipped && newDec.gunzipped) headerKeys.delete('content-length');
  const hdrDiffs: Record<string, { old: string | null; new: string | null }> = {};
  for (const k of [...headerKeys].sort()) {
    const ov = oldRes.headers[k];
    const nv = newRes.headers[k];
    const os = ov === undefined ? null : normalizeHeaderVal(k, ov);
    const ns = nv === undefined ? null : normalizeHeaderVal(k, nv);
    if (os !== ns) hdrDiffs[k] = { old: os, new: ns };
  }
  if (Object.keys(hdrDiffs).length > 0 && !isExcluded({ ...baseCtx, part: 'headers' })) {
    fail(`release-diff: headers differ on ${kind}`, {
      ...extra, method, path, status: newRes.status, headers: hdrDiffs
    });
  }
};

// ---------------- Schema AST & generators (for catching #91 / #92 style regressions) ----------------

const SCHEMA_NAMES = ['a', 'b', 'id', 'kids', 'x-y', 'toString', 'length'];
const EXTRA_FIELD = 'Zextra';
const EXTRA_VAL = 'S3CRET-MARK';
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);

const toJsonSchema = (s: S, defCount: number): any => {
  switch (s.t) {
    case 'string': return { type: 'string' };
    case 'number': return { type: 'number' };
    case 'int': return { type: 'integer' };
    case 'bool': return { type: 'boolean' };
    case 'null': return { type: 'null' };
    case 'const': return { const: (s.vals ?? [1])[0] };
    case 'enum': return { enum: s.vals ?? [1] };
    case 'arr': return { type: 'array', items: s.s ? toJsonSchema(s.s, defCount) : {} };
    case 'tuple': return { type: 'array', prefixItems: (s.list ?? []).map((x) => toJsonSchema(x, defCount)), ...(s.strict ? { items: false } : {}) };
    case 'obj': {
      const props = (s.props ?? []).filter((p) => p && !UNSAFE.has(p.name));
      return {
        type: 'object',
        properties: Object.fromEntries(props.map((p) => [p.name, toJsonSchema(p.s, defCount)])),
        required: props.filter((p) => !p.opt).map((p) => p.name),
        ...(s.strict ? { additionalProperties: false } : {})
      };
    }
    case 'rec': return { type: 'object', additionalProperties: s.s ? toJsonSchema(s.s, defCount) : {} };
    case 'pats': return { type: 'object', patternProperties: { [s.pat ?? '^[0-9]+$']: s.s ? toJsonSchema(s.s, defCount) : {} }, ...(s.strict ? { additionalProperties: false } : {}) };
    case 'names': return { type: 'object', propertyNames: { pattern: s.pat ?? '^[0-9]{2}$' } };
    case 'union': return { [s.one ? 'oneOf' : 'anyOf']: (s.list ?? [{ t: 'null' }]).map((x) => toJsonSchema(x, defCount)) };
    case 'inter': return { allOf: (s.list ?? [{ t: 'obj', props: [] }]).map((x) => toJsonSchema(x, defCount)) };
    case 'ref': {
      if (defCount <= 0) return {};
      const idx = Math.abs(Math.floor(Number(s.ref) || 0)) % defCount;
      return { $ref: `#/$defs/D${idx}` };
    }
    default: return {};
  }
};

const toFullJsonSchema = (root: S, defs: S[]): any => ({
  ...toJsonSchema(root, defs.length),
  ...(defs.length > 0 ? { $defs: Object.fromEntries(defs.map((d, i) => [`D${i}`, toJsonSchema(d, defs.length)])) } : {})
});

const toTypeBoxSchema = (T: any, s: S): any => {
  switch (s.t) {
    case 'string': return T.String();
    case 'number': return T.Number();
    case 'int': return T.Integer();
    case 'bool': return T.Boolean();
    case 'null': return T.Null();
    case 'const': {
      const v = (s.vals ?? [1])[0];
      return v === null ? T.Null() : T.Literal(v);
    }
    case 'arr': return T.Array(s.s ? toTypeBoxSchema(T, s.s) : T.Any());
    case 'obj': {
      const props = (s.props ?? []).filter((p) => p && !UNSAFE.has(p.name) && !(p.name in {}));
      const shape = Object.fromEntries(props.map((p) => {
        const sub = toTypeBoxSchema(T, p.s);
        return [p.name, p.opt ? T.Optional(sub) : sub];
      }));
      return T.Object(shape, s.strict ? { additionalProperties: false } : {});
    }
    case 'rec': return T.Record(T.String(), s.s ? toTypeBoxSchema(T, s.s) : T.Any());
    case 'union': return T.Union((s.list ?? [{ t: 'null' }]).map((x) => toTypeBoxSchema(T, x)));
    case 'inter': return T.Intersect((s.list ?? [{ t: 'obj', props: [] }]).map((x) => toTypeBoxSchema(T, x)));
    default: return T.Any();
  }
};

const genSchema = (r: Rng, depth = 0, defCount = 0): S => {
  if (depth >= 2) return r.pick([{ t: 'string' }, { t: 'int' }, { t: 'bool' }, { t: 'null' }, { t: 'enum', vals: [{ a: 1 }, [1]] }]);
  const pick = r.int(0, defCount > 0 ? 10 : 9);
  if (pick === 0) return { t: 'string' };
  if (pick === 1) return { t: 'int' };
  if (pick === 2) return { t: 'bool' };
  if (pick === 3) return { t: 'enum', vals: r.bool(0.5) ? [{ a: 1 }, [1]] : ['x', 'y', 1, null] };
  if (pick === 4) return { t: 'arr', s: genSchema(r, depth + 1, defCount) };
  if (pick === 5) return { t: 'rec', s: genSchema(r, depth + 1, defCount) };
  if (pick === 6) {
    const count = r.int(0, 3);
    const chosen: string[] = [];
    for (let i = 0; i < count; i++) {
      const nm = r.pick(SCHEMA_NAMES);
      if (!chosen.includes(nm)) chosen.push(nm);
    }
    return {
      t: 'obj',
      strict: r.bool(0.35),
      props: chosen.map((name) => ({ name, opt: r.bool(0.3), s: genSchema(r, depth + 1, defCount) }))
    };
  }
  if (pick === 7) return { t: 'union', one: r.bool(0.25), list: [genSchema(r, depth + 1, defCount), genSchema(r, depth + 1, defCount)] };
  if (pick === 8) return { t: 'inter', list: [genSchema(r, depth + 1, defCount), genSchema(r, depth + 1, defCount)] };
  if (pick === 9) return r.bool(0.5)
    ? { t: 'pats', pat: r.pick(['^[0-9]{2}$', '^x']), strict: r.bool(0.4), s: genSchema(r, depth + 1, defCount) }
    : { t: 'names', pat: '^[0-9]{2}$' };
  return { t: 'ref', ref: r.int(0, defCount - 1) };
};

const genValue = (r: Rng, s: S, defs: S[], depth = 0, plantExtra = false): any => {
  if (depth >= 4) return r.pick(['a', 1, true, null]);
  switch (s.t) {
    case 'string': return r.pick(['hi', '', 'ລາວ']);
    case 'number': return r.pick([0, 1.5, -3.25]);
    case 'int': return r.pick([0, 1, 42, -7]);
    case 'bool': return r.bool(0.5);
    case 'null': return null;
    case 'const': return (s.vals ?? [1])[0];
    case 'enum': return r.pick(s.vals ?? [1]);
    case 'arr': return Array.from({ length: r.int(0, 3) }, () => genValue(r, s.s ?? { t: 'any' }, defs, depth + 1, plantExtra));
    case 'tuple': return (s.list ?? []).map((x) => genValue(r, x, defs, depth + 1, plantExtra));
    case 'obj': {
      const out: Record<string, any> = {};
      for (const p of s.props ?? []) {
        if (!p.opt || r.bool(0.75)) out[p.name] = genValue(r, p.s, defs, depth + 1, plantExtra);
      }
      if (plantExtra && !s.strict) out[EXTRA_FIELD] = r.bool(0.7) ? EXTRA_VAL : {};
      return out;
    }
    case 'rec': {
      const out: Record<string, any> = {};
      const keys = ['12', 'a', 'k'];
      for (let i = 0; i < r.int(0, 2); i++) out[r.pick(keys)] = genValue(r, s.s ?? { t: 'any' }, defs, depth + 1, plantExtra);
      return out;
    }
    case 'pats': {
      const out: Record<string, any> = { '12': genValue(r, s.s ?? { t: 'any' }, defs, depth + 1, plantExtra) };
      if (plantExtra && !s.strict) out[EXTRA_FIELD] = r.bool(0.7) ? EXTRA_VAL : {};
      return out;
    }
    case 'names': return { '12': 1, '99': 'ok' };
    case 'union': return genValue(r, r.pick(s.list ?? [{ t: 'null' }]), defs, depth + 1, plantExtra);
    case 'inter': {
      const out: Record<string, any> = {};
      for (const m of s.list ?? []) {
        const v = genValue(r, m, defs, depth + 1, plantExtra);
        if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, v);
      }
      return out;
    }
    case 'ref': return defs[s.ref ?? 0] ? genValue(r, defs[s.ref ?? 0]!, defs, depth + 1, plantExtra) : null;
    default: return { a: 1 };
  }
};

const genInvalidValue = (r: Rng, s: S, defs: S[], depth = 0): any => {
  if (depth >= 3) return r.pick([1.5, '__invalid__', null]);
  switch (s.t) {
    case 'int': return r.pick([1.5, -0.25, '42', null, true]);
    case 'number': return r.pick(['1', true, null, {}]);
    case 'string': return r.pick([123, false, null, []]);
    case 'bool': return r.pick(['true', 1, 0, null]);
    case 'null': return r.pick([false, 0, '']);
    case 'const':
    case 'enum': return r.pick(['__invalid__', 999999, false]);
    case 'arr': return r.bool(0.4)
      ? r.pick(['not-arr', {}])
      : [genInvalidValue(r, s.s ?? { t: 'int' }, defs, depth + 1)];
    case 'tuple': return r.bool(0.5) ? 'not-tuple' : [genInvalidValue(r, (s.list ?? [{ t: 'int' }])[0]!, defs, depth + 1)];
    case 'obj': {
      const props = s.props ?? [];
      const reqProps = props.filter((p) => !p.opt);
      const choices: Array<'missing' | 'wrongProp' | 'extra' | 'wrongType'> = ['wrongType'];
      if (reqProps.length > 0) choices.push('missing');
      if (props.length > 0) choices.push('wrongProp');
      if (s.strict) choices.push('extra');
      const mode = r.pick(choices);
      if (mode === 'wrongType') return r.pick([123, 'not-obj', [], null]);
      const out = genValue(r, s, defs, depth + 1, false);
      if (!out || typeof out !== 'object' || Array.isArray(out)) return 'not-obj';
      if (mode === 'missing') {
        delete out[r.pick(reqProps).name];
      } else if (mode === 'wrongProp') {
        const p = r.pick(props);
        out[p.name] = genInvalidValue(r, p.s, defs, depth + 1);
      } else {
        out[EXTRA_FIELD] = EXTRA_VAL;
      }
      return out;
    }
    case 'rec': return r.bool(0.5) ? r.pick([[], 'x']) : { k: genInvalidValue(r, s.s ?? { t: 'int' }, defs, depth + 1) };
    case 'pats': return r.bool(0.4)
      ? r.pick([[], 'x'])
      : s.strict ? { 'bad_key!': 1 } : { '12': genInvalidValue(r, s.s ?? { t: 'int' }, defs, depth + 1) };
    case 'names': return { 'bad_key!': 1 };
    case 'union':
    case 'inter': return r.pick([1.5, '__invalid__', [], null]);
    case 'ref': return defs[s.ref ?? 0] ? genInvalidValue(r, defs[s.ref ?? 0]!, defs, depth + 1) : 1.5;
    default: return 1.5;
  }
};

const compileSchema = (lib: any, engine: SchemaEngine, root: S, defs: S[]): any => {
  if (engine === 'typebox' && lib.Type) {
    if (defs.length === 0) return toTypeBoxSchema(lib.Type, root);
    return toFullJsonSchema(root, defs);
  }
  return toFullJsonSchema(root, defs);
};

// ---------------- Runners ----------------

const runSchema = async (c: Extract<Case, { kind: 'schema' }>, t: Target): Promise<string[]> => {
  const oldLib = await loadOldLib();
  const newLib = await t.lib();

  const build = (lib: any) => {
    const app = new lib.BareJS();
    const compiled = compileSchema(lib, c.engine, c.schema, c.defs);
    if (c.mode === 'response-return') {
      app.post('/s', { response: compiled }, async (ctx: any) => await ctx.jsonBody());
    } else if (c.mode === 'response-json') {
      app.post('/s', { response: { 200: compiled } }, async (ctx: any) => ctx.json(await ctx.jsonBody()));
    } else if (c.mode === 'strip') {
      app.post('/s', { body: compiled, stripUnknown: true }, (ctx: any) => ctx.json({ v: ctx.body }));
    } else if (c.engine === 'native' && typeof lib.native === 'function') {
      app.post('/s', lib.native(compiled), (ctx: any) => ctx.json({ ok: true, v: ctx.body }));
    } else {
      app.post('/s', { body: compiled }, (ctx: any) => ctx.json({ ok: true, v: ctx.body }));
    }
    return app;
  };

  const oldPort = await t.serve(build(oldLib));
  const newPort = await t.serve(build(newLib));
  for (const doc of c.docs.slice(0, 6)) {
    const oldRes = await sendReq(oldPort, 'POST', '/s', { 'content-type': 'application/json' }, doc.json);
    const newRes = await sendReq(newPort, 'POST', '/s', { 'content-type': 'application/json' }, doc.json);
    compareResponses('schema', 'POST', '/s', oldRes, newRes, { engine: c.engine, mode: c.mode, schema: toFullJsonSchema(c.schema, c.defs) });
  }
  return [`schema:${c.engine}:${c.mode}`];
};

const runRouting = async (c: Extract<Case, { kind: 'routing' }>, t: Target): Promise<string[]> => {
  const oldLib = await loadOldLib();
  const newLib = await t.lib();

  const build = (lib: any) => {
    const app = new lib.BareJS();
    if (lib.BareRouter && c.useRouter) {
      const sub = new lib.BareRouter();
      sub.get('/ping', () => 'pong');
      sub.get('/item/:id', (ctx: any) => ({ id: ctx.params.id }));
      app.route('/sub', sub);
    }
    for (const rt of c.routes) {
      const fn = (ctx: any) => {
        switch (rt.reply) {
          case 'text': return ctx.text(`ok:${ctx.params.id ?? ctx.params.name ?? ''}`);
          case 'json': return ctx.json({ p: ctx.params, q: ctx.query, ...(typeof ctx.queryAll === 'function' ? { qa: ctx.queryAll('a') } : {}) });
          case 'html': return ctx.html('<p>hello</p>');
          case 'bytes': return ctx.bytes(new Uint8Array([1, 2, 3, 4]), 'application/octet-stream');
          case 'redirect': return ctx.redirect('/target', 302);
          case 'cookie':
            ctx.setCookie('sid', 'abc', { httpOnly: true, sameSite: 'Lax' });
            return ctx.json({ cookie: true });
          case 'header':
            ctx.setHeader('x-custom', 'val-1');
            return ctx.text('hdr');
          case 'status':
            return ctx.status(201).json({ created: true });
          case 'error':
            throw Object.assign(new Error('boom'), { status: 418 });
        }
      };
      const m = rt.method.toLowerCase();
      if (typeof app[m] === 'function') app[m](rt.path, fn);
    }
    if (c.dupParam) {
      app.get('/u/:id', (ctx: any) => ({ first: ctx.params.id }));
      app.get('/u/:name', (ctx: any) => ({ second: ctx.params.name }));
      app.get('/u/:id', (ctx: any) => ({ third: ctx.params.id }));
    }
    return app;
  };

  const oldPort = await t.serve(build(oldLib));
  const newPort = await t.serve(build(newLib));
  for (const req of c.reqs.slice(0, 8)) {
    const oldRes = await sendReq(oldPort, req.method, req.path);
    const newRes = await sendReq(newPort, req.method, req.path);
    compareResponses('routing', req.method, req.path, oldRes, newRes);
  }
  return [`routing:${c.routes.length}:${c.dupParam ? 'dup' : 'std'}`];
};

const FIXED_SECRET = 'release-diff-secret-0123456789abcdef';

const runMiddleware = async (c: Extract<Case, { kind: 'middleware' }>, t: Target): Promise<string[]> => {
  const oldLib = await loadOldLib();
  const newLib = await t.lib();

  const build = (lib: any) => {
    const app = new lib.BareJS();
    if (c.securityHeaders && lib.securityHeaders) app.use(lib.securityHeaders({ frameOptions: 'DENY' }));
    if (c.cors && lib.cors) app.use(lib.cors({ origin: ['https://app.example.com'], credentials: true }));
    if (c.compress && lib.compress) app.use(lib.compress({ minSize: 16, encodings: ['gzip'] }));
    if (c.etag && lib.etag) app.use(lib.etag());
    if (c.csrf && lib.csrf) app.use(lib.csrf({ allowedOrigins: ['https://app.example.com'] }));
    if (c.rateLimit && lib.rateLimit) app.use(lib.rateLimit({ windowMs: 60_000, max: 2 }));
    if (c.idempotency && lib.idempotency) app.use(lib.idempotency());
    if (c.auth === 'jwt' && lib.bareAuth) app.use(lib.bareAuth(FIXED_SECRET));
    if (c.auth === 'basic' && lib.basicAuth) app.use(lib.basicAuth({ user: 'admin', pass: 'pass' }));
    app.get('/open', () => ({ message: 'hello-world-'.repeat(4) }));
    app.post('/act', async (ctx: any) => ({ got: await ctx.rawText(4096) }));
    if (c.role && lib.hasRole && c.auth === 'jwt') {
      app.get('/admin', lib.hasRole('admin'), () => ({ ok: true }));
    } else {
      app.get('/admin', () => ({ ok: true }));
    }
    return app;
  };

  const tokens: Record<string, string> = {};
  if (c.auth === 'jwt' && newLib.createToken) {
    const now = Math.floor(Date.now() / 1000);
    tokens.JWT_TOKEN = await newLib.createToken({ sub: 'u1', role: 'admin', exp: now + 3600 }, FIXED_SECRET);
    tokens.JWT_WRONG_ROLE = await newLib.createToken({ sub: 'u2', role: 'user', exp: now + 3600 }, FIXED_SECRET);
    tokens.JWT_EXPIRED = await newLib.createToken({ sub: 'u1', role: 'admin', exp: now - 3600 }, FIXED_SECRET);
    tokens.JWT_BAD_SIG = await newLib.createToken({ sub: 'u1', role: 'admin', exp: now + 3600 }, `${FIXED_SECRET}-wrong`);
  }
  const oldPort = await t.serve(build(oldLib));
  const newPort = await t.serve(build(newLib));
  for (const req of c.reqs.slice(0, 6)) {
    const hdrs: Record<string, string> = { ...req.headers };
    if (hdrs.authorization && Object.hasOwn(tokens, hdrs.authorization)) {
      hdrs.authorization = `Bearer ${tokens[hdrs.authorization]}`;
    }
    const oldRes = await sendReq(oldPort, req.method, req.path, hdrs, req.method === 'POST' ? req.body : undefined);
    const newRes = await sendReq(newPort, req.method, req.path, hdrs, req.method === 'POST' ? req.body : undefined);
    compareResponses('middleware', req.method, req.path, oldRes, newRes);
  }
  return [`middleware:${c.auth}:${c.cors ? 'c' : ''}${c.etag ? 'e' : ''}${c.csrf ? 'x' : ''}${c.rateLimit ? 'r' : ''}`];
};

const makeBodyPayload = (c: Extract<Case, { kind: 'body' }>): { headers: Record<string, string>; body: Buffer } => {
  const s = c.salt & 0xff;
  switch (c.payloadKind) {
    case 'json':
      return { headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ k: s, msg: 'ລາວ' })) };
    case 'bad-json':
      return { headers: { 'content-type': 'application/json' }, body: Buffer.from('{bad') };
    case 'text':
      return { headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from(`hello-${s}`) };
    case 'utf8-bom':
      return { headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`{"bom":${s}}`)]) };
    case 'form':
      return { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: Buffer.from(`a=1&b=two-${s}`) };
    case 'form-valueless':
      return { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: Buffer.from(`k0&k1&k2=v-${s}&k3`) };
    case 'multipart': {
      const b = 'relDiffB';
      return {
        headers: { 'content-type': `multipart/form-data; boundary=${b}` },
        body: Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="meta"\r\n\r\nval-${s}\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nbody-${s}\r\n--${b}--\r\n`)
      };
    }
    case 'empty':
      return { headers: { 'content-type': 'text/plain' }, body: Buffer.alloc(0) };
    case 'oversize':
      return { headers: { 'content-type': 'text/plain' }, body: Buffer.alloc(c.maxBytes + 16, 0x78) };
  }
};

const runBody = async (c: Extract<Case, { kind: 'body' }>, t: Target): Promise<string[]> => {
  const oldLib = await loadOldLib();
  const newLib = await t.lib();

  const build = (lib: any) => {
    const app = new lib.BareJS();
    app.post('/b', async (ctx: any) => {
      try {
        switch (c.reader) {
          case 'req.text': return ctx.json({ v: await ctx.req.text() });
          case 'req.json': return ctx.json({ v: await ctx.req.json() });
          case 'req.arrayBuffer': {
            const b = new Uint8Array(await ctx.req.arrayBuffer());
            return ctx.json({ len: b.byteLength, hex: Buffer.from(b.subarray(0, 16)).toString('hex') });
          }
          case 'req.blob': {
            const bl = await ctx.req.blob();
            return ctx.json({ size: bl.size, type: bl.type });
          }
          case 'req.formData': {
            const fd = await ctx.req.formData();
            const entries: Array<[string, string]> = [];
            for (const [k, v] of fd.entries()) {
              entries.push([String(k), typeof v === 'string' ? v : `file:${v.name}:${v.size}`]);
            }
            return ctx.json({ entries });
          }
          case 'clone': {
            const k = ctx.req.clone();
            const a = await ctx.req.text();
            const b = await k.text();
            return ctx.json({ same: a === b, len: a.length });
          }
          case 'jsonBody': return ctx.json({ v: await ctx.jsonBody(c.maxBytes) });
          case 'rawBytes': {
            const b = await ctx.rawBytes(c.maxBytes);
            return ctx.json({ len: b.byteLength });
          }
          case 'rawText': return ctx.json({ v: await ctx.rawText(c.maxBytes) });
          case 'upload': {
            const u = await ctx.upload({ maxFileSize: c.maxBytes, maxFiles: 4 });
            return ctx.json({ fields: u.fields, files: u.files.map((f: any) => [f.fieldName, f.filename, f.size]) });
          }
        }
      } catch (err: any) {
        const st = typeof err?.status === 'number' ? err.status : 400;
        return ctx.status(st).json({ err: err?.name ?? 'Error' });
      }
    });
    return app;
  };

  const oldPort = await t.serve(build(oldLib), { maxRequestBodySize: c.maxBytes });
  const newPort = await t.serve(build(newLib), { maxRequestBodySize: c.maxBytes });
  const p = makeBodyPayload(c);
  const oldRes = await sendReq(oldPort, 'POST', '/b', p.headers, p.body);
  const newRes = await sendReq(newPort, 'POST', '/b', p.headers, p.body);
  compareResponses('body', 'POST', '/b', oldRes, newRes, { reader: c.reader, payloadKind: c.payloadKind });
  return [`body:${c.reader}:${c.payloadKind}`];
};

// ---------------- Area definition ----------------

const area: Area<Case> = {
  id: 22,
  name: 'release-diff',
  title: 'Release diff: latest published npm release vs current dist (status, headers, body)',
  engines: ['bun', 'http', 'uws'],
  timeoutMs: 12_000,
  free: ['docs', 'routes', 'reqs', 'salt', 'defs'],
  seeds: [
    // Issue #91 shape: response schema with $ref, union of named-property object + record, enum with object/array values
    {
      kind: 'schema',
      engine: 'plain',
      mode: 'response-json',
      defs: [
        {
          t: 'arr',
          s: {
            t: 'union',
            one: false,
            list: [
              { t: 'obj', strict: false, props: [{ name: 'kids', opt: false, s: { t: 'enum', vals: [{ a: 1 }, [1]] } }] },
              { t: 'rec', s: { t: 'obj', strict: false, props: [] } }
            ]
          }
        }
      ],
      schema: { t: 'obj', strict: false, props: [{ name: 'id', opt: false, s: { t: 'ref', ref: 0 } }] },
      docs: [{ json: '{"":{"":null},"id":[{"kids":[1],"Zextra":"S3CRET-MARK"},{"kids":{"a":1}}],"Zextra":"S3CRET-MARK"}' }]
    },
    // Issue #92 shape: stripUnknown with union of record + object containing patternProperties/propertyNames
    {
      kind: 'schema',
      engine: 'plain',
      mode: 'strip',
      defs: [
        {
          t: 'obj',
          strict: false,
          props: [
            {
              name: 'a',
              opt: false,
              s: {
                t: 'union',
                one: false,
                list: [
                  { t: 'rec', s: { t: 'obj', strict: false, props: [] } },
                  {
                    t: 'obj',
                    strict: false,
                    props: [{ name: 'x-y', opt: false, s: { t: 'names', pat: '[0-9]{2}' } }]
                  }
                ]
              }
            }
          ]
        }
      ],
      schema: { t: 'obj', strict: false, props: [{ name: 'b', opt: true, s: { t: 'ref', ref: 0 } }] },
      docs: [{ json: '{"":{"a":1},"b":{"a":{"x-y":{"12":{"k":1}}}}}' }]
    },
    {
      kind: 'schema',
      engine: 'typebox',
      mode: 'response-return',
      defs: [],
      schema: { t: 'obj', strict: false, props: [{ name: 'id', opt: false, s: { t: 'int' } }, { name: 'name', opt: true, s: { t: 'string' } }] },
      docs: [{ json: '{"id":7,"name":"ok","Zextra":"S3CRET-MARK"}' }]
    },
    {
      kind: 'schema',
      engine: 'plain',
      mode: 'body',
      defs: [],
      schema: { t: 'obj', strict: true, props: [{ name: 'id', opt: false, s: { t: 'int' } }, { name: 'name', opt: true, s: { t: 'string' } }] },
      docs: [
        { json: '{"id":7,"name":"ok"}' },
        { json: '{"id":1.5,"name":"ok"}' },
        { json: '{"name":"ok"}' },
        { json: '{"id":"7"}' },
        { json: '{"id":7,"Zextra":"x"}' }
      ]
    },
    {
      kind: 'schema',
      engine: 'native',
      mode: 'body',
      defs: [],
      schema: { t: 'obj', strict: true, props: [{ name: 'count', opt: false, s: { t: 'int' } }] },
      docs: [
        { json: '{"count":3}' },
        { json: '{"count":1.5}' },
        { json: '{}' }
      ]
    },
    {
      kind: 'routing',
      routes: [
        { method: 'GET', path: '/items/:id', reply: 'json' },
        { method: 'GET', path: '/files/*', reply: 'text' },
        { method: 'POST', path: '/create', reply: 'status' },
        { method: 'GET', path: '/c', reply: 'cookie' },
        { method: 'GET', path: '/r', reply: 'redirect' }
      ],
      useRouter: true,
      dupParam: true,
      reqs: [
        { method: 'GET', path: '/items/42?a=1&b=2' },
        { method: 'GET', path: '/u/99' },
        { method: 'GET', path: '/sub/item/7' },
        { method: 'GET', path: '/missing' },
        { method: 'POST', path: '/items/42' }
      ]
    },
    {
      kind: 'routing',
      routes: [
        { method: 'GET', path: '/items/:id', reply: 'json' },
        { method: 'GET', path: '/files/*', reply: 'json' },
        { method: 'GET', path: '/h', reply: 'json' }
      ],
      useRouter: false,
      dupParam: false,
      reqs: [
        { method: 'GET', path: '/items/%41?a=%41' },
        { method: 'GET', path: '/items/a%2Fb?a=x%2Fy' },
        { method: 'GET', path: '/items/%E0%BA%A5?a=%E0%BA%A5&%E0%BA%A5=1' },
        { method: 'GET', path: '/items/a+b?a=hello+world&k+1=v+2' },
        { method: 'GET', path: '/h?a=1&a=2&a=%41' },
        { method: 'GET', path: '/items/bad%2?a=1%2&b=%ZZ' },
        { method: 'GET', path: '/h?a=%&b=%E0%BA' },
        { method: 'GET', path: '/files/a%2Fb/%E0%BA%A5' }
      ]
    },
    {
      kind: 'middleware',
      cors: true,
      securityHeaders: true,
      compress: true,
      etag: true,
      csrf: true,
      rateLimit: true,
      idempotency: true,
      auth: 'jwt',
      role: true,
      reqs: [
        { method: 'GET', path: '/open', headers: { origin: 'https://app.example.com', 'accept-encoding': 'gzip', authorization: 'JWT_TOKEN' }, body: '' },
        { method: 'GET', path: '/admin', headers: {}, body: '' },
        { method: 'POST', path: '/act', headers: { origin: 'https://evil.example', authorization: 'JWT_TOKEN' }, body: 'hi' },
        { method: 'POST', path: '/act', headers: { origin: 'https://app.example.com', 'idempotency-key': 'k-1', authorization: 'JWT_TOKEN' }, body: 'hi' }
      ]
    },
    {
      kind: 'middleware',
      cors: false,
      securityHeaders: false,
      compress: false,
      etag: false,
      csrf: false,
      rateLimit: false,
      idempotency: false,
      auth: 'jwt',
      role: true,
      reqs: [
        { method: 'GET', path: '/admin', headers: { authorization: 'JWT_TOKEN' }, body: '' },
        { method: 'GET', path: '/admin', headers: { authorization: 'JWT_WRONG_ROLE' }, body: '' },
        { method: 'GET', path: '/open', headers: { authorization: 'JWT_EXPIRED' }, body: '' },
        { method: 'GET', path: '/open', headers: { authorization: 'JWT_BAD_SIG' }, body: '' },
        { method: 'GET', path: '/open', headers: {}, body: '' }
      ]
    },
    {
      kind: 'middleware',
      cors: false,
      securityHeaders: false,
      compress: false,
      etag: false,
      csrf: false,
      rateLimit: false,
      idempotency: false,
      auth: 'basic',
      role: false,
      reqs: [
        { method: 'GET', path: '/open', headers: { authorization: 'Basic ' + Buffer.from('admin:pass').toString('base64') }, body: '' },
        { method: 'GET', path: '/open', headers: { authorization: 'Basic ' + Buffer.from('admin:wrong').toString('base64') }, body: '' },
        { method: 'GET', path: '/open', headers: { authorization: 'Basic ' + Buffer.from('other:pass').toString('base64') }, body: '' },
        { method: 'GET', path: '/open', headers: {}, body: '' }
      ]
    },
    { kind: 'body', reader: 'req.text', payloadKind: 'utf8-bom', maxBytes: 1024, salt: 1 },
    { kind: 'body', reader: 'req.formData', payloadKind: 'form-valueless', maxBytes: 1024, salt: 2 },
    { kind: 'body', reader: 'upload', payloadKind: 'multipart', maxBytes: 4096, salt: 3 },
    { kind: 'body', reader: 'clone', payloadKind: 'text', maxBytes: 1024, salt: 4 },
    { kind: 'body', reader: 'rawText', payloadKind: 'oversize', maxBytes: 256, salt: 5 }
  ],
  gen(r: Rng): Case {
    const k = r.int(0, 3);
    if (k === 0) {
      const engine = r.pick<SchemaEngine>(['plain', 'plain', 'typebox', 'native']);
      const mode = engine === 'native' ? 'body' : r.pick<SchemaMode>(['response-return', 'response-json', 'strip', 'body']);
      const defCount = engine === 'plain' && r.bool(0.5) ? r.int(1, 2) : 0;
      const defs = Array.from({ length: defCount }, () => genSchema(r, 0, 0));
      const schema = genSchema(r, 0, defCount);
      const docCount = r.int(2, 4);
      const docs = Array.from({ length: docCount }, (_, i) => {
        const makeInvalid = (mode === 'body' || mode === 'strip') && r.bool(1 / 3);
        const val = makeInvalid
          ? genInvalidValue(r, schema, defs)
          : genValue(r, schema, defs, 0, i > 0 && mode !== 'body' && r.bool(0.65));
        return { json: JSON.stringify(val) };
      });
      return { kind: 'schema', engine, mode, defs, schema, docs };
    }
    if (k === 1) {
      const replyTypes: Array<'text' | 'json' | 'html' | 'bytes' | 'redirect' | 'cookie' | 'header' | 'status' | 'error'> = [
        'json', 'json', 'json', 'text', 'html', 'bytes', 'redirect', 'cookie', 'header', 'status', 'error'
      ];
      const routes = [
        { method: r.pick(['GET', 'POST', 'PUT', 'DELETE']), path: '/p/:id', reply: r.pick(replyTypes) },
        { method: 'GET', path: '/w/*', reply: r.pick(replyTypes) },
        { method: 'GET', path: '/h', reply: r.pick(replyTypes) }
      ];
      const reqs = Array.from({ length: r.int(1, 5) }, () => ({
        method: r.pick(['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']),
        path: r.pick([
          '/p/1?a=1&b=2',
          '/p/%41?a=%41',
          '/p/a%2Fb?a=x%2Fy',
          '/p/%E0%BA%A5?a=%E0%BA%A5&%E0%BA%A5=1',
          '/p/a+b?a=hello+world&k+1=v+2',
          '/p/1?a=1&a=2&a=%41',
          '/p/bad%2?a=1%2&b=%ZZ',
          '/h?a=%&b=%E0%BA',
          '/w/a%2Fb/%E0%BA%A5',
          '/u/%41',
          '/sub/item/%E0%BA%A5',
          '/nope'
        ])
      }));
      return { kind: 'routing', routes, useRouter: r.bool(0.6), dupParam: r.bool(0.5), reqs };
    }
    if (k === 2) {
      const auth = r.pick<'none' | 'jwt' | 'basic'>(['none', 'jwt', 'basic']);
      const reqs = Array.from({ length: r.int(2, 5) }, () => {
        const hdrs: Record<string, string> = {};
        if (r.bool(0.6)) hdrs.origin = r.pick(['https://app.example.com', 'https://evil.test']);
        if (r.bool(0.5)) hdrs['accept-encoding'] = 'gzip';
        if (auth === 'jwt' && r.bool(0.8)) {
          hdrs.authorization = r.pick(['JWT_TOKEN', 'JWT_WRONG_ROLE', 'JWT_EXPIRED', 'JWT_BAD_SIG']);
        }
        if (auth === 'basic' && r.bool(0.8)) {
          hdrs.authorization = 'Basic ' + Buffer.from(r.pick(['admin:pass', 'admin:wrong', 'other:pass'])).toString('base64');
        }
        if (r.bool(0.3)) hdrs['idempotency-key'] = `ik-${r.int(1, 2)}`;
        return {
          method: r.pick(['GET', 'POST', 'OPTIONS']),
          path: r.pick(['/open', '/admin', '/act', '/missing']),
          headers: hdrs,
          body: r.pick(['', 'hello', '{"x":1}'])
        };
      });
      return {
        kind: 'middleware',
        cors: r.bool(0.6),
        securityHeaders: r.bool(0.7),
        compress: r.bool(0.5),
        etag: r.bool(0.5),
        csrf: r.bool(0.5),
        rateLimit: r.bool(0.4),
        idempotency: r.bool(0.4),
        auth,
        role: r.bool(0.5),
        reqs
      };
    }
    return {
      kind: 'body',
      reader: r.pick(['req.text', 'req.json', 'req.arrayBuffer', 'req.blob', 'req.formData', 'clone', 'jsonBody', 'rawBytes', 'rawText', 'upload']),
      payloadKind: r.pick(['json', 'bad-json', 'text', 'utf8-bom', 'form', 'form-valueless', 'multipart', 'empty', 'oversize']),
      maxBytes: r.pick([128, 1024, 4096]),
      salt: r.int(1, 10_000)
    };
  },
  async run(c, t) {
    if (c.kind === 'schema') return runSchema(c, t);
    if (c.kind === 'routing') return runRouting(c, t);
    if (c.kind === 'middleware') return runMiddleware(c, t);
    return runBody(c, t);
  }
};

export default area;
