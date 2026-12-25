import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { BareEdge } from '../src/edge';
import { idempotency } from '../src/security/idempotency';
import { idempotency as edgeIdempotency } from '../src/security/edge-idempotency';
import { timeout } from '../src/security/timeout';
import { compress } from '../src/utils/compress';
import { etag } from '../src/utils/etag';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stream without an end, and a function that waits until its source is told to stop. */
const endless = () => {
  let stopped = false;
  const stream = new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(8)),
    cancel: () => { stopped = true; }
  }, { highWaterMark: 0 });
  const isStopped = async () => {
    for (let i = 0; i < 100 && !stopped; i++) await sleep(10);
    return stopped;
  };
  return { stream, isStopped };
};

const APPS: Record<string, () => any> = { BareJS: () => new BareJS(), BareEdge: () => new BareEdge() };
const SETUPS: Record<string, (app: any, handler: () => Promise<any>) => void> = {
  'on the route': (app, handler) => app.get('/x', timeout(20), handler),
  'for the app': (app, handler) => app.use(timeout(20)).get('/x', handler),
  'called by middleware of the app': (app, handler) => app.use((ctx: any, next: any) => timeout(20)(ctx, next)).get('/x', handler),
  'twice': (app, handler) => app.use(timeout(200)).get('/x', timeout(20), handler),
  'inside compress()': (app, handler) => app.use(compress()).get('/x', timeout(20), handler),
  'inside etag()': (app, handler) => app.use(etag()).get('/x', timeout(20), handler)
};

describe('a reply that comes after the 408 of timeout()', () => {
  for (const [name, create] of Object.entries(APPS)) {
    for (const [setup, add] of Object.entries(SETUPS)) {
      it(`${name}, ${setup}: its stream is cancelled`, async () => {
        for (const isThrown of [false, true]) {
          const { stream, isStopped } = endless();
          const app = create();
          add(app, async () => {
            await sleep(60);
            const reply = new Response(stream);
            if (isThrown) throw reply;
            return reply;
          });
          const res = await app.fetch(new Request('http://localhost/x', { headers: { 'accept-encoding': 'gzip' } }));
          expect(res.status).toBe(408);
          await res.text();
          expect(await isStopped()).toBe(true);
        }
      });
    }

    it(`${name}: a reply in time is not touched`, async () => {
      const app = create();
      app.get('/x', timeout(500), async () => { await sleep(5); return new Response('whole'); });
      const res = await app.fetch(new Request('http://localhost/x'));
      await sleep(20);
      expect(await res.text()).toBe('whole');
    });
  }

  for (const [name, create, guard] of [['BareJS', APPS.BareJS!, idempotency], ['BareEdge', APPS.BareEdge!, edgeIdempotency]] as const) {
    it(`${name}: idempotency() still keeps a late reply for the retry`, async () => {
      let runs = 0;
      const app = create();
      app.post('/x', guard(), timeout(20), async () => { await sleep(60); runs++; return new Response(new Blob(['paid']).stream()); });
      const post = () => app.fetch(new Request('http://localhost/x', { method: 'POST', headers: { 'idempotency-key': 'k' } }));
      expect((await post()).status).toBe(408);
      await sleep(150);
      const again = await post();
      expect(`${again.status} ${await again.text()} ${runs}`).toBe('200 paid 1');
    });
  }
});
