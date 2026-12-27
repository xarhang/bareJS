import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { BareJS, type Context } from '../src/index';
import { okInit } from '../src/core/ok-init';

/** `text()`, `html()`, `bytes()` and plain strings share one prepared init, which must never carry one user's headers to the next. */
const KINDS: Record<string, { reply: (c: Context) => any; type: RegExp }> = {
  text: { reply: (c) => c.text('ok'), type: /^text\/plain; ?charset=utf-8$/i },
  empty: { reply: (c) => c.text(''), type: /^text\/plain; ?charset=utf-8$/i },
  html: { reply: (c) => c.html('ok'), type: /^text\/html; ?charset=utf-8$/i },
  bytes: { reply: (c) => c.bytes(new TextEncoder().encode('ok')), type: /^application\/octet-stream$/ },
  string: { reply: () => 'ok', type: /^text\/plain/ }
};
const clean = (res: Response, type: RegExp) => {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(type);
  expect(res.headers.get('set-cookie')).toBeNull();
  expect(res.headers.get('x-user')).toBeNull();
};

describe('replies that share a prepared init', () => {
  for (const [name, { reply, type }] of Object.entries(KINDS)) {
    test(`${name}: changes to one reply stay in that reply`, async () => {
      const app = new BareJS();
      const own = (c: Context) => reply(c) as Response;
      app.get('/plain', (c: Context) => own(c));
      app.get('/changed', (c: Context) => {
        const res = own(c);
        if (!(res instanceof Response)) {
          c.setHeader('x-user', 'alice');
          c.setCookie('sid', 'alice');
          return res;
        }
        res.headers.set('x-user', 'alice');
        res.headers.append('set-cookie', 'sid=alice');
        res.headers.set('content-type', 'application/x-alice');
        return res;
      });
      app.get('/deleted', (c: Context) => {
        const res = own(c);
        if (res instanceof Response) res.headers.delete('content-type');
        return res;
      });
      app.get('/late', (c: Context) => {
        const res = own(c);
        if (res instanceof Response) setTimeout(() => { try { res.headers.set('x-user', 'late'); } catch { /* sent */ } });
        return res;
      });
      app.get('/cloned', (c: Context) => {
        const res = own(c);
        if (res instanceof Response) res.clone().headers.set('x-user', 'clone');
        return res;
      });
      app.get('/ctx', (c: Context) => {
        c.setHeader('x-user', 'bob');
        c.setCookie('sid', 'bob');
        return own(c);
      });
      app.get('/after', (c: Context) => {
        const res = own(c);
        c.setHeader('x-user', 'carol');
        c.setCookie('sid', 'carol');
        return res;
      });
      const after = await app.request('/after');
      expect(after.headers.get('x-user')).toBe('carol');
      expect(after.headers.get('set-cookie')).toContain('sid=carol');
      const changed = await app.request('/changed');
      expect(changed.headers.get('x-user')).toBe('alice');
      expect(changed.headers.get('set-cookie')).toContain('sid=alice');
      for (const path of ['/changed', '/deleted', '/late', '/cloned', '/ctx', '/after']) {
        await (await app.request(path)).text();
        clean(await app.request('/plain'), type);
      }
    });
  }

  test('the init itself cannot be reached through a response', () => {
    const init = okInit('text/plain');
    const a = new Response('a', init);
    const before = a.headers;
    before.set('content-type', 'x/y');
    before.append('set-cookie', 'sid=a');
    const b = new Response('b', init);
    expect([...b.headers]).toEqual([['content-type', 'text/plain']]);
    expect(b.headers).not.toBe(init.headers);
  });
});

describe('over a real server', () => {
  let app: BareJS;
  let base: string;
  beforeAll(async () => {
    app = new BareJS();
    for (const [name, { reply }] of Object.entries(KINDS)) {
      app.get(`/${name}`, (c: Context) => reply(c));
      app.get(`/${name}/me`, (c: Context) => {
        const user = c.query.u!;
        const res = reply(c);
        if (res instanceof Response) {
          res.headers.set('x-user', user);
          res.headers.append('set-cookie', `sid=${user}`);
        } else {
          c.setHeader('x-user', user);
          c.setCookie('sid', user);
        }
        return res;
      });
    }
    const server = app.listen(0, '127.0.0.1');
    // The Node.js engines start listening later
    await server.ready;
    base = `http://127.0.0.1:${server.port ?? server.address().port}`;
  });
  afterAll(() => app.stop(true));

  test('mixed parallel requests keep their own headers and cookies', async () => {
    let jobs: Promise<void>[] = [];
    for (let i = 0; i < 200; i++) {
      // macOS and Windows refuse connections when so many arrive at once
      if (process.platform !== 'linux' && jobs.length >= 100) {
        await Promise.all(jobs);
        jobs = [];
      }
      for (const [name, { type }] of Object.entries(KINDS)) {
        jobs.push((async () => {
          const user = `u${i}${name}`;
          const mine = await fetch(`${base}/${name}/me?u=${user}`);
          await mine.arrayBuffer();
          expect(mine.headers.get('x-user')).toBe(user);
          expect(mine.headers.get('set-cookie')).toContain(`sid=${user}`);
          expect(mine.headers.getSetCookie()).toHaveLength(1);
        })());
        jobs.push((async () => {
          const res = await fetch(`${base}/${name}`);
          await res.arrayBuffer();
          clean(res, type);
        })());
      }
    }
    await Promise.all(jobs);
  });
});
