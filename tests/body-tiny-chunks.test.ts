import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import net from 'node:net';
import { BareJS } from '../src/index';
import { ON_NODE } from '../src/core/lazy-request';
import { tryLoadUws } from '../src/runtime/uws';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isRealBun = typeof (globalThis as any).Bun?.version === 'string';
const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const isRealNode = !isRealBun && !isDeno && ON_NODE;
const hasGc = isRealBun || typeof (globalThis as any).gc === 'function';

const asNode = <T>(run: () => T): T => {
  const bun = (globalThis as any).Bun;
  if (!isRealBun) delete (globalThis as any).Bun;
  try {
    return run();
  } finally {
    if (!isRealBun && bun) (globalThis as any).Bun = bun;
  }
};
const hasUws = isRealNode && asNode(tryLoadUws) !== null;

const runGc = (): void => {
  if (isRealBun) (globalThis as any).Bun.gc(true);
  else if (typeof (globalThis as any).gc === 'function') (globalThis as any).gc();
};

const memUsed = (): number => {
  const m = process.memoryUsage();
  return m.heapUsed + m.external + m.arrayBuffers;
};

type Reader = 'text' | 'json' | 'arrayBuffer' | 'blob' | 'formData' | 'bytes';
const hasBytes = typeof (Request.prototype as any).bytes === 'function';
const READERS: Reader[] = hasBytes
  ? ['text', 'json', 'arrayBuffer', 'blob', 'formData', 'bytes']
  : ['text', 'json', 'arrayBuffer', 'blob', 'formData'];

const TYPES: Record<Reader, string> = {
  text: 'text/plain',
  json: 'application/json',
  arrayBuffer: 'application/octet-stream',
  blob: 'text/plain',
  formData: 'application/x-www-form-urlencoded',
  bytes: 'application/octet-stream'
};

/** `body` as chunks of one byte, written in blocks. Gives the reply and peak memory delta while the body arrives. */
const sendTiny = (
  port: number,
  path: string,
  type: string,
  body: string,
  measure = false
): Promise<{ reply: string; peakMb: number }> =>
  new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let reply = '';
    let peak = 0;
    let base = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (measure) {
      runGc();
      base = memUsed();
      timer = setInterval(() => {
        peak = Math.max(peak, memUsed() - base);
      }, 10);
    }
    socket.on('data', (d) => { reply += d.toString('latin1'); });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (timer) clearInterval(timer);
      resolve({ reply, peakMb: peak / 1048576 });
    });
    socket.write(`POST ${path} HTTP/1.1\r\nHost: a.test\r\nContent-Type: ${type}\r\nTransfer-Encoding: chunked\r\n\r\n`);
    (async () => {
      const bytes = Buffer.from(body, 'latin1');
      const BLOCK = 4096;
      for (let i = 0; i < bytes.length; i += BLOCK) {
        const parts: Buffer[] = [];
        for (let j = i; j < Math.min(i + BLOCK, bytes.length); j++) {
          parts.push(Buffer.from(`1\r\n${String.fromCharCode(bytes[j]!)}\r\n`, 'latin1'));
        }
        if (!socket.write(Buffer.concat(parts))) await new Promise((r) => socket.once('drain', r));
      }
      socket.end('0\r\n\r\n');
    })();
  });

const replyBody = (reply: string): string => {
  const idx = reply.indexOf('\r\n\r\n');
  if (idx === -1) return '';
  const raw = reply.slice(idx + 4);
  if (/transfer-encoding:\s*chunked/i.test(reply.slice(0, idx))) {
    return raw.replace(/^[0-9a-f]+\r\n/i, '').split('\r\n')[0] ?? '';
  }
  return raw;
};

const readWith = async (r: Request, reader: Reader): Promise<string> => {
  if (reader === 'text') return `${(await r.text()).length}`;
  if (reader === 'json') return `${(await r.json() as unknown[]).length}`;
  if (reader === 'arrayBuffer') return `${(await r.arrayBuffer()).byteLength}`;
  if (reader === 'bytes') return `${(await (r as any).bytes()).byteLength}`;
  if (reader === 'blob') {
    const b = await r.blob();
    return `${b.size}|${b.type.split(';')[0]}`;
  }
  return `${[...(await r.formData())].length}`;
};

const makePayload = (reader: Reader, size: number): string => {
  if (reader === 'json') {
    const items = Math.max(1, Math.floor((size - 2) / 2));
    return `[${Array.from({ length: items }, () => '0').join(',')}]`;
  }
  if (reader === 'formData') {
    const pairs = Math.max(1, Math.floor(size / 4));
    return 'a=b&'.repeat(pairs);
  }
  return 'x'.repeat(size);
};

const expectedFor = (reader: Reader, body: string): string => {
  if (reader === 'json') return `${(body.length - 1) / 2}`;
  if (reader === 'formData') return `${body.length / 4}`;
  if (reader === 'blob') return `${body.length}|text/plain`;
  return `${body.length}`;
};

const createTestApp = () => {
  const app = new BareJS();
  for (const reader of READERS) {
    app.post(`/${reader}`, async (c) => c.text(await readWith(c.req, reader)));
    app.post(`/clone-${reader}`, async (c) => {
      const c1 = c.req.clone();
      const c2 = c1.clone();
      const [a, b, d] = [await readWith(c2, reader), await readWith(c1, reader), await readWith(c.req, reader)];
      return c.text(`${a}/${b}/${d}`);
    });
  }
  app.post('/multipart', async (c) => {
    const fd = await c.req.formData();
    const f = fd.get('file') as File;
    return c.text(`${fd.get('meta')}|${f.name}|${(await f.text()).length}`);
  });
  app.post('/blob-mime', async (c) => {
    const b = await c.req.blob();
    return c.text(`${b.size}|${b.type}`);
  });
  app.post('/twice', async (c) => {
    const first = (await c.req.text()).length;
    let second = 'no error';
    try { await c.req.text(); } catch (err) { second = err instanceof TypeError ? 'TypeError' : String(err); }
    return c.text(`${first}|${second}|${c.req.bodyUsed}`);
  });
  app.post('/concurrent', async (c) => {
    const [a, b] = await Promise.allSettled([c.req.text(), c.req.text()]);
    const ok = a.status === 'fulfilled' ? a.value.length : -1;
    const err = b.status === 'rejected' && b.reason instanceof TypeError ? 'TypeError' : String(b.status);
    return c.text(`${ok}|${err}|${c.req.bodyUsed}`);
  });
  app.post('/stream', async (c) => {
    let total = 0;
    const reader = c.req.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value!.byteLength;
    }
    return c.text(`${total}`);
  });
  app.post('/upload-stream', async (c) => {
    let total = 0;
    for await (const part of c.uploadStream({ maxFileSize: 1_000_000 })) {
      if (part.type === 'file' && part.stream) {
        const reader = part.stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value!.byteLength;
        }
      }
    }
    return c.text(`${total}`);
  });
  app.post('/raw-text', async (c) => c.text(`${(await c.rawText(1_000_000)).length}`));
  app.post('/json-body', async (c) => c.text(`${(await c.jsonBody(1_000_000)).length}`));
  app.post('/form-valueless', async (c) => {
    const fd = await c.req.formData();
    return c.text(`${[...fd].length}`);
  });
  app.post('/form-valueless-clone', async (c) => {
    const copy = c.req.clone();
    const [a, b] = [[...(await copy.formData())].length, [...(await c.req.formData())].length];
    return c.text(`${a}/${b}`);
  });
  return app;
};

describe('a body in chunks of one byte (#115)', () => {
  const app = createTestApp();
  const small = new BareJS();
  let server: any;
  let smallServer: any;
  let port = 0;
  let smallPort = 0;

  beforeAll(async () => {
    small.post('/text', async (c) => c.text(`${(await c.req.text()).length}`));
    small.post('/raw-text', async (c) => c.text(`${(await c.rawText(1_000_000)).length}`));
    small.post('/json-body', async (c) => c.text(`${(await c.jsonBody(1_000_000)).length}`));

    server = await app.listen(0, '127.0.0.1', undefined, {
      ...(isRealBun || isDeno ? {} : { engine: 'http' }),
      maxRequestBodySize: 2_000_000
    });
    for (let i = 0; i < 200 && !(server.port > 0); i++) await wait(5);
    port = server.port;

    smallServer = await small.listen(0, '127.0.0.1', undefined, {
      ...(isRealBun || isDeno ? {} : { engine: 'http' }),
      maxRequestBodySize: 100_000
    });
    for (let i = 0; i < 200 && !(smallServer.port > 0); i++) await wait(5);
    smallPort = smallServer.port;
  });

  afterAll(async () => {
    await app.stop(true);
    await small.stop(true);
  });

  for (const reader of READERS) {
    it(`${reader}() gives the same result for 1-byte chunks, also after double clone()`, async () => {
      const body = makePayload(reader, reader === 'json' ? 2002 : 4000);
      const want = expectedFor(reader, body);
      const direct = await sendTiny(port, `/${reader}`, TYPES[reader], body);
      expect(direct.reply.startsWith('HTTP/1.1 200')).toBe(true);
      expect(replyBody(direct.reply)).toBe(want);
      const cloned = await sendTiny(port, `/clone-${reader}`, TYPES[reader], body);
      expect(cloned.reply.startsWith('HTTP/1.1 200')).toBe(true);
      expect(replyBody(cloned.reply)).toBe(`${want}/${want}/${want}`);
    });
  }

  it('reads multipart/form-data in 1-byte chunks and streams uploadStream()', async () => {
    const mp =
      '--b115\r\nContent-Disposition: form-data; name="meta"\r\n\r\nhi\r\n' +
      '--b115\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n' +
      'z'.repeat(2000) +
      '\r\n--b115--\r\n';
    const ct = 'multipart/form-data; boundary=b115';
    const r1 = await sendTiny(port, '/multipart', ct, mp);
    expect(r1.reply.startsWith('HTTP/1.1 200')).toBe(true);
    expect(replyBody(r1.reply)).toBe('hi|a.txt|2000');
    const r2 = await sendTiny(port, '/upload-stream', ct, mp);
    expect(r2.reply.startsWith('HTTP/1.1 200')).toBe(true);
    expect(replyBody(r2.reply)).toBe('2000');
  });

  it('normalizes blob() MIME type like native Request.blob()', async () => {
    const ct = 'Text/Plain; Charset=UTF-8';
    const native = await new Response('hello', { headers: { 'content-type': ct } }).blob();
    const { reply } = await sendTiny(port, '/blob-mime', ct, 'hello');
    expect(reply.startsWith('HTTP/1.1 200')).toBe(true);
    expect(replyBody(reply)).toBe(`5|${native.type}`);
  });

  it('keeps formData() fast on many valueless keys on Node.js, also after clone()', async () => {
    const body = Array.from({ length: 1000 }, (_, i) => `k${i}`).join('&');
    const r1 = await sendTiny(port, '/form-valueless', 'application/x-www-form-urlencoded', body);
    expect(replyBody(r1.reply)).toBe('1000');
    const r2 = await sendTiny(port, '/form-valueless-clone', 'application/x-www-form-urlencoded', body);
    expect(replyBody(r2.reply)).toBe('1000/1000');
  });

  it('marks bodyUsed true and throws TypeError on second read (sequential and concurrent)', async () => {
    const seq = await sendTiny(port, '/twice', 'text/plain', 'x'.repeat(500));
    expect(replyBody(seq.reply)).toBe('500|TypeError|true');
    const conc = await sendTiny(port, '/concurrent', 'text/plain', 'x'.repeat(500));
    expect(replyBody(conc.reply)).toBe('500|TypeError|true');
  });

  it('answers 413 for bodies over maxRequestBodySize on both makeRequest and LazyRequest paths', async () => {
    const over = 'x'.repeat(120_000);
    for (const [path, ct, payload] of [
      ['/text', 'text/plain', over],
      ['/raw-text', 'text/plain', over],
      ['/json-body', 'application/json', `[${'0,'.repeat(60_000)}0]`]
    ] as const) {
      const { reply } = await sendTiny(smallPort, path, ct, payload);
      expect(reply.startsWith('HTTP/1.1 413')).toBe(true);
    }
  });

  it('keeps ctx.req.body streaming incrementally', async () => {
    const { reply } = await sendTiny(port, '/stream', 'text/plain', 'x'.repeat(3000));
    expect(replyBody(reply)).toBe('3000');
  });

  it('coalesces 1-byte chunks via app.fetch(new Request(...)) (Deno.serve path)', async () => {
    const makeStreamReq = (reader: Reader, size: number) => {
      const payload = makePayload(reader, size);
      const encoded = new TextEncoder().encode(payload);
      let idx = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (idx >= encoded.length) controller.close();
          else controller.enqueue(encoded.subarray(idx, ++idx));
        }
      });
      return {
        req: new Request(`http://a.test/${reader}`, {
          method: 'POST',
          headers: { 'content-type': TYPES[reader] },
          body,
          duplex: 'half'
        } as any),
        want: expectedFor(reader, payload)
      };
    };

    for (const reader of READERS) {
      const { req, want } = makeStreamReq(reader, reader === 'json' ? 1002 : 2000);
      const res = await app.fetch(req);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(want);
    }
  });

  // 512 KB in 1-byte chunks: >200 MB before fix on Node/Deno, <20 MB after fix (Deno formData ~79 MB).
  const limitMb = isDeno ? 150 : 80;
  describe.skipIf(!hasGc)('memory while a 512 KB body arrives in 1-byte chunks', () => {
    for (const reader of READERS) {
      it(`${reader}(): less than ${limitMb} MB`, async () => {
        const body = makePayload(reader, 524_288);
        const { reply, peakMb } = await sendTiny(port, `/${reader}`, TYPES[reader], body, true);
        expect(reply.startsWith('HTTP/1.1 200')).toBe(true);
        expect(peakMb).toBeLessThan(limitMb);
      }, 60_000);
    }
  });

  describe.skipIf(!hasUws || !hasGc)('memory on uWebSockets.js engine', () => {
    let uwsApp: BareJS;
    let uwsPort = 0;
    beforeAll(async () => {
      uwsApp = createTestApp();
      const srv: any = await asNode(() => uwsApp.listen(0, '127.0.0.1', false, { engine: 'uws', maxRequestBodySize: 2_000_000 }));
      uwsPort = srv.port;
    });
    afterAll(async () => {
      await uwsApp.stop(true);
    });
    for (const reader of READERS) {
      it(`${reader}(): less than 80 MB`, async () => {
        const body = makePayload(reader, 524_288);
        const { reply, peakMb } = await sendTiny(uwsPort, `/${reader}`, TYPES[reader], body, true);
        expect(reply.startsWith('HTTP/1.1 200')).toBe(true);
        expect(peakMb).toBeLessThan(80);
      }, 60_000);
    }
  });
});
