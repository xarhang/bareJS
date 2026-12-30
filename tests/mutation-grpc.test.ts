import { describe, expect, it } from 'bun:test';
import {
  GrpcError,
  GrpcStatus,
  createGrpcFrameDecoder,
  decodeGrpcMessage,
  encodeGrpcMessage,
  formatGrpcTimeout,
  frameGrpcMessage,
  parseGrpcTimeout,
  proto,
  toProto
} from '../src/grpc';
import { decodeAt, encodeInto } from '../src/grpc/proto';

/** Each case here fails when one check in barejs/grpc is taken out or turned around. */

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const bin = (s: string) => new Uint8Array(Buffer.from(s.replace(/ /g, ''), 'hex'));

describe('status, timeout and message', () => {
  it('GrpcError keeps its status, details and metadata', () => {
    const plain = new GrpcError(GrpcStatus.ABORTED);
    expect([plain.message, plain.details, plain.name, 'metadata' in plain && plain.metadata !== undefined]).toEqual(['gRPC error 10', '', 'GrpcError', false]);
    const full = new GrpcError(GrpcStatus.NOT_FOUND, 'gone', { a: 'b' });
    expect([full.message, full.details, full.metadata]).toEqual(['gone', 'gone', { a: 'b' }]);
  });

  it('reads and writes grpc-timeout at the edges of each unit', () => {
    for (const [text, ms] of [['1H', 3_600_000], ['2M', 120_000], ['3S', 3000], ['4m', 4], ['1u', 1], ['1000u', 1], ['1001u', 2], ['1n', 1], ['1000001n', 2], ['0m', 0], ['99999999m', 99_999_999]] as const) expect([text, parseGrpcTimeout(text)]).toEqual([text, ms]);
    for (const text of [undefined, '', '1', 'm', '1x', '123456789m', '-1m', '1.5S', ' 1m', '1e3m', '0x1m', 'm1']) expect([text, parseGrpcTimeout(text)]).toEqual([text, undefined]);
    const max = 99_999_999;
    for (const [ms, text] of [
      [NaN, '1m'], [Infinity, '1m'], [0, '1m'], [-5, '1m'], [0.2, '1m'], [1.2, '2m'],
      [max, `${max}m`], [max + 1, '100000S'], [max * 1000, `${max}S`], [max * 1000 + 1, '1666667M'],
      [max * 60_000, `${max}M`], [max * 60_000 + 1, '1666667H'], [Number.MAX_VALUE, `${max}H`]
    ] as const) expect([ms, formatGrpcTimeout(ms)]).toEqual([ms, text]);
  });

  it('writes any text as a grpc-message, and reads it back', () => {
    expect(encodeGrpcMessage('a b%\r\nກ')).toBe('a b%25%0D%0A%E0%BA%81');
    expect(encodeGrpcMessage('x\ud800y')).toBe('x%EF%BF%BDy');
    // Runtimes without toWellFormed()
    const real = (String.prototype as any).toWellFormed;
    delete (String.prototype as any).toWellFormed;
    try { expect(encodeGrpcMessage('x\ud800y')).toBe('x%EF%BF%BDy'); } finally { Object.defineProperty(String.prototype, 'toWellFormed', { value: real, writable: true, configurable: true }); }
    expect(decodeGrpcMessage('a%20b')).toBe('a b');
    expect(decodeGrpcMessage('100%')).toBe('100%');
  });
});

describe('frames', () => {
  const read = (bytes: Uint8Array, size: number, max = 1000) => {
    const out: string[] = [];
    const d = createGrpcFrameDecoder(max, (p) => out.push(hex(p)));
    for (let i = 0; i < bytes.length; i += size) d.push(bytes.slice(i, i + size));
    return { out, open: d.hasIncomplete(), d };
  };
  const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

  it('reads frames however they are split', () => {
    const payloads = [0, 1, 3, 251, 252, 256, 600, 1000, 0, 2].map((n, k) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + k) % 256));
    const all = join(...payloads.map(frameGrpcMessage));
    for (const size of [1, 2, 4, 5, 6, 7, 255, 256, 261, 500, 999, 1005, 5000]) {
      const { out, open } = read(all, size);
      expect([size, out]).toEqual([size, payloads.map(hex)]);
      expect(open).toBe(false);
      expect(read(all.slice(0, -1), size).open).toBe(true);
      expect(read(join(all, new Uint8Array(1)), size).open).toBe(true);
    }
  });

  it('reads all four bytes of the length', () => {
    const big = new Uint8Array(0x01020304);
    big[big.length - 1] = 9;
    const frame = frameGrpcMessage(big);
    expect(hex(frame.subarray(0, 5))).toBe('0001020304');
    for (const size of [frame.length, 10_000_000, 3]) {
      if (size === 3) {
        // Only the head in small pieces, so that the length is read from the buffer
        const seen: number[] = [];
        const d = createGrpcFrameDecoder(big.length, (p) => seen.push(p.length, p[p.length - 1]!));
        for (let i = 0; i < 6; i += 3) d.push(frame.slice(i, i + 3));
        d.push(frame.subarray(6));
        expect(seen).toEqual([big.length, 9]);
      } else expect(read(frame, size, big.length).out[0]!.length).toBe(big.length * 2);
    }
  });

  it('counts the limit exactly, and refuses a length with the top bit', () => {
    for (const size of [1, 100]) {
      expect(read(frameGrpcMessage(new Uint8Array(10)), size, 10).out).toHaveLength(1);
      const fails = (bytes: Uint8Array) => { try { read(bytes, size, 10); return undefined; } catch (e: any) { return [e.status, e.message]; } };
      expect(fails(frameGrpcMessage(new Uint8Array(11)))).toEqual([8, 'gRPC message size 11 exceeds limit 10']);
      expect(fails(bin('00 ffffffff 00'))).toEqual([8, 'gRPC message size 4294967295 exceeds limit 10']);
      expect(fails(bin('01 00000001 00'))).toEqual([12, 'gRPC message compression is not supported']);
      expect(fails(bin('02 00000001 00'))).toEqual([13, 'Invalid gRPC compression flag']);
    }
  });

  it('starts anew after an error and after reset()', () => {
    const { d, out } = read(new Uint8Array(0), 1, 10);
    for (const head of ['01', '07', '00ffffff']) {
      d.push(bin(head));
      expect(d.hasIncomplete()).toBe(true);
      expect(() => d.push(bin('ffffffffff'))).toThrow();
      expect(d.hasIncomplete()).toBe(false);
    }
    d.push(bin('0000'));
    d.reset();
    d.push(new Uint8Array(0));
    d.push(bin('00 00000001 05'));
    expect(out).toEqual(['05']);
  });

  it('does not copy a frame that came in one piece, and knows an empty one at once', () => {
    const seen: Uint8Array[] = [];
    const d = createGrpcFrameDecoder(100, (p) => seen.push(p));
    const whole = frameGrpcMessage(new Uint8Array([1, 2]));
    d.push(whole);
    expect(seen[0]!.buffer).toBe(whole.buffer);
    for (const b of frameGrpcMessage(new Uint8Array(0))) d.push(new Uint8Array([b]));
    expect([seen.length, d.hasIncomplete()]).toEqual([2, false]);
  });

  it('gives a frame its own bytes when it was put together from pieces', () => {
    const kept: Uint8Array[] = [];
    const d = createGrpcFrameDecoder(100, (p) => kept.push(p));
    for (const n of [1, 2, 3]) for (const b of frameGrpcMessage(new Uint8Array(8).fill(n))) d.push(new Uint8Array([b]));
    expect(kept.map((p) => p[0])).toEqual([1, 2, 3]);
  });

  it('takes memory for what has arrived, not for what was announced, and gives it back', () => {
    const real = globalThis.Uint8Array;
    let largest = 0;
    const max = 1 << 20;
    const d = createGrpcFrameDecoder(max, () => {});
    const frame = frameGrpcMessage(new Uint8Array(max));
    const small = frameGrpcMessage(new Uint8Array(1));
    (globalThis as any).Uint8Array = new Proxy(real, { construct(t, args) { if (typeof args[0] === 'number') largest = Math.max(largest, args[0]); return Reflect.construct(t, args); } });
    try {
      d.push(frame.subarray(0, 10));
      expect(largest).toBe(256);
      d.push(frame.subarray(10, 300));
      expect(largest).toBe(512);
      for (let i = 300; i < frame.length - 1; i += 4096) d.push(frame.subarray(i, Math.min(i + 4096, frame.length - 1)));
      // Never more than one frame of the largest size
      expect(largest).toBe(max + 5);
      d.push(frame.subarray(frame.length - 1));
      expect(d.hasIncomplete()).toBe(false);
      largest = 0;
      d.push(small.subarray(0, 3));
      expect(largest).toBe(256);
      // Many frames in pieces are read in one small buffer
      const turned = new real([...small.subarray(3), ...small.subarray(0, 3)]);
      for (let i = 0; i < 5000; i++) d.push(turned);
      expect(largest).toBe(256);
      d.push(small.subarray(3));
      // Filled to the last byte, then one more, then a large piece while the buffer has free space at its start
      d.push(frame.subarray(0, 250));
      d.push(frame.subarray(250, 256));
      expect(largest).toBe(256);
      d.push(frame.subarray(256, 257));
      expect(largest).toBe(512);
      // All that is left at once
      d.push(frame.subarray(257, 300));
      d.reset();
      largest = 0;
      d.push(frame.subarray(0, 256));
      expect([largest, d.hasIncomplete()]).toEqual([256, true]);
      // A piece that just fits once the space at the start is used again
      d.reset();
      d.push(small.subarray(0, 3));
      d.push(turned);
      d.push(new real([...small.subarray(3), ...frame.subarray(0, 250)]));
      expect(largest).toBe(256);
      d.reset();
      d.push(frame.subarray(0, 10));
      d.push(frame.subarray(10));
      expect([largest, d.hasIncomplete()]).toEqual([max + 5, false]);
      d.push(small.subarray(0, 3));
      for (let i = 0; i < 30; i++) d.push(turned);
      d.push(new real([...small.subarray(3), ...frame.subarray(0, 250)]));
      d.push(frame.subarray(250));
      expect(d.hasIncomplete()).toBe(false);
      // A buffer of 64 KB is kept for the next frames
      d.reset();
      d.push(frameGrpcMessage(new real(40_000)).subarray(0, 40_000));
      expect(largest).toBeGreaterThanOrEqual(65_536);
      d.push(new real(5));
      largest = 0;
      d.push(small.subarray(0, 3));
      expect(largest).toBe(0);
    } finally {
      globalThis.Uint8Array = real;
    }
  });
});

const KINDS = ['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'float', 'double', 'bool', 'string', 'bytes'] as const;
const P = proto as any;

describe('protobuf', () => {
  // Checked against protoc and the protobuf library of Python
  const WIRE: Array<[kind: string, value: any, wire: string]> = [
    ['int32', 1, '0801'], ['int32', 127, '087f'], ['int32', 128, '088001'], ['int32', 16384, '08808001'], ['int32', -1, '08ffffffffffffffffff01'], ['int32', 2147483647, '08ffffffff07'], ['int32', -2147483648, '0880808080f8ffffffff01'],
    ['uint32', 4294967295, '08ffffffff0f'], ['uint32', 268435455, '08ffffff7f'], ['uint32', 268435456, '088080808001'],
    ['sint32', -1, '0801'], ['sint32', 1, '0802'], ['sint32', 2147483647, '08feffffff0f'], ['sint32', -2147483648, '08ffffffff0f'],
    ['int64', -1n, '08ffffffffffffffffff01'], ['int64', 9223372036854775807n, '08ffffffffffffffff7f'], ['int64', 128n, '088001'],
    ['uint64', 18446744073709551615n, '08ffffffffffffffffff01'], ['sint64', -9223372036854775808n, '08ffffffffffffffffff01'], ['sint64', 5n, '080a'], ['sint64', -3n, '0805'],
    ['fixed32', 4294967295, '0dffffffff'], ['fixed32', 1, '0d01000000'], ['sfixed32', -2, '0dfeffffff'],
    ['fixed64', 18446744073709551615n, '09ffffffffffffffff'], ['fixed64', 1n, '090100000000000000'], ['sfixed64', -2n, '09feffffffffffffff'],
    ['float', 1.5, '0d0000c03f'], ['float', -0, '0d00000080'], ['double', 1.5, '09000000000000f83f'], ['double', -0, '090000000000000080'],
    ['bool', true, '0801'], ['string', 'ກ', '0a03e0ba81'], ['string', '\ufeffa', '0a04efbbbf61'], ['bytes', bin('00ff'), '0a0200ff']
  ];
  const ZERO: Record<string, any> = { bool: false, string: '', bytes: new Uint8Array(0), int64: 0n, uint64: 0n, sint64: 0n, fixed64: 0n, sfixed64: 0n };

  it('writes and reads each kind as protoc does', () => {
    for (const [kind, value, wire] of WIRE) {
      const M = proto.message({ v: P[kind](1) });
      expect([kind, hex(M.encode({ v: value }))]).toEqual([kind, wire]);
      expect(M.decode(bin(wire))).toEqual({ v: value });
      expect(Object.is((M.decode(bin(wire)) as any).v, value) || kind === 'bytes').toBe(true);
      // Cut anywhere, it is an error and never a shorter value
      for (let n = 2; n < wire.length; n += 2) expect(() => M.decode(bin(wire.slice(0, n)))).toThrow(/Truncated/);
      const L = proto.message({ v: proto.repeated(P[kind](1)) });
      expect((L.decode(L.encode({ v: [value, value] })) as any).v).toEqual([value, value]);
      expect(hex(proto.message({ v: proto.optional(P[kind](1)) }).encode({ v: value }))).toBe(wire);
    }
  });

  it('leaves out a zero, unless the field is optional or in a list', () => {
    for (const kind of KINDS) {
      const zero = ZERO[kind] ?? 0;
      const M = proto.message({ v: P[kind](1) });
      expect([kind, M.encode({ v: zero }).length, M.encode({} as any).length, M.encode({ v: null } as any).length]).toEqual([kind, 0, 0, 0]);
      expect(M.decode(new Uint8Array(0))).toEqual({ v: zero });
      const O = proto.message({ v: proto.optional(P[kind](1)) });
      expect((O.decode(O.encode({ v: zero } as any)) as any).v).toEqual(zero);
      expect((O.decode(new Uint8Array(0)) as any).v).toBeUndefined();
      for (const none of [null, undefined]) expect([kind, O.encode({ v: none } as any).length]).toEqual([kind, 0]);
      const L = proto.message({ v: proto.repeated(P[kind](1)) });
      expect((L.decode(L.encode({ v: [zero, zero] } as any)) as any).v).toEqual([zero, zero]);
    }
    const E = proto.message({ e: proto.enum(1, { A: 0, B: 1 }), m: proto.map(2, proto.string(1), proto.int32(2)), l: proto.repeated(proto.string(3)) });
    expect(E.encode({ e: 0, m: {}, l: [] } as any).length).toBe(0);
    expect(E.decode(new Uint8Array(0)) as any).toEqual({ e: 0, m: Object.create(null), l: [] });
    expect(E.encode({ l: 'no list', m: undefined } as any).length).toBe(0);
  });

  it('packs lists of numbers and reads them in both forms', () => {
    const L = proto.message({ v: proto.repeated(proto.int32(1)), s: proto.repeated(proto.string(2)), m: proto.repeated(proto.nested(3, proto.message({ a: proto.int32(1) }))), d: proto.repeated(proto.double(4)), e: proto.repeated(proto.enum(5, { A: 0, B: 1 })) });
    expect(hex(L.encode({ v: [1, 300], s: ['a', 'b'], m: [{ a: 1 }, { a: 0 }], d: [], e: [1, 0] } as any))).toBe('0a0301ac02' + '120161' + '120162' + '1a020801' + '1a00' + '2a020100');
    for (const kind of KINDS.filter((k) => k !== 'string' && k !== 'bytes')) {
      const M = proto.message({ v: proto.repeated(P[kind](1)) });
      const value = WIRE.find((w) => w[0] === kind)![1];
      expect([kind, M.encode({ v: [value, value] } as any)[0]]).toEqual([kind, 0x0a]);
      const one = proto.message({ v: P[kind](1) }).encode({ v: value });
      expect((M.decode(new Uint8Array([...one, ...M.encode({ v: [value] } as any), ...one])) as any).v).toEqual([value, value, value]);
    }
  });

  it('skips fields that it does not know, and known ones of another wire type', () => {
    const unknown = ['7801', '79' + '00'.repeat(8), '7a02ffff', '7d' + '00'.repeat(4)];
    const inner = proto.message({ a: proto.int32(1) });
    const M = proto.message({ n: proto.int32(1), s: proto.string(2), l: proto.repeated(proto.string(3)), m: proto.map(4, proto.string(1), proto.int32(2)), o: proto.nested(5, inner), lm: proto.repeated(proto.nested(6, inner)), end: proto.int32(14) });
    const empty = M.decode(new Uint8Array(0));
    for (const u of unknown) {
      expect(M.decode(bin(u + '7005'))).toEqual({ ...empty, end: 5 });
      for (let n = 2; n < u.length; n += 2) expect(() => M.decode(bin(u.slice(0, n)))).toThrow(/Truncated/);
    }
    const other: Record<number, string[]> = { 0: ['01'], 1: ['00'.repeat(8)], 2: ['0109'], 5: ['00'.repeat(4)] };
    for (const [field, own] of [[1, 0], [2, 2], [3, 2], [4, 2], [5, 2], [6, 2]] as const) {
      for (const wire of [0, 1, 2, 5]) if (wire !== own) {
        const tag = ((field << 3) | wire).toString(16).padStart(2, '0');
        expect([field, wire, M.decode(bin(tag + other[wire]![0] + '7005'))]).toEqual([field, wire, { ...empty, end: 5 }]);
      }
    }
    for (const wire of [3, 4, 6, 7]) expect(() => M.decode(bin((0x78 | wire).toString(16) + '00'))).toThrow(`Unsupported protobuf wire type ${wire}`);
    expect(() => M.decode(bin('0001'))).toThrow('Invalid protobuf field number 0');
    expect(() => M.decode(bin('808080801000'))).toThrow('Invalid protobuf tag');
    // Field 2^29-1 is the last one
    expect(M.decode(bin('f8ffffff0f01' + '7005'))).toEqual({ ...empty, end: 5 });
  });

  it('refuses a varint that is too long, and text that is not UTF-8', () => {
    const M = proto.message({ v: proto.uint64(1), s: proto.string(2) });
    expect((M.decode(bin('08' + '80'.repeat(9) + '01')) as any).v).toBe(2n ** 63n);
    expect(() => M.decode(bin('08' + '80'.repeat(9) + '02'))).toThrow('varint overflow');
    expect(() => M.decode(bin('08' + '80'.repeat(10) + '01'))).toThrow('varint overflow');
    expect(() => M.decode(bin('1201ff'))).toThrow();
    expect(() => M.decode(bin('12ffffffffffffffffff01'))).toThrow('Truncated length-delimited');
    expect(() => M.decode(bin('7affffffffffffffffff01'))).toThrow('Truncated length-delimited');
  });

  it('takes short text for ASCII only when each byte is below 128', () => {
    const M = proto.message({ s: proto.string(1) });
    // The first character after ASCII, alone and among others
    expect(hex(M.encode({ s: '\u0080' }))).toBe('0a02c280');
    expect(hex(M.encode({ s: 'a\u0080' }))).toBe('0a0361c280');
    expect(() => M.decode(bin('0a0180'))).toThrow();
    for (const n of [63, 64, 65, 127, 128]) for (const c of ['a', '\u007f', 'ກ']) {
      const s = c.repeat(n);
      expect((M.decode(M.encode({ s })) as any).s === s).toBe(true);
    }
  });

  it('refuses numbers, tags and lengths that are too large', () => {
    const M = proto.message({ v: proto.int32(1), end: proto.int32(14) });
    // The tenth byte of a varint holds one bit
    expect((M.decode(bin('08' + 'ff'.repeat(9) + '01')) as any).v).toBe(-1);
    expect(() => M.decode(bin('08' + 'ff'.repeat(9) + '02'))).toThrow('varint overflow');
    // The largest tag has a wire type that does not exist, the one after it is no tag
    expect(() => M.decode(bin('ffffffff0f'))).toThrow('Unsupported protobuf wire type 7');
    expect(() => M.decode(bin('8080808010'))).toThrow('Invalid protobuf tag');
    // Lengths of 4 GB and 2 GB, which are negative as 32 bits with a sign
    for (const length of ['ffffffff0f', '8080808008']) expect(() => M.decode(bin('7a' + length))).toThrow('Truncated length-delimited');
  });

  it('skips an unknown field that is the last one', () => {
    const M = proto.message({ v: proto.int32(1) });
    for (const u of ['7801', '79' + '00'.repeat(8), '7a00', '7a02ffff', '7d' + '00'.repeat(4)]) expect([u, M.decode(bin('0805' + u))]).toEqual([u, { v: 5 }]);
  });

  it('keeps the keys of a map exact beyond 2^53', () => {
    for (const kind of ['int64', 'uint64', 'sint64', 'fixed64', 'sfixed64']) {
      const M = proto.message({ m: proto.map(1, P[kind](1), proto.int32(2)) });
      expect([kind, Object.keys((M.decode(M.encode({ m: { '9007199254740993': 1 } } as any)) as any).m)]).toEqual([kind, ['9007199254740993']]);
    }
  });

  it('takes a codec of the app wherever a message can be', () => {
    const own: any = { encode: (v: any) => new TextEncoder().encode(v.text), decode: (b: Uint8Array) => ({ text: new TextDecoder().decode(b) }) };
    expect(decodeAt<any>(own, bin('616263'), 1, 3, { maxDepth: 5 })).toEqual({ text: 'bc' });
    const got: string[] = [];
    encodeInto<any>(own, { text: 'abc' }, (bytes, length) => got.push(hex(bytes.subarray(0, length))));
    expect(got).toEqual(['616263']);
    // As deep as maxDepth is still allowed
    const M = proto.message({ v: proto.nested(1, own) });
    expect(M.decode(M.encode({ v: { text: 'x' } } as any), { maxDepth: 1 }) as any).toEqual({ v: { text: 'x' } });
    expect(proto.message({ n: proto.int32(1) }).decode(bin('0801'), { maxDepth: 1 })).toEqual({ n: 1 });
  });

  it('reads and writes maps', () => {
    const inner = proto.message({ a: proto.int32(1) });
    for (const kind of KINDS.filter((k) => !['float', 'double', 'bytes'].includes(k))) {
      const M = proto.message({ m: proto.map(1, P[kind](1), proto.string(2)) });
      const keys = WIRE.filter((w) => w[0] === kind).map((w) => String(w[1])).concat(String(ZERO[kind] ?? 0));
      const value = Object.fromEntries(keys.map((k, i) => [k, `v${i}`]));
      expect([kind, { ...(M.decode(M.encode({ m: value } as any)) as any).m }]).toEqual([kind, value]);
    }
    const S = proto.message({ m: proto.map(1, proto.string(1), proto.nested(2, inner)), n: proto.map(2, proto.string(1), proto.int32(2)) });
    expect(hex(S.encode({ m: { a: { a: 1 }, b: undefined }, n: { '': 0, x: 2 } } as any))).toBe('0a07' + '0a0161' + '12020801' + '1200' + '1205' + '0a0178' + '1002');
    const read = (wire: string) => S.decode(bin(wire)) as any;
    // Value before key, unknown fields, the last of two wins, two halves of one message are one
    expect(read('1205' + '1002' + '0a0178').n).toEqual(Object.assign(Object.create(null), { x: 2 }));
    expect({ ...read('120c' + '0a0179' + '0a0178' + '1801' + '1002' + '1003').n }).toEqual({ x: 3 });
    // Wrong wire types inside an entry are skipped
    expect({ ...read('1207' + '0801' + '1501000000').n }).toEqual({ '': 0 });
    // Without a value it is an empty message, as in other languages
    expect({ ...read('0a03' + '0a0161').m }).toEqual({ a: { a: 0 } });
    expect(() => read('1202' + '0001')).toThrow('Invalid protobuf field number 0');
    expect(() => read('1206' + '808080801000')).toThrow('Invalid protobuf tag');
    // Any name is only a key
    const odd = read('120d' + '0a095f5f70726f746f5f5f' + '1007').n;
    expect(Object.keys(odd)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(odd)).toBe(null);
  });

  it('joins the halves of a message, and keeps the last scalar', () => {
    const inner = proto.message({ a: proto.int32(1), b: proto.int32(2), l: proto.repeated(proto.int32(3)) });
    const M = proto.message({ o: proto.nested(1, inner), p: proto.optional(proto.nested(2, inner)), n: proto.int32(3) });
    const decoded = M.decode(bin('0a020801' + '0a021002' + '0a021805' + '0a021806' + '1801' + '1802' + '12020801' + '12021002')) as any;
    expect(decoded).toEqual({ o: { a: 1, b: 2, l: [5, 6] }, p: { a: 1, b: 2, l: [] }, n: 2 });
    expect((M.decode(new Uint8Array(0)) as any).o).toBeUndefined();
    expect(hex(M.encode({ o: {} } as any))).toBe('0a00');
  });

  it('counts the depth exactly, in messages, lists and maps, and in a codec of the app', () => {
    const wrap = (codec: any, how: string): any => proto.message({ v: how === 'list' ? proto.repeated(proto.nested(1, codec)) : how === 'map' ? proto.map(1, proto.string(1), proto.nested(2, codec)) : proto.nested(1, codec) });
    for (const how of ['nested', 'list', 'map']) {
      let M: any = proto.message({ n: proto.int32(1) });
      let value: any = { n: 1 };
      for (let i = 0; i < 33; i++) {
        M = wrap(M, how);
        value = { v: how === 'list' ? [value] : how === 'map' ? { k: value } : value };
      }
      const wire = M.encode(value);
      expect(M.decode(wire, { maxDepth: 33 }).v).toBeDefined();
      expect(() => M.decode(wire, { maxDepth: 32 })).toThrow('nesting depth exceeds maxDepth (32)');
      expect(() => M.decode(wire)).toThrow('nesting depth exceeds maxDepth (32)');
    }
    for (const maxDepth of [0, -1, 1.5, NaN]) expect(() => proto.message({}).decode(new Uint8Array(0), { maxDepth })).toThrow('maxDepth must be a positive integer');
    const depths: any[] = [];
    const own = { encode: () => bin('01'), decode: (_: Uint8Array, o: any) => { depths.push(o.maxDepth); return { [`k${depths.length}`]: 1 }; } };
    const M = proto.message({ v: proto.nested(1, own as any) });
    expect(M.decode(bin('0a0101' + '0a0101'), { maxDepth: 5 }) as any).toEqual({ v: { k1: 1, k2: 1 } });
    expect(depths).toEqual([4, 4]);
    const D = wrap(wrap(M, 'nested'), 'nested');
    expect(() => D.decode(D.encode({ v: { v: { v: 1 } } }), { maxDepth: 2 })).toThrow('nesting depth exceeds maxDepth (2)');
    const T = proto.message({ v: proto.nested(1, { encode: () => bin('01'), decode: () => 'text' } as any) });
    expect(T.decode(bin('0a0101' + '0a0101')) as any).toEqual({ v: 'text' });
  });

  it('a field called like a member of Object is empty until it is set', () => {
    const names = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'];
    const fields = Object.fromEntries(names.map((n, i) => [n, i % 2 ? proto.string(i + 1) : proto.optional(proto.string(i + 1))]));
    const M = proto.message(fields);
    expect(M.encode({} as any).length).toBe(0);
    const value = Object.fromEntries(names.map((n) => [n, n]));
    expect({ ...(M.decode(M.encode(value as any)) as any) }).toEqual(value);
    // Values of a class with getters still count
    class Row { get name() { return 'x'; } }
    expect(hex(proto.message({ name: proto.string(1) }).encode(new Row() as any))).toBe('0a0178');
  });

  it('grows the buffer for one large value and for many small ones', () => {
    const M = proto.message({ b: proto.bytes(1), l: proto.repeated(proto.string(2)), i: proto.int64(3) });
    for (const n of [55, 60, 61, 62, 63, 64, 65, 127, 128, 5000]) {
      const value = { b: new Uint8Array(n).fill(7), l: Array(n).fill('ab'), i: -1n };
      expect(M.decode(M.encode(value))).toEqual(value);
    }
    for (const kind of KINDS.filter((k) => k !== 'string' && k !== 'bytes')) {
      const wire = WIRE.filter((w) => w[0] === kind).map((w) => w[1]);
      const L = proto.message({ v: proto.repeated(P[kind](1)) });
      const list = Array.from({ length: 200 }, (_, i) => wire[i % wire.length]);
      expect((L.decode(L.encode({ v: list } as any)) as any).v).toEqual(list);
    }
  });

  it('gives bytes that stay the same when the request buffer is used again', () => {
    const wire = bin('0a0101');
    const { b } = proto.message({ b: proto.bytes(1) }).decode(wire) as any;
    wire[2] = 9;
    expect(hex(b)).toBe('01');
  });

  it('refuses definitions that Proto3 does not have', () => {
    for (const n of [1, 18_999, 20_000, 536_870_911]) expect(proto.int32(n).fieldNumber).toBe(n);
    for (const n of [0, -1, 1.5, NaN, 19_000, 19_500, 19_999, 536_870_912]) {
      for (const make of [() => proto.int32(n), () => proto.enum(n, { A: 0 }), () => proto.nested(n, proto.message({})), () => proto.map(n, proto.string(1), proto.string(2)), () => proto.message({ a: { kind: 'int32', fieldNumber: n } as any })]) expect(make).toThrow('Invalid Proto3 field number');
    }
    const wrapped = { repeated: proto.repeated(proto.int32(1)), map: proto.map(1, proto.string(1), proto.string(2)), optional: proto.optional(proto.int32(1)) } as any;
    for (const [kind, field] of Object.entries<any>(wrapped)) {
      expect(() => proto.repeated(field)).toThrow(`proto.repeated() cannot wrap ${kind} fields`);
      expect(() => proto.optional(field)).toThrow(`proto.optional() cannot wrap ${kind} fields`);
      expect(() => proto.map(1, proto.string(1), field)).toThrow(`Invalid Proto3 map value type "${kind}"`);
    }
    for (const key of [proto.float(1), proto.double(1), proto.bytes(1), proto.enum(1, { A: 0 }), proto.nested(1, proto.message({})), ...Object.values<any>(wrapped)] as any[]) expect(() => proto.map(1, key, proto.string(2))).toThrow(`Invalid Proto3 map key type "${key.kind}"`);
    expect(() => proto.message({ a: proto.int32(1), b: proto.string(1) })).toThrow('Duplicate Proto3 field number 1 for "a" and "b"');
    expect(() => proto.message(Object.create({ ...proto.int32(1) }))).toThrow('"__proto__" is not allowed');
    expect(proto.message(Object.assign(Object.create(null), { a: proto.int32(1) })).encode({ a: 1 }).length).toBe(2);
    expect(() => proto.enum(1, {})).toThrow('at least one numeric value');
    expect(() => proto.enum(1, { A: 1 })).toThrow('first value must be 0 (got "A" = 1)');
    for (const v of [1.5, 2147483648, -2147483649]) expect(() => proto.enum(1, { A: 0, B: v })).toThrow('must be a 32-bit signed integer');
    expect(proto.enum(1, { A: 0, B: 2147483647, C: -2147483648 }).enumValues).toEqual({ A: 0, B: 2147483647, C: -2147483648 });
    enum Numeric { Z, Y }
    expect(proto.enum(1, Numeric as any).enumValues).toEqual({ Z: 0, Y: 1 });
    expect(() => proto.message({ v: { kind: 'group', fieldNumber: 1 } as any }).encode({ v: 1 } as any)).toThrow('Cannot encode scalar kind group');
  });
});

describe('toProto()', () => {
  const Empty = proto.message({}, 'Empty');
  const method = (request: any, response: any = Empty, kind?: any) => ({ request, response, ...(kind ? { kind } : {}) });
  const idl = (fields: any, name = 'M') => toProto({ S: { Go: method(proto.message(fields, name)) } });

  // The names were checked with protoc, which refuses each of these files without them
  it('prints a whole file', () => {
    const Color = { RED: 0, BLUE: 1, AZURE: 1 };
    const Sub = proto.message({ id: proto.int32(1) });
    const M = proto.message({
      a: proto.int32(1), b: proto.optional(proto.string(2)), c: proto.repeated(proto.bytes(3)), d: proto.map(4, proto.string(1), proto.nested(2, Sub)),
      e: proto.enum(5, Color), f: proto.repeated(proto.enum(6, Color)), g: proto.nested(7, Sub), h: proto.optional(proto.nested(8, proto.message({}, 'Deep'))), i: proto.repeated(proto.nested(9, proto.message({}, 'Item')))
    }, 'M');
    const text = toProto({ 'pkg.v1.S': { U: method(M), SS: method(M, Empty, 'server-stream'), CS: method(M, Empty, 'client-stream'), BS: method(M, Empty, 'bidi-stream'), U2: method(M, Empty, 'unary') } });
    expect(text).toBe(`syntax = "proto3";
package pkg.v1;

message M {
  int32 a = 1;
  optional string b = 2;
  repeated bytes c = 3;
  map<string, Message1> d = 4;
  Enum_5 e = 5;
  repeated Enum_5 f = 6;
  Message1 g = 7;
  optional Deep h = 8;
  repeated Item i = 9;
}

message Message1 {
  int32 id = 1;
}

message Deep {
}

message Item {
}

message Empty {
}

enum Enum_5 {
  option allow_alias = true;
  RED = 0;
  BLUE = 1;
  AZURE = 1;
}

service S {
  rpc U (M) returns (Empty);
  rpc SS (M) returns (stream Empty);
  rpc CS (stream M) returns (Empty);
  rpc BS (stream M) returns (stream Empty);
  rpc U2 (M) returns (Empty);
}
`);
  });

  it('names messages without a name after the method', () => {
    expect(toProto({ S: { Go: method(proto.message({}), proto.message({})) } })).toContain('rpc Go (GoRequest) returns (GoReply)');
  });

  it('never prints a name twice, or one that protoc refuses', () => {
    const two = toProto({ S: { Go: method(proto.message({}, 'A'), proto.message({}, 'A')) } });
    expect(two).toContain('rpc Go (A) returns (A_1)');
    expect(toProto({ S: { Go: method(proto.message({}, 'S'), proto.message({}, '1 b')) } })).toContain('rpc Go (S_1) returns (_1_b)');
    expect(idl({ 'my-field': proto.int32(1), my_field: proto.int32(2), '1st': proto.int32(3), '': proto.int32(4), fooBar: proto.int32(5), foo_bar: proto.int32(6) }).match(/ (\S+) = \d/g)).toEqual([' my_field = 1', ' my_field_2 = 2', ' _1st = 3', ' field = 4', ' fooBar = 5', ' foo_bar_6 = 6']);
    const e = { A: 0, a: 1, 'x-y': 2, x_y: 3, '': 4, ENUM_1_B: 5, B: 6, M: 7 };
    const text = idl({ e: proto.enum(1, e), f: proto.enum(1 + 1, { A: 0, C: 1 }) });
    expect(text.match(/ (\S+) = \d/g)).toEqual([' e = 1', ' f = 2', ' A = 0', ' ENUM_1_a_2 = 1', ' x_y = 2', ' ENUM_1_x_y_2 = 3', ' VALUE = 4', ' ENUM_1_B = 5', ' ENUM_1_B_2 = 6', ' ENUM_1_M = 7', ' ENUM_2_A = 0', ' C = 1']);
    expect(idl({ e: proto.enum(1, { A: 0 }), f: proto.repeated(proto.enum(1 + 1, { A: 0 })) }, 'Enum_1')).toContain('Enum_1_2 e = 1');
    expect(text).not.toContain('allow_alias');
  });

  it('compares the values of an enum as protoc does', () => {
    // protoc leaves out the name of the enum in front, but not one that stands elsewhere, or that is the whole name
    const text = idl({ color: proto.enum(1, { ABCDEFGHIJK_X: 0, LMNOPQRSTUV_X: 1, ENUM_1: 2, _: 3 }) });
    expect(text.match(/ (\S+) = \d/g)).toEqual([' color = 1', ' ABCDEFGHIJK_X = 0', ' LMNOPQRSTUV_X = 1', ' ENUM_1 = 2', ' _ = 3']);
  });

  it('prints a message that only a map or a list holds', () => {
    const text = idl({ a: proto.map(1, proto.string(1), proto.nested(2, proto.message({ x: proto.int32(1) }, 'InMap'))), b: proto.repeated(proto.nested(2, proto.message({ y: proto.int32(1) }, 'InList'))), c: proto.map(3, proto.string(1), proto.int32(2)) });
    for (const part of ['message InMap {', 'message InList {', 'map<string, InMap> a = 1;', 'repeated InList b = 2;', 'map<string, int32> c = 3;']) expect(text).toContain(part);
  });

  it('refuses what one file cannot say', () => {
    const go = { Go: method(Empty) };
    for (const name of ['', '1a', 'a..b', 'a.', '.a', 'a-b', 5 as any]) expect(() => toProto({ S: go }, name)).toThrow('Invalid Proto3 package name');
    for (const name of ['a-b', '1.S', 'a..S', '.S', 'a.1S']) expect(() => toProto({ [name]: go })).toThrow('Invalid Proto3 service name');
    expect(() => toProto({ S: { 'get-user': method(Empty) } })).toThrow('"S/get-user" cannot be written in a .proto file');
    expect(() => toProto([{ name: 'S', methods: go }, { name: 'S', methods: go }])).toThrow('Duplicate Proto3 service name "S"');
    expect(() => toProto({ 'a.S': go, T: go })).toThrow('span multiple packages (a.S, T)');
    expect(() => toProto({ 'a.S': go }, 'b')).toThrow('Register the service as "b.S" or pass toProto(services, \'a\')');
    expect(() => toProto({ S: go }, 'b')).toThrow('(package (none)). Register the service as "b.S" or omit packageName');
    expect(toProto({ 'a.S': go, 'a.T': go }, 'a')).toContain('package a;\n');
    expect(toProto({}, 'x.y')).toBe('syntax = "proto3";\npackage x.y;\n');
    expect(toProto({ S: go })).not.toContain('package');
  });
});
