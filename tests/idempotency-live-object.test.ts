import { describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { BareJS } from '../src/core/bare';
import { idempotency } from '../src/security/idempotency';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Works like a store over the network, and writes the entry only at the end. */
const slowStore = () => {
  const entries = new Map<string, any>();
  const waiting: Array<() => void> = [];
  return {
    /** Resolves when the store has begun to save. */
    saving: () => new Promise<void>((r) => waiting.push(r)),
    async get(key: string) { return entries.get(key); },
    async set(key: string, entry: any) {
      waiting.splice(0).forEach((r) => r());
      await sleep(15);
      entries.set(key, entry.rawBody ? entry : { ...entry, body: JSON.parse(JSON.stringify(entry.body)) });
    },
    async acquire() { return true; },
    async release() {}
  };
};
const post = (app: BareJS) => app.fetch(new Request('http://localhost/pay', { method: 'POST', headers: { 'idempotency-key': 'k1' }, body: '{}' }));

describe('idempotency() with a store and an object that the app keeps', () => {
  const row = { id: 1, status: 'new', by: '' };
  const pay = () => Object.assign(row, { status: 'paid', by: 'ann' });
  const apps: Record<string, (app: BareJS, idem: any) => void> = {
    'for the whole app': (app, idem) => { app.use(idem); app.post('/pay', pay); },
    'on the route': (app, idem) => app.post('/pay', idem, pay),
    'with an async handler': (app, idem) => app.post('/pay', idem, async () => { await sleep(1); return pay(); }),
    'with a response schema': (app, idem) => app.post('/pay', { response: Type.Object({ id: Type.Number(), status: Type.String(), by: Type.String() }) } as any, idem, pay),
    'with other middleware': (app, idem) => { app.use(async (_: any, next: any) => next()); app.use(idem); app.post('/pay', async (_: any, next: any) => next(), pay); },
    'with a header and a status': (app, idem) => app.post('/pay', idem, (ctx: any) => { ctx.setHeader('x-a', '1'); ctx.status(201); return pay(); }),
    'in a list': (app, idem) => app.post('/pay', idem, () => [pay()])
  };
  for (const [name, build] of Object.entries(apps)) {
    it(`sends and repeats what the handler returned, ${name}`, async () => {
      const store = slowStore();
      const app = new BareJS();
      build(app, idempotency({ store: store as any }));
      const saving = store.saving();
      const first = post(app);
      await saving;
      Object.assign(row, { status: 'cancelled', by: 'bob' });
      const paid = { id: 1, status: 'paid', by: 'ann' };
      const want = name === 'in a list' ? [paid] : paid;
      const res = await first;
      expect(await res.json()).toEqual(want);
      const again = await post(app);
      expect(again.headers.get('x-idempotent-replayed')).toBe('true');
      expect(again.status).toBe(res.status);
      expect(await again.json()).toEqual(want);
    });
  }

  it('keeps the bytes of values that JSON writes in its own way', async () => {
    let calls = 0;
    const values: any[] = [
      { d: new Date(0), u: undefined, n: NaN, z: -0, s: '\ud800', 2: 'b', 1: 'a' }, JSON.parse('{"__proto__":{"a":1},"b":2}'), [undefined, () => 1], {}, [],
      { toJSON() { return { calls: ++calls }; } }, Object.create(null), new Map([[1, 2]])
    ];
    for (const value of values) {
      const app = new BareJS();
      app.post('/pay', idempotency({ store: slowStore() as any }), () => value);
      calls = 0;
      const want = await Response.json(value).text();
      calls = 0;
      expect(await (await post(app)).text()).toBe(want);
      expect(await (await post(app)).text()).toBe(want);
    }
  });
});
