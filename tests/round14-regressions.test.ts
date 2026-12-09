import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BareJS, bareTreaty, file, securityHeaders, staticFile } from '../src/index';
import { BareEdge } from '../src/edge';

describe('Round 14 blind-box regressions', () => {
  describe('1. WebSocket pub/sub (subscribe / unsubscribe / publish)', () => {
    function createRoomApp() {
      return new BareJS().ws('/ws/room', {
        open(ws) {
          ws.subscribe('lobby');
          ws.send(JSON.stringify({ type: 'joined' }));
        },
        message(ws, raw) {
          const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
          const msg = JSON.parse(text);
          if (msg.type === 'leave') {
            ws.unsubscribe('lobby');
            ws.send(JSON.stringify({ type: 'left' }));
          } else if (msg.type === 'say') {
            ws.publish('lobby', JSON.stringify({ type: 'chat', text: msg.text }));
            ws.send(JSON.stringify({ type: 'ack', text: msg.text }));
          }
        },
      });
    }

    it('broadcasts to subscribed peers and respects unsubscribe in bareTreaty(app) in-memory WS', async () => {
      const app = createRoomApp();
      const client = bareTreaty(app);

      const msgsA: any[] = [];
      const msgsB: any[] = [];

      const wsA = client.ws.room.subscribe();
      const wsB = client.ws.room.subscribe();

      const waitMsg = (arr: any[], pred: (m: any) => boolean) =>
        new Promise<any>((resolve, reject) => {
          const existing = arr.find(pred);
          if (existing) return resolve(existing);
          const started = Date.now();
          const timer = setInterval(() => {
            const hit = arr.find(pred);
            if (hit) {
              clearInterval(timer);
              resolve(hit);
            } else if (Date.now() - started > 3000) {
              clearInterval(timer);
              reject(new Error(`Timed out waiting for WS message; got: ${JSON.stringify(arr)}`));
            }
          }, 10);
        });

      wsA.onMessage((d) => msgsA.push(typeof d === 'string' ? JSON.parse(d) : d));
      wsB.onMessage((d) => msgsB.push(typeof d === 'string' ? JSON.parse(d) : d));

      await Promise.all([
        waitMsg(msgsA, (m) => m.type === 'joined'),
        waitMsg(msgsB, (m) => m.type === 'joined'),
      ]);

      wsA.send(JSON.stringify({ type: 'say', text: 'hello-peers' }));

      await waitMsg(msgsA, (m) => m.type === 'ack' && m.text === 'hello-peers');
      const receivedByB = await waitMsg(msgsB, (m) => m.type === 'chat' && m.text === 'hello-peers');
      expect(receivedByB.text).toBe('hello-peers');
      // Publisher should not receive its own published broadcast
      expect(msgsA.some((m) => m.type === 'chat')).toBe(false);

      // Client B unsubscribes, then A publishes again
      wsB.send(JSON.stringify({ type: 'leave' }));
      await waitMsg(msgsB, (m) => m.type === 'left');

      wsA.send(JSON.stringify({ type: 'say', text: 'after-leave' }));
      await waitMsg(msgsA, (m) => m.type === 'ack' && m.text === 'after-leave');
      await new Promise((r) => setTimeout(r, 40));
      expect(msgsB.some((m) => m.type === 'chat' && m.text === 'after-leave')).toBe(false);

      wsA.close();
      wsB.close();
    });

    it('broadcasts to subscribed peers and respects unsubscribe over live TCP WebSocket', async () => {
      const app = createRoomApp();
      const server: any = await app.listen(0);
      if (server.ready) await server.ready;

      const wsA = new WebSocket(`ws://127.0.0.1:${server.port}/ws/room`);
      const wsB = new WebSocket(`ws://127.0.0.1:${server.port}/ws/room`);

      try {
        const msgsA: any[] = [];
        const msgsB: any[] = [];

        const waitMsg = (arr: any[], pred: (m: any) => boolean) =>
          new Promise<any>((resolve, reject) => {
            const existing = arr.find(pred);
            if (existing) return resolve(existing);
            const started = Date.now();
            const timer = setInterval(() => {
              const hit = arr.find(pred);
              if (hit) {
                clearInterval(timer);
                resolve(hit);
              } else if (Date.now() - started > 4000) {
                clearInterval(timer);
                reject(new Error(`Timed out waiting for live WS message; got: ${JSON.stringify(arr)}`));
              }
            }, 15);
          });

        wsA.addEventListener('message', (e) => msgsA.push(JSON.parse(String(e.data))));
        wsB.addEventListener('message', (e) => msgsB.push(JSON.parse(String(e.data))));

        await Promise.all([
          waitMsg(msgsA, (m) => m.type === 'joined'),
          waitMsg(msgsB, (m) => m.type === 'joined'),
        ]);

        wsA.send(JSON.stringify({ type: 'say', text: 'live-hello' }));

        await waitMsg(msgsA, (m) => m.type === 'ack' && m.text === 'live-hello');
        const receivedByB = await waitMsg(msgsB, (m) => m.type === 'chat' && m.text === 'live-hello');
        expect(receivedByB.text).toBe('live-hello');
        expect(msgsA.some((m) => m.type === 'chat')).toBe(false);

        wsB.send(JSON.stringify({ type: 'leave' }));
        await waitMsg(msgsB, (m) => m.type === 'left');

        wsA.send(JSON.stringify({ type: 'say', text: 'live-after-leave' }));
        await waitMsg(msgsA, (m) => m.type === 'ack' && m.text === 'live-after-leave');
        await new Promise((r) => setTimeout(r, 60));
        expect(msgsB.some((m) => m.type === 'chat' && m.text === 'live-after-leave')).toBe(false);
      } finally {
        try { wsA.close(); } catch {}
        try { wsB.close(); } catch {}
        await server.stop(true);
      }
    });
  });

  describe('2. Single-route file() on 0-byte file over live server', () => {
    it('returns 200 OK with Content-Length: 0 (not 204)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'barejs-r14-file-'));
      const emptyPath = join(dir, 'empty.txt');
      writeFileSync(emptyPath, '');

      const app = new BareJS()
        .get('/empty', () => file(emptyPath))
        .get('/empty-range', (ctx) => file(emptyPath, { request: ctx.req }));

      const server: any = await app.listen(0);
      if (server.ready) await server.ready;

      try {
        const res1 = await fetch(`http://127.0.0.1:${server.port}/empty`);
        expect(res1.status).toBe(200);
        expect(res1.headers.get('content-length')).toBe('0');
        expect(await res1.text()).toBe('');

        const res2 = await fetch(`http://127.0.0.1:${server.port}/empty-range`);
        expect(res2.status).toBe(200);
        expect(res2.headers.get('content-length')).toBe('0');
        expect(await res2.text()).toBe('');
      } finally {
        await server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('3. BareEdge onResponse hook on thrown errors', () => {
    it('runs onResponse hooks for 200, 404, and 500 default/custom error responses', async () => {
      const seenDefault: number[] = [];
      const edgeDefault = new BareEdge()
        .onResponse((_ctx, res) => {
          seenDefault.push(res.status);
          res.headers.set('X-Hook-Ran', 'yes');
        })
        .get('/ok', (ctx) => ctx.json({ ok: true }))
        .get('/boom', () => {
          throw new Error('edge failure');
        });

      const r200 = await edgeDefault.fetch(new Request('http://localhost/ok'));
      expect(r200.status).toBe(200);
      expect(r200.headers.get('x-hook-ran')).toBe('yes');

      const r404 = await edgeDefault.fetch(new Request('http://localhost/missing'));
      expect(r404.status).toBe(404);
      expect(r404.headers.get('x-hook-ran')).toBe('yes');

      const r500 = await edgeDefault.fetch(new Request('http://localhost/boom'));
      expect(r500.status).toBe(500);
      expect(r500.headers.get('x-hook-ran')).toBe('yes');
      expect(seenDefault).toEqual([200, 404, 500]);

      const seenCustom: number[] = [];
      const edgeCustom = new BareEdge()
        .onError((err, ctx) => ctx.status(422).json({ custom: err.message }))
        .onResponse((_ctx, res) => {
          seenCustom.push(res.status);
          res.headers.set('X-Custom-Hook', 'yes');
        })
        .get('/boom', () => {
          throw new Error('custom failure');
        });

      const r422 = await edgeCustom.fetch(new Request('http://localhost/boom'));
      expect(r422.status).toBe(422);
      expect(r422.headers.get('x-custom-hook')).toBe('yes');
      expect(await r422.json()).toEqual({ custom: 'custom failure' });
      expect(seenCustom).toEqual([422]);
    });
  });

  describe('4. securityHeaders() applied on unmatched 404 responses', () => {
    it('sets security headers on default 404, custom setNotFound, and staticFile 404', async () => {
      const app1 = new BareJS()
        .use(securityHeaders())
        .get('/ok', (ctx) => ctx.text('ok'));

      const res1 = await app1.fetch(new Request('http://localhost/does-not-exist'));
      expect(res1.status).toBe(404);
      expect(res1.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res1.headers.get('x-frame-options')).toBe('DENY');
      expect(res1.headers.get('strict-transport-security')).toContain('max-age=');
      expect(res1.headers.get('x-xss-protection')).toBe('0');

      const app2 = new BareJS()
        .use(securityHeaders({ frameOptions: 'SAMEORIGIN' }))
        .setNotFound(() => ({ error: 'custom-missing', status: 404 }))
        .get('/ok', (ctx) => ctx.text('ok'));

      const res2 = await app2.fetch(new Request('http://localhost/nope'));
      expect(res2.status).toBe(404);
      expect(res2.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res2.headers.get('x-frame-options')).toBe('SAMEORIGIN');

      const dir = mkdtempSync(join(tmpdir(), 'barejs-r14-static-'));
      try {
        const app3 = new BareJS()
          .use(securityHeaders())
          .use(staticFile(dir, { prefix: '/assets' }))
          .get('/ok', (ctx) => ctx.text('ok'));

        const res3 = await app3.fetch(new Request('http://localhost/assets/missing.js'));
        expect(res3.status).toBe(404);
        expect(res3.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res3.headers.get('strict-transport-security')).toContain('max-age=');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
