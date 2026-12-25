import { describe, expect, test } from 'bun:test';
import { BareJS, Type, rateLimit } from '../src/index';
import { RateTable } from '../src/security/rate-table';
import { createQueue } from '../src/utils/queue';

const strict = { additionalProperties: false };
const reply = async (response: any, value: unknown): Promise<any> => {
  const app = new BareJS();
  app.get('/', { response }, () => value as any);
  const res = await app.fetch(new Request('http://localhost/'));
  return res.status === 200 ? res.json() : res.status;
};

describe('a response union does not send what the matching branch leaves out', () => {
  const user = { id: 1, password: 'secret' };
  const open = Type.Object({ user: Type.Record(Type.String(), Type.Any()) }, strict);
  const closed = Type.Object({ user: Type.Object({ id: Type.Number() }, strict), kind: Type.Optional(Type.String()) });

  test('a field that another branch only accepts without naming it', async () => {
    for (const response of [Type.Union([open, closed]), Type.Union([closed, open]), { oneOf: [open, closed] }]) {
      expect((await reply(response, { user, kind: 'x' })).user).toEqual({ id: 1 });
      expect((await reply(Type.Array(response as any), [{ user, kind: 'x' }]))[0].user).toEqual({ id: 1 });
    }
    // Each of them leaves something out
    const a = Type.Object({ u: Type.Any(), m: Type.Object({ id: Type.Number() }, strict) }, strict);
    const b = Type.Object({ u: Type.Object({ id: Type.Number() }, strict), m: Type.Any() }, strict);
    expect(await reply(Type.Union([a, b]), { u: user, m: user, x: 1 })).toEqual({ u: { id: 1 }, m: { id: 1 } });
  });

  test('a union in a union does not turn accepted fields into named ones', async () => {
    const any = { type: 'object', patternProperties: { '^(.*)$': {} } };
    const inner = { anyOf: [{ type: 'object', properties: { id: {}, name: {} }, ...strict }, { type: 'object', properties: { id: any, name: { type: 'object', properties: {} } } }] };
    const outer = { anyOf: [{ type: 'object', properties: { a: inner }, ...strict }, { type: 'object', properties: { a: { type: 'object', properties: { id: { type: 'object', properties: { n: {} }, ...strict } } } } }] };
    expect((await reply(outer, { a: { id: user, name: user, x: 1 }, b: {} })).a.id).toEqual({});
  });

  test('schemas with only `dependentRequired` or `propertyNames` accept fields without naming them', async () => {
    for (const rule of [{ dependentRequired: { a: ['b'] } }, { propertyNames: { pattern: '^\\S+$' } }]) {
      const response = { anyOf: [
        { type: 'object', properties: { user: { type: 'object', ...rule } }, required: ['user'], ...strict },
        { type: 'object', properties: { user: { type: 'object', properties: {}, ...strict } }, required: ['user'] }
      ] };
      expect(await reply(response, { user, extra: 1 })).toEqual({ user: {} });
    }
  });

  test('valid replies keep the fields that a branch names', async () => {
    const id = Type.Object({ id: Type.Number() });
    const full = Type.Object({ id: Type.Number(), name: Type.String() }, strict);
    expect(await reply(Type.Union([full, id]), { id: 1, name: 'Al', password: 'x' })).toEqual({ id: 1, name: 'Al' });
    expect(await reply(Type.Union([id, full]), { id: 1, name: 'Al', password: 'x' })).toEqual({ id: 1, name: 'Al' });
    // The value fits the open branch as it is
    expect(await reply(Type.Union([open, closed]), { user })).toEqual({ user });
    // No other branch fits
    expect(await reply(Type.Union([open, Type.Object({ error: Type.String() })]), { user, extra: 1 })).toEqual({ user });
  });

  test('two strict branches that both fit do not answer 500', async () => {
    const response = Type.Union([
      Type.Object({ id: Type.Number(), name: Type.String() }, strict),
      Type.Object({ id: Type.Number(), mail: Type.String() }, strict)
    ]);
    expect(await reply(response, { id: 1, name: 'Al', mail: 'a@b.c' })).toEqual({ id: 1, name: 'Al' });
  });
});

describe('a full rateLimit()', () => {
  test('does not forget a client that used its limit, or most of it', async () => {
    const app = new BareJS();
    app.get('/', rateLimit({ max: 5, maxEntries: 100, keyGenerator: (ctx) => ctx.req.headers.get('x-client')! }), () => 'ok');
    const hit = async (client: string) => (await app.fetch(new Request('http://localhost/', { headers: { 'x-client': client } }))).status;
    for (let i = 0; i < 5; i++) await hit('all');
    for (let i = 0; i < 4; i++) await hit('most');
    // Many new clients are served, and make nobody start again
    for (let i = 0; i < 1000; i++) expect(await hit(`new-${i}`)).toBe(200);
    expect(await hit('all')).toBe(429);
    expect(await hit('most')).toBe(200);
    expect(await hit('most')).toBe(429);
  });

  test('keeps its size, reuses expired places, and shares one counter when all clients are limited', () => {
    const table = new RateTable(1000, 2, 50);
    for (let i = 0; i < 50; i++) for (let n = 0; n < 3; n++) table.hit(`limited-${i}`, 0);
    expect([1, 2, 3].map((i) => table.hit(`new-${i}`, 1).count)).toEqual([1, 2, 3]);
    expect(table.hit('limited-7', 2).count).toBe(4);
    for (let i = 0; i < 200; i++) expect(table.hit(`later-${i}`, 1001).count).toBe(1);
    expect(table.prune(1002)).toBe(50);
    expect(table.prune(5000)).toBe(0);
    expect(table.hit('later-199', 5000).count).toBe(1);
  });

  test('takes a steady time per new client', () => {
    const table = new RateTable(60_000, 5, 100_000);
    for (let i = 0; i < 100_000; i++) table.hit(`a${i}`, 0);
    const start = performance.now();
    for (let i = 0; i < 100_000; i++) table.hit(`b${i}`, 1);
    // It took about 8 seconds when each one searched the map from its start
    expect(performance.now() - start).toBeLessThan(2500);
  });
});

test('createQueue() reports jobs that it cannot save', async () => {
  const { error } = console;
  const reported: string[] = [];
  console.error = (text) => { reported.push(String(text)); };
  try {
    let done = 0;
    const store = { get: async () => undefined, set: async () => { throw new Error('store is down'); }, del: async () => {} };
    const queue = createQueue({ store: store as any }).process('mail', () => { done++; });
    queue.enqueue('mail', {});
    queue.enqueue('mail', {});
    await queue.drain();
    expect(done).toBe(2);
    expect(reported.length).toBe(1);
    expect(reported[0]).toContain('could not be saved');
  } finally {
    console.error = error;
  }
});
