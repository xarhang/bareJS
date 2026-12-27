import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { BareJS, idempotency } from '../src/index';
import { BareJS as BareEdge } from '../src/edge';
import { EdgeContext } from '../src/edge/context';
import { toolsFromMcp } from '../src/utils/agent';
import { createMemory, storeMemoryDriver } from '../src/utils/memory';
import { staticFile } from '../src/utils/static';
import { memoryStore, type BareStore } from '../src/utils/store';
import { defineWorkflow } from '../src/utils/workflow';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A store whose calls take time, so that overlapping read-modify-write cycles really overlap. */
const slowStore = (ttls: Record<string, number | undefined> = {}): BareStore => {
  const inner = memoryStore();
  return {
    get: async (k: string) => { await sleep(1); return inner.get(k); },
    set: async (k: string, v: any, ttl?: number) => { ttls[k] = ttl; await sleep(1); return inner.set(k, v, ttl); },
    del: async (k: string) => { await sleep(1); return inner.del(k); },
    incr: async (k: string, ttl: number) => inner.incr!(k, ttl)
  } as BareStore;
};

describe('barejs/workflow durability', () => {
  it('runs a step once when it takes longer than lockTtlMs', async () => {
    const store = slowStore();
    let runs = 0;
    const worker = () => defineWorkflow('long-step', async (_input, step) => step.run('work', async () => {
      runs++;
      await sleep(1500); // Both are long enough for a busy machine, which can stop a process for 100 ms
      return 'done';
    }), { store, lockTtlMs: 600, lockRetryMs: 5 });
    const [a, b] = await Promise.all([
      worker().start({}, { runId: 'r1' }),
      worker().start({}, { runId: 'r1' })
    ]);
    expect(runs).toBe(1);
    expect(a.output).toBe('done');
    expect(b.output).toBe('done');
  });

  it('resumes every run that went to sleep at the same time', async () => {
    const wf = defineWorkflow('sleepers', async (_input, step) => {
      await step.sleep('nap', 1000); // longer than it takes to save the run, or it does not go to sleep
      return 'awake';
    }, { store: slowStore(), suspendOnSleep: true });
    await Promise.all(Array.from({ length: 10 }, (_, i) => wf.start({}, { runId: `s${i}` })));
    await sleep(1050);
    const resumed = await wf.resumeDue();
    expect(resumed.length).toBe(10);
    expect(resumed.every((r) => r.status === 'completed')).toBe(true);
  });

  it('keeps a sleeping run for longer than ttlMs when the sleep is longer', async () => {
    const ttls: Record<string, number | undefined> = {};
    const wf = defineWorkflow('long-sleep', async (_input, step) => {
      await step.sleep('nap', 60_000);
    }, { store: slowStore(ttls), suspendOnSleep: true, ttlMs: 1_000 });
    await wf.start({}, { runId: 'r1' });
    const kept = Object.entries(ttls).filter(([k]) => !k.includes('lock'));
    expect(kept.length).toBeGreaterThanOrEqual(2);
    for (const [, ttl] of kept) expect(ttl!).toBeGreaterThan(60_000);
  });

  it('does not end an in-memory sleep at once when it is longer than a timer can hold', async () => {
    const wf = defineWorkflow('month', async (_input, step) => {
      await step.sleep('nap', 30 * 86_400_000);
    }, { lockTtlMs: 0 });
    const realSetTimeout = globalThis.setTimeout;
    let asked = 0;
    const waiting = new Promise<void>((resolve) => {
      (globalThis as any).setTimeout = (fn: any, ms?: number, ...rest: any[]) => {
        if ((ms ?? 0) < 1_000_000) return realSetTimeout(fn, ms, ...rest);
        asked = ms!;
        resolve();
        return 0;
      };
    });
    try {
      void wf.start({}, { runId: 'r1' });
      await waiting;
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(asked).toBe(0x7fffffff);
  });

  it('saves a received event before deleting it, and never uses it twice', async () => {
    const inner = memoryStore();
    let failDelete = false;
    const store = {
      get: async (k: string) => inner.get(k),
      set: async (k: string, v: any, ttl?: number) => inner.set(k, v, ttl),
      incr: async (k: string, ttl: number) => inner.incr!(k, ttl),
      del: async (k: string) => {
        if (failDelete && k.startsWith('wf:evt:')) throw new Error('process stopped');
        return inner.del(k);
      }
    } as unknown as BareStore;
    const wf = defineWorkflow('events', async (_input, step) => {
      const first = await step.run('prepare', () => 1);
      const a = await step.waitForEvent<string>('a', 'go');
      const b = await step.waitForEvent<string>('b', 'go');
      return [first, a, b];
    }, { store });

    const encoded = 'wf:evt:events:r1:go';
    await inner.set(encoded, { id: 'event-1', payload: 'one' });
    failDelete = true;
    await wf.start({}, { runId: 'r1' }).catch(() => {});
    failDelete = false;
    const state = (await wf.status('r1'))!;
    expect(state.steps['a']).toMatchObject({ status: 'completed', value: 'one' });

    const resumed = await wf.start({}, { runId: 'r1' });
    expect(resumed.steps['b']).toBeUndefined();
    expect((await wf.sendEvent('r1', 'go', 'two')).output).toEqual([1, 'one', 'two']);
  });
});

describe('barejs/memory under concurrent writes', () => {
  const scope = { tenantId: 't', userId: 'u' };

  it('keeps every record when two processes save to one scope', async () => {
    const store = slowStore();
    const workers = [0, 1].map(() => createMemory({ driver: storeMemoryDriver(store) }));
    await Promise.all(Array.from({ length: 20 }, (_, i) => workers[i % 2]!.save(scope, { content: `note ${i}` })));
    expect((await workers[0]!.list(scope, { limit: 100 })).length).toBe(20);
  });

  it('keeps both changes when update() and link() overlap', async () => {
    const memory = createMemory({ driver: storeMemoryDriver(slowStore()) });
    await memory.save(scope, { id: 'a', content: 'old' });
    await memory.save(scope, { id: 'b', content: 'other' });
    await Promise.all([memory.link(scope, 'a', 'b'), memory.update(scope, 'a', { content: 'new' })]);
    expect(await memory.get(scope, 'a')).toMatchObject({ content: 'new', links: ['b'] });
  });

  it('finds the new text, not the old, after an update', async () => {
    const memory = createMemory();
    await memory.save(scope, { id: 'a', content: 'mango harvest' });
    expect((await memory.search(scope, 'mango')).length).toBe(1);
    await memory.update(scope, 'a', { content: 'papaya harvest' });
    expect((await memory.search(scope, 'mango')).length).toBe(0);
    expect((await memory.search(scope, 'papaya')).length).toBe(1);
  });
});

describe('toolsFromMcp() over SSE', () => {
  it('returns as soon as the reply arrives, even if the server keeps the stream open', async () => {
    let cancelled = 0;
    const encoder = new TextEncoder();
    const fetchImpl = (async (_url: string, init: any) => {
      const msg = JSON.parse(init.body);
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const result = msg.method === 'tools/list'
        ? { tools: [{ name: 'echo', description: 'ລາວ', inputSchema: { type: 'object' } }] }
        : {};
      const reply = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }, null, 1).split('\n').map((l) => `data: ${l}`);
      const bytes = encoder.encode(
        `: ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n${reply.join('\r\n')}\r\n\r\n`
      );
      return new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        },
        cancel() { cancelled++; }
      }), { headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    const tools = await Promise.race([
      toolsFromMcp('http://mcp.test/', { fetchImpl }),
      sleep(2_000).then(() => { throw new Error('still waiting for the stream to close'); })
    ]);
    expect(tools.map((t) => t.description)).toEqual(['ລາວ']);
    expect(cancelled).toBe(2);
  });
});

describe('handlers that return bytes, blobs or streams', () => {
  const bytes = new Uint8Array([0, 1, 255]);
  const streamOf = (text: string) => new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    }
  });
  const read = async (res: Response) => [...new Uint8Array(await res.arrayBuffer())];

  for (const [name, make] of [['BareJS', () => new BareJS()], ['barejs/edge', () => new BareEdge()]] as Array<[string, () => any]>) {
    it(`${name} sends them as they are`, async () => {
      const app = make();
      app.get('/bytes', () => bytes);
      app.get('/buffer', (_ctx: any) => bytes.slice().buffer);
      app.get('/blob', () => new Blob(['hi'], { type: 'image/png' }));
      app.get('/stream', async (_ctx: any) => streamOf('hi'));
      app.get('/typed', (ctx: any) => {
        ctx.setHeader('content-type', 'image/gif');
        ctx.setHeader('x-extra', '1');
        ctx.status(201);
        return bytes;
      });
      const get = (path: string): Promise<Response> => Promise.resolve(app.fetch(new Request(`http://localhost${path}`)));

      expect(await read(await get('/bytes'))).toEqual([0, 1, 255]);
      expect(await read(await get('/buffer'))).toEqual([0, 1, 255]);
      const blob = await get('/blob');
      expect(blob.headers.get('content-type')).toBe('image/png');
      expect(await blob.text()).toBe('hi');
      const stream = await get('/stream');
      expect(stream.headers.get('content-type')).toBe('application/octet-stream');
      expect(await stream.text()).toBe('hi');
      const typed = await get('/typed');
      expect(typed.status).toBe(201);
      expect(typed.headers.get('content-type')).toBe('image/gif');
      expect(typed.headers.get('x-extra')).toBe('1');
      expect(await read(typed)).toEqual([0, 1, 255]);
    });
  }

  it('skips the response schema and replays from idempotency()', async () => {
    const app = new BareJS();
    let calls = 0;
    app.get('/schema', { response: z.object({ ok: z.boolean() }) } as any, () => bytes);
    app.post('/once', idempotency(), () => { calls++; return bytes; });
    expect(await read(await app.fetch(new Request('http://localhost/schema')))).toEqual([0, 1, 255]);
    const post = () => app.fetch(new Request('http://localhost/once', { method: 'POST', headers: { 'idempotency-key': 'k1' } }));
    expect(await read(await post())).toEqual([0, 1, 255]);
    expect(await read(await post())).toEqual([0, 1, 255]);
    expect(calls).toBe(1);
  });
});

describe('JSON body key filtering', () => {
  const body = '{"a":{"__proto__":{"x":1},"constructor":1,"b":[{"prototype":2,"c":3}]},"\\u005f_proto__":1,"d":"constructor"}';
  const clean = { a: { b: [{ c: 3 }] }, d: 'constructor' };
  const request = () => new Request('http://localhost/', { method: 'POST', body, headers: { 'content-type': 'application/json' } });

  it('drops prototype pollution keys at any depth on every runtime entry', async () => {
    const parsed = await new EdgeContext(request()).jsonBody<any>();
    expect(parsed).toEqual(clean);
    expect(Object.hasOwn(parsed, '__proto__')).toBe(false);
    const app = new BareJS();
    app.post('/', async (ctx: any) => ctx.json(await ctx.jsonBody()));
    expect(await (await app.fetch(request())).json()).toEqual(clean);
  });
});

describe('staticFile() as a route handler', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'barejs-static-'));
    writeFileSync(join(dir, 'small.txt'), 'small');
    writeFileSync(join(dir, 'large.txt'), 'x'.repeat(200_000));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('answers 404 for a missing file, using setNotFound()', async () => {
    const app = new BareJS();
    app.get('/*', staticFile(dir));
    expect((await app.fetch(new Request('http://localhost/none.txt'))).status).toBe(404);
    app.setNotFound(() => 'nothing here');
    const custom = await app.fetch(new Request('http://localhost/none.txt'));
    expect(custom.status).toBe(404);
    expect(await custom.text()).toBe('nothing here');
  });

  it('serves small and large files whole, and sees a change behind the metadata cache', async () => {
    const app = new BareJS();
    app.get('/*', staticFile(dir, { cacheMetadata: true }));
    const text = async (p: string) => (await app.fetch(new Request(`http://localhost${p}`))).text();
    expect((await text('/large.txt')).length).toBe(200_000);
    expect(await text('/small.txt')).toBe('small');
    writeFileSync(join(dir, 'small.txt'), 'changed');
    expect(await text('/small.txt')).toBe('changed');
  });
});
