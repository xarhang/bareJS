import { afterEach, describe, expect, it } from 'bun:test';
import http2 from 'node:http2';
import net from 'node:net';
import { createGrpcServer, frameGrpcMessage, proto, type GrpcServer } from '../src/grpc';
import { HpackDecoder, encodeLiteral } from '../src/grpc/hpack';

/** The HTTP/2 of barejs/grpc, with a client that can break every rule. */

const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const describeGrpc = isDeno ? describe.skip : describe;
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (check: () => unknown, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await later(5)) if (check()) return true;
  return false;
};
const hex = (s: string) => Buffer.from(s.replace(/\s/g, ''), 'hex');

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const Msg = proto.message({ n: proto.int32(1), s: proto.string(2) }, 'Msg');
type M = { n: number; s: string };
const msg = (n: number, s = '') => Buffer.from(frameGrpcMessage(Msg.encode({ n, s })));
const def = (handler: any, kind?: any) => ({ ...(kind ? { kind } : {}), request: Msg, response: Msg, handler });

const listenHeaders = async (seen: string[]) => {
  const server = createGrpcServer().service('S', {
    Go: def((m: M, ctx: any) => { seen.push(`${ctx.metadata['x-id']}/${ctx.metadata['x-other']}`); return m; })
  });
  const handle = await server.listen(0, { host: '127.0.0.1' });
  cleanup.push(() => handle.stop(0));
  return handle.port;
};

const DATA = 0, HEADERS = 1, PRIORITY = 2, RST = 3, SETTINGS = 4, PUSH = 5, PING = 6, GOAWAY = 7, WINDOW = 8, CONT = 9;
const END_STREAM = 1, END_HEADERS = 4;

const frame = (type: number, flags: number, id: number, payload: Uint8Array = Buffer.alloc(0)) => {
  const b = Buffer.alloc(9 + payload.length);
  b.writeUIntBE(payload.length, 0, 3);
  b[3] = type;
  b[4] = flags;
  b.writeUInt32BE(id, 5);
  b.set(payload, 9);
  return b;
};
const u32 = (...values: number[]) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4));
  return b;
};
const settings = (...pairs: Array<[number, number]>) => frame(SETTINGS, 0, 0, Buffer.concat(pairs.map(([k, v]) => {
  const b = Buffer.alloc(6);
  b.writeUInt16BE(k, 0);
  b.writeUInt32BE(v, 2);
  return b;
})));
const block = (path = '/S/Go', extra: Record<string, string> = {}) => {
  const all = { ':method': 'POST', ':scheme': 'http', ':path': path, ':authority': 'a', 'content-type': 'application/grpc', te: 'trailers', ...extra };
  return Buffer.concat(Object.entries(all).filter(([, v]) => v !== '').map(([k, v]) => encodeLiteral(k, v)));
};
const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');

interface Frame { type: number; flags: number; id: number; payload: Buffer; headers?: Record<string, string> }

const connect = async (port: number, first: Buffer = Buffer.concat([PREFACE, settings()])) => {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  const frames: Frame[] = [];
  const decoder = new HpackDecoder(1 << 20, 1000);
  let rest: Buffer = Buffer.alloc(0);
  let closed = false;
  socket.on('close', () => { closed = true; });
  socket.on('data', (chunk) => {
    rest = Buffer.concat([rest, chunk as Buffer]);
    while (rest.length >= 9 && rest.length >= 9 + rest.readUIntBE(0, 3)) {
      const payload = rest.subarray(9, 9 + rest.readUIntBE(0, 3));
      const f: Frame = { type: rest[3]!, flags: rest[4]!, id: rest.readUInt32BE(5), payload };
      if (f.type === HEADERS) f.headers = Object.fromEntries(decoder.decode(payload, 0, payload.length).fields.map((h) => [h.name, h.value]));
      frames.push(f);
      rest = rest.subarray(9 + payload.length);
    }
  });
  cleanup.push(() => socket.destroy());
  await new Promise((r) => socket.once('connect', r));
  if (first.length > 0) socket.write(first);
  const of = (id: number, type?: number) => frames.filter((f) => f.id === id && (type === undefined || f.type === type));
  return {
    socket,
    frames,
    of,
    send: (...parts: Uint8Array[]) => socket.write(Buffer.concat(parts)),
    isClosed: () => closed,
    /** The code of the GOAWAY that ends the connection. */
    async goaway() {
      await until(() => closed);
      const last = frames.filter((f) => f.type === GOAWAY).at(-1);
      return closed ? last?.payload.readUInt32BE(4) : 'open';
    },
    async reset(id: number) {
      await until(() => of(id, RST).length > 0, 1000);
      return of(id, RST)[0]?.payload.readUInt32BE(0);
    },
    async reply(id: number) {
      await until(() => of(id).some((f) => f.flags & END_STREAM));
      const body = Buffer.concat(of(id, DATA).map((f) => f.payload));
      const out: M[] = [];
      for (let at = 0; at < body.length; at += 5 + body.readUInt32BE(at + 1)) {
        out.push(Msg.decode(body.subarray(at + 5, at + 5 + body.readUInt32BE(at + 1))) as M);
      }
      return { status: Number(of(id, HEADERS).at(-1)?.headers?.['grpc-status'] ?? -1), out };
    }
  };
};

const start = async (server: GrpcServer, first?: Buffer) => {
  const handle = await server.listen(0, { host: '127.0.0.1' });
  cleanup.push(() => handle.stop(0));
  return { handle, client: await connect(handle.port, first), port: handle.port };
};
const echo = (options: any = {}) => createGrpcServer(options).service('S', { Go: def((m: M) => ({ n: m.n + 1, s: m.s })) });
const call = (id: number, body: Uint8Array = msg(id), headers = block()) => {
  const frames = [frame(HEADERS, END_HEADERS, id, headers)];
  for (let at = 0; at === 0 || at < body.length; at += 16_384) {
    frames.push(frame(DATA, at + 16_384 >= body.length ? END_STREAM : 0, id, body.subarray(at, at + 16_384)));
  }
  return frames;
};

describe('HPACK', () => {
  const read = (d: HpackDecoder, s: string) => {
    const b = hex(s);
    return d.decode(b, 0, b.length).fields.map((f) => `${f.name}: ${f.value}`);
  };
  const first = [':method: GET', ':scheme: http', ':path: /', ':authority: www.example.com'];
  const second = [...first, 'cache-control: no-cache'];
  const third = [':method: GET', ':scheme: https', ':path: /index.html', ':authority: www.example.com', 'custom-key: custom-value'];

  it('reads the requests of RFC 7541, C.3 and C.4', () => {
    const plain = new HpackDecoder(16_384, 128);
    expect(read(plain, '828684410f7777772e6578616d706c652e636f6d')).toEqual(first);
    expect(read(plain, '828684be58086e6f2d6361636865')).toEqual(second);
    expect(read(plain, '828785bf400a637573746f6d2d6b65790c637573746f6d2d76616c7565')).toEqual(third);
    const huffman = new HpackDecoder(16_384, 128);
    expect(read(huffman, '828684418cf1e3c2e5f23a6ba0ab90f4ff')).toEqual(first);
    expect(read(huffman, '828684be5886a8eb10649cbf')).toEqual(second);
    expect(read(huffman, '828785bf408825a849e95ba97d7f8925a849e95bb8e8b4bf')).toEqual(third);
  });

  it('drops old entries when the table is full, as in RFC 7541, C.6', () => {
    const d = new HpackDecoder(16_384, 128);
    const size256 = '3fe101';
    expect(read(d, `${size256}488264025885aec3771a4b6196d07abe941054d444a8200595040b8166e082a62d1bff6e919d29ad171863c78f0b97c8e9ae82ae43d3`)).toEqual([
      ':status: 302', 'cache-control: private', 'date: Mon, 21 Oct 2013 20:13:21 GMT', 'location: https://www.example.com'
    ]);
    expect(read(d, '4883640effc1c0bf')).toEqual([
      ':status: 307', 'cache-control: private', 'date: Mon, 21 Oct 2013 20:13:21 GMT', 'location: https://www.example.com'
    ]);
    expect(read(d, '88c16196d07abe941054d444a8200595040b8166e084a62d1bffc05a839bd9ab77ad94e7821dd7f2e6c7b335dfdfcd5b3960d5af27087f3672c1ab270fb5291f9587316065c003ed4ee5b1063d5007')).toEqual([
      ':status: 200', 'cache-control: private', 'date: Mon, 21 Oct 2013 20:13:22 GMT', 'location: https://www.example.com',
      'content-encoding: gzip', 'set-cookie: foo=ASDJKHQKBZXOQWEOPIUAXQWEOIU; max-age=3600; version=1'
    ]);
  });

  it('gives the same block again only while the table stands still', () => {
    const d = new HpackDecoder(16_384, 128);
    expect(read(d, '4001610162')).toEqual(['a: b']);
    expect([read(d, 'be'), read(d, 'be')]).toEqual([['a: b'], ['a: b']]);
    expect(read(d, '4001630164')).toEqual(['c: d']);
    expect(read(d, 'be')).toEqual(['c: d']);
    expect(read(d, 'bf')).toEqual(['a: b']);
  });

  it('refuses input that is damaged', () => {
    for (const bad of ['80', 'be', '00', '0001', '000161', '0001610562', 'ffffffffffffff7f', '3fe21f', '8220', '0001618100', '00016182ffff', '00016184ffffffff', '000161', '7f']) {
      expect(() => read(new HpackDecoder(16_384, 128), bad), bad).toThrow();
    }
  });

  it('counts a block that is too large, and keeps no more than the limit', () => {
    const d = new HpackDecoder(200, 128);
    const big = Buffer.concat([encodeLiteral('a', 'x'.repeat(100)), encodeLiteral('b', 'y'.repeat(100)), encodeLiteral('c', 'z')]);
    const b = d.decode(big, 0, big.length);
    expect([b.fields.length, b.count, b.size]).toEqual([1, 3, 300]);
    const few = new HpackDecoder(16_384, 2).decode(big, 0, big.length);
    expect([few.fields.length, few.count]).toEqual([2, 3]);
  });

  it('writes text of any length, which it can read again', () => {
    for (const n of [0, 1, 126, 127, 128, 254, 255, 256, 20_000]) {
      const b = Buffer.from(encodeLiteral('x-name', 'v'.repeat(n)));
      expect(new HpackDecoder(1 << 20, 9).decode(b, 0, b.length).fields[0]!.value.length).toBe(n);
    }
  });
});

describeGrpc('gRPC over raw HTTP/2', () => {
  it('answers the same however the input is cut', async () => {
    const { port } = await start(echo());
    const all = Buffer.concat([PREFACE, settings(), ...call(1), frame(PING, 0, 0, Buffer.alloc(8, 7)), ...call(3, msg(3, 'x'.repeat(300)))]);
    for (const size of [1, 2, 7, 9, 10, 64, all.length]) {
      const c = await connect(port, Buffer.alloc(0));
      for (let at = 0; at < all.length; at += size) {
        c.socket.write(all.subarray(at, at + size));
        if (size < 64) await new Promise((r) => setImmediate(r));
      }
      expect([await c.reply(1), await c.reply(3)]).toEqual([{ status: 0, out: [{ n: 2, s: '' }] }, { status: 0, out: [{ n: 4, s: 'x'.repeat(300) }] }]);
      expect(c.of(0, PING).map((f) => [f.flags, f.payload.toString('hex')])).toEqual([[1, '07'.repeat(8)]]);
      c.socket.destroy();
    }
  }, 20_000);

  it('keeps many calls on one connection apart', async () => {
    const { client } = await start(createGrpcServer().service('S', {
      Go: def((m: M) => (m.n % 3 === 0 ? later(m.n % 7).then(() => m) : m))
    }));
    const ids = Array.from({ length: 90 }, (_, i) => i * 2 + 1);
    client.send(...ids.map((id) => frame(HEADERS, END_HEADERS, id, block())), ...ids.reverse().map((id) => frame(DATA, END_STREAM, id, msg(id, `s${id}`))));
    for (const id of ids) expect(await client.reply(id)).toEqual({ status: 0, out: [{ n: id, s: `s${id}` }] });
  });

  it('never gives a call the message of another one', async () => {
    const seen: string[] = [];
    const { client } = await start(createGrpcServer().service('S', { Go: def((m: M) => { seen.push(m.s); return m; }) }));
    // The first call is refused at its last frame, the second one sends nothing
    client.send(
      frame(HEADERS, END_HEADERS, 1, block('/S/Go', { 'content-length': '500' })), frame(DATA, END_STREAM, 1, msg(1, 'secret')),
      frame(HEADERS, END_HEADERS | END_STREAM, 3, block()),
      frame(HEADERS, END_HEADERS, 5, block()), frame(DATA, END_STREAM, 5)
    );
    expect(await client.reset(1)).toBe(1);
    expect([(await client.reply(3)).status, (await client.reply(5)).status, seen]).toEqual([3, 3, []]);
  });

  it('ends the connection when a rule for all of it is broken', async () => {
    const { port } = await start(echo());
    const cases: Array<[string, number, ...Buffer[]]> = [
      ['a frame that is too large', 6, frame(DATA, 0, 1, Buffer.alloc(16_385))],
      ['DATA on stream 0', 1, frame(DATA, 0, 0, Buffer.alloc(1))],
      ['DATA on an idle stream', 1, frame(DATA, 0, 1, Buffer.alloc(1))],
      ['an even stream id', 1, frame(HEADERS, END_HEADERS, 2, block())],
      ['HEADERS on stream 0', 1, frame(HEADERS, END_HEADERS, 0, block())],
      ['a stream id that was used', 5, ...call(3), frame(HEADERS, END_HEADERS, 1, block())],
      ['a frame inside a header block', 1, frame(HEADERS, 0, 1, block()), frame(PING, 0, 0, Buffer.alloc(8))],
      ['CONTINUATION of another stream', 1, frame(HEADERS, 0, 1, block()), frame(CONT, END_HEADERS, 3)],
      ['CONTINUATION without HEADERS', 1, frame(CONT, END_HEADERS, 1, block())],
      ['a damaged header block', 9, frame(HEADERS, END_HEADERS, 1, hex('be'))],
      ['more padding than payload', 1, frame(HEADERS, END_HEADERS | 8, 1, Buffer.concat([Buffer.from([255]), block()]).subarray(0, 60))],
      ['padding without its length', 6, ...call(1).slice(0, 1), frame(DATA, 8, 1)],
      ['a priority that is cut', 1, frame(HEADERS, END_HEADERS | 32, 1, Buffer.alloc(4))],
      ['SETTINGS on a stream', 1, frame(SETTINGS, 0, 1)],
      ['SETTINGS that are cut', 6, frame(SETTINGS, 0, 0, Buffer.alloc(5))],
      ['a SETTINGS answer with content', 6, frame(SETTINGS, 1, 0, Buffer.alloc(6))],
      ['a push setting that is no boolean', 1, settings([2, 2])],
      ['a window over the limit', 3, settings([4, 0x80000000])],
      ['a frame size under the limit', 1, settings([5, 100])],
      ['PING on a stream', 1, frame(PING, 0, 1, Buffer.alloc(8))],
      ['PING of a wrong size', 6, frame(PING, 0, 0, Buffer.alloc(7))],
      ['PRIORITY on stream 0', 1, frame(PRIORITY, 0, 0, Buffer.alloc(5))],
      ['RST_STREAM on an idle stream', 1, frame(RST, 0, 1, u32(8))],
      ['RST_STREAM of a wrong size', 6, ...call(1), frame(RST, 0, 1, Buffer.alloc(3))],
      ['WINDOW_UPDATE of nothing', 1, frame(WINDOW, 0, 0, u32(0))],
      ['WINDOW_UPDATE over the limit', 3, frame(WINDOW, 0, 0, u32(0x7fffffff))],
      ['WINDOW_UPDATE on an idle stream', 1, frame(WINDOW, 0, 1, u32(1))],
      ['WINDOW_UPDATE of a wrong size', 6, frame(WINDOW, 0, 0, Buffer.alloc(3))],
      ['GOAWAY on a stream', 1, frame(GOAWAY, 0, 1, u32(0, 0))],
      ['PUSH_PROMISE', 1, frame(PUSH, END_HEADERS, 1, u32(2))]
    ];
    const got = await Promise.all(cases.map(async ([name, , ...frames]) => {
      const c = await connect(port);
      c.send(...frames);
      return [name, await c.goaway()];
    }));
    expect(got).toEqual(cases.map(([name, code]) => [name, code]));
    // Not HTTP/2 at all, and HTTP/2 without its first frame
    for (const first of [Buffer.from('GET / HTTP/1.1\r\nHost: a\r\n\r\n'), Buffer.concat([PREFACE, frame(PING, 0, 0, Buffer.alloc(8))])]) {
      expect(await (await connect(port, first)).goaway()).toBe(1);
    }
    const c = await connect(port);
    c.send(...call(1));
    expect((await c.reply(1)).status).toBe(0);
  }, 20_000);

  it('ends only the stream when a rule for a stream is broken', async () => {
    const { client: c } = await start(echo());
    const open = (id: number, extra: Record<string, string> = {}, flags = END_HEADERS) => frame(HEADERS, flags, id, block('/S/Go', extra));
    const literal = (name: string, value: string) => Buffer.concat([block(), encodeLiteral(name, value)]);
    const cases: Array<[number, number, ...Buffer[]]> = [
      [1, 1, open(1, { ':path': '' })],
      [3, 1, open(3, { ':scheme': '' })],
      [5, 1, open(5, { ':method': '' })],
      [7, 1, frame(HEADERS, END_HEADERS, 7, literal(':path', '/S/Go'))],
      [9, 1, frame(HEADERS, END_HEADERS, 9, literal(':other', 'x'))],
      [11, 1, frame(HEADERS, END_HEADERS, 11, literal('X-Upper', 'x'))],
      [13, 1, frame(HEADERS, END_HEADERS, 13, literal('connection', 'close'))],
      [15, 1, frame(HEADERS, END_HEADERS, 15, literal('transfer-encoding', 'chunked'))],
      [17, 1, frame(HEADERS, END_HEADERS, 17, literal('x-a', 'b\r\nc: d'))],
      [19, 1, open(19, { te: 'gzip' })],
      [21, 1, open(21, { 'content-length': '3' }), frame(DATA, 0, 21, Buffer.alloc(4))],
      [23, 1, open(23, { 'content-length': '3' }), frame(DATA, END_STREAM, 23, Buffer.alloc(2))],
      [25, 1, open(25, { 'content-length': 'x' })],
      [27, 1, open(27), frame(WINDOW, 0, 27, u32(0))],
      [29, 3, open(29), frame(WINDOW, 0, 29, u32(0x7fffffff))],
      [31, 1, open(31), open(31)],
      [33, 1, frame(HEADERS, END_HEADERS | 32, 33, Buffer.concat([u32(33), Buffer.from([1]), block()]))],
      [35, 6, open(35), frame(PRIORITY, 0, 35, Buffer.alloc(4))]
    ];
    for (const [, , ...frames] of cases) c.send(...frames);
    for (const [id, code] of cases) expect([id, await c.reset(id)]).toEqual([id, code]);
    c.send(...call(101));
    expect((await c.reply(101)).status).toBe(0);
  });

  it('takes padding, priorities, trailers of a request and frames of unknown types', async () => {
    const { client: c } = await start(echo());
    c.send(
      frame(99, 255, 0, Buffer.alloc(20)),
      frame(HEADERS, END_HEADERS | 8 | 32, 1, Buffer.concat([Buffer.from([3]), u32(0), Buffer.from([16]), block(), Buffer.alloc(3)])),
      frame(PRIORITY, 0, 1, Buffer.concat([u32(0), Buffer.from([1])])),
      frame(DATA, 8, 1, Buffer.concat([Buffer.from([200]), msg(1, 'padded'), Buffer.alloc(200)])),
      frame(HEADERS, END_HEADERS | END_STREAM, 1, encodeLiteral('x-end', '1'))
    );
    expect(await c.reply(1)).toEqual({ status: 0, out: [{ n: 2, s: 'padded' }] });
    const parts = block();
    c.send(frame(HEADERS, 0, 3, parts.subarray(0, 10)), frame(CONT, 0, 3, parts.subarray(10, 11)), frame(CONT, END_HEADERS, 3, parts.subarray(11)), frame(DATA, END_STREAM, 3, msg(3)));
    expect((await c.reply(3)).out).toEqual([{ n: 4, s: '' }]);
  });

  it('refuses streams over the limit, and goes on with the others', async () => {
    const go: Array<() => void> = [];
    const { client: c } = await start(createGrpcServer({ maxConcurrentStreams: 2 }).service('S', { Go: def((m: M) => new Promise((r) => go.push(() => r(m)))) }));
    c.send(...call(1), ...call(3), ...call(5));
    expect(await c.reset(5)).toBe(7);
    for (const fn of go) fn();
    expect([(await c.reply(1)).status, (await c.reply(3)).status, go.length]).toEqual([0, 0, 2]);
  });

  it('sends as much as the client has room for, and in order', async () => {
    const { client: c } = await start(echo(), Buffer.concat([PREFACE, settings([4, 0])]));
    const text = 'abcdefghij'.repeat(5000);
    c.send(...call(1, msg(1, text)), ...call(3, msg(3)));
    await later(50);
    expect([c.of(1, DATA).length, c.of(3, DATA).length, c.of(1, HEADERS).length]).toEqual([0, 0, 1]);
    c.send(frame(WINDOW, 0, 1, u32(3)));
    await until(() => c.of(1, DATA).length > 0);
    expect(c.of(1, DATA).map((f) => f.payload.length)).toEqual([3]);
    // Now each stream may send 100 bytes, also the one that has used three
    c.send(settings([4, 100]));
    expect((await c.reply(3)).out).toEqual([{ n: 4, s: '' }]);
    expect(Buffer.concat(c.of(1, DATA).map((f) => f.payload)).length).toBe(103);
    // Less than nothing: the next room only fills the hole
    c.send(settings([4, 0]), frame(WINDOW, 0, 1, u32(100)));
    await later(50);
    expect(Buffer.concat(c.of(1, DATA).map((f) => f.payload)).length).toBe(103);
    c.send(frame(WINDOW, 0, 1, u32(1_000_000)));
    expect(await c.reply(1)).toEqual({ status: 0, out: [{ n: 2, s: text }] });
  });

  it('shares the room of a connection between its streams', async () => {
    const { client: c } = await start(echo(), Buffer.concat([PREFACE, settings([4, 1 << 20])]));
    const text = 'x'.repeat(60_000);
    c.send(...[1, 3, 5].flatMap((id) => call(id, msg(id, text))));
    await until(() => c.frames.filter((f) => f.type === DATA).reduce((n, f) => n + f.payload.length, 0) === 65_535);
    await later(30);
    expect(c.frames.filter((f) => f.type === DATA).reduce((n, f) => n + f.payload.length, 0)).toBe(65_535);
    c.send(frame(WINDOW, 0, 0, u32(1 << 20)));
    for (const id of [1, 3, 5]) expect((await c.reply(id)).out[0]!.s).toBe(text);
  });

  it('follows the header table of the client', async () => {
    for (const size of [0, 30, 103, 104, 200, 4096, 65_536]) {
      const { client: c } = await start(echo(), Buffer.concat([PREFACE, settings([1, size])]));
      c.send(...call(1), ...call(3), ...call(5));
      await c.reply(5);
      for (const id of [1, 3, 5]) {
        const [head, tail] = c.of(id, HEADERS);
        expect([size, head!.headers, tail!.headers]).toEqual([size, { ':status': '200', 'content-type': 'application/grpc' }, { 'grpc-status': '0' }]);
      }
      // The new size comes first in the next header block, and not again
      const announced = c.of(1, HEADERS)[0]!.payload[0]! >> 5 === 1;
      expect([size, announced, c.of(3, HEADERS)[0]!.payload[0]! >> 5 === 1]).toEqual([size, size < 4096, false]);
      expect(c.of(5, HEADERS)[0]!.payload.length).toBe(size >= 104 ? 2 : 20);
    }
  });

  it('refuses headers that are too many or too large, and goes on', async () => {
    const { client: c } = await start(echo({ maxHeaderListPairs: 20, maxHeaderListBytes: 2000 }));
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x-${i}`, '1']));
    c.send(...call(1, msg(1), block('/S/Go', many)), ...call(3, msg(3), block('/S/Go', { 'x-big': 'x'.repeat(2000) })), ...call(5));
    expect([(await c.reply(1)).status, (await c.reply(3)).status, (await c.reply(5)).status]).toEqual([8, 8, 0]);
  });
});

describeGrpc('gRPC against clients that attack', () => {
  const calm = 11;

  it('ends a header block without an end', async () => {
    const { client: c, port } = await start(echo());
    c.send(frame(HEADERS, 0, 1, block()), ...Array.from({ length: 80 }, () => frame(CONT, 0, 1, Buffer.alloc(1, 0x88))));
    expect(await c.goaway()).toBe(calm);
    const large = await connect(port);
    large.send(frame(HEADERS, 0, 1, block()), ...Array.from({ length: 4 }, () => frame(CONT, 0, 1, Buffer.alloc(16_384, 0x88))));
    expect(await large.goaway()).toBe(calm);
  });

  it('ends a connection with too many resets, whoever sends them', async () => {
    let begun = 0;
    const { port } = await start(createGrpcServer({ maxRstPerSecond: 20 }).service('S', { Go: def(() => { begun++; return new Promise(() => {}); }) }));
    const ids = Array.from({ length: 60 }, (_, i) => i * 2 + 1);
    const byClient = await connect(port);
    byClient.send(...ids.flatMap((id) => [...call(id), frame(RST, 0, id, u32(8))]));
    expect(await byClient.goaway()).toBe(calm);
    expect(begun).toBeLessThanOrEqual(21);
    // The client makes the server send them ("MadeYouReset")
    begun = 0;
    for (const bad of [frame(WINDOW, 0, 0, u32(0)), frame(DATA, 0, 0, Buffer.alloc(1)), frame(PRIORITY, 0, 0, Buffer.alloc(3))]) {
      const c = await connect(port);
      c.send(...ids.flatMap((id) => {
        const f = Buffer.from(bad);
        f.writeUInt32BE(id, 5);
        return [...call(id), f];
      }));
      expect(await c.goaway()).toBe(calm);
    }
    expect(begun).toBeLessThanOrEqual(63);
  });

  it('makes no more messages than a client reads', async () => {
    let made = 0;
    let ended = 0;
    const { client: c } = await start(createGrpcServer().service('S', {
      Go: def(async function* () {
        try { for (;;) { made++; yield { n: made, s: 'x'.repeat(10_000) }; } } finally { ended++; }
      }, 'server-stream')
    }), Buffer.concat([PREFACE, settings([4, 0x7fffffff]), frame(WINDOW, 0, 0, u32(0x7fff0000 - 65_535))]));
    c.socket.pause();
    c.send(...call(1));
    await until(() => made > 50);
    let last = -1;
    await until(() => { const same = made === last; last = made; return same; });
    await later(200);
    const still = made;
    await later(200);
    expect([made === still, made < 5000]).toEqual([true, true]);
    c.socket.resume();
    expect(await until(() => made > still + 100)).toBe(true);
    c.socket.destroy();
    expect(await until(() => ended === 1)).toBe(true);
  }, 20_000);

  it('ends the handler of every client that leaves in the middle of a large reply', async () => {
    let begun = 0;
    let ended = 0;
    const first = Buffer.concat([PREFACE, settings([4, 0x7fffffff]), frame(WINDOW, 0, 0, u32(0x7fff0000 - 65_535))]);
    const { port } = await start(createGrpcServer().service('S', {
      Go: def(async function* () {
        begun++;
        try { for (;;) yield { n: 1, s: 'x'.repeat(10_000) }; } finally { ended++; }
      }, 'server-stream')
    }));
    for (let round = 0; round < 6; round++) {
      await Promise.all([0, 1, 2, 3].map(async (k) => {
        const i = round * 4 + k;
        const c = await connect(port, first);
        c.socket.pause();
        c.send(...call(1));
        await later(20 + ((i * 7) % 60));
        c.socket.resume();
        await later((i * 13) % 25);
        c.socket.destroy();
      }));
    }
    expect(await until(() => begun === 24 && ended === 24)).toBe(true);
  }, 20_000);

  it('answers no more PINGs than a client reads', async () => {
    const { client: c } = await start(echo());
    c.socket.pause();
    const pings = Buffer.concat(Array.from({ length: 4000 }, () => frame(PING, 0, 0, Buffer.alloc(8))));
    // The server stops reading, so the network takes no more from us either
    let sent = 0;
    for (let i = 0; i < 1000; i++) {
      if (!c.socket.write(pings, () => { sent++; }) && i % 50 === 0) await later(1);
    }
    await later(300);
    expect(sent).toBeLessThan(900);
    expect(c.isClosed()).toBe(false);
  }, 20_000);

  it('lets large requests share little memory, and finishes them all', async () => {
    const { client: c } = await start(echo({ maxSessionMemory: 200_000 }), Buffer.concat([PREFACE, settings([4, 0x7fffffff]), frame(WINDOW, 0, 0, u32(0x7fff0000 - 65_535))]));
    const ids = [1, 3, 5, 7, 9, 11];
    const bodies = new Map(ids.map((id) => [id, { left: msg(id, String(id % 10).repeat(500_000)), room: 65_536 }]));
    c.send(...ids.map((id) => frame(HEADERS, END_HEADERS, id, block())));
    let seen = 0;
    let most = 0;
    const done = await until(() => {
      for (; seen < c.frames.length; seen++) {
        const f = c.frames[seen]!;
        if (f.type === WINDOW && f.id !== 0) bodies.get(f.id)!.room += f.payload.readUInt32BE(0);
      }
      for (const [id, b] of bodies) {
        while (b.left.length > 0 && b.room > 0) {
          const n = Math.min(16_384, b.room, b.left.length);
          c.send(frame(DATA, n === b.left.length ? END_STREAM : 0, id, b.left.subarray(0, n)));
          b.left = b.left.subarray(n);
          b.room -= n;
        }
      }
      const unfinished = ids.filter((id) => bodies.get(id)!.left.length > 0).map((id) => 500_000 - bodies.get(id)!.left.length);
      most = Math.max(most, unfinished.reduce((a, b) => a + Math.max(0, b), 0));
      return ids.every((id) => c.of(id).some((f) => f.flags & END_STREAM));
    }, 10_000);
    expect(done).toBe(true);
    for (const id of ids) expect((await c.reply(id)).out[0]).toEqual({ n: id + 1, s: String(id % 10).repeat(500_000) });
    // One of them may go over the limit. The others have to wait
    expect(most).toBeLessThan(500_000 + 200_000 + ids.length * 131_072);
  }, 20_000);

  it('finishes what runs when the client says goodbye, and then closes', async () => {
    let go!: () => void;
    const { client: c } = await start(createGrpcServer().service('S', { Go: def((m: M) => new Promise((r) => { go = () => r(m); })) }));
    c.send(...call(1), frame(GOAWAY, 0, 0, u32(0, 0)));
    await until(() => go);
    await later(20);
    expect(c.isClosed()).toBe(false);
    go();
    expect((await c.reply(1)).status).toBe(0);
    expect(await until(c.isClosed)).toBe(true);
  });

  it('reads headers that change with every call, also after the table has dropped old ones', async () => {
    const seen: string[] = [];
    const port = await listenHeaders(seen);
    const session = http2.connect(`http://127.0.0.1:${port}`);
    cleanup.push(() => session.destroy());
    const sent: string[] = [];
    for (let i = 0; i < 400; i++) {
      const id = `${'0123456789abcdef~{}|^'.slice(i % 15)}-${i * 7919}`;
      const other = i % 5 === 0 ? 'the same' : 'w'.repeat(i % 90);
      sent.push(`${id}/${other}`);
      const stream = session.request({ ':method': 'POST', ':path': '/S/Go', 'content-type': 'application/grpc', te: 'trailers', 'grpc-timeout': `${1e7 + i}u`, 'x-id': id, 'x-other': other });
      stream.on('error', () => {});
      stream.resume();
      stream.end(msg(i));
      if (i % 50 === 49) await until(() => seen.length === i + 1);
    }
    expect(seen).toEqual(sent);
  });

  it('refuses codes of Huffman that do not exist, and control characters in values', () => {
    const value = (...bytes: number[]) => Buffer.from([0x00, 1, 0x78, 0x80 | bytes.length, ...bytes]);
    const decode = (b: Buffer) => new HpackDecoder(1000, 100).decode(b, 0, b.length);
    expect(decode(value(0x1f)).fields[0]!.value).toBe('a');
    expect(decode(value(0x1f)).malformed).toBe(false);
    expect(decode(value(0xff, 0xff, 0xea)).malformed).toBe(false); // \t, 24 bits
    expect(decode(value(0xff, 0xff, 0xff, 0xf3)).malformed).toBe(true); // \n, 30 bits
    expect(() => decode(value(0xff, 0xff, 0xff, 0xff))).toThrow('Huffman'); // EOS
    expect(() => decode(value(0x1f, 0xff))).toThrow('padding'); // 8 bits of padding
    expect(() => decode(value(0x18))).toThrow('padding'); // Not all of them 1
  });
});

describeGrpc('the name of the host', () => {
  const plain = (extra: Array<[string, string]>) => Buffer.concat(([
    [':method', 'POST'], [':scheme', 'http'], [':path', '/S/Go'], ...extra.filter(([k]) => k[0] === ':'),
    ['content-type', 'application/grpc'], ['te', 'trailers'], ...extra.filter(([k]) => k[0] !== ':')
  ] as Array<[string, string]>).map(([k, v]) => encodeLiteral(k, v)));

  it('may be missing, and cannot be given twice', async () => {
    const { client } = await start(echo());
    const good: Array<Array<[string, string]>> = [[], [['host', 'b.test']], [[':authority', 'a.test']], [[':authority', 'a.test'], ['host', 'evil.test']]];
    for (const [i, extra] of good.entries()) {
      client.send(...call(i * 2 + 1, msg(1), plain(extra)));
      expect([extra, await client.reply(i * 2 + 1)]).toEqual([extra, { status: 0, out: [{ n: 2, s: '' }] }]);
    }
    client.send(...call(9, msg(1), plain([[':authority', 'a.test'], [':authority', 'b.test']])));
    expect(await client.reset(9)).toBe(1);
    expect(client.of(9, DATA)).toEqual([]);
  });
});
