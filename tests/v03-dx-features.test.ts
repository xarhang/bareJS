import { describe, expect, test } from 'bun:test';
import { BareJS, cors, type BarePlugin } from '../src/index';
import { BareEdge } from '../src/edge';

describe('v0.3 DX Features: ctx.defer(), Symbol.asyncDispose, RFC 9457 ctx.problem(), Plugin Deduplication', () => {
  test('ctx.defer() runs sync & async cleanups in LIFO order with error isolation (normal & thrown handler)', async () => {
    const events: string[] = [];
    const app = new BareJS()
      .get('/ok', (ctx) => {
        ctx.defer(() => { events.push('first'); });
        ctx.defer(async () => {
          await new Promise((r) => setTimeout(r, 5));
          events.push('second-async');
        });
        ctx.defer(() => {
          events.push('third-throws');
          throw new Error('cleanup boom');
        });
        events.push('handler');
        return ctx.json({ ok: true });
      })
      .get('/boom', (ctx) => {
        ctx.defer(() => { events.push('cleanup-on-error'); });
        throw new Error('handler failed');
      });

    const r1 = await app.request('/ok');
    expect(r1.status).toBe(200);
    expect(events).toEqual(['handler', 'third-throws', 'second-async', 'first']);

    events.length = 0;
    const r2 = await app.request('/boom');
    expect(r2.status).toBe(500);
    expect(events).toEqual(['cleanup-on-error']);
  });

  test('ctx.defer() works in compact JIT mode (20+ routes) and on BareEdge', async () => {
    const log: string[] = [];
    const app = new BareJS();
    for (let i = 0; i < 20; i++) {
      app.get(`/r${i}`, () => ({ i }));
    }
    app.get('/target', (ctx) => {
      ctx.defer(async () => {
        await new Promise((r) => setTimeout(r, 5));
        log.push('compact-cleaned');
      });
      return ctx.json({ ok: true });
    });

    const r1 = await app.request('/target');
    expect(r1.status).toBe(200);
    expect(log).toEqual(['compact-cleaned']);

    const edgeLog: string[] = [];
    const edge = new BareEdge().get('/edge-defer', (ctx) => {
      ctx.defer(() => { edgeLog.push('edge-1'); });
      ctx.defer(async () => { edgeLog.push('edge-2'); });
      return ctx.json({ ok: true });
    });
    const r2 = await edge.request('/edge-defer');
    expect(r2.status).toBe(200);
    expect(edgeLog).toEqual(['edge-2', 'edge-1']);
  });

  test('app.derive() and app.macro().resolve() automatically dispose Symbol.asyncDispose & Symbol.dispose resources AFTER handler', async () => {
    const trace: string[] = [];
    const asyncDisp = (Symbol as any).asyncDispose ?? Symbol.for('Symbol.asyncDispose');
    const syncDisp = (Symbol as any).dispose ?? Symbol.for('Symbol.dispose');

    const app = new BareJS()
      .derive(() => ({
        tx: {
          alive: true,
          async [asyncDisp]() {
            this.alive = false;
            await new Promise((r) => setTimeout(r, 5));
            trace.push('tx-async-disposed');
          }
        }
      }))
      .macro({
        withLock: {
          resolve: () => ({
            lock: {
              [syncDisp]() {
                trace.push('lock-sync-disposed');
              }
            }
          })
        }
      })
      .get('/work', { withLock: true }, (ctx: any) => {
        expect(ctx.tx.alive).toBe(true);
        trace.push('handler-ran');
        return ctx.json({ alive: ctx.tx.alive });
      });

    const res = await app.request('/work');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ alive: true });
    // Only assert if runtime defines native Symbol.asyncDispose / Symbol.dispose
    if ((Symbol as any).asyncDispose && (Symbol as any).dispose) {
      expect(trace).toEqual(['handler-ran', 'lock-sync-disposed', 'tx-async-disposed']);
    }
  });

  test('RFC 9457 ctx.problem() sets application/problem+json, auto title/instance, extension members, and preserves CORS/cookies on BareJS & BareEdge', async () => {
    const app = new BareJS()
      .use(cors({ origin: 'https://client.example.com' }))
      .get('/users/:id', (ctx) => {
        ctx.setCookie('trace', 'abc');
        return ctx.problem(404, {
          type: 'https://api.example.com/errors/user-not-found',
          detail: `User ${ctx.params.id} does not exist`,
          code: 'USER_NOT_FOUND'
        });
      })
      .get('/short', (ctx) => ctx.problem(422, 'Email is invalid'));

    const r1 = await app.request('/users/99', { headers: { origin: 'https://client.example.com' } });
    expect(r1.status).toBe(404);
    expect(r1.headers.get('content-type')).toContain('application/problem+json');
    expect(r1.headers.get('access-control-allow-origin')).toBe('https://client.example.com');
    expect(r1.headers.get('set-cookie')).toContain('trace=abc');
    expect(await r1.json()).toEqual({
      type: 'https://api.example.com/errors/user-not-found',
      title: 'Not Found',
      status: 404,
      detail: 'User 99 does not exist',
      instance: '/users/99',
      code: 'USER_NOT_FOUND'
    });

    const r2 = await app.request('/short');
    expect(r2.status).toBe(422);
    expect(await r2.json()).toEqual({
      type: 'about:blank',
      title: 'Unprocessable Entity',
      status: 422,
      detail: 'Email is invalid',
      instance: '/short'
    });

    const edge = new BareEdge().get('/edge-err', (ctx) =>
      ctx.problem(403, { detail: 'Insufficient scope', required: 'admin' })
    );
    const r3 = await edge.request('/edge-err');
    expect(r3.status).toBe(403);
    expect(r3.headers.get('content-type')).toContain('application/problem+json');
    expect(await r3.json()).toEqual({
      type: 'about:blank',
      title: 'Forbidden',
      status: 403,
      detail: 'Insufficient scope',
      instance: '/edge-err',
      required: 'admin'
    });
  });

  test('Plugin and sub-app deduplication (name + seed) prevents duplicate installation on BareJS & BareEdge', async () => {
    let pluginInstalls = 0;
    const makePlugin = (seed?: string): BarePlugin => ({
      name: 'shared-auth',
      seed,
      install(app) {
        pluginInstalls++;
        app.use((ctx: any, next: any) => {
          ctx.set('count', (ctx.get('count') || 0) + 1);
          return next();
        });
      }
    });

    const sub = new BareJS({ name: 'users-module', seed: 'v1' }).get('/users', () => ({ ok: true }));

    const app = new BareJS()
      .use(makePlugin('v1'))
      .use(makePlugin('v1')) // duplicate -> skipped
      .use(makePlugin('v2')) // different seed -> installed
      .use(sub)
      .use(sub) // duplicate sub-app -> skipped
      .get('/check', (ctx) => ({ count: ctx.get('count') }));

    expect(pluginInstalls).toBe(2);
    const res = await app.request('/check');
    expect(await res.json()).toEqual({ count: 2 });

    // BareEdge deduplication
    let edgeInstalls = 0;
    const edgePlugin = {
      name: 'edge-shared',
      install(e: any) {
        edgeInstalls++;
        e.get('/ep', () => ({ ok: true }));
      }
    };
    const edge = new BareEdge().use(edgePlugin).use(edgePlugin);
    expect(edgeInstalls).toBe(1);
    expect((await edge.request('/ep')).status).toBe(200);
  });
});
