import { afterEach, describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { Context } from '../src/core/context';
import { RadixNode } from '../src/core/radix';

type Route = [method: string, path: string];

/** Builds the same dispatcher as `listen()` does and returns what it answers. */
function compiled(tree: RadixNode) {
  const fns: unknown[] = [];
  const code = tree.jitCompile((h) => `h[${fns.push(h) - 1}]`);
  const run = new Function('h', 'ctx', 'method', 'url', 's', 'urlLen', code);
  return (method: string, path: string) => {
    const ctx = new Context();
    const match = run(fns, ctx, method, path, 1, path.length);
    return { match, params: match === undefined ? {} : { ...ctx.params } };
  };
}

function interpreted(tree: RadixNode) {
  return (method: string, path: string) => {
    const ctx = new Context();
    const h = tree.lookup(method, path, 1, ctx);
    return { match: h ? (h as Function)(ctx) : undefined, params: h ? { ...ctx.params } : {} };
  };
}

function treeOf(routes: Route[]) {
  const tree = new RadixNode();
  for (const [method, path] of routes) tree.insert(path, method, () => `${method} ${path}`);
  return tree;
}

const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

describe('every route table can start', () => {
  // Nine or more static segments on one level compile to `switch (segment)`.
  const many: Route[] = [
    ['GET', '/files/*'],
    ['POST', '/upload/*'],
    ...Array.from({ length: 7 }, (_, i): Route => ['GET', `/r${i}/:id`])
  ];

  it('listen() serves wildcards of different methods next to many other routes', async () => {
    const app = new BareJS();
    app.get('/files/*', (ctx) => ctx.text(`file ${ctx.params['*']}`));
    app.post('/upload/*', (ctx) => ctx.text(`upload ${ctx.params['*']}`));
    for (let i = 0; i < 7; i++) app.get(`/r${i}/:id`, (ctx) => ctx.text(`r${i} ${ctx.params.id}`));
    const server: any = app.listen(0, '127.0.0.1');
    await server.ready;
    stops.push(() => app.stop());
    const base = `http://127.0.0.1:${server.port}`;
    expect(await (await fetch(`${base}/files/a/b.txt`)).text()).toBe('file a/b.txt');
    expect(await (await fetch(`${base}/upload/c`, { method: 'POST' })).text()).toBe('upload c');
    expect(await (await fetch(`${base}/r3/9`)).text()).toBe('r3 9');
    expect((await fetch(`${base}/upload/c`)).status).toBeGreaterThanOrEqual(404);
  });

  it('the same below a parameter and below another segment', () => {
    for (const prefix of ['/api', '/:tenant', '/:n{[0-9]+}']) {
      const tree = treeOf(many.map(([m, p]): Route => [m, prefix + p]));
      const url = prefix === '/api' ? '/api' : '/12';
      const run = compiled(tree);
      expect(run('GET', `${url}/files/x/y`)).toEqual(interpreted(tree)('GET', `${url}/files/x/y`));
      expect(run('POST', `${url}/upload/z`).match).toBe(`POST ${prefix}/upload/*`);
    }
  });

  it('the compiled router answers like the interpreted one for random tables', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % n;
    };
    const segment = () => {
      const kind = rnd(12);
      if (kind < 7) return `${'abcdefg'[rnd(7)]}${rnd(4) === 0 ? rnd(12) : ''}`;
      if (kind < 10) return `:${'pqr'[rnd(3)]}`;
      return [':n{[0-9]+}', ':w{[a-c]+}'][rnd(2)]!;
    };
    for (let round = 0; round < 500; round++) {
      const routes = new Map<string, Route>();
      for (let n = 3 + rnd(45); n > 0; n--) {
        // A name may appear only once in a path.
        const parts = Array.from({ length: 1 + rnd(4) }, segment).filter(
          (s, i, all) => s[0] !== ':' || all.findIndex((o) => o.slice(0, 2) === s.slice(0, 2)) === i
        );
        const path = `/${parts.join('/')}${rnd(3) === 0 ? '/*' : ''}`;
        const method = ['GET', 'POST', 'DELETE'][rnd(3)]!;
        routes.set(`${method} ${path.replace(/:[a-z](?=\/|$)/g, ':')}`, [method, path]);
      }
      const table = [...routes.values()];
      const tree = treeOf(table);
      const a = compiled(tree);
      const b = interpreted(tree);
      for (let k = 0; k < 40; k++) {
        const [, path] = table[rnd(table.length)]!;
        let url = path.replace(/:n\{[^}]*\}/g, () => String(rnd(99))).replace(/:w\{[^}]*\}/g, () => 'abc'[rnd(3)]!);
        url = url.replace(/:[a-z]/g, () => ['a', '7', 'b%20c', 'zz', '%zz'][rnd(5)]!).replace('*', () => ['x/y', 'a', ''][rnd(3)]!);
        if (rnd(4) === 0) url += `/${'abcdefg'[rnd(7)]}`;
        // The server joins repeated slashes before it looks up a route.
        url = url.replace(/\/{2,}/g, '/');
        const method = ['GET', 'POST', 'DELETE'][rnd(3)]!;
        const got = a(method, url);
        const want = b(method, url);
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          throw new Error(`round ${round}: ${method} ${url}\ncompiled ${JSON.stringify(got)}\ninterpreted ${JSON.stringify(want)}\n${table.join('\n')}`);
        }
      }
    }
  });
});
