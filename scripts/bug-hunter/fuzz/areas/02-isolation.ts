/** Data of one user must never show up in the answer to another user, or to somebody who is not logged in. */
import type { Rng } from '../../prng.ts';
import { fail, sleep, type Area } from '../core.ts';
import { exchange, rawRequest } from '../net.ts';

/**
 * The engines read the source text of a handler to choose a fast path, so handlers are written as source and compiled.
 * `T` is the token of the caller, undefined for an anonymous request.
 */
const TOK = `(ctx.getHeader ? ctx.getHeader('x-tok') : ctx.req.headers.get('x-tok')) || undefined`;
const MARKS: Record<string, string> = {
  prop: `if (T) ctx.account = T;`,
  store: `if (T) ctx.store instanceof Map ? ctx.store.set('account', T) : ctx.store && (ctx.store.account = T);`,
  set: `if (T) ctx.set('acct', T);`,
  user: `if (T) ctx.user = { id: T };`,
  header: `if (T) ctx.setHeader('x-acct', T);`,
  cookie: `if (T) ctx.setCookie('sid', T);`,
  symbol: `if (T) ctx[Symbol.for('acct')] = T;`,
  params: `if (T) ctx.params.acct = T;`,
  body: `if (T) ctx.body = { acct: T };`
};
const STATE = `{ h: T, prop: ctx.account, get: ctx.get('acct'), user: ctx.user, sym: ctx[Symbol.for('acct')], body: ctx.body, q: ctx.query && ctx.query.u, param: ctx.params && ctx.params.id, extra: ctx.params && ctx.params.acct }`;
const ENDS: Record<string, string> = {
  json: `return ctx.json(${STATE});`,
  object: `return ${STATE};`,
  text: `return ctx.text(JSON.stringify(${STATE}));`,
  response: `return new Response(JSON.stringify(${STATE}));`,
  shared: `return SHARED;`,
  early: `const early = ctx.json(${STATE}); await sleep(D); log(T, ${TOK}, ctx.params && ctx.params.id, id); return early;`,
  throw: `throw Object.assign(new Error('x'), { status: 418 });`,
  reply: `return ctx.json({ h: T });`,
  stream: `return new Response(new ReadableStream({ async start(k) { for (let i = 0; i < 3; i++) { k.enqueue(new TextEncoder().encode((T || 'anon') + ';')); await sleep(1); } k.close(); } }));`,
  hang: `await sleep(D + 25); return ctx.json({ h: T });`,
  lateheader: `sleep(D).then(() => { try { if (T) { ctx.setHeader('x-late', T); ctx.setCookie('late', T); ctx.account = T; } } catch {} }); return ctx.json({ h: T });`,
  latestatus: `sleep(D).then(() => { try { if (T) { ctx.status(599); ctx.setHeader('x-late', T); } } catch {} }); return { h: T };`,
  defer: `ctx.defer(() => { if (T) { try { ctx.setHeader('x-late', T); ctx.account = T; } catch {} } }); return ctx.json({ h: T });`
};
interface Case { pool: number; net: boolean; middleware: string[]; pre: string[]; timeout: boolean; routes: Array<{ marks: string[]; pause: boolean; end: string }>; reqs: Array<{ user: number; route: number; wave: number; delay: number; abort: boolean }> }

const build = (marks: string[], pause: boolean, end: string, isAsync: boolean): string =>
  `${isAsync ? 'async ' : ''}(ctx) => { const T = ${TOK}; const D = Number(ctx.query.d || 0); const id = ctx.params && ctx.params.id; ${marks.map((m) => MARKS[m] ?? '').join(' ')} ${pause ? 'await sleep(D);' : ''} ${ENDS[end] ?? ENDS.json} }`;

const area: Area<Case> = {
  id: 2, name: 'isolation', title: 'Data of one user in the answer to another', engines: ['bun', 'http', 'uws'],
  free: ['delay', 'wave'],
  seeds: [
    { pool: 1, net: true, middleware: ['prop', 'set', 'user', 'symbol', 'params'], pre: [], timeout: false, routes: [{ marks: [], pause: false, end: 'json' }], reqs: [{ user: 1, route: 0, wave: 0, delay: 0, abort: false }, { user: 0, route: 0, wave: 1, delay: 0, abort: false }] },
    { pool: 1, net: true, middleware: [], pre: [], timeout: false, routes: [{ marks: ['prop'], pause: false, end: 'json' }, { marks: [], pause: false, end: 'json' }], reqs: [{ user: 1, route: 0, wave: 0, delay: 0, abort: false }, { user: 0, route: 0, wave: 1, delay: 0, abort: false }, { user: 0, route: 1, wave: 2, delay: 0, abort: false }] },
    { pool: 1, net: true, middleware: ['header', 'cookie'], pre: [], timeout: false, routes: [{ marks: [], pause: false, end: 'shared' }], reqs: [{ user: 1, route: 0, wave: 0, delay: 0, abort: false }, { user: 0, route: 0, wave: 1, delay: 0, abort: false }] },
    { pool: 1, net: true, middleware: [], pre: [], timeout: false, routes: [{ marks: [], pause: false, end: 'lateheader' }, { marks: [], pause: true, end: 'json' }], reqs: [{ user: 1, route: 0, wave: 0, delay: 5, abort: false }, { user: 0, route: 1, wave: 1, delay: 15, abort: false }, { user: 0, route: 1, wave: 1, delay: 15, abort: false }] },
    { pool: 1, net: true, middleware: [], pre: [], timeout: false, routes: [{ marks: [], pause: false, end: 'early' }, { marks: [], pause: true, end: 'json' }], reqs: [{ user: 1, route: 0, wave: 0, delay: 10, abort: false }, { user: 2, route: 1, wave: 0, delay: 20, abort: false }, { user: 3, route: 0, wave: 0, delay: 5, abort: false }] },
    { pool: 2, net: true, middleware: ['user'], pre: [], timeout: true, routes: [{ marks: ['header'], pause: true, end: 'hang' }, { marks: [], pause: false, end: 'json' }], reqs: [{ user: 1, route: 0, wave: 0, delay: 20, abort: false }, { user: 0, route: 1, wave: 1, delay: 0, abort: false }] }
  ],
  gen(r: Rng) {
    const marks = () => Object.keys(MARKS).filter(() => r.bool(0.2));
    const n = r.int(1, 4);
    const waves = r.int(1, 5);
    return {
      pool: r.pick([1, 2, 8, 64]), net: r.bool(0.75), middleware: r.bool(0.5) ? marks() : [], pre: [], timeout: r.bool(0.15),
      routes: Array.from({ length: n }, () => ({ marks: marks(), pause: r.bool(), end: r.pick(Object.keys(ENDS)) })),
      reqs: Array.from({ length: r.int(2, 24) }, () => ({ user: r.bool(0.5) ? 0 : r.int(1, 9), route: r.int(0, n - 1), wave: r.int(0, waves), delay: r.pick([0, 0, 1, 2, 5, 12]), abort: r.bool(0.08) }))
    };
  },
  async run(c, t) {
    const { BareJS, timeout } = await t.lib();
    const app = new BareJS(c.pool);
    const mixed: string[] = [];
    const log = (at: any, now: any, param: any, id: any) => { if (at !== now || param !== id) mixed.push(`${at} became ${now}, ${id} became ${param}`); };
    const compile = (src: string) => new Function('sleep', 'SHARED', 'log', `return (${src});`)(sleep, new Response(null, { status: 204 }), log);
    if (c.timeout) app.use(timeout(20));
    if (c.middleware.length > 0) app.use(compile(`(ctx, next) => { const T = ${TOK}; ${c.middleware.map((m) => MARKS[m] ?? '').join(' ')} return next(); }`));
    c.routes.forEach((route, i) => {
      const needsAwait = route.pause || ['early', 'hang'].includes(route.end);
      app.get(`/r${i}/:id`, compile(build(route.marks, route.pause, route.end, needsAwait)));
    });
    const port = c.net ? await t.serve(app) : 0;
    const seen: string[] = [];
    const waves = [...new Set(c.reqs.map((q) => q.wave))].sort((a, b) => a - b);
    for (const w of waves) {
      await Promise.all(c.reqs.filter((q) => q.wave === w).map(async (q, n) => {
        if (!c.routes[q.route]) return;
        const end = c.routes[q.route]!.end;
        const id = `id${w}x${n}`;
        const path = `/r${q.route}/${id}?d=${Math.min(q.delay, 40)}&u=${q.user ? `tok-${q.user}` : ''}`;
        let head = '';
        let body = '';
        if (port) {
          const x = await exchange(port, [rawRequest('GET', path, q.user ? [['x-tok', `tok-${q.user}`]] : [])], ['GET'], { ms: q.abort ? 3 : 2500 });
          if (q.abort) return;
          if (!x.list[0]?.complete) fail('isolation: no complete answer', { end, got: x.data.toString().slice(0, 200) });
          head = JSON.stringify(x.list[0]!.headers);
          body = x.list[0]!.body.toString();
          seen.push(`${x.list[0]!.status}:${end}:${q.user > 0}`);
          if (x.list[0]!.status === 599) fail('isolation: status set by an earlier request', { end, head });
        } else {
          const res: Response = await app.fetch(new Request(`http://localhost${path}`, { headers: q.user ? { 'x-tok': `tok-${q.user}` } : {} }));
          if (res.status === 599) fail('isolation: status set by an earlier request', { end });
          head = JSON.stringify([...res.headers]);
          body = await res.text();
          seen.push(`${res.status}:${end}:${q.user > 0}:mem`);
        }
        const own = q.user ? `tok-${q.user}` : 'none';
        const stranger = (s: string) => (s.match(/tok-\d+/g) ?? []).find((x) => x !== own);
        if (stranger(head)) fail(`isolation: header of another user (${/x-late|late=/.test(head) ? 'set after its answer' : end === 'shared' ? 'shared Response' : 'left over'})`, { own, head, end });
        if (stranger(body)) {
          const key = body.startsWith('{') ? Object.entries(JSON.parse(body)).find(([, v]) => stranger(JSON.stringify(v) ?? ''))?.[0] : 'text';
          fail(`isolation: value of another user in ctx (${key === 'h' ? 'request header' : key === 'extra' ? 'params' : 'property'})`, { own, body, end, key });
        }
        if (body.startsWith('{') && !['shared', 'throw'].includes(end) && !c.timeout) {
          const j = JSON.parse(body);
          if ((j.h ?? 'none') !== own) fail('isolation: answer has no token of its own user', { own, body, end });
          if ('param' in j && j.param !== id) fail('isolation: params of another request', { id, body, end });
        }
      }));
      if (mixed.length > 0) fail('isolation: ctx changes its request while the handler runs', mixed[0]!);
    }
    await sleep(3);
    if (mixed.length > 0) fail('isolation: ctx changes its request while the handler runs', mixed[0]!);
    return seen;
  }
};
export default area;
