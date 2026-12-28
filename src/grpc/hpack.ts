/** HPACK (RFC 7541): the decoder of a connection, and the few bytes that a reply needs. */

/** Codes of the Huffman table (RFC 7541, appendix B), without EOS. */
const HUFFMAN_CODES: readonly number[] = [
  0x1ff8, 0x7fffd8, 0xfffffe2, 0xfffffe3, 0xfffffe4, 0xfffffe5, 0xfffffe6, 0xfffffe7, 0xfffffe8, 0xffffea, 0x3ffffffc, 0xfffffe9,
  0xfffffea, 0x3ffffffd, 0xfffffeb, 0xfffffec, 0xfffffed, 0xfffffee, 0xfffffef, 0xffffff0, 0xffffff1, 0xffffff2, 0x3ffffffe, 0xffffff3,
  0xffffff4, 0xffffff5, 0xffffff6, 0xffffff7, 0xffffff8, 0xffffff9, 0xffffffa, 0xffffffb, 0x14, 0x3f8, 0x3f9, 0xffa,
  0x1ff9, 0x15, 0xf8, 0x7fa, 0x3fa, 0x3fb, 0xf9, 0x7fb, 0xfa, 0x16, 0x17, 0x18,
  0x0, 0x1, 0x2, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x5c, 0xfb,
  0x7ffc, 0x20, 0xffb, 0x3fc, 0x1ffa, 0x21, 0x5d, 0x5e, 0x5f, 0x60, 0x61, 0x62,
  0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x6b, 0x6c, 0x6d, 0x6e,
  0x6f, 0x70, 0x71, 0x72, 0xfc, 0x73, 0xfd, 0x1ffb, 0x7fff0, 0x1ffc, 0x3ffc, 0x22,
  0x7ffd, 0x3, 0x23, 0x4, 0x24, 0x5, 0x25, 0x26, 0x27, 0x6, 0x74, 0x75,
  0x28, 0x29, 0x2a, 0x7, 0x2b, 0x76, 0x2c, 0x8, 0x9, 0x2d, 0x77, 0x78,
  0x79, 0x7a, 0x7b, 0x7ffe, 0x7fc, 0x3ffd, 0x1ffd, 0xffffffc, 0xfffe6, 0x3fffd2, 0xfffe7, 0xfffe8,
  0x3fffd3, 0x3fffd4, 0x3fffd5, 0x7fffd9, 0x3fffd6, 0x7fffda, 0x7fffdb, 0x7fffdc, 0x7fffdd, 0x7fffde, 0xffffeb, 0x7fffdf,
  0xffffec, 0xffffed, 0x3fffd7, 0x7fffe0, 0xffffee, 0x7fffe1, 0x7fffe2, 0x7fffe3, 0x7fffe4, 0x1fffdc, 0x3fffd8, 0x7fffe5,
  0x3fffd9, 0x7fffe6, 0x7fffe7, 0xffffef, 0x3fffda, 0x1fffdd, 0xfffe9, 0x3fffdb, 0x3fffdc, 0x7fffe8, 0x7fffe9, 0x1fffde,
  0x7fffea, 0x3fffdd, 0x3fffde, 0xfffff0, 0x1fffdf, 0x3fffdf, 0x7fffeb, 0x7fffec, 0x1fffe0, 0x1fffe1, 0x3fffe0, 0x1fffe2,
  0x7fffed, 0x3fffe1, 0x7fffee, 0x7fffef, 0xfffea, 0x3fffe2, 0x3fffe3, 0x3fffe4, 0x7ffff0, 0x3fffe5, 0x3fffe6, 0x7ffff1,
  0x3ffffe0, 0x3ffffe1, 0xfffeb, 0x7fff1, 0x3fffe7, 0x7ffff2, 0x3fffe8, 0x1ffffec, 0x3ffffe2, 0x3ffffe3, 0x3ffffe4, 0x7ffffde,
  0x7ffffdf, 0x3ffffe5, 0xfffff1, 0x1ffffed, 0x7fff2, 0x1fffe3, 0x3ffffe6, 0x7ffffe0, 0x7ffffe1, 0x3ffffe7, 0x7ffffe2, 0xfffff2,
  0x1fffe4, 0x1fffe5, 0x3ffffe8, 0x3ffffe9, 0xffffffd, 0x7ffffe3, 0x7ffffe4, 0x7ffffe5, 0xfffec, 0xfffff3, 0xfffed, 0x1fffe6,
  0x3fffe9, 0x1fffe7, 0x1fffe8, 0x7ffff3, 0x3fffea, 0x3fffeb, 0x1ffffee, 0x1ffffef, 0xfffff4, 0xfffff5, 0x3ffffea, 0x7ffff4,
  0x3ffffeb, 0x7ffffe6, 0x3ffffec, 0x3ffffed, 0x7ffffe7, 0x7ffffe8, 0x7ffffe9, 0x7ffffea, 0x7ffffeb, 0xffffffe, 0x7ffffec, 0x7ffffed,
  0x7ffffee, 0x7ffffef, 0x7fffff0, 0x3ffffee
];
const HUFFMAN_LENGTHS: readonly number[] = [
  13, 23, 28, 28, 28, 28, 28, 28, 28, 24, 30, 28, 28, 30, 28, 28, 28, 28, 28, 28, 28, 28, 30, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  6, 10, 10, 12, 13, 6, 8, 11, 10, 10, 8, 11, 8, 6, 6, 6, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 7, 8, 15, 6, 12, 10,
  13, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 8, 7, 8, 13, 19, 13, 14, 6,
  15, 5, 6, 5, 6, 5, 6, 6, 6, 5, 7, 7, 6, 6, 6, 5, 6, 7, 6, 5, 5, 6, 7, 7, 7, 7, 7, 15, 11, 14, 13, 28,
  20, 22, 20, 20, 22, 22, 22, 23, 22, 23, 23, 23, 23, 23, 24, 23, 24, 24, 22, 23, 24, 23, 23, 23, 23, 21, 22, 23, 22, 23, 23, 24,
  22, 21, 20, 22, 22, 23, 23, 21, 23, 22, 22, 24, 21, 22, 23, 23, 21, 21, 22, 21, 23, 22, 23, 23, 20, 22, 22, 22, 23, 22, 22, 23,
  26, 26, 20, 19, 22, 23, 22, 25, 26, 26, 26, 27, 27, 26, 24, 25, 19, 21, 26, 27, 27, 26, 27, 24, 21, 21, 26, 26, 28, 27, 27, 27,
  20, 24, 20, 21, 22, 21, 21, 23, 22, 22, 25, 25, 24, 24, 26, 23, 26, 27, 26, 26, 27, 27, 27, 27, 27, 28, 27, 27, 27, 27, 27, 26
];

const STATIC_TABLE: ReadonlyArray<readonly [string, string]> = [
  [':authority', ''],
  [':method', 'GET'],
  [':method', 'POST'],
  [':path', '/'],
  [':path', '/index.html'],
  [':scheme', 'http'],
  [':scheme', 'https'],
  [':status', '200'],
  [':status', '204'],
  [':status', '206'],
  [':status', '304'],
  [':status', '400'],
  [':status', '404'],
  [':status', '500'],
  ['accept-charset', ''],
  ['accept-encoding', 'gzip, deflate'],
  ['accept-language', ''],
  ['accept-ranges', ''],
  ['accept', ''],
  ['access-control-allow-origin', ''],
  ['age', ''],
  ['allow', ''],
  ['authorization', ''],
  ['cache-control', ''],
  ['content-disposition', ''],
  ['content-encoding', ''],
  ['content-language', ''],
  ['content-length', ''],
  ['content-location', ''],
  ['content-range', ''],
  ['content-type', ''],
  ['cookie', ''],
  ['date', ''],
  ['etag', ''],
  ['expect', ''],
  ['expires', ''],
  ['from', ''],
  ['host', ''],
  ['if-match', ''],
  ['if-modified-since', ''],
  ['if-none-match', ''],
  ['if-range', ''],
  ['if-unmodified-since', ''],
  ['last-modified', ''],
  ['link', ''],
  ['location', ''],
  ['max-forwards', ''],
  ['proxy-authenticate', ''],
  ['proxy-authorization', ''],
  ['range', ''],
  ['referer', ''],
  ['refresh', ''],
  ['retry-after', ''],
  ['server', ''],
  ['set-cookie', ''],
  ['strict-transport-security', ''],
  ['transfer-encoding', ''],
  ['user-agent', ''],
  ['vary', ''],
  ['via', ''],
  ['www-authenticate', '']
];

/**
 * What a header means to the server, known once when the header enters a table.
 * `Malformed` is not allowed in a request (RFC 9113, 8.2): the stream is reset.
 */
const REGULAR = 0;
const METHOD = 1;
const PATH = 2;
const SCHEME = 3;
const AUTHORITY = 4;
const HOST = 5;
const CONTENT_TYPE = 6;
const CONTENT_LENGTH = 7;
const TIMEOUT = 8;
const MALFORMED = 9;

/** One header, as it stands in a table. */
export interface HeaderField {
  readonly name: string;
  readonly value: string;
  readonly kind: number;
  /** What the name alone says, for the next value under it. */
  readonly nameKind: number;
}

/** The headers of one request. Blocks are shared by the requests that sent the same bytes: never change one. */
export interface HeaderBlock {
  readonly fields: readonly HeaderField[];
  method: string;
  path: string;
  scheme: string;
  authority: string | undefined;
  contentType: string | undefined;
  timeout: string | undefined;
  contentLength: number;
  /** Size as RFC 9113 counts it: 32 bytes and the text of each header. */
  size: number;
  /** All headers, also those that were too many to keep. */
  count: number;
  malformed: boolean;
  /** For the server: what it has found out about these headers. */
  verdict?: unknown;
}

/** Thrown for input after which the tables of both sides may differ. The connection has to end. */
export class HpackError extends Error {}

const ENTRY_OVERHEAD = 32;
const DEFAULT_TABLE_SIZE = 4096;
const RING_SIZE = DEFAULT_TABLE_SIZE / ENTRY_OVERHEAD;

/**
 * Huffman decoding, a byte at a time: `HUFFMAN[state << 8 | byte]` has the next state, how many characters end in this byte
 * (0 to 2, as no code is shorter than 5 bits), and these characters. All entries fit in 256 KB.
 */
const HUFFMAN = new Int32Array(256 * 256);
const HUFFMAN_ACCEPT = new Uint8Array(256);
const COUNT_SHIFT = 8;
const FIRST_SHIFT = 10;
const SECOND_SHIFT = 18;
/** One of the characters is a control character, which no value may have. */
const HUFFMAN_CONTROL = 1 << 26;
/** No code goes on like this. */
const HUFFMAN_BAD = 1 << 27;

/** Not allowed in a value (RFC 9113, 8.2.1). A tab is. */
const isControl = (c: number): boolean => (c < 0x20 && c !== 0x09) || c === 0x7f;

(function buildHuffman(): void {
  // Inner nodes of the code tree. EOS is left out, so its path ends in NO_STATE
  const child: Array<[number, number]> = [[0, 0]];
  const LEAF = 1 << 16;
  for (let sym = 0; sym < 256; sym++) {
    let node = 0;
    const length = HUFFMAN_LENGTHS[sym]!;
    for (let i = length - 1; i >= 0; i--) {
      const bit = (HUFFMAN_CODES[sym]! >>> i) & 1;
      if (i === 0) {
        child[node]![bit as 0 | 1] = LEAF | sym;
      } else {
        let to = child[node]![bit as 0 | 1];
        if (to === 0) {
          to = child.length;
          child.push([0, 0]);
          child[node]![bit as 0 | 1] = to;
        }
        node = to;
      }
    }
  }
  for (let state = 0; state < child.length; state++) {
    for (let byte = 0; byte < 256; byte++) {
      let node = state;
      let entry = 0;
      let count = 0;
      for (let i = 7; i >= 0; i--) {
        const to = child[node]![((byte >> i) & 1) as 0 | 1];
        if (to === 0) {
          entry = HUFFMAN_BAD;
          node = 0;
          break;
        }
        if (to & LEAF) {
          const sym = to & 0xff;
          entry |= sym << (count++ === 0 ? FIRST_SHIFT : SECOND_SHIFT);
          if (isControl(sym)) entry |= HUFFMAN_CONTROL;
          node = 0;
        } else {
          node = to;
        }
      }
      HUFFMAN[(state << 8) | byte] = entry | (count << COUNT_SHIFT) | node;
    }
  }
  // The padding is the start of EOS: up to 7 bits, all of them 1
  let node = 0;
  HUFFMAN_ACCEPT[0] = 1;
  for (let i = 0; i < 7; i++) {
    node = child[node]![1];
    HUFFMAN_ACCEPT[node] = 1;
  }
})();

const KINDS = new Map<string, number>([
  [':method', METHOD],
  [':path', PATH],
  [':scheme', SCHEME],
  [':authority', AUTHORITY],
  ['host', HOST],
  ['content-type', CONTENT_TYPE],
  ['content-length', CONTENT_LENGTH],
  ['grpc-timeout', TIMEOUT],
  ['connection', MALFORMED],
  ['keep-alive', MALFORMED],
  ['proxy-connection', MALFORMED],
  ['transfer-encoding', MALFORMED],
  ['upgrade', MALFORMED]
]);
const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
// eslint-disable-next-line no-control-regex
const BAD_VALUE_RE = /[\x00-\x08\x0a-\x1f\x7f]/;

const kindOfName = (name: string): number => KINDS.get(name) ?? (NAME_RE.test(name) ? REGULAR : MALFORMED);

function field(name: string, nameKind: number, value: string, badValue: boolean): HeaderField {
  const malformed = badValue || (name === 'te' && value.toLowerCase() !== 'trailers');
  return { name, value, kind: malformed ? MALFORMED : nameKind, nameKind };
}

const STATIC_FIELDS: readonly HeaderField[] = STATIC_TABLE.map(([name, value]) => field(name, kindOfName(name), value, false));

const CACHED_BLOCKS = 4;
/** After so many blocks in a row that were all new, only one in `MISSED_BLOCKS` is kept, as keeping one has its price. */
const MISSED_BLOCKS = 16;
const MAX_CACHED_BLOCK_BYTES = 512;

/** Faster than `toString('latin1')` for short text. Bun and Node.js have it, but not their types. */
const latin1 = (bytes: Buffer, start: number, end: number): string =>
  (bytes as Buffer & { latin1Slice(start: number, end: number): string }).latin1Slice(start, end);

interface LiteralName {
  /** With the length in front. */
  readonly bytes: Uint8Array;
  readonly name: string;
  readonly nameKind: number;
}

/** Decodes the header blocks of one connection. */
export class HpackDecoder {
  /** A ring: `newest` is where the last entry is. Every entry counts 32 bytes at least, so there is always room. */
  private readonly table: Array<HeaderField | undefined> = new Array(RING_SIZE).fill(undefined);
  private newest = 0;
  private entries = 0;
  private tableSize = 0;
  private maxTableSize = DEFAULT_TABLE_SIZE;
  /** Changes with the table. A block that was seen before means the same again only while it stands still. */
  private version = 0;
  private pos = 0;
  private readonly seen: Array<{ bytes: Uint8Array; version: number; block: HeaderBlock } | undefined> = [];
  private seenNext = 0;
  /** Blocks since the last one that was seen before. */
  private missed = 0;
  /** Whether the last text has a control character. */
  private control = false;
  private last: LiteralName | undefined = undefined;
  private scratch: Buffer = Buffer.allocUnsafe(256);
  private readonly maxListBytes: number;
  private readonly maxListPairs: number;

  public constructor(maxListBytes: number, maxListPairs: number) {
    this.maxListBytes = maxListBytes;
    this.maxListPairs = maxListPairs;
  }

  public decode(bytes: Buffer, start: number, end: number): HeaderBlock {
    const length = end - start;
    next: for (let i = 0; i < this.seen.length; i++) {
      const known = this.seen[i]!;
      if (known.version !== this.version || known.bytes.length !== length) continue;
      for (let k = 0; k < length; k++) {
        if (known.bytes[k] !== bytes[start + k]) continue next;
      }
      this.missed = 0;
      return known.block;
    }
    const version = this.version;
    const block = this.read(bytes, start, end);
    if (
      version === this.version &&
      length <= MAX_CACHED_BLOCK_BYTES &&
      (this.missed++ < MISSED_BLOCKS || this.missed % MISSED_BLOCKS === 0)
    ) {
      this.seen[this.seenNext] = { bytes: new Uint8Array(bytes.subarray(start, end)), version, block };
      this.seenNext = (this.seenNext + 1) % CACHED_BLOCKS;
    }
    return block;
  }

  private read(bytes: Buffer, start: number, end: number): HeaderBlock {
    this.pos = start;
    const fields: HeaderField[] = [];
    const block: HeaderBlock = {
      fields,
      method: '',
      path: '',
      scheme: '',
      authority: undefined,
      contentType: undefined,
      timeout: undefined,
      contentLength: -1,
      size: 0,
      count: 0,
      malformed: false
    };
    let pseudo = 0;
    let regular = false;
    while (this.pos < end) {
      const first = bytes[this.pos]!;
      let f: HeaderField;
      if (first & 0x80) {
        f = this.at(first < 0xff ? (this.pos++, first & 0x7f) : this.integer(bytes, 7, end));
      } else if ((first & 0xe0) === 0x20) {
        // Only at the start of a block (RFC 7541, 4.2)
        if (block.count > 0) throw new HpackError('table size update after a header');
        const size = this.integer(bytes, 5, end);
        if (size > DEFAULT_TABLE_SIZE) throw new HpackError('table size over the limit');
        this.maxTableSize = size;
        this.version++;
        this.evict(0);
        continue;
      } else {
        const add = (first & 0x40) !== 0;
        const index = this.integer(bytes, add ? 6 : 4, end);
        let name: string;
        let nameKind: number;
        if (index === 0) {
          ({ name, nameKind } = this.literalName(bytes, end));
        } else {
          ({ name, nameKind } = this.at(index));
        }
        const value = this.text(bytes, end);
        f = field(name, nameKind, value, this.control);
        if (add) this.add(f);
      }

      block.count++;
      block.size += f.name.length + f.value.length + ENTRY_OVERHEAD;
      // The rest is still read, because it changes the table, but not kept
      if (block.size > this.maxListBytes || block.count > this.maxListPairs) continue;
      fields.push(f);
      switch (f.kind) {
        case REGULAR:
          regular = true;
          if (f.name.charCodeAt(0) === 58) block.malformed = true;
          break;
        case METHOD:
          if (regular || pseudo & 1) block.malformed = true;
          pseudo |= 1;
          block.method = f.value;
          break;
        case PATH:
          if (regular || pseudo & 2) block.malformed = true;
          pseudo |= 2;
          block.path = f.value;
          break;
        case SCHEME:
          if (regular || pseudo & 4) block.malformed = true;
          pseudo |= 4;
          block.scheme = f.value;
          break;
        case AUTHORITY:
          if (regular || pseudo & 8) block.malformed = true;
          pseudo |= 8;
          block.authority = f.value;
          break;
        case HOST:
          regular = true;
          break;
        case CONTENT_TYPE:
          regular = true;
          block.contentType ??= f.value;
          break;
        case CONTENT_LENGTH: {
          regular = true;
          const n = /^\d{1,15}$/.test(f.value) ? Number(f.value) : -1;
          if (n < 0 || (block.contentLength >= 0 && block.contentLength !== n)) block.malformed = true;
          block.contentLength = n;
          break;
        }
        case TIMEOUT:
          regular = true;
          block.timeout ??= f.value;
          break;
        default:
          block.malformed = true;
      }
    }
    if (this.pos !== end) throw new HpackError('header block cut');
    return block;
  }

  private at(index: number): HeaderField {
    if (index > 0 && index <= STATIC_FIELDS.length) return STATIC_FIELDS[index - 1]!;
    const back = index - STATIC_FIELDS.length - 1;
    if (index === 0 || back >= this.entries) throw new HpackError('unknown index');
    return this.table[(this.newest - back) & (RING_SIZE - 1)]!;
  }

  private add(f: HeaderField): void {
    const size = f.name.length + f.value.length + ENTRY_OVERHEAD;
    this.version++;
    this.evict(size);
    // One that is larger than the table only empties it
    if (size > this.maxTableSize) return;
    this.newest = (this.newest + 1) & (RING_SIZE - 1);
    this.table[this.newest] = f;
    this.entries++;
    this.tableSize += size;
  }

  private evict(room: number): void {
    while (this.entries > 0 && this.tableSize + room > this.maxTableSize) {
      const at = (this.newest - --this.entries) & (RING_SIZE - 1);
      const old = this.table[at]!;
      this.table[at] = undefined;
      this.tableSize -= old.name.length + old.value.length + ENTRY_OVERHEAD;
    }
  }

  private integer(bytes: Buffer, prefix: number, end: number): number {
    const mask = (1 << prefix) - 1;
    let value = bytes[this.pos++]! & mask;
    if (value < mask) return value;
    for (let shift = 0; ; shift += 7) {
      if (this.pos >= end || shift > 21) throw new HpackError('bad integer');
      const b = bytes[this.pos++]!;
      value += (b & 0x7f) << shift;
      if (b < 0x80) return value;
    }
  }

  /** Some clients write a name out every time. Then it is mostly the same as the last one. */
  private literalName(bytes: Buffer, end: number): LiteralName {
    const start = this.pos;
    const { last } = this;
    if (last !== undefined && last.bytes.length <= end - start) {
      let i = 0;
      while (i < last.bytes.length && last.bytes[i] === bytes[start + i]) i++;
      if (i === last.bytes.length) {
        this.pos = start + i;
        return last;
      }
    }
    const name = this.text(bytes, end);
    this.last = { bytes: new Uint8Array(bytes.subarray(start, this.pos)), name, nameKind: kindOfName(name) };
    return this.last;
  }

  private text(bytes: Buffer, end: number): string {
    if (this.pos >= end) throw new HpackError('header block cut');
    const huffman = (bytes[this.pos]! & 0x80) !== 0;
    const length = this.integer(bytes, 7, end);
    const start = this.pos;
    if (length > end - start) throw new HpackError('header block cut');
    this.pos = start + length;
    if (!huffman) {
      const text = latin1(bytes, start, start + length);
      if (length > 32) {
        this.control = BAD_VALUE_RE.test(text);
        return text;
      }
      // Cheaper than a call of the expression
      this.control = false;
      for (let i = start; i < start + length; i++) if (isControl(bytes[i]!)) this.control = true;
      return text;
    }

    // The shortest code has 5 bits
    const longest = Math.ceil((length * 8) / 5) + 2;
    if (this.scratch.length < longest) this.scratch = Buffer.allocUnsafe(longest * 2);
    const out = this.scratch;
    let n = 0;
    let state = 0;
    let all = 0;
    for (let i = start; i < start + length; i++) {
      const entry = HUFFMAN[(state << 8) | bytes[i]!]!;
      all |= entry;
      // Written in any case, and counted only if it is there. `longest` leaves room for that
      out[n] = entry >> FIRST_SHIFT;
      out[n + 1] = entry >> SECOND_SHIFT;
      n += (entry >> COUNT_SHIFT) & 3;
      state = entry & 0xff;
    }
    if (all & HUFFMAN_BAD) throw new HpackError('bad Huffman code');
    this.control = (all & HUFFMAN_CONTROL) !== 0;
    if (HUFFMAN_ACCEPT[state] !== 1) throw new HpackError('bad Huffman padding');
    return latin1(out, 0, n);
  }
}

/** The bytes of a header that goes into no table. Names are short and lowercase, values are printable ASCII. */
export function encodeLiteral(name: string, value: string): Uint8Array {
  const v = Buffer.from(value, 'latin1');
  const out: number[] = [0];
  writeInteger(out, name.length, 7);
  for (let i = 0; i < name.length; i++) out.push(name.charCodeAt(i));
  writeInteger(out, v.length, 7);
  const bytes = new Uint8Array(out.length + v.length);
  bytes.set(out);
  bytes.set(v, out.length);
  return bytes;
}

function writeInteger(out: number[], value: number, prefix: number): void {
  const mask = (1 << prefix) - 1;
  if (value < mask) {
    out.push(value);
    return;
  }
  out.push(mask);
  value -= mask;
  while (value > 127) {
    out.push((value & 127) | 128);
    value >>>= 7;
  }
  out.push(value);
}
