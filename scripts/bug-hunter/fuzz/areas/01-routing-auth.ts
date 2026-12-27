/** Routing, access checks, CORS and CSRF: nobody gets a protected answer without the right token. */
import type { Rng } from '../../prng.ts';
import { fail, text, type Area } from '../core.ts';
import { exchange, headerSafe, oneLine, rawRequest } from '../net.ts';

type Style = 'mw' | 'use' | 'group' | 'sub' | 'subhook' | 'nested' | 'pathcheck' | 'macro' | 'array' | 'derive-throw' | 'late-hook' | 'open';
interface Req { method: string; path: string; token: boolean }
interface RouteCase { kind: 'route'; app: 'bare' | 'edge'; net: boolean; routes: Array<{ style: Style; pattern: string; method: string }>; reqs: Req[] }
interface CorsCase { kind: 'cors'; app: 'bare' | 'edge'; rule: 'string' | 'list' | 'regex' | 'fn' | 'async' | 'async-throw'; credentials: boolean; ret: 'json' | 'response' | 'shared'; origins: string[]; method: string }
interface CsrfCase { kind: 'csrf'; app: 'bare' | 'edge'; headers: Array<{ name: string; value: string }>; method: string; trust: boolean; list: boolean }
type Case = RouteCase | CorsCase | CsrfCase;

const SEGMENTS = ['admin', 'secret', 'v1', ':id', ':name{[^.]+}', ':n{[0-9]+}', ':opt?', '*', 'things:archive', 'a-b', 'ລາວ', ':id', 'x.y'];
const STYLES: Style[] = ['mw', 'use', 'group', 'sub', 'subhook', 'nested', 'pathcheck', 'macro', 'array', 'derive-throw', 'late-hook', 'open'];
const GOOD = 'https://ok.test';
const ORIGINS = [GOOD, 'https://evil.test', 'https://ok.test.evil.test', 'https://ok.test:444', 'http://ok.test', 'null', 'https://OK.test', 'https://ok.test/', 'https://evil.test#https://ok.test', 'http://localhost'];

const fill = (r: Rng, pattern: string): string => pattern.split('/').map((s) =>
  s.startsWith(':') ? (s.endsWith('?') && r.bool(0.3) ? '' : r.pick(['7', 'bob', '%2e%2e%2fetc', 'a%2Eb', '1%2f2', '..;', '%2e', 'a%20b', 'constructor', text(r)])) : s === '*' ? r.pick(['a/b', 'x', '', 'a%2fb', '..%2fx']) : s).join('/');
const twist = (r: Rng, p: string): string => {
  const segs = p.split('/');
  const i = r.int(1, Math.max(1, segs.length - 1));
  const s = segs[i] ?? '';
  switch (r.int(0, 9)) {
    case 0: segs[i] = s.length > 0 ? `%${s.charCodeAt(0).toString(16)}${s.slice(1)}` : s; break;
    case 1: segs.splice(i, 0, r.pick(['', '.', '..', '%2e', 'x/..', '%2f'])); break;
    case 2: segs.push(''); break;
    case 3: segs[i] = s.toUpperCase(); break;
    case 4: return p.replace(/\/(?=[^/]*$)/, r.pick(['%2f', '%2F', '\\', '%5c', ';/']));
    case 5: return p + r.pick(['?', '?a=1', '#x', '%20', '%00', ';x=1', '.', '/.', '//']);
  }
  return segs.join('/');
};

const routes = async (c: RouteCase, t: any): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { BareEdge } = await t.lib('edge');
  const App = c.app === 'edge' ? BareEdge : BareJS;
  const ok = (ctx: any) => ctx.req.headers.get('x-tok') === 'good';
  const guard = (ctx: any, next: any) => (ok(ctx) ? next() : new Response('no', { status: 401 }));
  const seen: string[] = [];
  const handler = (i: number, r: any) => (ctx: any) => ({ route: `R${i}-${r.style}`, params: { ...ctx.params } });
  const app = new App();
  let late = false;
  const add = (to: any, r: any, i: number, path: string, ...mws: any[]) => to[r.method.toLowerCase()](path, ...mws, handler(i, r));
  // `app.use()` guards what is registered after it, so open routes come first
  const order = c.routes.map((r, i) => ({ r, i })).sort((a, b) => Number(a.r.style === 'use') - Number(b.r.style === 'use'));
  const built = new Set<number>();
  let used = false;
  for (const { r, i } of order) {
    const path = r.pattern;
    try {
      if (r.style === 'open') add(app, r, i, path);
      else if (r.style === 'mw') add(app, r, i, path, guard);
      else if (r.style === 'array') add(app, r, i, path, [guard]);
      else if (r.style === 'use') { if (!used) app.use(guard); used = true; add(app, r, i, path); }
      else if (r.style === 'group') app.group('/grp', guard, (g: any) => { add(g, r, i, path); });
      else if (r.style === 'sub') { const s = new App(); s.use(guard); add(s, r, i, path); app.route('/sub', s); }
      else if (r.style === 'subhook' || r.style === 'nested') {
        const s = new App();
        s.onRequest((x: any) => { if ((x.req ?? x).headers.get('x-tok') !== 'good') { if (c.app === 'edge') throw Object.assign(new Error('no'), { status: 401 }); return new Response('no', { status: 401 }); } });
        add(s, r, i, path);
        if (r.style === 'nested') { const mid = new App(); mid.route('/in', s); app.route('/mid', mid); } else app.route('/hook', s);
      } else if (r.style === 'pathcheck') { app.use((ctx: any, next: any) => (new URL(ctx.req.url).pathname.startsWith('/staff') ? guard(ctx, next) : next())); add(app, r, i, '/staff' + path); }
      else if (r.style === 'macro') { if (c.app === 'edge') continue; app.macro({ auth: { beforeHandle: (ctx: any) => (ok(ctx) ? undefined : new Response('no', { status: 401 })) } }); app[r.method.toLowerCase()](path, { auth: true }, handler(i, r)); }
      else if (r.style === 'derive-throw') { if (c.app === 'edge') continue; const s = new App(); s.derive((ctx: any) => { if (!ok(ctx)) throw Object.assign(new Error('no'), { status: 401 }); return {}; }); add(s, r, i, path); app.route('/drv', s); }
      else { late = true; add(app, r, i, path); }
      built.add(i);
    } catch (e: any) {
      // Refusing a wrong setup at startup is safe
      seen.push(`refused:${r.style}`);
    }
  }
  const port = c.net && c.app === 'bare' ? await t.serve(app) : 0;
  if (late) app.onRequest((x: any) => { if ((x.req ?? x).headers.get('x-tok') !== 'good') { if (c.app === 'edge') throw Object.assign(new Error('no'), { status: 401 }); return new Response('no', { status: 401 }); } });
  for (const q of c.reqs) {
    const path = '/' + oneLine(q.path).replace(/^\//, '');
    let body: string;
    let status: number;
    if (port) {
      const x = await exchange(port, [rawRequest(q.method, path, q.token ? [['x-tok', 'good']] : [])], [q.method]);
      if (!x.list[0]) { seen.push('no-answer'); continue; }
      status = x.list[0].status;
      body = x.list[0].body.toString();
    } else {
      let req: Request;
      try { req = new Request(`http://localhost${path}`, { method: q.method, headers: q.token ? { 'x-tok': 'good' } : {} }); } catch { continue; }
      const res = await app.fetch(req);
      status = res.status;
      body = await res.text();
    }
    const m = /"route":"R(\d+)-([\w-]+)"/.exec(body);
    seen.push(`${status}:${m?.[2] ?? '-'}:${c.app}:${port > 0}`);
    if (late && !q.token && status < 400) fail('access: hook added after listen() is skipped', { path, status, body });
    if (!m) continue;
    if (!q.token && m[2] === 'pathcheck') fail(`access: a path check in middleware is skipped (${/^\/\//.test(path) ? 'double slash' : 'other spelling'}) on ${c.app}`, { path, method: q.method, status, body });
    if (!q.token && m[2] !== 'open') fail(`access: ${m[2]} guard bypassed on ${c.app}`, { path, method: q.method, status, body });
    const params = JSON.parse(body).params ?? {};
    const pattern = c.routes[Number(m[1])]!.pattern;
    for (const [, name, re] of pattern.matchAll(/:(\w+)(?:\{([^}]+)\})?(\??)/g)) {
      const v = params[name!];
      if (re && !new RegExp(`^(?:${re})$`).test(v)) fail(`routing: parameter does not match its pattern on ${c.app}`, { path, pattern, params });
    }
    for (const seg of pattern.split('/')) {
      if (/^:\w+$/.test(seg) && !params[seg.slice(1)]) fail(`routing: parameter without a value on ${c.app}`, { path, pattern, params });
    }
  }
  return seen;
};

const corsRun = async (c: CorsCase, t: any): Promise<string[]> => {
  const main = await t.lib();
  const edge = await t.lib('edge');
  const M = c.app === 'edge' ? edge : main;
  const app = new (c.app === 'edge' ? edge.BareEdge : main.BareJS)();
  const origin: any = {
    string: GOOD, list: [GOOD, 'https://two.test'], regex: /^https:\/\/ok\.test$/g, fn: (o: string) => o === GOOD,
    async: async (o: string) => o === GOOD, 'async-throw': async () => { throw new Error('db down'); }
  }[c.rule];
  const allowed = (o: string) => c.rule !== 'async-throw' && (o === GOOD || (c.rule === 'list' && o === 'https://two.test'));
  app.use(M.cors({ origin, credentials: c.credentials }));
  const shared = new Response(null, { status: 204 });
  app.all?.('/x', () => (c.ret === 'json' ? { a: 1 } : c.ret === 'shared' ? shared : new Response('x')));
  if (!app.all) for (const m of ['get', 'post', 'options']) app[m]('/x', () => (c.ret === 'json' ? { a: 1 } : c.ret === 'shared' ? shared : new Response('x')));
  const seen: string[] = [];
  for (const raw of c.origins) {
    const o = headerSafe(raw).replace(/[^\x20-\x7e]/g, '');
    const res: Response = await app.fetch(new Request('http://localhost/x', { method: c.method, headers: o ? { origin: o } : {} }));
    const acao = res.headers.get('access-control-allow-origin');
    const creds = res.headers.get('access-control-allow-credentials');
    seen.push(`cors:${c.rule}:${res.status}:${acao === null}`);
    if (o && !allowed(o) && (acao === o || acao === '*' || acao?.includes(',') || (acao === null && creds === 'true'))) fail(`cors: origin that is not allowed gets access (${c.rule})`, { origin: o, acao, creds, app: c.app });
    if (acao !== null && acao !== '*' && !/origin/i.test(res.headers.get('vary') ?? '')) fail('cors: answer for one origin has no Vary: Origin', { origin: o, acao, vary: res.headers.get('vary') });
    if (o === GOOD && c.rule !== 'async' && c.rule !== 'async-throw' && res.status < 500 && acao !== GOOD) fail('cors: allowed origin is refused', { rule: c.rule, acao, ret: c.ret, app: c.app });
  }
  return seen;
};

const csrfRun = async (c: CsrfCase, t: any): Promise<string[]> => {
  const main = await t.lib();
  const edge = await t.lib('edge');
  const app = new (c.app === 'edge' ? edge.BareEdge : main.BareJS)();
  if (c.trust) app.trustProxy(['10.0.0.1']);
  app.use(main.csrf ? (c.app === 'edge' ? edge.csrf : main.csrf)(c.list ? { allowedOrigins: [GOOD] } : {}) : undefined);
  let ran = false;
  for (const m of ['post', 'put', 'delete', 'patch']) app[m]('/x', () => { ran = true; return 'done'; });
  const headers = new Headers();
  for (const h of c.headers) { try { headers.append(h.name, headerSafe(h.value)); } catch {} }
  const method = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(c.method) ? c.method : 'POST';
  // The peer is not a trusted proxy, so forwarded headers must not help
  const request = new Request('http://localhost/x', { method, headers });
  // A `Request` of Deno drops an empty value next to another one
  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  await app.fetch(request, c.app === 'edge' ? { ip: '203.0.113.5' } : '203.0.113.5');
  let source = origin;
  if (!source && referer) { try { source = new URL(referer).origin; } catch { source = 'invalid'; } }
  let host = 'http://localhost';
  try { host = new URL(`http://${headers.get('host') ?? 'localhost'}`).origin; } catch {}
  const fine = source === host || source === 'http://localhost' || (c.list && source === GOOD) || (!source && request.headers.get('sec-fetch-site') === 'same-origin');
  if (ran && !fine) fail('csrf: request from another site reached the handler', { headers: [...headers], method, app: c.app });
  if (!ran && source === 'http://localhost' && !headers.has('host') && !headers.has('sec-fetch-site')) fail('csrf: same-origin request is refused', { headers: [...headers], app: c.app });
  return [`csrf:${ran}:${source === null}:${c.list}`];
};

const area: Area<Case> = {
  id: 1, name: 'routing-auth', title: 'Routing, access checks, CORS and CSRF', engines: ['bun', 'http', 'uws'],
  free: ['path', 'origins', 'value'],
  seeds: [
    { kind: 'route', app: 'bare', net: true, routes: STYLES.filter((s) => s !== 'late-hook').map((style) => ({ style, pattern: `/${style}/:id`, method: 'GET' })), reqs: ['/mw/1', '/array/1', '/grp/group/1', '/sub/sub/1', '/hook/subhook/1', '/mid/in/nested/1', '/staff/pathcheck/1', '/%73taff/pathcheck/1', '/open/1', '/macro/1'].map((path) => ({ method: 'GET', path, token: false })) },
    { kind: 'route', app: 'edge', net: false, routes: STYLES.map((style) => ({ style, pattern: `/${style}/:id`, method: 'GET' })), reqs: ['/mw/1', '/grp/group/1', '/sub/sub/1', '/hook/subhook/1', '/mid/in/nested/1', '/staff/pathcheck/1'].map((path) => ({ method: 'GET', path, token: false })) },
    { kind: 'route', app: 'bare', net: true, routes: [{ style: 'late-hook', pattern: '/x', method: 'GET' }], reqs: [{ method: 'GET', path: '/x', token: false }] },
    { kind: 'route', app: 'bare', net: true, routes: [{ style: 'open', pattern: '/f/:name{[^.]+}', method: 'GET' }, { style: 'open', pattern: '/things:archive/:id', method: 'GET' }], reqs: [{ method: 'GET', path: '/f/%2e%2e%2fetc', token: true }, { method: 'GET', path: '/things:archive/7', token: true }] },
    // Many first segments: the compiled router goes through a `switch` then, and two of them end in a wildcard
    { kind: 'route', app: 'bare', net: true, routes: [...'abcdefg'].map((x) => ({ style: 'open' as const, pattern: `/${x}/:id`, method: 'GET' })).concat([{ style: 'open', pattern: '/files/*', method: 'GET' }, { style: 'open', pattern: '/upload/*', method: 'POST' }]), reqs: [{ method: 'GET', path: '/files/x/y', token: false }, { method: 'POST', path: '/upload/x', token: false }, { method: 'GET', path: '/c/1', token: false }] },
    { kind: 'cors', app: 'bare', rule: 'list', credentials: true, ret: 'json', origins: ORIGINS, method: 'GET' },
    { kind: 'cors', app: 'edge', rule: 'async', credentials: true, ret: 'response', origins: ORIGINS, method: 'GET' },
    { kind: 'csrf', app: 'bare', headers: [{ name: 'origin', value: 'https://evil.test' }, { name: 'cookie', value: 'sid=1' }], method: 'POST', trust: true, list: false }
  ],
  gen(r) {
    const app = r.bool(0.7) ? 'bare' as const : 'edge' as const;
    const kind = r.int(0, 9);
    if (kind === 0) return { kind: 'cors', app, rule: r.pick(['string', 'list', 'regex', 'fn', 'async', 'async-throw'] as const), credentials: r.bool(), ret: r.pick(['json', 'response', 'shared'] as const), origins: Array.from({ length: r.int(1, 5) }, () => (r.bool(0.8) ? r.pick(ORIGINS) : text(r))), method: r.pick(['GET', 'OPTIONS', 'POST']) };
    if (kind === 1) {
      const headers = Array.from({ length: r.int(0, 5) }, () => { const k = r.pick(['origin', 'referer', 'host', 'x-forwarded-host', 'x-forwarded-proto', 'sec-fetch-site', 'x-forwarded-for', 'cookie']); return { name: k, value: k === 'sec-fetch-site' ? r.pick(['cross-site', 'same-origin', 'same-site', 'none', 'x']) : k.endsWith('host') ? r.pick(['evil.test', 'localhost', 'ok.test', 'evil.test, localhost']) : r.bool(0.9) ? r.pick(ORIGINS) : text(r) }; });
      return { kind: 'csrf', app, headers, method: r.pick(['POST', 'PUT', 'DELETE', 'PATCH']), trust: r.bool(), list: r.bool() };
    }
    const routesOf = Array.from({ length: r.int(1, 6) }, () => ({ style: r.pick(STYLES), pattern: '/' + Array.from({ length: r.int(1, 4) }, () => r.pick(SEGMENTS)).join('/').replace(/\*\/.*/, '*').replace(/:opt\?\/.*/, ':opt?'), method: r.pick(['GET', 'GET', 'POST', 'DELETE']) }));
    const prefix: Record<string, string> = { group: '/grp', sub: '/sub', subhook: '/hook', nested: '/mid/in', pathcheck: '/staff', 'derive-throw': '/drv' };
    const reqs = Array.from({ length: r.int(1, 12) }, () => {
      const x = r.pick(routesOf);
      const plain = (prefix[x.style] ?? '') + fill(r, x.pattern);
      return { method: r.bool(0.8) ? x.method : r.pick(['HEAD', 'GET', 'POST', 'OPTIONS']), path: r.bool(0.7) ? twist(r, plain) : plain, token: r.bool(0.25) };
    });
    return { kind: 'route', app, net: r.bool(0.6), routes: routesOf, reqs };
  },
  run: (c, t) => (c.kind === 'route' ? routes(c, t) : c.kind === 'cors' ? corsRun(c, t) : csrfRun(c, t))
};
export default area;
