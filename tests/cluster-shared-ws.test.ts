import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { freePort } from './shims/free-port';

const ROOT = resolve(import.meta.dirname, '..');
const ON_BUN = Boolean(process.versions.bun);
// Node.js cannot run the sources, so its tests need `bun run build`
const DIST = join(ROOT, 'dist/node.js');

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (done: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await wait(10);
  return done();
};

const app = (entry: string) => `
import { BareJS } from ${JSON.stringify(pathToFileURL(entry).href)};
const app = new BareJS();
app.ws('/ws', {
  open(ws) { ws.subscribe('room'); ws.send('pid ' + process.pid); },
  message(ws, msg) {
    const text = String(msg);
    if (text === 'bytes') {
      const all = new Uint8Array([9, 9, 1, 2, 255, 9]);
      ws.publish('room', all.subarray(2, 5));
    } else if (text === 'many') {
      for (let i = 0; i < 500; i++) ws.publish('room', 'n' + i);
    } else if (text === 'large') {
      ws.publish('room', 'x'.repeat(1 << 20));
    } else ws.publish('room', text);
  }
});
await app.listenCluster(Number(process.env.PORT), 2, '127.0.0.1', { engine: 'http' });
`;

interface Client { ws: WebSocket; pid: number; got: Array<string | number[]> }

for (const [name, command, entry, isReady] of [
  ['Bun', ON_BUN ? process.execPath : 'bun', join(ROOT, 'src/index.ts'), ON_BUN && process.platform === 'linux'], // elsewhere, one worker gets all connections
  ['Node.js', 'node', DIST, existsSync(DIST)]
] as const) {
  describe.skipIf(!isReady)(`publish() reaches the other workers of listenCluster() on ${name}`, () => {
    let dir: string;
    let port: number;
    let main: ChildProcess;
    let a: Client;
    let b: Client;

    const connect = () => new Promise<Client>((done, fail) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.binaryType = 'arraybuffer';
      const client: Client = { ws, pid: 0, got: [] };
      ws.onerror = () => fail(new Error('connection failed'));
      ws.onmessage = ({ data }) => {
        if (typeof data === 'string' && data.startsWith('pid ')) {
          client.pid = Number(data.slice(4));
          done(client);
        } else client.got.push(typeof data === 'string' ? data : [...new Uint8Array(data as ArrayBuffer)]);
      };
    });
    /** A client of another worker than `other`. */
    const connectElsewhere = async (other: number) => {
      for (const end = Date.now() + 10_000; Date.now() < end;) {
        const client = await connect().catch(() => undefined);
        if (client && client.pid !== other) return client;
        client?.ws.close();
        await wait(20);
      }
      throw new Error('all connections went to one worker');
    };

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'bare-cluster-ws-'));
      const file = join(dir, 'app.mjs');
      writeFileSync(file, app(entry));
      port = await freePort();
      main = spawn(command, [file], { stdio: 'ignore', env: { ...process.env, NODE_CLUSTER_SCHED_POLICY: 'rr', PORT: String(port), NODE_ENV: 'production' } });
      a = await connectElsewhere(0);
      b = await connectElsewhere(a.pid);
    }, 30_000);

    afterAll(async () => {
      a?.ws.close();
      b?.ws.close();
      const ended = new Promise((r) => main.once('exit', r));
      main.kill('SIGTERM');
      await Promise.race([ended, wait(6000)]);
      main.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }, 30_000);

    it('sends text and bytes unchanged, and nothing back to the sender', async () => {
      a.got = [];
      b.got = [];
      a.ws.send('ສະບາຍດີ');
      a.ws.send('bytes');
      a.ws.send('large');
      expect(await until(() => b.got.length === 3)).toBe(true);
      expect(b.got[0]).toBe('ສະບາຍດີ');
      expect(b.got[1]).toEqual([1, 2, 255]);
      expect((b.got[2] as string).length).toBe(1 << 20);
      expect(a.got).toEqual([]);
    }, 20_000);

    it('keeps the order of messages, each one once', async () => {
      b.got = [];
      a.ws.send('many');
      expect(await until(() => b.got.length >= 500)).toBe(true);
      await wait(50);
      expect(b.got).toEqual(Array.from({ length: 500 }, (_, i) => `n${i}`));
    }, 20_000);

    it('also reaches a worker that replaced another one', async () => {
      process.kill(b.pid, 'SIGKILL');
      await wait(100);
      b = await connectElsewhere(a.pid);
      a.ws.send('hello');
      expect(await until(() => b.got.length === 1)).toBe(true);
      expect(b.got).toEqual(['hello']);
      a.got = [];
      b.ws.send('hi');
      expect(await until(() => a.got.length === 1)).toBe(true);
    }, 30_000);
  });
}
