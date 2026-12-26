/**
 * Random handlers on the native fast paths: a real server must answer like `app.fetch()`, and never end the process.
 * Each route also has a twin `/s0/:id` that is forced onto the slow path, and both get the same bytes.
 */
import type { Rng } from '../../prng.ts';
import { createRequire } from 'node:module';
import net from 'node:net';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { fail, sleep, text, type Area } from '../core.ts';
import { exchange, header, oneLine, type RawResponse } from '../net.ts';

const J = JSON.stringify;
/** Source fragments, because the engines choose a path by reading the source of the handler. `V` is free text. */
const STEPS: Record<string, (v: string) => string> = {
  status: () => `ctx.status(ctx.query.s ? Number(ctx.query.s) : 201);`,
  rawstatus: () => `ctx.status(ctx.query.v);`,
  header: (v) => `ctx.setHeader('x-a', ${J(v)});`,
  headername: () => `ctx.setHeader(ctx.query.v || 'x-n', 'v');`,
  headerquery: () => `ctx.setHeader('x-q', ctx.query.v || '');`,
  vary: () => `ctx.setHeader('Vary', 'Origin, Accept-Encoding');`,
  type: () => `ctx.setHeader('Content-Type', 'text/csv');`,
  otherjson: () => `ctx.json({ secret: 'SECRET' });`,
  othertext: () => `ctx.text('SECRET');`,
  otherredirect: () => `ctx.redirect('/SECRET');`,
  wait: () => `await sleep(2);`,
  tick: () => `await null;`,
  cookie: (v) => `ctx.setCookie('c', ${J(v)});`,
  // Changes the contexts of answered requests: a reused context would carry it into another reply
  late: () => `{ for (const o of DONE.splice(0)) { try { o.setHeader('set-cookie', 'late=LEAK'); o.setHeader('x-late', 'LEAK'); o.status(503); } catch {} } const me = ctx.valueOf(); setTimeout(() => DONE.push(me), 30); }`,
  mutbody: () => `if (ctx.body && typeof ctx.body === 'object') ctx.body.n = (Number(ctx.body.n) || 0) + 1;`
};
/** Values that no handler should return, as a mistake or from input makes them. The reply may be an error, but the process must live. */
const ODD: Record<string, string> = {
  infinity: 'Infinity', bigint: '10n', symbol: 'Symbol("s")', func: '(() => 1)', circular: '(() => { const o = {}; o.o = o; return o; })()',
  getter: '({ get a() { throw new Error("INTERNAL-DETAIL"); } })', tojson: '({ toJSON() { throw new Error("INTERNAL-DETAIL"); } })', tojsonundef: '({ toJSON() { return undefined; } })',
  tostring: '({ toString() { throw new Error("INTERNAL-DETAIL"); } })', nullproto: 'Object.create(null)', nested: '({ a: { b: [1n, Symbol("x")] } })',
  proxy: 'new Proxy({}, { get() { throw new Error("P"); }, ownKeys() { throw new Error("P"); }, getPrototypeOf() { throw new Error("P"); } })',
  thenget: '({ get then() { throw new Error("INTERNAL-DETAIL"); } })', thenthrow: '({ then() { throw new Error("INTERNAL-DETAIL"); } })', thennan: '({ then(a) { a(NaN); } })', thentwice: '({ then(a, b) { a("one"); a("two"); b(new Error("late")); } })', thennum: '({ then: 5 })',
  error: 'new Error("INTERNAL-DETAIL")', lone: '"\\ud800"', map: 'new Map([[1, 2]])', array: '[NaN, undefined, () => 1, Symbol("q")]', deep: '(() => { let o = {}; const r = o; for (let i = 0; i < 20000; i++) o = o.a = {}; return r; })()',
  detached: '(() => { const u = new Uint8Array(8); structuredClone(u.buffer, { transfer: [u.buffer] }); return u; })()', bigarray: 'new BigInt64Array(2)', view: 'new DataView(new ArrayBuffer(2))',
  resused: '(() => { const r = new Response("u"); r.text().catch(() => {}); return r; })()', reslocked: '(() => { const r = new Response("u"); r.body.getReader(); return r; })()', reserror: 'Response.error()', resfake: 'Object.create(Response.prototype)',
  streambad: 'new Response(new ReadableStream({ start(c) { c.enqueue(NaN); c.close(); } }))', streamthrow: 'new Response(new ReadableStream({ pull() { throw NaN; } }))', generator: '(function* () { yield NaN; yield 1n; })()', genthrow: '(function* () { yield "a"; throw NaN; })()', numobject: 'new Number(NaN)'
};
const ENDS: Record<string, (v: string) => string> = {
  nan: () => `return Number(ctx.query.none) * 2;`,
  nanasync: () => `await null; return NaN;`,
  negzero: () => `return -0;`,
  baddate: () => `return { d: new Date(NaN) };`,
  thrownan: () => `throw NaN;`,
  thrownull: () => `throw null;`,
  throwproxy: () => `throw (${ODD.proxy});`,
  statusnan: () => `ctx.status(NaN); return { a: 1 };`,
  ...Object.fromEntries(Object.entries(ODD).map(([k, v]) => [`odd-${k}`, () => `return (${v});`])),
  text: (v) => `return ctx.text(${J(v)});`,
  query: () => `return ctx.text(ctx.query.v);`,
  missing: () => `return ctx.text(ctx.query.nothing);`,
  queryall: () => `return ctx.json([ctx.queryAll('v'), ctx.queryAll('?v'), ctx.queryAll('a b'), ctx.queryAll('')]);`,
  number: () => `return ctx.text(5);`,
  nulltext: () => `return ctx.text(null);`,
  html: (v) => `return ctx.html(${J(v)});`,
  json: (v) => `return ctx.json({ v: ${J(v)}, q: ctx.query, p: ctx.params });`,
  undefjson: () => `return ctx.json(undefined);`,
  bigint: () => `return { n: 1n };`,
  bigjson: () => `return ctx.json({ n: 1n });`,
  object: (v) => `return { v: ${J(v)} };`,
  array: () => `return [1, null, undefined];`,
  string: (v) => `return ${J(v)};`,
  long: () => `return ctx.text('abc '.repeat(3000));`,
  none: () => `return undefined;`,
  nul: () => `return null;`,
  zero: () => `return 0;`,
  bool: () => `return false;`,
  bytes: () => `return ctx.bytes(new Uint8Array([1, 2, 255]));`,
  nullbytes: () => `return ctx.bytes(null);`,
  u8: () => `return new Uint8Array([1, 2, 255]);`,
  response: (v) => `return new Response(${J(v)}, { status: 202, headers: { 'x-own': '1' } });`,
  used: () => `return USED;`,
  stream: () => `return new Response(new ReadableStream({ async start(k) { k.enqueue(new Uint8Array([97])); await sleep(1); k.enqueue(new Uint8Array([98])); k.close(); } }));`,
  redirect: (v) => `return ctx.redirect('/x?' + encodeURIComponent(${J(v)}));`,
  headers: () => `return ctx.json({ r: ctx.req.headers.get('x-role'), c: ctx.req.headers.get('cookie') });`,
  getheader: () => `return ctx.json({ r: ctx.getHeader('x-role') });`,
  url: () => `return ctx.text(new URL(ctx.req.url).pathname + new URL(ctx.req.url).search);`,
  body: () => `return ctx.text('b=' + await ctx.rawText());`,
  bodybytes: () => `return ctx.text('n=' + (await ctx.rawBytes()).length);`,
  reqbody: () => `return ctx.text('b=' + await ctx.req.text());`,
  jsonbody: () => `return ctx.json({ got: await ctx.jsonBody() });`,
  throw: () => `throw new Error('INTERNAL-DETAIL');`,
  throwstatus: () => `throw Object.assign(new Error('nope'), { status: 409 });`,
  reject: () => `return Promise.reject(new Error('INTERNAL-DETAIL'));`,
  ip: () => `return ctx.text(ctx.ip);`,
  ctxbody: () => `return ctx.json({ b: ctx.body === undefined ? 'undef' : ctx.body, polluted: ({}).admin ?? null });`,
  echo: () => `return ctx.json({ b: ctx.body, p: ctx.params, q: ctx.query, a: ctx.getHeader('x-a'), h: ctx.getHeader('host') });`
};
/** What `status()` and `setHeader()` return is `ctx` itself. The check for the fast path must see where it goes. `~` is a gap. */
const SELVES: Record<string, string> = {
  status: `ctx.status(201)`, header: `ctx.setHeader('x-h', ')')`, both: `ctx.status(202)~.setHeader('x-h', \`${'${[1, 2].map((n) => (n + ")"))}'}\`)`,
  gap: `ctx~.~status(201)`, optional: `ctx?.status(201)`
};
const USES: Record<string, string> = {
  send: `return @~.send('ok');`, json: `return @~.json({ a: 1 });`, statement: `@;~return ctx.json(1);`, lines: `@\nreturn ctx.json(1)`, comma: `return @,~ctx.json(1);`,
  helper: `return helper(@);`, second: `return helper(@, 1);`, variable: `const c =~@; return helper(c);`, assigned: `let c; c =~@\nreturn helper(c)`, arrow: `const f = () => @; return helper(f());`,
  sequence: `const c = (1,~@); return helper(c);`, condition: `return helper(db.size ?~@ : ctx.status(400));`, logic: `return helper(db.size &&~@);`, element: `const [c] = [@]; return helper(c);`,
  object: `const { c } = { c: @ }; return helper(c);`, brackets: `return @['send']('ok');`, returned: `const f = () => { return @~}; return helper(f());`, template: 'const o = []; `${o.push(@)}`; return helper(o[0]);',
  spread: `return helper(...[@]);`, branch: `if (db.size) @; else ctx.status(400); return ctx.json(1);`, awaited: `const c = await @; return helper(c);`, map: `return [@].map((c) => helper(c))[0];`
};
const GAPS: Record<string, string> = { none: '', space: ' ', line: '\n  ', comment: ' // text;\n  ', block: ' /* ; */ ', lines: '\n  // text;\n  ' };
/** Names of members that the fast path lacks, but that are not used of `ctx`, and the request itself */
const NAMES: Record<string, string> = {
  mapget: `return ctx.json(db.get(ctx.params.id) ?? null);`, mapset: `db.set('2', 1); return ctx.json(db.get('2'));`, user: `const user = { store: 1, signal: 2 }; /* send */ return ctx.json({ user, v: ctx.query.v });`,
  word: `return ctx.text('ctx.send(cookies) ' + ctx.query.v);`, signal: `return ctx.json(ctx.req.signal.aborted);`, request: `const r = ctx.req; return ctx.json([r.signal.aborted, r.method]);`,
  readheader: `return ctx.json(ctx.req.headers.get('x-role'));`, escaped: `return ct\\u0078.send('ok');`, method: `const { status } = ctx; return helper(status.call(ctx, 201));`
};
const HANDS = Object.keys(SELVES).flatMap((s) => Object.keys(USES).flatMap((u) => Object.keys(GAPS).map((g) => `hand-${s}-${u}-${g}`)));
const endOf = (x: Route): string => {
  const [kind, s, u, g] = x.end.split('-');
  if (kind === 'hand') return (USES[u!] ?? USES.send!).replace('@', () => SELVES[s!] ?? SELVES.status!).replaceAll('~', () => GAPS[g!] ?? '');
  return kind === 'name' ? NAMES[s!] ?? NAMES.user! : (ENDS[x.end] ?? ENDS.text)!(x.v);
};
/** Input the developer got wrong: the wire answers with an error, `app.fetch()` may throw, so only safety is checked. */
const invalid = (x: Route, query: URLSearchParams): boolean => {
  const v = query.getAll('v').pop() ?? '';
  const status = x.steps.includes('status') && query.getAll('s').pop() ? Number(query.getAll('s').pop()) : 201;
  // A status without a body hides that the value cannot be sent
  if (/^big/.test(x.end) && [204, 205, 304].includes(status)) return true;
  return x.end === 'used' || /^(odd-|statusnan|throwproxy)/.test(x.end) || x.steps.includes('rawstatus') || !Number.isInteger(status) || status < 200 || status > 599
    || (x.steps.includes('headername') && v !== '' && !/^[\w!#$%&'*+.^`|~-]+$/.test(v))
    || (x.steps.includes('headerquery') && /[^\x20-\x7e]/.test(v))
    || (x.steps.some((s) => s === 'header' || s === 'cookie') && /[^\x20-\x7e]/.test(x.v));
};
/** The optional fields are not in old corpus cases. `schema` is the body schema, `res`, `ps` and `qs` the other schemas. */
interface Route { method: string; steps: string[]; end: string; v: string; compress: boolean; zero: boolean; schema?: string; res?: boolean; ps?: boolean; qs?: boolean; max?: number; mw?: string }
interface Req { route: number; method: string; query: string; body: string; headers: string[]; abort: boolean; shape?: string; chunk?: number; host?: string; ct?: string; extra?: string[]; seg?: string; pipe?: boolean; burst?: boolean }
/** `app`: what the whole app uses. With any of it uWebSockets.js has no fast path. */
interface Case { routes: Route[]; reqs: Req[]; app?: string }
const APPS = ['onerror', 'cors', 'onerror+cors', 'hook'];
const HEADERS: Record<string, [string, string]> = { role: ['x-role', 'a'], role2: ['x-role', 'b'], cookie: ['cookie', 'a=1'], cookie2: ['cookie', 'b=2'], gzip: ['accept-encoding', 'gzip'], br: ['accept-encoding', 'br, gzip;q=0.5'], json: ['content-type', 'application/json'], origin: ['origin', 'http://x'] };
const HOSTS: Record<string, string[]> = { local: ['localhost'], none: [], two: ['localhost', 'evil'], same: ['a', 'a'], port: ['a:80'], upper: ['A.b'], v6: ['[::1]'], badip: ['1.2.3.999'], slash: ['a/b'], at: ['u@a'], empty: [''], space: ['a b'], xn: ['xn--'], under: ['a_b'], bigport: ['a:99999'], pct: ['%61'] };
const TYPES: Record<string, string> = { json: 'application/json', charset: 'application/json; charset=utf-8', upper: 'APPLICATION/JSON', problem: 'application/problem+json', utf16: 'application/json;charset=utf-16', plain: 'text/plain', form: 'application/x-www-form-urlencoded', multi: 'multipart/form-data; boundary=x', list: 'application/json, x', suffix: '+json', empty: '' };
/** Unusual header lines, sent as latin1 */
const EXTRA: Record<string, string> = { xa: 'X-A: 1', xa2: 'X-A: 2', latin: 'X-A: \xe9', padded: 'X-A:  p ', blank: 'X-A:', tab: 'X-A: a\tb', proto: '__proto__: 1', ctor: 'constructor: c', dot: 'X.Y: 1', expect: 'Expect: 100-continue', encoded: 'Content-Encoding: gzip', fwd: 'X-Forwarded-Host: evil', close: 'Connection: close', long: `X-B: ${'b'.repeat(2000)}` };
const BODIES = ['{"a":1}', '{"v":"x"}', '{"a":1,"v":"ລາວ😀"}', '{', '', 'null', ' ', '[1]', '"s"', '{"a":"1"}', '{"a":1,"a":2}', '{"a":1e999}', ' \n{"a":2}\t ', '{"__proto__":{"admin":true},"a":1}', '{"\\u005f_proto__":{"admin":true}}', '{"constructor":{"prototype":{"admin":true}},"prototype":1}', '{"v":[{"__proto__":1}]}', '{"v":"\\ud800"}'];
/** Server-wide limit on a body */
const SERVER_MAX = 4096;

/** The same bytes go to a route and to its twin, so only the prefix `r` or `s` differs. */
const wire = (x: Route, q: Req, prefix: 'r' | 's', id?: number) => {
  const tag = id === undefined ? undefined : `id-${id}`;
  const esc = (s: string) => oneLine(s.toWellFormed()).replace(/[#?/"<>\\^`{|}]|[^\x21-\x7e]/gu, (ch) => encodeURIComponent(ch));
  const query = tag ? `id=${tag}&v=${tag}` : oneLine(q.query.toWellFormed()).replace(/[#"<>\\^`{|}]|[^\x21-\x7e]/gu, (ch) => encodeURIComponent(ch));
  const path = `/${prefix}${q.route}/${tag ?? (esc(q.seg ?? '') || '7')}${query ? '?' + query : ''}`;
  const hs = q.headers.map((h) => HEADERS[h]).filter(Boolean) as Array<[string, string]>;
  if (q.ct !== undefined && TYPES[q.ct] !== undefined) hs.push(['content-type', TYPES[q.ct]!]);
  if (tag) hs.push(['x-a', tag]);
  const hasBody = !['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(q.method);
  let body = Buffer.from(tag ? `{"a":${id},"v":"${tag}"}` : q.body.toWellFormed());
  const limit = x.schema && x.max !== undefined ? x.max : SERVER_MAX;
  if (q.shape === 'bom') body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]);
  else if (q.shape === 'badutf8' && x.max === undefined) { const at = body.indexOf('"') + 1; body = Buffer.concat([body.subarray(0, at), Buffer.from([0xff, 0xc0]), body.subarray(at)]); }
  else if (q.shape === 'limit' || q.shape === 'over') {
    const n = limit + (q.shape === 'over' ? 1 : 0);
    if (body.length > n) body = Buffer.from(n > 1 ? '{}' : '');
    body = Buffer.concat([body, Buffer.alloc(n - body.length, 0x20)]);
  }
  // Only a byte order mark: harmless, and the engines do not agree whether that is an empty body
  if (!hasBody || /^\ufeff+$/.test(new TextDecoder('utf-8', { ignoreBOM: true }).decode(body))) body = Buffer.alloc(0);
  const hosts = HOSTS[q.host ?? 'local'] ?? HOSTS.local!;
  const lines = [`${q.method} ${path} HTTP/1.1`, ...hosts.map((h) => `Host: ${h}`), ...hs.map(([k, v]) => `${k}: ${v}`), ...(q.extra ?? []).map((e) => EXTRA[e]).filter(Boolean)];
  const chunk = hasBody && q.chunk && q.chunk > 0 ? Math.max(q.chunk, Math.ceil(body.length / 400)) : 0;
  const parts: Buffer[] = [];
  if (chunk) {
    lines.push('Transfer-Encoding: chunked');
    for (let i = 0; i < body.length; i += chunk) { const c = body.subarray(i, i + chunk); parts.push(Buffer.from(`${c.length.toString(16)}\r\n`), c, Buffer.from('\r\n')); }
    parts.push(Buffer.from('0\r\n\r\n'));
  } else {
    if (hasBody) lines.push(`Content-Length: ${body.length}`);
    parts.push(body);
  }
  return { path, hs, body, chunk, bytes: Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1'), ...parts]) };
};

const plain = (b: Buffer, enc: string | null | undefined): Buffer => { try { return enc === 'gzip' ? gunzipSync(b) : enc === 'br' ? brotliDecompressSync(b) : b; } catch { return Buffer.from('BROKEN ENCODING'); } };

/** What the two copies of a route must agree on. */
const answer = (a: RawResponse | undefined) => {
  if (!a) return { status: 0, headers: '', body: '' };
  const enc = header(a, 'content-encoding');
  let body = plain(a.body, enc).toString('latin1').replaceAll('\xef\xbb\xbf', '').replace(/\/s(\d)/g, '/r$1');
  // The stack of an error in development names the path it took
  if (a.status >= 400 && body.includes('"stack"')) { try { const j = JSON.parse(body); delete j.stack; body = J(j); } catch { /* not JSON */ } }
  const headers = a.headers.map(([k, v]) => `${k.toLowerCase()}: ${/^text\/plain/i.test(v) ? v.replace(/;\s*charset=utf-8/i, '') : v}`)
    // A reply without a body has no use for a type, and the fast path leaves it out
    .filter((h) => !h.startsWith('date:') && !h.startsWith('content-length:') && !([204, 205, 304].includes(a.status) && h.startsWith('content-type:'))).sort().join('\n');
  return { status: a.status, headers, body };
};

const compare = (engine: string, x: Route, sent: Buffer, fast: RawResponse | undefined, slow: RawResponse | undefined) => {
  const head = sent.toString('latin1');
  // Excluded on Bun: a host that is well-formed but makes no url (only the slow path makes one), and its own decoding of a broken escape in a path
  const host = /^host: ?(.*)\r$/im.exec(head)?.[1];
  if ((engine === 'bun' && host !== undefined && (/[@?#/\\]/.test(host) || !URL.canParse(`http://${host}/`))) || (/%(?![0-9a-f]{2})|%[89a-f]/i.test(head.split('\r\n', 1)[0]!) && typeof (globalThis as any).Bun !== 'undefined')) return;
  const one = answer(fast);
  const two = answer(slow);
  // Excluded: a DELETE that never reads its body, so only the slow path counts the bytes
  if (x.method === 'DELETE' && two.status === 413) return;
  for (const k of ['status', 'headers', 'body'] as const) {
    // What an error keeps of the headers is checked by area 16
    if (k === 'headers' && one.status >= 500 && two.status >= 500) continue;
    if (one[k] !== two[k]) fail(`handler: fast path ${k} differs from the slow path (${x.schema ? 'body schema' : 'no schema'})`, { route: x, sent: sent.toString('latin1', 0, 300), fast: { ...one, body: one.body.slice(0, 200) }, slow: { ...two, body: two.body.slice(0, 200) } });
  }
  // `late` writes to requests that are answered already
  if (/LEAK/.test(one.headers) || one.status === 503) fail('handler: a late change reaches another reply', { route: x, sent: sent.toString('latin1', 0, 300), one });
};

const area: Area<Case> = {
  id: 6, name: 'handlers', title: 'Native fast paths (uWebSockets.js, Bun routes) answer like app.fetch()', engines: ['uws', 'uws', 'bun', 'http'],
  free: ['v', 'query', 'body', 'seg'],
  seeds: [
    ...Object.keys(ENDS).map((end): Case => ({ routes: [{ method: 'GET', steps: [], end, v: 'x', compress: false, zero: false }, { method: 'GET', steps: ['wait'], end, v: 'x', compress: true, zero: false }], reqs: [{ route: 0, method: 'GET', query: 'v=1', body: '', headers: ['role', 'role2', 'gzip'], abort: false }, { route: 1, method: 'GET', query: 'v=1', body: '', headers: ['gzip'], abort: false }] })),
    ...Object.keys(STEPS).map((s): Case => ({ routes: [{ method: 'GET', steps: [s], end: 'text', v: 'x', compress: false, zero: false }, { method: 'DELETE', steps: [s, 'wait'], end: 'body', v: 'x', compress: false, zero: false }], reqs: [{ route: 0, method: 'GET', query: 'v=200%20OK%0d%0aX-Evil:1', body: '', headers: ['role'], abort: false }, { route: 1, method: 'DELETE', query: '', body: 'hello', headers: [], abort: false }] })),
    { routes: [{ method: 'GET', steps: ['wait'], end: 'stream', v: 'x', compress: false, zero: false }], reqs: [{ route: 0, method: 'GET', query: '', body: '', headers: [], abort: true }, { route: 0, method: 'GET', query: '', body: '', headers: [], abort: false }] },
    ...['tb', 'tbopt', 'tbany', 'zod'].map((schema): Case => ({
      routes: [{ method: 'POST', steps: [], end: 'ctxbody', v: 'x', compress: false, zero: false, schema, max: 40 }, { method: 'PUT', steps: ['late', 'wait', 'mutbody'], end: 'echo', v: 'x', compress: false, zero: false, schema }],
      reqs: [
        ...BODIES.map((body, i) => ({ route: i % 2, method: i % 2 ? 'PUT' : 'POST', query: 'v=1', body, headers: [], abort: false, ct: 'json' })),
        ...['bom', 'badutf8', 'limit', 'over'].map((shape) => ({ route: 0, method: 'POST', query: '', body: '{"a":1}', headers: [], abort: false, ct: 'json', shape, chunk: shape === 'bom' ? 1 : 0 })),
        ...Object.keys(TYPES).map((ct) => ({ route: 0, method: 'POST', query: '', body: '{"a":1}', headers: [], abort: false, ct })),
        ...Object.keys(HOSTS).map((host) => ({ route: 1, method: 'PUT', query: '', body: '{"a":1}', headers: [], abort: false, ct: 'json', host, pipe: true })),
        ...Object.keys(EXTRA).map((e) => ({ route: 1, method: 'PUT', query: '', body: '', headers: ['json'], abort: false, extra: [e, 'xa'], seg: '%41%2F%zz' })),
        { route: 1, method: 'PUT', query: '', body: '', headers: [], abort: false, ct: 'json', burst: true }
      ]
    })),
    ...[...Object.keys(USES).flatMap((u) => ['none', 'lines'].map((g) => `hand-status-${u}-${g}`)), ...Object.keys(NAMES).map((n) => `name-${n}`)].map((end): Case => ({ routes: [{ method: 'GET', steps: [], end, v: 'x', compress: false, zero: false }], reqs: [{ route: 0, method: 'GET', query: 'v=1', body: '', headers: ['role'], abort: false, seg: '1' }] })),
    // A url parser reads these as another path
    ...(['query', 'throwstatus', 'url'] as const).map((end): Case => ({
      routes: ['GET', 'DELETE', 'POST'].map((method) => ({ method, steps: [], end, v: 'x', compress: false, zero: false })),
      reqs: ['.', '..', '%2E', '.%2e', '%2e%2E', '...', '.a', '%2e%2e%2f'].flatMap((seg) => ['GET', 'HEAD', 'DELETE', 'POST', 'OPTIONS'].map((method) => ({ route: ['GET', 'DELETE', 'POST'].indexOf(method) + (method === 'HEAD' || method === 'OPTIONS' ? 1 : 0), method, query: 'v=1', body: '', headers: [], abort: false, seg })))
    })),
    ...APPS.map((app): Case => ({
      app, routes: [{ method: 'POST', steps: [], end: 'jsonbody', v: 'x', compress: false, zero: false }, { method: 'GET', steps: ['cookie'], end: 'headers', v: 'x', compress: false, zero: false }, { method: 'POST', steps: [], end: 'throwstatus', v: 'x', compress: false, zero: false, schema: 'tb' }],
      reqs: [...['{"a":1}', '{', ''].map((body) => ({ route: 0, method: 'POST', query: '', body, headers: ['origin'], abort: false, ct: 'json' })), { route: 1, method: 'GET', query: 'v=1', body: '', headers: ['origin', 'role'], abort: false }, { route: 1, method: 'OPTIONS', query: '', body: '', headers: ['origin'], abort: false }, { route: 2, method: 'POST', query: '', body: '{"a":1}', headers: ['origin'], abort: false, ct: 'json' }]
    })),
    ...[{ res: true }, { ps: true }, { qs: true }, { compress: true }, { mw: 'pass' }, { mw: 'after' }].map((more): Case => ({
      routes: [{ method: 'POST', steps: [], end: 'echo', v: 'x', compress: false, zero: false, schema: 'tb', ...more }],
      reqs: [{ route: 0, method: 'POST', query: 'v=123456', body: '{"a":1,"v":"x"}', headers: ['gzip'], abort: false, ct: 'json', seg: 'abcdef' }, { route: 0, method: 'POST', query: 'v=1', body: '{"a":1}', headers: [], abort: false, ct: 'json' }]
    }))
  ],
  gen(r: Rng) {
    const routes = Array.from({ length: r.int(1, 4) }, (): Route => {
      const x: Route = { method: r.pick(['GET', 'GET', 'POST', 'DELETE', 'PUT', 'PATCH']), steps: Array.from({ length: r.pick([0, 0, 1, 1, 2, 3]) }, () => r.pick(Object.keys(STEPS))), end: r.pick(Object.keys(ENDS)), v: text(r, 20), compress: r.bool(0.2), zero: false };
      if (r.bool(0.5)) {
        // Mostly what the fast path takes: a body schema alone and a handler that keeps `ctx`
        Object.assign(x, { method: r.pick(['POST', 'POST', 'PUT', 'PATCH']), schema: r.pick(['tb', 'tb', 'tbopt', 'tbany', 'zod']), compress: r.bool(0.08) });
        if (r.bool(0.7)) x.steps = r.bool(0.6) ? [] : [r.pick(['late', 'mutbody', 'wait', 'header', 'headerquery', 'status', 'tick'])];
        if (r.bool(0.7)) x.end = r.pick(['ctxbody', 'ctxbody', 'echo', 'text', 'query', 'object', 'throwstatus']);
        if (r.bool(0.3)) x.max = r.pick([0, 7, 16, 40, 100]);
      }
      if (r.bool(0.1)) x.end = r.pick(Object.keys(ENDS).filter((e) => /^(odd|nan|throw)/.test(e)));
      if (r.bool(0.15)) x.end = r.bool(0.75) ? r.pick(HANDS) : `name-${r.pick(Object.keys(NAMES))}`;
      if (r.bool(0.08)) x.res = true;
      if (r.bool(0.08)) x.ps = true;
      if (r.bool(0.08)) x.qs = true;
      if (r.bool(0.15)) x.mw = r.pick(['pass', 'after']);
      return x;
    });
    return { ...(r.bool(0.2) ? { app: r.pick(APPS) } : {}), routes, reqs: Array.from({ length: r.int(1, 8) }, () => {
      const route = r.int(0, routes.length - 1);
      const x = routes[route]!;
      const q: Req = { route, method: r.bool(0.88) ? x.method : r.pick(['HEAD', 'OPTIONS', 'GET', 'POST', 'PUT', 'TRACE']), query: r.bool(x.schema ? 0.6 : 0.1) ? '' : r.pick(['', 'v=', 'v=%0d%0aX-Evil:1', 'v=a:%20b', 'v=200%20OK%0d%0aX-Evil:1', 'v=99', 'v=1000', 's=204', 's=304', 's=999', 's=100', 'v&v=2', '__proto__=1&v=%zz', 'v=+%2B', 'v=1&v&v=a+b&v=%41', '?v=1&v=%ff&&=2', 'a+b=1&a%20b=2&v=%zz&%76=3', `v=${encodeURIComponent(text(r).toWellFormed())}`, text(r)]), body: r.bool(x.schema ? 0.85 : 0.5) ? r.pick(BODIES) : text(r), headers: Object.keys(HEADERS).filter((h) => r.bool(x.schema && h === 'json' ? 0.03 : 0.15)), abort: r.bool(0.05) };
      if (x.schema ? r.bool(0.95) : r.bool(0.15)) q.ct = r.bool(0.8) ? 'json' : r.pick(Object.keys(TYPES));
      if (r.bool(0.25)) q.shape = r.pick(['bom', 'badutf8', 'limit', 'over']);
      if (r.bool(0.15)) q.chunk = r.pick([1, 2, 7, 1000]);
      if (r.bool(0.1)) q.host = r.pick(Object.keys(HOSTS));
      if (r.bool(0.12)) q.extra = Array.from({ length: r.int(1, 2) }, () => r.pick(Object.keys(EXTRA)));
      if (r.bool(0.12)) q.seg = r.pick(['..', '%2e', '.%2E', '%41', '%2F', '%zz', '%00', '%E0%A4', '%', 'a+b', '__proto__', 'abcdefgh', text(r)]);
      if (r.bool(0.12)) q.pipe = true;
      if (r.bool(0.03)) q.burst = true;
      return q;
    }) };
  },
  async run(c, t) {
    const lib = await t.lib();
    const { BareJS, compress, cors, Type } = lib;
    const db = new Map<string, unknown>([['1', { id: 1 }], ['7', 'seven']]);
    // Uses members that the fast path lacks
    const helper = (h: any) => { h.setCookie('hc', '1'); return h.send('from helper'); };
    let z: any;
    try { z = createRequire(join(t.root, 'package.json'))('zod'); z = z.z ?? z; } catch { z = undefined; }
    const shape = () => ({ a: Type.Optional(Type.Number()), v: Type.Optional(Type.String()) });
    const BODY_SCHEMAS: Record<string, () => unknown> = {
      tb: () => Type.Object(shape()), tbopt: () => Type.Optional(Type.Object(shape())), tbany: () => Type.Any(),
      zod: () => z?.object({ a: z.number().optional(), v: z.string().optional() })
    };
    const schemasOf = (x: Route) => {
      const s: Record<string, unknown> = {};
      const body = x.schema ? BODY_SCHEMAS[x.schema]?.() : undefined;
      if (body) s.body = body;
      if (body && x.max !== undefined) s.maxBodySize = x.max;
      if (x.res) s.response = Type.Object({ v: Type.Optional(Type.String()) });
      if (x.ps) s.params = Type.Object({ id: Type.String({ maxLength: 5 }) });
      if (x.qs) s.query = Type.Object({ v: Type.Optional(Type.String({ maxLength: 4 })) });
      return Object.keys(s).length > 0 ? [s] : [];
    };
    const MW: Record<string, (ctx: any, next: any) => unknown> = { pass: (_, next) => next(), after: async (ctx, next) => { const out = await next(); ctx.setHeader('x-after', '1'); return out; } };
    const build = (twins: boolean) => {
      const app = new BareJS();
      if (c.app?.includes('onerror')) app.onError((e: any, ctx: any) => ctx.status(e?.status ?? 500).json({ failed: e?.status ?? 500 }));
      if (c.app?.includes('cors')) app.use(cors({ origin: 'http://x', credentials: true }));
      if (c.app === 'hook') app.onRequest(() => {});
      const used = new Response('once');
      used.body!.getReader();
      c.routes.forEach((x, i) => {
        const src = `${x.steps.map((s) => (STEPS[s] ?? STEPS.tick)!(x.v)).join(' ')} ${endOf(x)}`;
        const handler = () => new Function('sleep', 'USED', 'DONE', 'helper', 'db', `return ${/\bawait\b/.test(src) ? 'async ' : ''}(ctx) => { ${src} };`)(sleep, used, [], helper, db);
        const add = (prefix: string, h: unknown, more: unknown[]) => (app[x.method.toLowerCase()] ? app[x.method.toLowerCase()].bind(app) : app.get.bind(app))(`/${prefix}${i}/:id`, ...(x.compress ? [compress({ minSize: 100 })] : []), ...schemasOf(x), ...(x.mw && MW[x.mw] ? [MW[x.mw]] : []), ...more, h);
        add('r', handler(), []);
        if (!twins) return;
        // uWebSockets.js leaves the fast path when a handler hands `ctx` on, Bun routes when a middleware is added.
        // node:http gets both, so that a fast path of its own has neither way in.
        const inner = handler();
        const handsOn = new Function('run', 'return (ctx) => run(ctx);')(inner);
        add('s', t.engine === 'bun' ? inner : handsOn, t.engine === 'uws' ? [] : [(_: unknown, next: () => unknown) => next()]);
      });
      return app;
    };
    const real = build(true);
    const model = build(false);
    const seen: string[] = [];
    // Which copies are on the fast path. node:http has no list to ask.
    const table: any = t.engine === 'uws' ? real.buildUwsRoutes() : t.engine === 'bun' ? real.buildBunRoutes() : undefined;
    const isFast = (x: Route, path: string) => t.engine === 'uws' ? Boolean(table?.some((e: any) => e.method === x.method && e.path === path)) : Boolean(table?.[path]?.[x.method]);
    c.routes.forEach((x, i) => { if (table || t.engine !== 'http') seen.push(`pair:${t.engine}:${c.app ?? ''}:${x.schema ?? 'none'}:${isFast(x, `/r${i}/:id`) ? 'fast' : 'slow'}/${isFast(x, `/s${i}/:id`) ? 'fast' : 'slow'}`); });
    const port = await t.serve(real, { maxRequestBodySize: SERVER_MAX });
    for (let n = 0; n < c.reqs.length; n++) {
      const q = c.reqs[n]!;
      const x = c.routes[q.route];
      if (!x) continue;
      // Time for the `late` step to learn that the requests before this one are answered
      if (n > 0 && x.steps.includes('late')) await sleep(40);
      const { path, hs, body, chunk, bytes } = wire(x, q, 'r');
      if (q.abort) {
        await new Promise<void>((done) => { const s = net.connect(port, '127.0.0.1', () => { s.write(bytes); setTimeout(() => { s.resetAndDestroy(); done(); }, 1); }); s.on('error', () => done()); });
        await sleep(5);
        continue;
      }
      const developer = (y: Route, path: string) => invalid(y, new URL(path, 'http://a').searchParams);
      const send = (b: Buffer[], methods: string[]) => exchange(port, [Buffer.concat(b)], methods, { ms: 1500 });
      if (q.burst) {
        // At once, each with its own id
        const all = await Promise.all(Array.from({ length: 20 }, (_, id) => Promise.all((['r', 's'] as const).map((p) => send([wire(x, q, p, id).bytes], [q.method])))));
        if (!developer(x, wire(x, q, 'r', 0).path)) all.forEach(([a, b], id) => compare(t.engine, x, wire(x, q, 'r', id).bytes, a!.list[0], b!.list[0]));
        continue;
      }
      // Two requests in one packet, this one and the next
      const next = q.pipe ? c.reqs[n + 1] : undefined;
      const y = next && c.routes[next.route];
      if (next && y) {
        const [a, b] = [await send([bytes, wire(y, next, 'r').bytes], [q.method, next.method]), await send([wire(x, q, 's').bytes, wire(y, next, 's').bytes], [q.method, next.method])];
        const bad = developer(x, path) || developer(y, wire(y, next, 'r').path);
        if (!bad) {
          compare(t.engine, x, bytes, a.list[0], b.list[0]);
          // uWebSockets.js itself closes the connection when a request comes before the late reply to the one ahead of it.
          // The 413 for the body of a DELETE, which only the slow path counts, is not late.
          if (x.method !== 'DELETE' || b.list[0]?.status !== 413) compare(t.engine, y, wire(y, next, 'r').bytes, a.list[1], b.list[1]);
        }
        n++;
        continue;
      }
      const got = await send([bytes], [q.method]);
      const a = got.list[0];
      const label = `${x.end}`;
      // Every engine cuts a stream that fails, and uWS sends nothing for an error that cannot be read
      if (/^(odd-(stream|gen)|throwproxy)/.test(x.end) && !a?.complete) continue;
      // Bun closes the connection when the request body passes the limit while the reply is being sent
      if (x.end === 'stream' && q.shape === 'over' && !a?.complete) continue;
      if (!a) fail(got.data.length > 0 ? 'handler: answer is not valid HTTP' : 'handler: no answer', { route: x, path, data: got.data.toString('latin1', 0, 300) });
      if (!a!.complete) fail('handler: answer is cut', { route: x, path, headers: a!.headers });
      if (a!.headers.some(([k]) => /^x-evil$/i.test(k))) fail('handler: header injected through the query', { route: x, path, headers: a!.headers });
      const raw = a!.body.toString();
      if (raw.includes('INTERNAL-DETAIL') && a!.status === 500 && process.env.NODE_ENV === 'production') fail('handler: internal error text is sent', raw);
      if (raw.includes('SECRET') && x.steps.some((s) => s.startsWith('other')) && a!.status < 300) fail('handler: an unused reply is sent', { route: x, path, raw: raw.slice(0, 200) });
      if (developer(x, path)) continue;
      const twin = wire(x, q, 's');
      compare(t.engine, x, bytes, a, (await send([twin.bytes], [q.method])).list[0]);
      seen.push(`${x.schema ?? 'none'}:${q.shape ?? ''}:${a!.status}`);
      // `app.fetch()` gets no odd wire form: the address belongs to the connection, and the server reads the framing
      // Bun decodes a broken %-escape in its own way
      if (typeof (globalThis as any).Bun !== 'undefined' && /%(?![0-9a-f]{2})|%[89a-f]/i.test(path)) continue;
      if (q.method === 'TRACE' || (q.host ?? 'local') !== 'local' || q.extra?.length || body.length > SERVER_MAX || (chunk && body.length === 0)) continue;
      const headers = new Headers();
      for (const [k, v] of hs) headers.append(k, v);
      // `Headers` of Deno joins several cookie lines with a comma, as the Fetch standard says
      if (t.engine === 'deno' && hs.filter(([k]) => k === 'cookie').length > 1) continue;
      if (hs.filter(([k]) => k === 'cookie').length > 1) headers.set('cookie', hs.filter(([k]) => k === 'cookie').map(([, v]) => v).join('; '));
      // Bun and Node.js word unexpected statuses in their own way
      // A server has these two headers, and a body schema and handlers can read them
      headers.set('host', 'localhost');
      if (!['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(q.method)) headers.set(chunk ? 'transfer-encoding' : 'content-length', chunk ? 'chunked' : String(body.length));
      const m: Response = await model.fetch(new Request(`http://localhost${path}`, { method: q.method, headers, body: body && body.length > 0 ? body : undefined }), '127.0.0.1');
      const want = Buffer.from(await m.arrayBuffer().catch(() => new ArrayBuffer(0)));
      const one = { status: a!.status, body: plain(a!.body, header(a!, 'content-encoding')).toString('latin1') };
      const two = { status: m.status, body: plain(want, m.headers.get('content-encoding')).toString('latin1') };
      seen.push(`${label}:${x.steps.join('+')}:${one.status}`);
      if (one.status !== two.status) fail(`handler: status differs from app.fetch() (${label})`, { route: x, path, method: q.method, one, two });
      // The server adds a hint to its own 404, and what an error answer keeps is checked by area 16
      if (one.status >= 400) continue;
      // `Request.text()` drops a byte order mark, and both spellings are right
      for (const s of [one, two]) s.body = s.body.replaceAll('\xef\xbb\xbf', '');
      if (!x.v.isWellFormed() && /\xed[\xa0-\xbf]/.test(one.body)) fail('handler: text is sent as invalid UTF-8', { route: x, bytes: a!.body.toString('hex', 0, 40) });
      if (q.method !== 'HEAD' && ![204, 205, 304].includes(one.status) && one.body !== two.body) fail(`handler: body differs from app.fetch() (${label})`, { route: x, path, method: q.method, one: { ...one, body: one.body.slice(0, 200) }, two: { ...two, body: two.body.slice(0, 200) } });
      for (const k of ['x-a', 'x-own', 'location', 'content-type', 'vary', 'set-cookie']) {
        const norm = (v: string | null | undefined) => (v ?? '').toLowerCase().replace(/;\s*charset=utf-8/g, '').replace(/;\s*/g, ';').split(',').map((s) => s.trim()).filter((s, i, all) => k !== 'vary' || all.indexOf(s) === i).sort().join();
        const ours = a!.headers.filter(([n]) => n.toLowerCase() === k).map(([, v]) => v).join(', ');
        if (m.headers.get(k) !== null && norm(ours) !== norm(m.headers.get(k)) && !(k === 'content-type' && (q.method === 'HEAD' || [204, 205, 304].includes(one.status)))) fail(`handler: header ${k} differs from app.fetch() (${label})`, { route: x, path, method: q.method, ours, theirs: m.headers.get(k), status: one.status });
      }
    }
    const ok = await exchange(port, ['GET /none HTTP/1.1\r\nHost: localhost\r\n\r\n'], ['GET']);
    if (ok.list[0]?.status !== 404) fail('handler: server stops answering', { data: ok.data.toString().slice(0, 100) });
    return seen;
  }
};
export default area;
