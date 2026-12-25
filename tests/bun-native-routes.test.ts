import { describe, expect, it } from 'bun:test';
import { connect } from 'node:net';
import { Type } from '@sinclair/typebox';
import { BareJS } from '../src/core/bare';

describe('Bun.serve({ routes }) native fast-path & parity', () => {
  it('matches app.fetch() parity across static, zero-arg, rest-args, async, params, errors, and 404 fallbacks in production mode', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const app = new BareJS();

    app.get('/ping', () => 'pong');
    app.get('/json', () => ({ ok: true }));
    app.get('/empty', () => undefined);
    app.get('/async-zero', async () => 'async-ok');
    app.get('/rest-args', (...args: any[]) => args[0].text('from-ctx'));
    app.get('/boom', () => {
      throw new Error('boom');
    });
    app.get('/user/:id', (ctx) => ctx.json({ id: ctx.params.id }));
    app.post('/items', (ctx) => ctx.status(201).json({ created: true }));

    const srv: any = app.listen(0, '127.0.0.1', false);
    await srv.ready;
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      const rPing = await fetch(`${base}/ping`);
      expect(rPing.status).toBe(200);
      expect(await rPing.text()).toBe('pong');

      const rJson = await fetch(`${base}/json`);
      expect(rJson.status).toBe(200);
      expect(await rJson.json()).toEqual({ ok: true });

      const rEmpty = await fetch(`${base}/empty`);
      expect(rEmpty.status).toBe(200);
      expect(await rEmpty.json()).toBeNull();

      const rAsync = await fetch(`${base}/async-zero`);
      expect(rAsync.status).toBe(200);
      expect(await rAsync.text()).toBe('async-ok');

      const rRest = await fetch(`${base}/rest-args`);
      expect(rRest.status).toBe(200);
      expect(await rRest.text()).toBe('from-ctx');

      const rBoom = await fetch(`${base}/boom`);
      expect(rBoom.status).toBe(500);
      expect(await rBoom.json()).toEqual({ status: 500, message: 'Internal Server Error' });

      const rParam = await fetch(`${base}/user/42`);
      expect(rParam.status).toBe(200);
      expect(await rParam.json()).toEqual({ id: '42' });

      const rPost = await fetch(`${base}/items`, { method: 'POST' });
      expect(rPost.status).toBe(201);
      expect(await rPost.json()).toEqual({ created: true });

      // Wrong method & trailing slash fall back to BareJS notFound JSON
      const rWrongMethod = await fetch(`${base}/ping`, { method: 'POST' });
      expect(rWrongMethod.status).toBe(404);
      const nf1: any = await rWrongMethod.json();
      expect(nf1.status).toBe(404);

      const rTrailing = await fetch(`${base}/ping/`);
      expect(rTrailing.status).toBe(200);
      expect(await rTrailing.text()).toBe('pong');

      const rNotFound = await fetch(`${base}/does-not-exist`);
      expect(rNotFound.status).toBe(404);
      const nf2: any = await rNotFound.json();
      expect(nf2.status).toBe(404);
    } finally {
      srv.stop(true);
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('answers handlers without parameters the same way for every NODE_ENV', async () => {
    const prevEnv = process.env.NODE_ENV;
    const wire = (port: number, raw: string) => new Promise<string>((done) => {
      let out = '';
      const socket = connect(port, '127.0.0.1', () => socket.write(raw));
      socket.on('data', (d) => { out += d; });
      socket.on('close', () => done(out.replace(/^date:.*\r\n/gim, '')));
    });
    const last = 'GET /ping HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n';
    const answers: Record<string, string[]> = {};
    try {
      for (const env of ['production', undefined, 'test', 'development']) {
        if (env === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = env;
        let calls = 0;
        const app = new BareJS();
        app.get('/ping', () => 'pong').post('/ping', () => 'pong').get('/empty', () => '');
        app.get('/count', () => ({ calls: ++calls }));
        app.get('/boom', () => { throw new Error('SECRET'); });
        app.get('/guarded', (_ctx: any, _next: any) => new Response('no', { status: 401 }), () => 'secret');
        app.get('/cookie', (ctx) => { ctx.setCookie('sid', 'u1'); return ctx.text('set'); });
        const srv: any = app.listen(0, '127.0.0.1', false);
        await srv.ready;
        try {
          const get = async (path: string) => {
            const res = await fetch(`http://127.0.0.1:${srv.port}${path}`);
            return { status: res.status, cookie: res.headers.get('set-cookie'), body: await res.text() };
          };
          answers[String(env)] = [
            await wire(srv.port, last),
            await wire(srv.port, 'HEAD /ping HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n'),
            await wire(srv.port, 'GET /empty HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n'),
            // The body is not part of the next request
            await wire(srv.port, `POST /ping HTTP/1.1\r\nHost: a\r\nContent-Length: 60\r\n\r\n${'GET /boom HTTP/1.1\r\nHost: a\r\n\r\n'.padEnd(60, 'x')}${last}`)
          ];
          expect((await get('/cookie')).cookie).toContain('sid=u1');
          expect((await get('/ping')).cookie).toBeNull();
          expect([(await get('/count')).body, (await get('/count')).body]).toEqual(['{"calls":1}', '{"calls":2}']);
          expect(await get('/guarded')).toEqual({ status: 401, cookie: null, body: 'no' });
          const boom = await get('/boom');
          expect(boom.status).toBe(500);
          expect(boom.body.includes('SECRET')).toBe(env === 'development');
        } finally {
          srv.stop(true);
        }
      }
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
    expect(answers.production![0]).toContain('pong');
    expect(answers.production![3]!.split('HTTP/1.1 200 OK').length).toBe(3);
    for (const env of ['undefined', 'test', 'development']) expect(answers[env]).toEqual(answers.production!);
  });

  it('disables native routes offloading when global middleware is registered', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const app = new BareJS();
    app.use(async (ctx, next) => {
      ctx.setHeader('x-mw', 'applied');
      return next();
    });
    app.get('/ping', () => 'pong');

    const srv: any = app.listen(0, '127.0.0.1', false);
    await srv.ready;
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/ping`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-mw')).toBe('applied');
      expect(await res.text()).toBe('pong');
    } finally {
      srv.stop(true);
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('answers a route with a body schema the same for any Host, also when its handler throws', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const app = new BareJS();
    const body = Type.Object({ name: Type.String() });
    app.post('/ok', { body }, (ctx: any) => ctx.json(ctx.body));
    app.post('/later', { body }, async (ctx: any) => { await Promise.resolve(); return { name: ctx.body.name }; });
    app.post('/bug', { body }, (ctx: any) => ctx.json(ctx.body.missing.name));
    app.post('/teapot', { body }, (ctx: any) => { throw Object.assign(new Error(ctx.body.name), { status: 418 }); });
    const srv: any = app.listen(0, '127.0.0.1', false);
    await srv.ready;
    const post = (path: string, host: string, payload: string) => new Promise<string>((resolve, reject) => {
      const sock = connect(srv.port, '127.0.0.1', () => sock.write(
        `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${payload.length}\r\n\r\n${payload}`
      ));
      let out = '';
      sock.on('data', (d) => { out += d; });
      sock.on('error', reject);
      sock.on('close', () => resolve(out));
    });
    try {
      // Only Bun accepts a Host that makes no valid url
      for (const host of process.versions.bun ? ['localhost', '%'] : ['localhost']) {
        const good = '{"name":"Al"}';
        expect(await post('/ok', host, good)).toMatch(/^HTTP\/1\.1 200[^]*\{"name":"Al"\}$/);
        expect(await post('/ok', host, '{"name":1}')).toMatch(/^HTTP\/1\.1 400/);
        expect(await post('/later', host, good)).toMatch(/^HTTP\/1\.1 200[^]*\{"name":"Al"\}$/);
        expect(await post('/bug', host, good)).toMatch(/^HTTP\/1\.1 500/);
        expect(await post('/teapot', host, good)).toMatch(/^HTTP\/1\.1 418/);
      }
    } finally {
      srv.stop(true);
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('reads a body with a schema on the server as strictly as app.fetch() does', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const app = new BareJS();
    const body = Type.Object({ name: Type.String() });
    const kept = new Response(null, { status: 202 });
    app.post('/small', { body, maxBodySize: 64 }, (ctx: any) => ctx.json({ body: ctx.body }));
    app.post('/again', { body }, async (ctx: any) => ({ again: await ctx.req.text().then(() => 'read twice', () => 'refused') }));
    app.post('/kept', { body }, (ctx: any) => { ctx.setCookie('user', ctx.body.name); return kept; });
    app.post('/late', { body }, async (ctx: any) => { ctx.setHeader('retry-after', '3'); await Promise.resolve(); throw Object.assign(new Error('busy'), { status: 429 }); });
    const srv: any = app.listen(0, '127.0.0.1', false);
    await srv.ready;
    const send = (path: string, head: string, payload: string) => new Promise<string>((resolve, reject) => {
      const sock = connect(srv.port, '127.0.0.1', () => sock.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${head}\r\n\r\n${payload}`));
      let out = '';
      sock.on('data', (d) => { out += d; });
      sock.on('error', reject);
      sock.on('close', () => resolve(out));
    });
    const json = 'Content-Type: application/json\r\n';
    const withLength = (payload: string, type = json) => [`${type}Content-Length: ${Buffer.byteLength(payload)}`, payload] as const;
    const chunked = (payload: string, size: number) => {
      let out = '';
      for (let at = 0; at < payload.length; at += size) {
        const part = payload.slice(at, at + size);
        out += `${part.length.toString(16)}\r\n${part}\r\n`;
      }
      return [`${json}Transfer-Encoding: chunked`, `${out}0\r\n\r\n`] as const;
    };
    const good = '{"name":"Al"}';
    const large = JSON.stringify({ name: 'x'.repeat(60) });
    try {
      for (const message of [withLength(good), chunked(good, 1), withLength(good, 'Content-Type: application/json; charset=utf-8\r\n')]) {
        expect(await send('/small', ...message)).toMatch(/^HTTP\/1\.1 200[^]*\{"body":\{"name":"Al"\}\}/);
      }
      expect(await send('/small', ...withLength('{"name":"Al","\\u005f_proto__":{"admin":1}}'))).toMatch(/\{"body":\{"name":"Al"\}\}/);
      for (const message of [withLength(large), chunked(large, 1), chunked(large, 50), withLength(JSON.stringify({ name: 'ລ'.repeat(20) }))]) {
        expect(await send('/small', ...message)).toMatch(/^HTTP\/1\.1 413[^]*PAYLOAD_TOO_LARGE/);
      }
      // Refused before the rest of the body has arrived
      const early = (head: string, start: string) => new Promise<string>((resolve) => {
        const sock = connect(srv.port, '127.0.0.1', () => sock.write(`POST /small HTTP/1.1\r\nHost: localhost\r\n${json}${head}\r\n\r\n${start}`));
        const finish = (reply: string) => { clearTimeout(timer); sock.destroy(); resolve(reply); };
        const timer = setTimeout(finish, 1000, 'no reply');
        sock.on('data', (d) => finish(String(d)));
        sock.on('error', () => {});
      });
      expect(await early('Content-Length: 5000', '{')).toMatch(/^HTTP\/1\.1 413/);
      expect(await early('Transfer-Encoding: chunked', `64\r\n${'x'.repeat(100)}\r\n`)).toMatch(/^HTTP\/1\.1 413/);
      // A form on another site can send text/plain without asking first
      for (const message of [withLength(good, 'Content-Type: text/plain\r\n'), withLength(good, ''), withLength('{"name":'), withLength('{"name":1}'), withLength('null'), withLength('')]) {
        expect(await send('/small', ...message)).toMatch(/^HTTP\/1\.1 400/);
      }
      expect(await send('/again', ...withLength(good))).toContain('{"again":"refused"}');
      expect(await send('/late', ...withLength(good))).toMatch(/^HTTP\/1\.1 429[^]*retry-after: 3/i);
      const cookies = [];
      for (const name of ['a', 'b']) cookies.push((await send('/kept', ...withLength(`{"name":"${name}"}`))).match(/user=\w/g));
      expect(cookies).toEqual([['user=a'], ['user=b']]);
    } finally {
      srv.stop(true);
      process.env.NODE_ENV = prevEnv;
    }
  });
});
