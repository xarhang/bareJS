/** WebSocket: any sequence of frames leaves the server alive, other sockets open, and valid messages intact. */
import type { Rng } from '../../prng.ts';
import net from 'node:net';
import { fail, sleep, text, type Area } from '../core.ts';
import { libWithoutWs } from './13-slow-input.ts';
import { exchange, rawRequest, wsFrame, wsHandshake, wsParse } from '../net.ts';

interface Frame { op: number; data: string; big: number; fin: boolean; mask: boolean; rsv: number }
interface Case { /** BareJS's own WebSocket parser, which Node.js uses when `ws` is not installed */ own?: boolean; guard: 'none' | 'use' | 'hook' | 'mw' | /** decides by the path of the url */ 'path'; handler: string; token: boolean; origin: string; path: string; frames: Frame[]; chunk: number; end: 'close' | 'destroy' | 'wait' }

const HANDLERS: Record<string, any> = {
  echo: { message(ws: any, m: any) { ws.send(m); } },
  json: { message(ws: any, m: any) { JSON.parse(String(m)); ws.send(m); } },
  asyncjson: { async message(ws: any, m: any) { await sleep(1); JSON.parse(String(m)); ws.send(m); } },
  late: { async message(ws: any, m: any) { await sleep(15); ws.send(m); ws.subscribe?.('t'); ws.publish?.('t', 'x'); ws.close(); } },
  openthrow: { open() { throw new Error('open'); }, message() {} },
  openasync: { async open() { await sleep(1); throw new Error('open'); }, message() {} },
  closethrow: { message(ws: any, m: any) { ws.send(m); }, close() { throw new Error('close'); } },
  twice: { message(ws: any, m: any) { ws.close(); ws.send(m); ws.close(); } }
};

const area: Area<Case> = {
  id: 3, name: 'websocket', title: 'WebSocket frames, handler errors and access', engines: ['bun', 'http', 'uws'],
  free: ['data', 'big', 'chunk'],
  seeds: [
    ...Object.keys(HANDLERS).map((handler): Case => ({ guard: 'none', handler, token: true, origin: '', path: '/ws', frames: [{ op: 1, data: '{bad', big: 0, fin: true, mask: true, rsv: 0 }], chunk: 0, end: handler === 'late' ? 'destroy' : 'wait' })),
    ...(['use', 'hook', 'mw'] as const).map((guard): Case => ({ guard, handler: 'echo', token: false, origin: 'http://evil.test', path: '/ws', frames: [], chunk: 0, end: 'close' })),
    ...['/ws/..', '/ws/a/%2e%2e/..', '/%77s/a'].map((path): Case => ({ guard: 'path', handler: 'echo', token: false, origin: '', path, frames: [], chunk: 0, end: 'close' })),
    { guard: 'none', handler: 'echo', token: true, origin: '', path: '/ws', frames: [{ op: 1, data: 'a', big: 0, fin: false, mask: true, rsv: 0 }, { op: 9, data: 'p', big: 0, fin: true, mask: true, rsv: 0 }, { op: 0, data: 'b', big: 0, fin: true, mask: true, rsv: 0 }, { op: 2, data: 'x', big: 70_000, fin: true, mask: true, rsv: 0 }], chunk: 7, end: 'close' }
  ],
  gen(r: Rng) {
    const wild = r.bool(0.35);
    const frames: Frame[] = [];
    let open = false;
    for (let i = r.int(0, 8); i > 0; i--) {
      if (wild) frames.push({ op: r.int(0, 15), data: text(r), big: r.pick([0, 0, 0, 125, 126, 65_536]), fin: r.bool(0.7), mask: r.bool(0.9), rsv: r.bool(0.9) ? 0 : r.int(1, 7) });
      else {
        const control = r.bool(0.2);
        const fin = control || r.bool(0.7);
        frames.push({ op: control ? r.pick([9, 10]) : open ? 0 : r.pick([1, 2]), data: r.bool(0.3) ? '{"a":1}' : text(r), big: control ? 0 : r.pick([0, 0, 0, 0, 125, 126, 65_535, 65_536, 300_000]), fin, mask: true, rsv: 0 });
        if (!control) open = !fin;
      }
    }
    return { own: r.bool(0.6), guard: r.pick(['none', 'none', 'use', 'hook', 'mw', 'path', 'path'] as const), handler: r.bool(0.4) ? 'echo' : r.pick(Object.keys(HANDLERS)), token: r.bool(0.7), origin: r.pick(['', '', 'http://localhost', 'http://evil.test', 'null']), path: r.pick(['/ws', '/ws', '/ws', '/%77s', '//ws', '/ws/', '/ws?x=1', Array.from({ length: r.int(1, 5) }, () => r.pick(['/ws', '/ws', '/a', '/..', '/.', '/%2e%2E', '/%77s', '/', '\\', '\\ws', '%2f..', '?/..', '#/..'])).join('')]), frames, chunk: r.pick([0, 0, 1, 2, 7, 1000]), end: r.pick(['close', 'destroy', 'wait'] as const) };
  },
  async run(c, t) {
    const { BareJS } = await (c.own ? libWithoutWs(t) : t.lib());
    const app = new BareJS();
    const deny = new Response('no', { status: 401 });
    const good = (req: Request) => req.headers.get('x-tok') === 'good';
    if (c.guard === 'use') app.use((ctx: any, next: any) => (good(ctx.req) ? next() : ctx.status(401).text('no')));
    if (c.guard === 'path') app.use((ctx: any, next: any) => (good(ctx.req) || !new URL(ctx.req.url).pathname.startsWith('/ws') ? next() : ctx.status(401).text('no')));
    if (c.guard === 'hook') app.onRequest((req: Request) => (good(req) ? undefined : deny.clone()));
    const entered: string[] = [];
    const h = HANDLERS[c.handler] ?? HANDLERS.echo;
    app.ws('/ws', { ...h, message(ws: any, m: any) { entered.push('m'); return h.message(ws, m); } });
    app.ws('/ws/*', { ...h });
    app.ws('/other', HANDLERS.echo);
    app.get('/ok', () => 'ok');
    const port = await t.serve(app);
    const tok: Array<[string, string]> = [['x-tok', 'good']];

    const connect = (path: string, headers: Array<[string, string]>) => new Promise<any>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      const state: any = { s, data: Buffer.alloc(0), closed: false, status: 0 };
      const settle = () => resolve(state);
      s.on('error', () => {});
      s.on('close', () => { state.closed = true; settle(); });
      s.on('data', (d) => {
        state.data = Buffer.concat([state.data, d]);
        if (state.status) return;
        const end = state.data.indexOf('\r\n\r\n');
        if (end !== -1) { state.status = Number(state.data.toString('latin1', 9, 12)); state.data = state.data.subarray(end + 4); settle(); }
      });
      s.write(wsHandshake(path, headers));
      t.cleanup(() => s.destroy());
      setTimeout(settle, 2000);
    });

    const bystander = await connect('/other', tok);
    if (bystander.status !== 101) fail('websocket: normal upgrade is refused', { status: bystander.status });
    const me = await connect(c.path, [...(c.token ? tok : []), ...(c.origin ? [['Origin', c.origin] as [string, string]] : [])]);
    const seen = [`${me.status}:${c.guard}:${c.handler}`];
    if (me.status === 101) {
      if (!c.token && (c.guard === 'use' || c.guard === 'hook' || c.guard === 'path')) fail(`websocket: ${c.guard} guard is skipped on upgrade`, { path: c.path });
      if (c.origin && c.origin !== 'http://localhost') fail('websocket: page of another site can connect', { origin: c.origin });
      const bytes = Buffer.concat(c.frames.map((f) => wsFrame(f.op & 15, Buffer.from(f.data.toWellFormed() + 'z'.repeat(Math.min(f.big, 400_000))), { fin: f.fin, mask: f.mask, rsv: f.rsv & 7 })));
      const step = c.chunk > 0 ? Math.max(c.chunk, Math.ceil(bytes.length / 300)) : Math.max(1, bytes.length);
      for (let i = 0; i < bytes.length && !me.s.destroyed; i += step) {
        me.s.write(bytes.subarray(i, i + step));
        if (c.chunk > 0) await new Promise((r) => setImmediate(r));
      }
      // What a correct server sends back
      const want: Buffer[] = [];
      let parts: Buffer[] | undefined;
      let valid = true;
      for (const f of c.frames) {
        const op = f.op & 15;
        const d = Buffer.from(f.data.toWellFormed() + 'z'.repeat(Math.min(f.big, 400_000)));
        if (!f.mask || f.rsv & 7 || (op > 2 && op !== 9 && op !== 10) || (op > 7 && (!f.fin || d.length > 125)) || (op === 0) !== (parts !== undefined && op < 8)) { valid = false; break; }
        if (op > 7) continue;
        parts = [...(parts ?? []), d];
        if (f.fin) { want.push(Buffer.concat(parts)); parts = undefined; }
      }
      if (c.end === 'destroy') { me.s.destroy(); await sleep(25); }
      else if (c.handler === 'echo') {
        for (let i = 0; i < 200 && !me.closed; i++) {
          if (wsParse(me.data).filter((f) => f.op === 1 || f.op === 2).length >= want.length) break;
          await sleep(5);
        }
        const got = wsParse(me.data).filter((f) => f.op === 1 || f.op === 2).map((f) => f.data);
        seen.push(`echo:${valid}:${want.length}:${me.closed}`);
        if (valid && (got.length !== want.length || got.some((g, i) => !g.equals(want[i]!)))) fail('websocket: message comes back changed or not at all', { want: want.map((b) => b.length), got: got.map((b) => b.length), closed: me.closed });
      } else await sleep(12);
      if (c.end === 'close') me.s.end(wsFrame(8, Buffer.from([3, 232])));
      seen.push(`end:${me.closed}:${entered.length > 0}`);
    }
    await sleep(3);
    bystander.s.write(wsFrame(1, 'still here'));
    for (let i = 0; i < 100 && !bystander.closed && wsParse(bystander.data).length === 0; i++) await sleep(5);
    if (wsParse(bystander.data)[0]?.data.toString() !== 'still here') fail('websocket: another socket stops working', { handler: c.handler, closed: bystander.closed });
    const ok = await exchange(port, [rawRequest('GET', '/ok', tok)], ['GET']);
    if (ok.list[0]?.status !== 200) fail('websocket: server stops answering HTTP', { handler: c.handler });
    return seen;
  }
};
export default area;
