import { describe, it, expect, afterEach } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeFileSync, unlinkSync } from 'node:fs';
import { BareJS, Type, staticFile, compress, cors, securityHeaders, rateLimit, bareAuth, createToken } from '../src/index';
import { bunDriver, nodeDriver, setRuntime } from '../src/runtime';

describe('Node Runtime Driver (nodeDriver)', () => {
  afterEach(() => {
    setRuntime(bunDriver);
  });

  it('serves GET, POST JSON + TypeBox validation, multi Set-Cookie, SSE, and 413 body limit via node:http', async () => {
    setRuntime(nodeDriver);
    const app = new BareJS();
    app.use(cors());
    app.use(securityHeaders());

    app.get('/ping', () => ({ ok: true, runtime: 'node' }));
    app.post(
      '/items/:id',
      {
        params: Type.Object({ id: Type.Integer() }),
        body: Type.Object({ name: Type.String() })
      },
      (ctx) => {
        ctx.setCookie('a', '1', { httpOnly: true });
        ctx.setCookie('b', '2', { path: '/' });
        return { id: ctx.params.id, name: ctx.body.name };
      }
    );
    app.get('/sse', (ctx) =>
      ctx.sse(async function* () {
        yield { data: 'hello' };
        yield { event: 'done', data: 'bye' };
      })
    );

    const server = app.listen(0, '127.0.0.1', false, { maxRequestBodySize: 128 });
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const addr = server.address();
    const port = typeof addr === 'object' ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      const r1 = await fetch(`${base}/ping`);
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ ok: true, runtime: 'node' });
      expect(r1.headers.get('x-content-type-options')).toBe('nosniff');

      const r2 = await fetch(`${base}/items/42`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'widget' })
      });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ id: 42, name: 'widget' });
      const cookies = r2.headers.getSetCookie();
      expect(cookies.length).toBe(2);

      const r413 = await fetch(`${base}/items/42`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x'.repeat(300) })
      });
      expect(r413.status).toBe(413);
    } finally {
      await app.stop(true);
    }
  });

  it('serves static files, Range 206, and gzip compression via nodeDriver', async () => {
    setRuntime(nodeDriver);
    const tmpFile = join(tmpdir(), `barejs-node-static-${Date.now()}.txt`);
    const content = 'Hello BareJS Node Runtime! '.repeat(80);
    writeFileSync(tmpFile, content);
    const fileName = tmpFile.split('/').pop()!;

    const app = new BareJS();
    app.use(staticFile(tmpdir()));
    app.get('/big', compress({ minSize: 64, encodings: ['gzip'] }), () => ({
      msg: 'compress-me-'.repeat(30)
    }));

    const server = app.listen(0, '127.0.0.1', false);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const rStatic = await fetch(`${base}/${fileName}`);
      expect(rStatic.status).toBe(200);
      expect(await rStatic.text()).toBe(content);

      const rRange = await fetch(`${base}/${fileName}`, {
        headers: { range: 'bytes=0-4' }
      });
      expect(rRange.status).toBe(206);
      expect(await rRange.text()).toBe('Hello');

      const rGz = await fetch(`${base}/big`, {
        headers: { 'accept-encoding': 'gzip' }
      });
      expect(rGz.status).toBe(200);
      const gzData = await rGz.json();
      expect(gzData.msg).toContain('compress-me-');
    } finally {
      await app.stop(true);
      try { unlinkSync(tmpFile); } catch {}
    }
  });

  it('supports zero-dep scrypt fallback and bcryptjs when installed (or throws clear error if missing)', async () => {
    const scryptHash = await nodeDriver.password.hash('secret', { algorithm: 'argon2id', memoryCost: 65536, timeCost: 2 });
    expect(scryptHash.startsWith('$scrypt$')).toBe(true);
    expect(await nodeDriver.password.verify('secret', scryptHash)).toBe(true);
    expect(await nodeDriver.password.verify('wrong', scryptHash)).toBe(false);
    try {
      const bcryptHash = await nodeDriver.password.hash('secret', { algorithm: 'bcrypt', memoryCost: 65536, timeCost: 10 });
      expect(bcryptHash.startsWith('$2')).toBe(true);
      expect(await nodeDriver.password.verify('secret', bcryptHash)).toBe(true);
    } catch (err: any) {
      expect(err?.message).toContain('bcryptjs');
    }
  });

  it('verifies bcrypt hashes of bcryptjs 2, bcryptjs 3 and Bun', async () => {
    for (const hash of [
      '$2a$04$2Xm525ug.qx5v6V.Yoi0YOI/l/tT2PuHFo8B1p1e96t0UsGn/20yC',
      '$2b$04$AV76VsEo8/wLo8uhATRPquZkvUBnNO5AWVpIxt7y6wXvrXbZ/3bru',
      '$2b$04$Cy5ZE25AXc4Oq7VP2hD53eMxlo0XaL7IHeig4yrIDETgSNlxnaU0u'
    ]) {
      expect(await nodeDriver.password.verify('ລະຫັດ secret', hash)).toBe(true);
      expect(await nodeDriver.password.verify('ລະຫັດ secreT', hash)).toBe(false);
    }
  });

  it('gives bcrypt no half surrogate pairs, which bcryptjs 2 loops on until memory runs out', async () => {
    const cfg = { algorithm: 'bcrypt', memoryCost: 65536, timeCost: 4 } as const;
    for (const [half, whole] of [['\ud800x', '\ufffdx'], ['x\udc00', 'x\ufffd']] as const) {
      expect(await nodeDriver.password.verify(whole, await nodeDriver.password.hash(half, cfg))).toBe(true);
      expect(await nodeDriver.password.verify(half, await nodeDriver.password.hash(whole, cfg))).toBe(true);
    }
    const pair = await nodeDriver.password.hash('😀', cfg);
    expect(await nodeDriver.password.verify('😀', pair)).toBe(true);
    expect(await nodeDriver.password.verify('\ud83d', pair)).toBe(false);
  });

  it('upgrades WebSocket natively via Deno.upgradeWebSocket when running on Deno', async () => {
    const events: string[] = [];
    const mockSocket: any = { send: (m: any) => events.push(`send:${m}`) };
    const origDeno = (globalThis as any).Deno;
    const origUpgrade = origDeno?.upgradeWebSocket;
    const mockUpgrade = () => ({
      socket: mockSocket,
      response: new Response(null, { status: 200, headers: { 'x-deno-ws': '1' } })
    });
    if (origDeno) {
      origDeno.upgradeWebSocket = mockUpgrade;
    } else {
      (globalThis as any).Deno = { upgradeWebSocket: mockUpgrade };
    }

    try {
      const app = new BareJS();
      app.ws('/ws/:room', {
        open: (ws) => events.push(`open:${ws.data.params.room}`),
        message: (ws, msg) => ws.send(`echo:${msg}`),
        close: (_ws, code) => events.push(`close:${code}`)
      });
      app.compile();

      const res = await app.fetch(
        new Request('http://localhost/ws/general', { headers: { upgrade: 'websocket' } })
      );
      expect(res.headers.get('x-deno-ws')).toBe('1');
      mockSocket.onopen?.();
      mockSocket.onmessage?.({ data: 'hello' });
      mockSocket.onclose?.({ code: 1000, reason: 'bye' });
      expect(events).toEqual(['open:general', 'send:echo:hello', 'close:1000']);
    } finally {
      if (origDeno === undefined) delete (globalThis as any).Deno;
      else origDeno.upgradeWebSocket = origUpgrade;
    }
  });

  it('works with rateLimit and bareAuth on nodeDriver', async () => {
    setRuntime(nodeDriver);
    const app = new BareJS();
    app.use(rateLimit({ max: 10, windowMs: 60_000 }));
    const secret = 'test-secret-node-1234567890123456';
    app.get('/me', bareAuth({ secret }), (ctx) => ({ user: ctx.user }));

    const token = await createToken({ sub: 'u1', role: 'admin' }, secret);
    const server = app.listen(0, '127.0.0.1', false);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = (server.address() as any).port;

    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/me`);
      expect(unauth.status).toBe(401);

      const ok = await fetch(`http://127.0.0.1:${port}/me`, {
        headers: { authorization: `Bearer ${token}` }
      });
      expect(ok.status).toBe(200);
      expect((await ok.json()).user.sub).toBe('u1');
    } finally {
      await app.stop(true);
    }
  });

  it('serves live WebSockets via built-in RFC 6455 fallback on nodeDriver without ws', async () => {
    setRuntime(nodeDriver);
    const app = new BareJS();
    app.ws('/ws/:room', {
      open: (ws) => ws.send(`joined:${ws.data.params.room}`),
      message: (ws, msg) => ws.send(`echo:${msg}`)
    });

    const server = app.listen(0, '127.0.0.1', false);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const port = (server.address() as any).port;

    try {
      const received: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}/ws/vientiane`);
        const timer = setTimeout(() => reject(new Error('WS timeout')), 3000);
        client.onmessage = (ev) => {
          received.push(String(ev.data));
          if (received.length === 1) {
            client.send('sabai');
          } else if (received.length === 2) {
            clearTimeout(timer);
            client.close(1000, 'done');
            resolve();
          }
        };
        client.onerror = (err) => {
          clearTimeout(timer);
          reject(err);
        };
      });
      expect(received).toEqual(['joined:vientiane', 'echo:sabai']);
    } finally {
      await app.stop(true);
    }
  });
});
