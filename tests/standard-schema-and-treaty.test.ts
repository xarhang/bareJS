import { describe, expect, test } from 'bun:test';
import { BareJS, bareClient, bareTreaty, standard, validate, type StandardSchemaV1 } from '../src/index';

const makeStd = <T>(
  check: (v: any) => { value: T } | { issues: Array<{ message: string; path?: PropertyKey[] }> },
  isAsync = false
): StandardSchemaV1<any, T> => ({
  '~standard': {
    version: 1,
    vendor: 'test-std',
    validate(value: unknown) {
      const res = check(value);
      return isAsync ? Promise.resolve(res) : res;
    }
  }
});

describe('Universal Standard Schema v1 (Sync & Async Fail-Closed)', () => {
  test('validates body, params, query, headers, and response with sync & async Standard Schema', async () => {
    const bodySchema = makeStd<{ name: string }>(
      (v) => (v && typeof v.name === 'string' && v.name.length >= 2
        ? { value: { name: v.name.trim() } }
        : { issues: [{ message: 'name must be >= 2 chars', path: ['name'] }] }),
      true // async Promise!
    );

    const paramsSchema = makeStd<{ id: number }>(
      (v) => (/^\d+$/.test(String(v?.id))
        ? { value: { id: Number(v.id) } }
        : { issues: [{ message: 'id must be numeric', path: ['id'] }] }),
      true
    );

    const responseSchema = makeStd<{ id: number; name: string }>(
      (v) => (v && typeof v.name === 'string' && v.name !== 'forbidden'
        ? { value: { id: v.id, name: v.name } }
        : { issues: [{ message: 'forbidden output' }] }),
      true
    );

    const app = new BareJS()
      .post(
        '/items/:id',
        { params: paramsSchema, body: bodySchema, response: responseSchema },
        (ctx) => ({ id: ctx.params.id, name: ctx.body.name })
      )
      .post('/standalone', standard(bodySchema), (ctx) => ({ ok: true, name: ctx.body.name }))
      .post('/auto', validate(bodySchema), (ctx) => ({ ok: true, name: ctx.body.name }));

    // 1. Valid async body + params + response
    const okRes = await app.request('/items/42', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  Coffee  ' })
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ id: 42, name: 'Coffee' });

    // 2. Invalid async body MUST fail closed (400)
    const badBody = await app.request('/items/42', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' })
    });
    expect(badBody.status).toBe(400);

    // 3. Invalid async params MUST fail closed (400)
    const badParams = await app.request('/items/not-a-number', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Coffee' })
    });
    expect(badParams.status).toBe(400);

    // 4. Invalid async response MUST fail closed (500 RESPONSE_VALIDATION_FAILED)
    const badResp = await app.request('/items/42', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'forbidden' })
    });
    expect(badResp.status).toBe(500);
    const badRespJson = await badResp.json();
    expect(badRespJson.code).toBe('RESPONSE_VALIDATION_FAILED');

    // 5. Standalone standard() and validate() auto-dispatch
    const s1 = await app.request('/standalone', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Tea' })
    });
    expect(s1.status).toBe(200);
    expect(await s1.json()).toEqual({ ok: true, name: 'Tea' });

    const s2 = await app.request('/auto', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a' })
    });
    expect(s2.status).toBe(400);
  });

  test('async Standard Schema that rejects fails closed (400)', async () => {
    const throwingStd: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'throwing',
        validate: () => Promise.reject(new Error('DB lookup failed'))
      }
    };
    const app = new BareJS().post('/check', { body: throwingStd }, () => ({ ok: true }));
    const res = await app.request('/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ any: 1 })
    });
    expect(res.status).toBe(400);
  });
});

describe('bareClient.safe, bareTreaty (Chained Proxy), and Typed WebSocket', () => {
  test('client.safe returns discriminated Result union without throwing on 4xx/5xx', async () => {
    const app = new BareJS()
      .get('/ok', () => ({ hello: 'world' }))
      .get('/fail', (ctx) => ctx.status(401).json({ reason: 'unauthorized' }));

    const client = bareClient(app);

    const r1 = await client.safe.get('/ok');
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.status).toBe(200);
      expect(r1.data).toEqual({ hello: 'world' });
      expect(r1.error).toBeNull();
    }

    const r2 = await client.safe.get('/fail');
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.status).toBe(401);
      expect(r2.data).toBeNull();
      expect(r2.error).toEqual({ reason: 'unauthorized' });
    }
  });

  test('bareTreaty supports chained Proxy paths, params, query, and body in-memory', async () => {
    const app = new BareJS()
      .get('/ping', () => 'pong')
      .get('/api/users/:id', (ctx) => ({ id: ctx.params.id, full: ctx.query.full === 'true' }))
      .post('/api/orders', async (ctx) => {
        const b = await ctx.jsonBody();
        return ctx.status(201).json({ created: true, item: b.item });
      })
      .get('/v1/orgs/:org/members/:memberId', (ctx) => ({
        org: ctx.params.org,
        memberId: ctx.params.memberId
      }));

    const api = bareTreaty(app);

    const ping = await api.ping.get<string>();
    expect(ping.ok).toBe(true);
    expect(ping.data).toBe('pong');

    const user = await api.api.users({ id: 42 }).get<{ id: string; full: boolean }>({ query: { full: true } });
    expect(user.ok).toBe(true);
    expect(user.data).toEqual({ id: '42', full: true });

    const order = await api.api.orders.post<{ created: boolean; item: string }>({ body: { item: 'Espresso' } });
    expect(order.ok).toBe(true);
    expect(order.status).toBe(201);
    expect(order.data).toEqual({ created: true, item: 'Espresso' });

    const nested = await api.v1.orgs('acme').members(7).get<{ org: string; memberId: string }>();
    expect(nested.ok).toBe(true);
    expect(nested.data).toEqual({ org: 'acme', memberId: '7' });
  });

  test('client.ws and treaty.ws support typed in-memory WebSocket testing with JSON auto-serde', async () => {
    const app = new BareJS().ws('/ws/chat/:room', {
      open(ws) {
        ws.send(JSON.stringify({ event: 'joined', room: ws.data.params?.room }));
      },
      message(ws, msg) {
        const parsed = JSON.parse(String(msg));
        ws.send(JSON.stringify({ event: 'echo', room: ws.data.params?.room, text: parsed.text }));
      }
    });

    const api = bareTreaty(app);
    const received: any[] = [];
    const ws = api.ws.chat('general').subscribe<{ event: string; room: string; text?: string }, { text: string }>();
    ws.onMessage((msg) => received.push(msg));

    await new Promise((r) => setTimeout(r, 10));
    ws.send({ text: 'sabaidee' });

    expect(received).toEqual([
      { event: 'joined', room: 'general' },
      { event: 'echo', room: 'general', text: 'sabaidee' }
    ]);
    ws.close();
    expect(ws.readyState).toBe(3);
  });
});
