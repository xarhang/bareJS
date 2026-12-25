import { describe, expect, it } from 'bun:test';
import { BareJS, idempotency } from '../src/index';
import { BareEdge, idempotency as edgeIdempotency } from '../src/edge';
import { bareRpc } from '../src/client/index';
import { encodeKey, encodeText } from '../src/core/encode';
import { cache } from '../src/utils/cache';
import { mcp } from '../src/utils/mcp';
import { memoryStore, toCacheStore } from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';

// A JSON body can hold these, and `encodeURIComponent()` throws on them
const HALVES = ['\ud83d', '\ude00'];
const post = (path: string, body: unknown, headers = {}) =>
  new Request(`http://a${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('half a surrogate pair', () => {
  it('is encoded without an error, and keys stay different', () => {
    expect(encodeText('a\ud83d😀')).toBe('a%EF%BF%BD%F0%9F%98%80');
    expect(encodeText('\ude00\ud83d')).toBe('%EF%BF%BD%EF%BF%BD');
    expect(encodeKey('a b/😀')).toBe(encodeURIComponent('a b/😀'));
    const keys = [...HALVES, '\ufffd', '%ud83d', 'ud83d', '\ude00\ud83d', '😀'].map(encodeKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  for (const [name, App, idem] of [['BareJS', BareJS, idempotency], ['BareEdge', BareEdge, edgeIdempotency]] as any[]) {
    it(`${name}: can be in a cookie`, async () => {
      const app = new App();
      app.post('/', async (ctx: any) => {
        const { v } = await ctx.req.json();
        ctx.setCookie('plain', v);
        await ctx.setCookie('signed', v, { secret: 's'.repeat(32) });
        return ctx.text('ok');
      });
      app.get('/', async (ctx: any) => ctx.text(String(await ctx.getSignedCookie('signed', 's'.repeat(32)))));
      const res = await app.fetch(post('/', { v: 'a\ud83d' }));
      expect(res.status).toBe(200);
      const [plain, signed] = res.headers.getSetCookie();
      expect(plain).toContain('plain=a%EF%BF%BD;');
      const back = await app.fetch(new Request('http://a/', { headers: { cookie: signed.split(';')[0] } }));
      expect(await back.text()).toBe('a\ufffd');
    });

    it(`${name}: does not mix the cache() entries or idempotency() keys of two callers`, async () => {
      const app = new App();
      let caller = '';
      let runs = 0;
      const store = toCacheStore(memoryStore(), 60_000);
      const make = () => new Response(String(++runs));
      app.get('/text', cache({ cache: store, keyGenerator: () => caller }), make);
      app.get('/url', cache({ cache: store, keyGenerator: () => `http://k/${caller}` }), make);
      app.post('/idem', idem({ keyScope: () => caller }), make);
      for (const path of ['/text', '/url', '/idem']) {
        const seen = new Set<string>();
        for (caller of [...HALVES, '\ufffd']) {
          const again: string[] = [];
          for (let i = 0; i < 2; i++) {
            const res = await app.fetch(path === '/idem' ? post(path, {}, { 'idempotency-key': 'k' }) : new Request(`http://a${path}`));
            expect([path, res.status]).toEqual([path, 200]);
            again.push(await res.text());
            await new Promise((r) => setTimeout(r, 5));
          }
          expect(again[1]).toBe(again[0]!);
          seen.add(again[0]!);
        }
        expect([path, seen.size]).toEqual([path, 3]);
      }
    });
  }

  it('can be in an mcp() path argument', async () => {
    const app = new BareJS();
    app.get('/item/:id', (ctx: any) => ctx.json(ctx.params));
    app.get('/files/*', (ctx: any) => ctx.json(ctx.params));
    app.use(mcp());
    const list = await (await app.fetch(post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }))).json() as any;
    for (const tool of list.result.tools) {
      const [param] = Object.keys(tool.inputSchema.properties);
      const res = await app.fetch(post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: { [param!]: 'a\ud83d' } } }));
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).result.isError).toBe(false);
    }
    expect(list.result.tools.length).toBe(2);
  });

  it('can be in a workflow id and in a client path', async () => {
    const flow = defineWorkflow('w', async (input: any) => input, { store: memoryStore() });
    for (const id of HALVES) await flow.start({ id }, { runId: id });
    for (const id of HALVES) expect(((await flow.status(id)) as any).output).toEqual({ id });

    const app = new BareJS().get('/item/:id', (ctx: any) => ctx.json(ctx.params));
    const { data } = await (bareRpc(app) as any).item({ id: 'a\ud83d' }).get();
    expect(data).toEqual({ id: 'a\ufffd' });
  });
});
