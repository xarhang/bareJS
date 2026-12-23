import { describe, expect, test } from 'bun:test';
import { BareJS, healthcheck, securityHeaders } from '../src/index';
import { BareEdge } from '../src/edge';
import { createQueue } from '../src/utils/queue';
import { memoryStore } from '../src/utils/store';
import { devtools } from '../src/utils/devtools';

describe('Edge Security, Healthcheck, Derive Isolation & Lifecycle Audit', () => {
  // ── 1. BareEdge CRLF Injection & Malformed JSON (400 vs 500) ──
  test('BareEdge strips CRLF in setCookie/redirect and returns 400 on malformed JSON body', async () => {
    const app = new BareEdge()
      .get('/edge-cookie', (ctx) => {
        ctx.setCookie('sid', 'val', { path: '/\r\nX-Injected: 1', domain: 'example.com\r\nX-Bad: 1' });
        return { ok: true };
      })
      .get('/edge-redir', (ctx) => ctx.redirect('https://example.com/\r\nX-Evil: 1'))
      .post('/edge-json', async (ctx) => {
        const b = await ctx.jsonBody();
        return { b };
      });

    const r1 = await app.request('/edge-cookie');
    expect(r1.status).toBe(200);
    const sc = r1.headers.get('set-cookie') || '';
    expect(sc).not.toContain('\r');
    expect(sc).not.toContain('\n');
    expect(r1.headers.get('x-injected')).toBeNull();

    const r2 = await app.request('/edge-redir');
    expect(r2.status).toBe(302);
    expect(r2.headers.get('x-evil')).toBeNull();
    const loc = r2.headers.get('location') || '';
    expect(loc).not.toContain('\r');
    expect(loc).not.toContain('\n');

    const r3 = await app.request('/edge-json', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json'
    });
    expect(r3.status).toBe(400);
  });

  // ── 2. healthcheck() Readiness Failure & Exception Safety ──
  test('healthcheck returns 503 when a readiness check returns false or throws', async () => {
    const app = new BareJS().use(
      healthcheck({
        path: '/health',
        readyPath: '/ready',
        checks: {
          db: async () => true,
          cache: async () => { throw new Error('redis unreachable'); }
        }
      })
    );

    const rHealth = await app.request('/health');
    expect(rHealth.status).toBe(503);

    const rReady = await app.request('/ready');
    expect(rReady.status).toBe(503);
    const j = await rReady.json();
    expect(j.checks?.db).toBe('ok');
    expect(j.checks?.cache).toBe('fail');
  });

  // ── 3. app.derive() Pool Isolation & Error Handling ──
  test('app.derive isolates derived properties across pooled requests and routes errors to onError', async () => {
    const app = new BareJS(4)
      .derive((ctx) => {
        const user = ctx.req.headers.get('x-user');
        if (user === 'boom') throw Object.assign(new Error('derive failed'), { status: 403 });
        return { currentUser: user || 'anon' };
      })
      .onError((err, ctx) => ctx.status(err.status || 500).json({ caught: err.message }))
      .get('/who', (ctx) => ({ user: ctx.currentUser }));

    const r1 = await app.request('/who', { headers: { 'x-user': 'alice' } });
    expect(await r1.json()).toEqual({ user: 'alice' });

    const r2 = await app.request('/who');
    expect(await r2.json()).toEqual({ user: 'anon' });

    const r3 = await app.request('/who', { headers: { 'x-user': 'boom' } });
    expect(r3.status).toBe(403);
    expect(await r3.json()).toEqual({ caught: 'derive failed' });
  });

  // ── 4. securityHeaders() Presence on 200 Responses ──
  test('securityHeaders attaches nosniff, frame-options, and referrer-policy', async () => {
    const app = new BareJS()
      .use(securityHeaders())
      .get('/ok', () => ({ ok: true }));

    const r = await app.request('/ok');
    expect(r.status).toBe(200);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBeTruthy();
    expect(r.headers.get('referrer-policy')).toBeTruthy();
  });

  // ── 5. BareEdge Custom onError & Per-Request Store Isolation ──
  test('BareEdge isolates ctx.store across concurrent requests and invokes custom onError', async () => {
    const app = new BareEdge()
      .onError((err, ctx) => ctx.status(418).json({ edgeError: err.message }))
      .get('/store/:id', async (ctx) => {
        ctx.set('id', ctx.params.id);
        await Bun.sleep(5);
        return { id: ctx.get('id') };
      })
      .get('/err', () => { throw new Error('edge-boom'); });

    const batch = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const r = await app.request(`/store/${i}`);
        return { i, body: await r.json() };
      })
    );
    for (const item of batch) {
      expect(item.body).toEqual({ id: String(item.i) });
    }

    const rErr = await app.request('/err');
    expect(rErr.status).toBe(418);
    expect(await rErr.json()).toEqual({ edgeError: 'edge-boom' });
  });

  // ── 6. BareEdge.setNotFound() Status Code Defaulting & Overrides ──
  test('BareEdge.setNotFound defaults plain objects to 404 and respects explicit status', async () => {
    const appWithStatus = new BareEdge().setNotFound(() => ({ status: 404, message: 'Not Found' }));
    const r1 = await appWithStatus.request('/missing');
    expect(r1.status).toBe(404);
    expect(await r1.json()).toEqual({ status: 404, message: 'Not Found' });

    const appPlain = new BareEdge().setNotFound(() => ({ error: 'missing' }));
    const r2 = await appPlain.request('/missing');
    expect(r2.status).toBe(404);
    expect(await r2.json()).toEqual({ error: 'missing' });

    const appGone = new BareEdge().setNotFound(() => ({ status: 410, message: 'Gone' }));
    const r3 = await appGone.request('/missing');
    expect(r3.status).toBe(410);
    expect(await r3.json()).toEqual({ status: 410, message: 'Gone' });

    const appCtxStatus = new BareEdge().setNotFound((ctx) => {
      ctx.status(418);
      return { teapot: true };
    });
    const r4 = await appCtxStatus.request('/missing');
    expect(r4.status).toBe(418);
    expect(await r4.json()).toEqual({ teapot: true });

    const appAsync = new BareEdge().setNotFound(async () => ({ error: 'async-404' }));
    const r5 = await appAsync.request('/missing');
    expect(r5.status).toBe(404);
    expect(await r5.json()).toEqual({ error: 'async-404' });

    const appJson = new BareEdge().setNotFound((ctx) => ctx.status(404).json({ custom: true }));
    const r6 = await appJson.request('/missing');
    expect(r6.status).toBe(404);
    expect(await r6.json()).toEqual({ custom: true });
  });

  // ── 7. app.derive() & macro.resolve() Top-Level Symbol.asyncDispose / Symbol.dispose ──
  test('app.derive and macro.resolve invoke top-level Symbol.asyncDispose/Symbol.dispose in LIFO order', async () => {
    const events: string[] = [];
    const app = new BareJS()
      .derive(() => ({
        reqTag: 'ok',
        [Symbol.asyncDispose]: async () => {
          events.push('derive-async-dispose');
        }
      }))
      .derive(() => ({
        [Symbol.dispose]: () => {
          events.push('derive-sync-dispose');
        }
      }))
      .macro({
        withConn: {
          resolve: () => ({
            conn: 'conn-1',
            [Symbol.asyncDispose]: async () => {
              events.push('macro-async-dispose');
            }
          })
        }
      })
      .get('/normal', { withConn: true }, (ctx) => {
        ctx.defer(() => { events.push('defer-1'); });
        ctx.defer(() => { events.push('defer-2'); });
        return { tag: ctx.reqTag, conn: ctx.conn };
      })
      .get('/boom', () => {
        throw new Error('handler-boom');
      });

    const rOk = await app.request('/normal');
    expect(rOk.status).toBe(200);
    expect(await rOk.json()).toEqual({ tag: 'ok', conn: 'conn-1' });
    expect(events).toEqual([
      'defer-2',
      'defer-1',
      'macro-async-dispose',
      'derive-sync-dispose',
      'derive-async-dispose'
    ]);

    events.length = 0;
    const rErr = await app.request('/boom');
    expect(rErr.status).toBe(500);
    expect(events).toEqual(['derive-sync-dispose', 'derive-async-dispose']);
  });

  // ── 8. BareJS.setNotFound() Response, string, and Promise Support ──
  test('BareJS.setNotFound handles Response, problem(), string, async object, async Response, and rejections', async () => {
    const appResp = new BareJS().setNotFound((ctx) => ctx.status(404).json({ custom: true }));
    const r1 = await appResp.request('/missing');
    expect(r1.status).toBe(404);
    expect(await r1.json()).toEqual({ custom: true });

    const appProb = new BareJS().setNotFound((ctx) => ctx.problem(404, 'Nope'));
    const r2 = await appProb.request('/missing');
    expect(r2.status).toBe(404);
    expect(r2.headers.get('content-type') || '').toContain('application/problem+json');
    expect((await r2.json()).detail).toBe('Nope');

    const appStr = new BareJS().setNotFound(() => 'Plain 404');
    const r3 = await appStr.request('/missing');
    expect(r3.status).toBe(404);
    expect(await r3.text()).toBe('Plain 404');

    const appAsyncObj = new BareJS().setNotFound(async () => ({ status: 410, message: 'Gone' }));
    const r4 = await appAsyncObj.request('/missing');
    expect(r4.status).toBe(410);
    expect(await r4.json()).toEqual({ status: 410, message: 'Gone' });

    const appAsyncResp = new BareJS().setNotFound(async (ctx) => ctx.status(404).json({ async: true }));
    const r5 = await appAsyncResp.request('/missing');
    expect(r5.status).toBe(404);
    expect(await r5.json()).toEqual({ async: true });

    const appRej = new BareJS()
      .onError((err, ctx) => ctx.status(502).json({ caught: err.message }))
      .setNotFound(async () => {
        throw new Error('nf-boom');
      });
    const r6 = await appRej.request('/missing');
    expect(r6.status).toBe(502);
    expect(await r6.json()).toEqual({ caught: 'nf-boom' });
  });

  // ── 9. BareEdge.onError() Non-Response Returns ──
  test('BareEdge.onError normalizes plain objects, strings, ctx.status, and async returns', async () => {
    const appPlain = new BareEdge()
      .onError((err) => ({ error: err.message }))
      .get('/boom', () => { throw new Error('edge-plain'); });
    const r1 = await appPlain.request('/boom');
    expect(r1 instanceof Response).toBe(true);
    expect(r1.status).toBe(500);
    expect(await r1.json()).toEqual({ error: 'edge-plain' });

    const appTeapot = new BareEdge()
      .onError((err, ctx) => { ctx.status(418); return { error: err.message }; })
      .get('/boom', () => { throw new Error('edge-teapot'); });
    const r2 = await appTeapot.request('/boom');
    expect(r2.status).toBe(418);
    expect(await r2.json()).toEqual({ error: 'edge-teapot' });

    const appStr = new BareEdge()
      .onError((err) => `oops: ${err.message}`)
      .get('/boom', () => { throw new Error('str-err'); });
    const r3 = await appStr.request('/boom');
    expect(r3.status).toBe(500);
    expect(await r3.text()).toBe('oops: str-err');

    const appAsync = new BareEdge()
      .onError(async (err) => ({ asyncErr: err.message }))
      .get('/boom', () => { throw new Error('async-err'); });
    const r4 = await appAsync.request('/boom');
    expect(r4.status).toBe(500);
    expect(await r4.json()).toEqual({ asyncErr: 'async-err' });
  });

  // ── 10. BareEdge Sync & Async Generator Streaming + HEAD Stripping ──
  test('BareEdge streams sync and async generators and strips body on HEAD', async () => {
    const app = new BareEdge()
      .get('/sync-gen', function* () {
        yield 'a-';
        yield 'b';
      })
      .get('/async-gen', async function* () {
        yield 'hello ';
        yield 'edge';
      });

    const rSync = await app.request('/sync-gen');
    expect(rSync.status).toBe(200);
    expect(await rSync.text()).toBe('a-b');

    const rAsync = await app.request('/async-gen');
    expect(rAsync.status).toBe(200);
    expect(await rAsync.text()).toBe('hello edge');

    const rHead = await app.request('/async-gen', { method: 'HEAD' });
    expect(rHead.status).toBe(200);
    expect(await rHead.text()).toBe('');
  });

  // ── 11. barejs/queue restore() Before process() Does Not Dead-Letter Jobs ──
  test('queue.restore() before process() defers pumping until handlers are registered', async () => {
    const store = memoryStore();
    await store.set('r3-q', {
      pending: [{ id: 'j1', name: 'email', payload: { to: 'a@b.c' }, attempts: 0, maxRetries: 2, createdAt: Date.now() }],
      delayed: [],
      deadLetters: []
    });
    const q = createQueue<{ email: { to: string } }>({ store, storeKey: 'r3-q' });
    const restored = await q.restore();
    expect(restored).toBe(1);
    expect(q.deadLetter().length).toBe(0);

    let received = '';
    q.process('email', (payload) => {
      received = payload.to;
    });
    await q.drain(1000);
    expect(received).toBe('a@b.c');
    expect(q.deadLetter().length).toBe(0);
    await q.stop();
  });

  // ── 12. devtools() Works on BareEdge ──
  test('devtools records requests, redacts authorization, and serves api/state on BareEdge', async () => {
    const edge = new BareEdge()
      .use(devtools({ path: '/__bare', enabled: true }))
      .get('/hi', () => ({ ok: true }));

    const hiRes = await edge.request('/hi', {
      headers: { Authorization: 'Bearer top-secret' }
    });
    expect(hiRes.status).toBe(200);

    const stateRes = await edge.request('/__bare/api/state');
    expect(stateRes.status).toBe(200);
    const state = await stateRes.json();
    expect(state.routes.some((r: any) => r.method === 'GET' && r.path === '/hi')).toBe(true);
    expect(state.requests.length).toBe(1);
    expect(state.requests[0].path).toBe('/hi');
    expect(state.requests[0].status).toBe(200);
    expect(state.requests[0].reqHeaders.authorization).toBe('[REDACTED]');
    expect(state.requests[0].durationMs).toBeGreaterThanOrEqual(0);
  });
});



