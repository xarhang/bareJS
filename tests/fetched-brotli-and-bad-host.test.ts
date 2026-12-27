import { describe, expect, it, test } from 'bun:test';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { BareJS } from '../src/index';
import { ON_NODE } from '../src/core/lazy-request';
import { tryLoadUws } from '../src/runtime/uws';

/** Runs without the stand-in for `Bun` that vitest sets, so that the server is the one of Node.js. */
const asNode = <T>(run: () => T): T => {
  const bun = (globalThis as any).Bun;
  if (ON_NODE) delete (globalThis as any).Bun;
  try {
    return run();
  } finally {
    if (ON_NODE && bun) (globalThis as any).Bun = bun;
  }
};
const hasUws = ON_NODE && asNode(tryLoadUws) !== null;
const ON_BUN = process.versions.bun !== undefined;

// `decompress: false` exists only on Bun
describe.skipIf(!ON_BUN)('a brotli reply that fetch() did not decompress', () => {
  it('keeps its Content-Encoding, whatever the size of the first piece', async () => {
    // Varied data, so that the tables at the start are long
    let n = 7;
    const text = JSON.stringify(Array.from({ length: 900 }, (_, i) => ({ i, v: (n = (n * 48271) % 2147483647).toString(36), w: `ລາວ${n % 97}` })));
    const packed = zlib.brotliCompressSync(text);
    const gives = (size: number) => { try { return zlib.brotliDecompressSync(packed.subarray(0, size), { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH }).byteLength; } catch { return -1; } };
    expect(gives(64)).toBe(0); // Nothing decoded yet, and no error
    let first = 1;
    const upstream = http.createServer(async (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'br', 'content-type': 'application/json' });
      res.write(packed.subarray(0, first));
      await new Promise((done) => setTimeout(done, 15));
      res.end(packed.subarray(first));
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(upstream.address() as any).port}/`;
    const app = new BareJS()
      .get('/raw', () => fetch(url, { decompress: false } as any))
      .get('/plain', () => fetch(url));
    try {
      for (first of [1, 63, 64, 71, 200, 2000]) {
        const raw = await app.fetch(new Request('http://localhost/raw'));
        expect([first, raw.headers.get('content-encoding')]).toEqual([first, 'br']);
        expect(zlib.brotliDecompressSync(new Uint8Array(await raw.arrayBuffer())).toString()).toBe(text);
        const plain = await app.fetch(new Request('http://localhost/plain'));
        expect(plain.headers.get('content-encoding')).toBe(null);
        expect(await plain.text()).toBe(text);
      }
    } finally {
      upstream.close();
    }
  });
});

for (const engine of ['http', 'uws'] as const) {
  test.skipIf(!ON_NODE || (engine === 'uws' && !hasUws))(`a Host that makes no url is refused with 400 before the body, ${engine} engine`, async () => {
    const app = new BareJS().post('/fast', () => 'ok').post('/slow', (_ctx, next) => next(), () => 'ok');
    const server: any = asNode(() => app.listen(0, '127.0.0.1', false, { engine, maxRequestBodySize: 100 } as any));
    await server.ready;
    const ask = (path: string, host: string): Promise<string> => new Promise((resolve, reject) => {
      const socket = net.connect(server.port, '127.0.0.1');
      let text = '';
      socket.setTimeout(4000, () => socket.destroy(new Error('no answer')));
      socket.on('error', reject);
      socket.on('data', (part) => { text += part; if (text.includes('\r\n\r\n')) { resolve(text.split(' ')[1]!); socket.destroy(); } });
      socket.write(`POST ${path} HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\n\r\n12c\r\n${'x'.repeat(300)}\r\n0\r\n\r\n`);
    });
    try {
      for (const path of ['/fast', '/slow', '/missing']) expect([path, await ask(path, '1.2.3.999')]).toEqual([path, '400']);
      // node:http reads the body only when the handler does
      expect(await ask('/slow', 'a.test')).toBe(engine === 'uws' ? '413' : '200');
    } finally {
      await server.stop(true);
    }
  });
}
