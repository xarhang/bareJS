import { describe, expect, test } from 'bun:test';
import { BareJS, bareTreaty, Type, type Middleware } from '../src/index';

describe('v0.2.13 DX & Safety Fixes: ctx.detach(), ctx.json() secret stripping, bareTreaty inline middleware types', () => {
  test('ctx.detach() retires Context from pool so detached background tasks never suffer Use-After-Free', async () => {
    let detachedCtx: any = null;
    const app = new BareJS({ poolSize: 1 })
      .get('/bg/:id', (ctx) => {
        ctx.detach();
        ctx.set('marker', `req-${ctx.params.id}`);
        if (!detachedCtx) detachedCtx = ctx;
        return { ok: true, id: ctx.params.id };
      });

    const r1 = await app.request('/bg/first?tag=alpha');
    expect(await r1.json()).toEqual({ ok: true, id: 'first' });

    // Second request must NOT overwrite detachedCtx from the first request!
    const r2 = await app.request('/bg/second?tag=beta');
    expect(await r2.json()).toEqual({ ok: true, id: 'second' });

    expect(detachedCtx.params.id).toBe('first');
    expect(detachedCtx.query.tag).toBe('alpha');
    expect(detachedCtx.get('marker')).toBe('req-first');
  });

  test('return ctx.status(201).json(obj) strips secret fields via route response schema while middleware errors remain intact', async () => {
    const authGuard: Middleware = (ctx) => {
      if (ctx.req.headers.get('x-auth') !== 'ok') {
        return ctx.status(401).json({ error: 'unauthorized' });
      }
    };

    const app = new BareJS()
      .post('/users', authGuard, {
        body: Type.Object({ name: Type.String() }),
        response: Type.Object({ id: Type.Number(), name: Type.String() })
      }, (ctx) => {
        return ctx.status(201).json({
          id: 42,
          name: ctx.body.name,
          passwordHash: 'super-secret-hash',
          internalRole: 'root'
        });
      });

    // 1. Middleware 401 response is NOT blocked by 200/201 response schema
    const unauth = await app.request('/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice' })
    });
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toEqual({ error: 'unauthorized' });

    // 2. Handler ctx.status(201).json(...) strips undeclared secret fields!
    const created = await app.request('/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-auth': 'ok' },
      body: JSON.stringify({ name: 'Alice' })
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: 42, name: 'Alice' });
  });

  test('bareTreaty preserves compile-time type inference when per-route middlewares are inserted', async () => {
    const mw1: Middleware = (ctx) => { ctx.set('m1', true); };
    const mw2: Middleware = (ctx) => { ctx.set('m2', true); };

    const app = new BareJS()
      .post('/orders/:id', mw1, {
        body: Type.Object({ item: Type.String(), qty: Type.Number() }),
        response: Type.Object({ orderId: Type.String(), item: Type.String(), qty: Type.Number() })
      }, (ctx) => ({
        orderId: ctx.params.id,
        item: ctx.body.item,
        qty: ctx.body.qty,
        secretCost: 999
      }))
      .get('/ping/:code', mw1, mw2, (ctx) => ({
        code: ctx.params.code,
        m1: Boolean(ctx.get('m1')),
        m2: Boolean(ctx.get('m2'))
      }));

    const client = bareTreaty<typeof app>(app);

    const postRes = await client.orders({ id: 'ORD-7' }).post({
      body: { item: 'coffee', qty: 2 }
    });
    expect(postRes.ok).toBe(true);
    if (postRes.ok) {
      // Compile-time inferred fields (no `any`!)
      const orderId: string = postRes.data.orderId;
      const qty: number = postRes.data.qty;
      expect(orderId).toBe('ORD-7');
      expect(qty).toBe(2);
      expect((postRes.data as any).secretCost).toBeUndefined();
    }

    const getRes = await client.ping({ code: 'OK' }).get();
    expect(getRes.ok).toBe(true);
    if (getRes.ok) {
      const code: string = getRes.data.code;
      const both: boolean = getRes.data.m1 && getRes.data.m2;
      expect(code).toBe('OK');
      expect(both).toBe(true);
    }
  });
});
