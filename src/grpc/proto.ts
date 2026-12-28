const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const EMPTY_BYTES = new Uint8Array(0);

const MIN_FIELD_NUMBER = 1;
const MAX_FIELD_NUMBER = 536_870_911; // 2^29 - 1
const RESERVED_START = 19_000;
const RESERVED_END = 19_999;

/** Default maximum nesting depth when decoding Proto3 messages. */
export const DEFAULT_MAX_PROTO_DEPTH = 32;

/** Options passed to `ProtoCodec.decode()`. */
export interface ProtoDecodeOptions {
  /** Maximum nested message depth allowed before throwing (default: `32`). */
  maxDepth?: number;
}

/** Encodes and decodes typed values in Proto3 binary wire format. */
export interface ProtoCodec<T> {
  readonly name?: string;
  readonly fields?: Record<string, ProtoFieldDef<any>>;
  encode(value: T): Uint8Array;
  decode(bytes: Uint8Array, options?: ProtoDecodeOptions): T;
}

/** Infers the TypeScript value type of a `ProtoCodec` or `ProtoFieldDef`. */
export type InferProto<T> = T extends ProtoCodec<infer V>
  ? V
  : T extends ProtoFieldDef<infer V>
    ? V
    : never;

/** Scalar Proto3 field kinds. */
export type ProtoScalarKind =
  | 'int32'
  | 'int64'
  | 'uint32'
  | 'uint64'
  | 'sint32'
  | 'sint64'
  | 'fixed32'
  | 'fixed64'
  | 'sfixed32'
  | 'sfixed64'
  | 'float'
  | 'double'
  | 'bool'
  | 'string'
  | 'bytes';

/** Map key kinds allowed by Proto3. */
export type ProtoMapKeyKind = 'int32' | 'int64' | 'uint32' | 'uint64' | 'sint32' | 'sint64' | 'fixed32' | 'fixed64' | 'sfixed32' | 'sfixed64' | 'bool' | 'string';

/** Internal descriptor for a Proto3 field definition. */
export interface ProtoFieldDef<T> {
  readonly kind:
    | ProtoScalarKind
    | 'enum'
    | 'message'
    | 'optional'
    | 'repeated'
    | 'map';
  readonly fieldNumber: number;
  readonly _type?: T;
  readonly enumValues?: Record<string, number>;
  readonly enumSource?: object;
  readonly messageCodec?: ProtoCodec<any>;
  readonly inner?: ProtoFieldDef<any>;
  readonly keyField?: ProtoFieldDef<any>;
  readonly valueField?: ProtoFieldDef<any>;
}

/** Record mapping message property names to field definitions. */
export type ProtoFieldMap = Record<string, ProtoFieldDef<any>>;

/** Infers the TypeScript object type for a `proto.message(...)` field map. */
export type ProtoMessageType<F extends ProtoFieldMap> = {
  -readonly [K in keyof F as F[K] extends ProtoFieldDef<infer V>
    ? undefined extends V
      ? never
      : K
    : K]: F[K] extends ProtoFieldDef<infer V> ? V : never;
} & {
  -readonly [K in keyof F as F[K] extends ProtoFieldDef<infer V>
    ? undefined extends V
      ? K
      : never
    : never]?: F[K] extends ProtoFieldDef<infer V> ? Exclude<V, undefined> : never;
};

/** Minimal service shape accepted by `toProto()`. */
export interface ProtoServiceLike {
  [methodName: string]: {
    readonly kind?: 'unary' | 'server-stream' | 'client-stream' | 'bidi-stream';
    readonly request: ProtoCodec<any>;
    readonly response: ProtoCodec<any>;
  };
}

function validateFieldNumber(fieldNumber: number): void {
  if (
    !Number.isInteger(fieldNumber) ||
    fieldNumber < MIN_FIELD_NUMBER ||
    fieldNumber > MAX_FIELD_NUMBER ||
    (fieldNumber >= RESERVED_START && fieldNumber <= RESERVED_END)
  ) {
    throw new RangeError(
      `[BareJS gRPC] Invalid Proto3 field number ${fieldNumber}. Must be an integer in 1..536870911 (excluding 19000..19999).`
    );
  }
}

function isPackableScalar(kind: ProtoFieldDef<any>['kind']): boolean {
  return (
    kind === 'int32' ||
    kind === 'int64' ||
    kind === 'uint32' ||
    kind === 'uint64' ||
    kind === 'sint32' ||
    kind === 'sint64' ||
    kind === 'fixed32' ||
    kind === 'fixed64' ||
    kind === 'sfixed32' ||
    kind === 'sfixed64' ||
    kind === 'float' ||
    kind === 'double' ||
    kind === 'bool' ||
    kind === 'enum'
  );
}

function wireTypeFor(field: ProtoFieldDef<any>): number {
  switch (field.kind) {
    case 'int32':
    case 'int64':
    case 'uint32':
    case 'uint64':
    case 'sint32':
    case 'sint64':
    case 'bool':
    case 'enum':
      return 0;
    case 'fixed64':
    case 'sfixed64':
    case 'double':
      return 1;
    case 'string':
    case 'bytes':
    case 'message':
    case 'repeated':
    case 'map':
      return 2;
    case 'fixed32':
    case 'sfixed32':
    case 'float':
      return 5;
    case 'optional':
      return wireTypeFor(field.inner!);
  }
}

const MAX_KEPT_WRITER = 65_536;

/** Up to here the length takes one byte. */
const SHORT_TEXT = 64;

/** Reads bytes below 128 as text. Bun and Node.js have a function for it that is faster than a decoder. */
const asciiText: (bytes: Uint8Array) => string = (() => {
  const slice = (globalThis as any).Buffer?.prototype.latin1Slice;
  return typeof slice === 'function' ? (bytes) => slice.call(bytes, 0, bytes.length) : (bytes) => textDecoder.decode(bytes);
})();

/** Half surrogate pairs become U+FFFD, as with the encoder. */
const utf8Write = (globalThis as any).Buffer?.prototype.utf8Write as
  | ((this: Uint8Array, text: string, offset: number, length: number) => number)
  | undefined;

/** For the change between a BigInt and two numbers of 32 bits. */
const halves = new DataView(new ArrayBuffer(8));

class ByteWriter {
  public buf: Uint8Array;
  private view: DataView;
  public pos: number = 0;

  public constructor(initialSize: number = 64) {
    this.buf = new Uint8Array(initialSize);
    this.view = new DataView(this.buf.buffer);
  }

  /** For the next message. A large buffer is not kept for it. */
  public reset(): void {
    this.pos = 0;
    if (this.buf.byteLength > MAX_KEPT_WRITER) {
      this.buf = new Uint8Array(256);
      this.view = new DataView(this.buf.buffer);
    }
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextSize = this.buf.byteLength * 2;
    while (nextSize < needed) nextSize *= 2;
    const next = new Uint8Array(nextSize);
    next.set(this.buf.subarray(0, this.pos), 0);
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  public writeVarint32(value: number): void {
    let v = value >>> 0;
    this.ensure(5);
    while (v >= 0x80) {
      this.buf[this.pos++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.buf[this.pos++] = v;
  }

  public writeInt32(value: number): void {
    const n = value | 0;
    if (n >= 0) {
      this.writeVarint32(n);
      return;
    }
    // Proto3 writes a negative int32 as 64 bits, which takes 10 bytes
    this.writeHalves(n >>> 0, 0xffffffff);
  }

  public writeVarint64(value: bigint): void {
    halves.setBigInt64(0, value, true);
    this.writeHalves(halves.getUint32(0, true), halves.getUint32(4, true));
  }

  /** A varint of 64 bits, without the price of BigInt for each byte. */
  private writeHalves(low: number, high: number): void {
    this.ensure(10);
    while (high > 0 || low >= 0x80) {
      this.buf[this.pos++] = (low & 0x7f) | 0x80;
      low = ((low >>> 7) | (high << 25)) >>> 0;
      high >>>= 7;
    }
    this.buf[this.pos++] = low;
  }

  public writeSint32(value: number): void {
    const n = value | 0;
    this.writeVarint32(((n << 1) ^ (n >> 31)) >>> 0);
  }

  public writeSint64(value: bigint): void {
    const n = BigInt.asIntN(64, value);
    const zigzag = (n << 1n) ^ (n >> 63n);
    this.writeVarint64(zigzag);
  }

  public writeFixed32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, value >>> 0, true);
    this.pos += 4;
  }

  public writeSfixed32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, value | 0, true);
    this.pos += 4;
  }

  public writeFixed64(value: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.pos, BigInt.asUintN(64, value), true);
    this.pos += 8;
  }

  public writeSfixed64(value: bigint): void {
    this.ensure(8);
    this.view.setBigInt64(this.pos, BigInt.asIntN(64, value), true);
    this.pos += 8;
  }

  public writeFloat(value: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, value, true);
    this.pos += 4;
  }

  public writeDouble(value: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, value, true);
    this.pos += 8;
  }

  public writeBytesRaw(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  public writeTag(fieldNumber: number, wireType: number): void {
    this.writeVarint32((fieldNumber << 3) | wireType);
  }

  public writeLengthDelimited(bytes: Uint8Array): void {
    this.writeVarint32(bytes.byteLength);
    this.writeBytesRaw(bytes);
  }

  public writeString(text: string): void {
    const { length } = text;
    if (length <= SHORT_TEXT) {
      // Most texts are short and ASCII, and then this takes less time than a call of the encoder
      this.ensure(length + 1);
      const { buf } = this;
      let at = this.pos;
      buf[at++] = length;
      let all = 0;
      for (let i = 0; i < length; i++) {
        const c = text.charCodeAt(i);
        all |= c;
        buf[at + i] = c;
      }
      if (all < 0x80) {
        this.pos = at + length;
        return;
      }
    }
    if (utf8Write === undefined) {
      this.writeLengthDelimited(textEncoder.encode(text));
      return;
    }
    // Straight into the message, without a copy in between
    const size = Buffer.byteLength(text);
    this.writeVarint32(size);
    this.ensure(size);
    if (utf8Write.call(this.buf, text, this.pos, size) !== size) throw new Error('[BareJS gRPC] Cannot encode text');
    this.pos += size;
  }

  public finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** Writers for messages that are being encoded now: one inside the other needs its own. */
const writers: ByteWriter[] = [];
let writersInUse = 0;

class ByteReader {
  private readonly buf: Uint8Array;
  private dataView: DataView | undefined = undefined;
  public pos: number;
  public readonly end: number;

  public constructor(buf: Uint8Array, start: number = 0, end: number = buf.byteLength) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  private get view(): DataView {
    return (this.dataView ??= new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength));
  }

  public hasMore(): boolean {
    return this.pos < this.end;
  }

  public readVarint64(): bigint {
    // 28, 28 and 8 bits
    let first = 0;
    let second = 0;
    let third = 0;
    for (let shift = 0; this.pos < this.end; shift += 7) {
      const b = this.buf[this.pos++]!;
      if (shift < 28) first |= (b & 0x7f) << shift;
      else if (shift < 56) second |= (b & 0x7f) << (shift - 28);
      else if (shift < 63) third |= b & 0x7f;
      else if (b > 1) throw new Error('[BareJS gRPC] Protobuf varint overflow');
      else third |= b << 7;
      if (b >= 0x80) continue;
      if (second === 0 && third === 0) return BigInt(first);
      halves.setInt32(0, first | (second << 28), true);
      halves.setInt32(4, (second >>> 4) | (third << 24), true);
      return halves.getBigUint64(0, true);
    }
    throw new Error('[BareJS gRPC] Truncated protobuf varint');
  }

  /** The low 32 bits of a varint. A negative int32 comes as 10 bytes. */
  public readVarint32(): number {
    let result = 0;
    let shift = 0;
    while (this.pos < this.end) {
      const b = this.buf[this.pos++]!;
      if (shift < 32) result |= (b & 0x7f) << shift;
      else if (shift === 63 && b > 1) throw new Error('[BareJS gRPC] Protobuf varint overflow');
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new Error('[BareJS gRPC] Truncated protobuf varint');
  }

  /** A varint of any size, exact as far as a number can be: for tags and lengths, which are compared with small limits. */
  private readVarint(): number {
    const { buf, end } = this;
    const start = this.pos;
    let result = 0;
    for (let shift = 0; shift < 28 && this.pos < end; shift += 7) {
      const b = buf[this.pos++]!;
      result |= (b & 0x7f) << shift;
      if (b < 0x80) return result;
    }
    this.pos = start;
    return Number(this.readVarint64());
  }

  public readTag(): number {
    const tag = this.readVarint();
    if (tag > 0xffffffff) throw new Error('[BareJS gRPC] Invalid protobuf tag');
    return tag;
  }

  public readFixed32(): number {
    if (this.pos + 4 > this.end) throw new Error('[BareJS gRPC] Truncated fixed32');
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readSfixed32(): number {
    if (this.pos + 4 > this.end) throw new Error('[BareJS gRPC] Truncated sfixed32');
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readFixed64(): bigint {
    if (this.pos + 8 > this.end) throw new Error('[BareJS gRPC] Truncated fixed64');
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  public readSfixed64(): bigint {
    if (this.pos + 8 > this.end) throw new Error('[BareJS gRPC] Truncated sfixed64');
    const v = this.view.getBigInt64(this.pos, true);
    this.pos += 8;
    return v;
  }

  public readFloat(): number {
    if (this.pos + 4 > this.end) throw new Error('[BareJS gRPC] Truncated float');
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readDouble(): number {
    if (this.pos + 8 > this.end) throw new Error('[BareJS gRPC] Truncated double');
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  public readLengthDelimited(): Uint8Array {
    const len = this.readVarint();
    if (len > this.end - this.pos) {
      throw new Error('[BareJS gRPC] Truncated length-delimited field');
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  public readString(): string {
    const bytes = this.readLengthDelimited();
    if (bytes.length <= SHORT_TEXT) {
      let all = 0;
      for (let i = 0; i < bytes.length; i++) all |= bytes[i]!;
      if (all < 0x80) return asciiText(bytes);
    }
    return textDecoder.decode(bytes);
  }

  public skipField(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarint64();
        return;
      case 1:
        if (this.pos + 8 > this.end) throw new Error('[BareJS gRPC] Truncated 64-bit field');
        this.pos += 8;
        return;
      case 2: {
        const len = this.readVarint();
        if (len > this.end - this.pos) {
          throw new Error('[BareJS gRPC] Truncated length-delimited field');
        }
        this.pos += len;
        return;
      }
      case 5:
        if (this.pos + 4 > this.end) throw new Error('[BareJS gRPC] Truncated 32-bit field');
        this.pos += 4;
        return;
      default:
        throw new Error(`[BareJS gRPC] Unsupported protobuf wire type ${wireType}`);
    }
  }
}

function defaultValueFor(field: ProtoFieldDef<any>): any {
  switch (field.kind) {
    case 'int32':
    case 'uint32':
    case 'sint32':
    case 'fixed32':
    case 'sfixed32':
    case 'float':
    case 'double':
    case 'enum':
      return 0;
    case 'int64':
    case 'uint64':
    case 'sint64':
    case 'fixed64':
    case 'sfixed64':
      return 0n;
    case 'bool':
      return false;
    case 'string':
      return '';
    case 'bytes':
      return new Uint8Array(0);
    case 'repeated':
      return [];
    case 'map':
      return Object.create(null);
    case 'optional':
    case 'message':
      return undefined;
  }
}

function isZeroValue(field: ProtoFieldDef<any>, value: any): boolean {
  if (value === undefined || value === null) return true;
  switch (field.kind) {
    case 'int32':
    case 'uint32':
    case 'sint32':
    case 'fixed32':
    case 'sfixed32':
    case 'float':
    case 'double':
    case 'enum':
      return value === 0 && !Object.is(value, -0);
    case 'int64':
    case 'uint64':
    case 'sint64':
    case 'fixed64':
    case 'sfixed64':
      return value === 0n;
    case 'bool':
      return value === false;
    case 'string':
      return value === '';
    case 'bytes':
      return value instanceof Uint8Array && value.byteLength === 0;
    case 'repeated':
      return Array.isArray(value) && value.length === 0;
    case 'map':
      return typeof value === 'object' && Object.keys(value).length === 0;
    case 'message':
    case 'optional':
      return false;
  }
}

function writeScalarValue(writer: ByteWriter, kind: ProtoFieldDef<any>['kind'], value: any): void {
  switch (kind) {
    case 'int32':
    case 'enum':
      writer.writeInt32(Number(value));
      return;
    case 'uint32':
      writer.writeVarint32(Number(value));
      return;
    case 'sint32':
      writer.writeSint32(Number(value));
      return;
    case 'int64':
      writer.writeVarint64(BigInt(value));
      return;
    case 'uint64':
      writer.writeVarint64(BigInt.asUintN(64, BigInt(value)));
      return;
    case 'sint64':
      writer.writeSint64(BigInt(value));
      return;
    case 'fixed32':
      writer.writeFixed32(Number(value));
      return;
    case 'sfixed32':
      writer.writeSfixed32(Number(value));
      return;
    case 'fixed64':
      writer.writeFixed64(BigInt(value));
      return;
    case 'sfixed64':
      writer.writeSfixed64(BigInt(value));
      return;
    case 'float':
      writer.writeFloat(Number(value));
      return;
    case 'double':
      writer.writeDouble(Number(value));
      return;
    case 'bool':
      writer.writeVarint32(value ? 1 : 0);
      return;
    case 'string':
      writer.writeString(String(value));
      return;
    case 'bytes':
      writer.writeLengthDelimited(value instanceof Uint8Array ? value : new Uint8Array(value));
      return;
    default:
      throw new Error(`[BareJS gRPC] Cannot encode scalar kind ${kind}`);
  }
}

function readScalarValue(reader: ByteReader, kind: ProtoFieldDef<any>['kind']): any {
  switch (kind) {
    case 'int32':
    case 'enum':
      return reader.readVarint32() | 0;
    case 'uint32':
      return reader.readVarint32();
    case 'sint32': {
      const z = reader.readVarint32();
      return (z >>> 1) ^ -(z & 1);
    }
    case 'int64':
      return BigInt.asIntN(64, reader.readVarint64());
    case 'uint64':
      return BigInt.asUintN(64, reader.readVarint64());
    case 'sint64': {
      const z = BigInt.asUintN(64, reader.readVarint64());
      return (z >> 1n) ^ -(z & 1n);
    }
    case 'fixed32':
      return reader.readFixed32();
    case 'sfixed32':
      return reader.readSfixed32();
    case 'fixed64':
      return reader.readFixed64();
    case 'sfixed64':
      return reader.readSfixed64();
    case 'float':
      return reader.readFloat();
    case 'double':
      return reader.readDouble();
    case 'bool':
      return reader.readVarint64() !== 0n;
    case 'string':
      return reader.readString();
    case 'bytes':
      return reader.readLengthDelimited().slice();
    default:
      throw new Error(`[BareJS gRPC] Cannot decode scalar kind ${kind}`);
  }
}

function encodeField(writer: ByteWriter, field: ProtoFieldDef<any>, value: any, emitZero: boolean): void {
  if (value === undefined || value === null) return;
  if (field.kind === 'optional') {
    encodeField(writer, field.inner!, value, true);
    return;
  }
  if (!emitZero && isZeroValue(field, value)) return;

  if (field.kind === 'message') {
    const nested = field.messageCodec!.encode(value);
    writer.writeTag(field.fieldNumber, 2);
    writer.writeLengthDelimited(nested);
    return;
  }

  if (field.kind === 'repeated') {
    const list = value as any[];
    if (!Array.isArray(list) || list.length === 0) return;
    const inner = field.inner!;
    if (isPackableScalar(inner.kind)) {
      const packed = new ByteWriter();
      for (let i = 0; i < list.length; i++) {
        writeScalarValue(packed, inner.kind, list[i]);
      }
      writer.writeTag(field.fieldNumber, 2);
      writer.writeLengthDelimited(packed.finish());
    } else {
      for (let i = 0; i < list.length; i++) {
        encodeField(writer, { ...inner, fieldNumber: field.fieldNumber }, list[i], true);
      }
    }
    return;
  }

  if (field.kind === 'map') {
    const obj = value as Record<string, any>;
    const keyField = field.keyField!;
    const valueField = field.valueField!;
    for (const [rawKey, entryVal] of Object.entries(obj)) {
      if (entryVal === undefined) continue;
      const entryWriter = new ByteWriter();
      const parsedKey =
        keyField.kind === 'string'
          ? rawKey
          : keyField.kind === 'bool'
            ? rawKey === 'true'
            : keyField.kind === 'int64' ||
                keyField.kind === 'uint64' ||
                keyField.kind === 'sint64' ||
                keyField.kind === 'fixed64' ||
                keyField.kind === 'sfixed64'
              ? BigInt(rawKey)
              : Number(rawKey);
      encodeField(entryWriter, { ...keyField, fieldNumber: 1 }, parsedKey, false);
      encodeField(entryWriter, { ...valueField, fieldNumber: 2 }, entryVal, false);
      writer.writeTag(field.fieldNumber, 2);
      writer.writeLengthDelimited(entryWriter.finish());
    }
    return;
  }

  writer.writeTag(field.fieldNumber, wireTypeFor(field));
  writeScalarValue(writer, field.kind, value);
}

function decodeMessageInternal<F extends ProtoFieldMap>(
  entries: Array<[string, ProtoFieldDef<any>]>,
  byNumber: Map<number, { name: string; field: ProtoFieldDef<any> }>,
  bytes: Uint8Array,
  start: number,
  end: number,
  maxDepth: number,
  depth: number,
  target?: Record<string, any>
): ProtoMessageType<F> {
  if (depth > maxDepth) {
    throw new Error(`[BareJS gRPC] Protobuf nesting depth exceeds maxDepth (${maxDepth})`);
  }
  const out: Record<string, any> = target ?? {};
  if (target === undefined) {
    for (let i = 0; i < entries.length; i++) {
      const [name, field] = entries[i]!;
      out[name] = defaultValueFor(field);
    }
  }

  const reader = new ByteReader(bytes, start, end);
  while (reader.hasMore()) {
    const tag = reader.readTag();
    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNumber === 0) {
      throw new Error('[BareJS gRPC] Invalid protobuf field number 0');
    }

    const hit = byNumber.get(fieldNumber);
    if (!hit) {
      reader.skipField(wireType);
      continue;
    }

    const { name, field } = hit;
    const effective = field.kind === 'optional' ? field.inner! : field;

    if (effective.kind === 'repeated') {
      const inner = effective.inner!;
      const arr = out[name] as any[];
      if (isPackableScalar(inner.kind) && wireType === 2) {
        const slice = reader.readLengthDelimited();
        const packed = new ByteReader(slice);
        while (packed.hasMore()) {
          arr.push(readScalarValue(packed, inner.kind));
        }
      } else if (inner.kind === 'message') {
        if (wireType !== 2) {
          reader.skipField(wireType);
          continue;
        }
        const slice = reader.readLengthDelimited();
        arr.push(decodeWithDepth(inner.messageCodec!, slice, maxDepth, depth + 1));
      } else {
        if (wireType !== wireTypeFor(inner)) {
          reader.skipField(wireType);
          continue;
        }
        arr.push(readScalarValue(reader, inner.kind));
      }
      continue;
    }

    if (effective.kind === 'map') {
      if (wireType !== 2) {
        reader.skipField(wireType);
        continue;
      }
      const entrySlice = reader.readLengthDelimited();
      const entryReader = new ByteReader(entrySlice);
      const keyField = effective.keyField!;
      const valueField = effective.valueField!;
      let k: any = defaultValueFor(keyField);
      let v: any = defaultValueFor(valueField);
      while (entryReader.hasMore()) {
        const eTag = entryReader.readTag();
        const eNum = eTag >>> 3;
        const eWire = eTag & 7;
        if (eNum === 0) {
          throw new Error('[BareJS gRPC] Invalid protobuf field number 0');
        }
        if (eNum === 1 && eWire === wireTypeFor(keyField)) {
          k = readScalarValue(entryReader, keyField.kind);
        } else if (eNum === 2) {
          if (valueField.kind === 'message' && eWire === 2) {
            v = decodeWithDepth(valueField.messageCodec!, entryReader.readLengthDelimited(), maxDepth, depth + 1, v);
          } else if (eWire === wireTypeFor(valueField)) {
            v = readScalarValue(entryReader, valueField.kind);
          } else {
            entryReader.skipField(eWire);
          }
        } else {
          entryReader.skipField(eWire);
        }
      }
      // Other languages leave out a value that is empty: it is an empty message, not a missing one
      if (v === undefined) v = decodeWithDepth(valueField.messageCodec!, EMPTY_BYTES, maxDepth, depth + 1);
      const keyStr = String(k);
      if (Object.getPrototypeOf(out[name]) !== null) {
        out[name] = Object.assign(Object.create(null), out[name]);
      }
      out[name][keyStr] = v;
      continue;
    }

    if (effective.kind === 'message') {
      if (wireType !== 2) {
        reader.skipField(wireType);
        continue;
      }
      const slice = reader.readLengthDelimited();
      out[name] = decodeWithDepth(effective.messageCodec!, slice, maxDepth, depth + 1, out[name]);
      continue;
    }

    if (wireType !== wireTypeFor(effective)) {
      reader.skipField(wireType);
      continue;
    }
    out[name] = readScalarValue(reader, effective.kind);
  }

  return out as ProtoMessageType<F>;
}

const INTERNAL_DECODE = Symbol('barejs.grpc.decode');
const INTERNAL_ENCODE = Symbol('barejs.grpc.encode');

interface InternalCodec<T> extends ProtoCodec<T> {
  [INTERNAL_DECODE]?: (
    bytes: Uint8Array,
    start: number,
    end: number,
    maxDepth: number,
    depth: number,
    target?: Record<string, any>
  ) => T;
  [INTERNAL_ENCODE]?: (writer: ByteWriter, value: T) => void;
}

/** For the server: decodes a message where it lies, among other bytes. */
export function decodeAt<T>(codec: ProtoCodec<T>, bytes: Uint8Array, start: number, end: number, options: ProtoDecodeOptions & { maxDepth: number }): T {
  const internal = (codec as InternalCodec<T>)[INTERNAL_DECODE];
  if (internal !== undefined) return internal(bytes, start, end, options.maxDepth, 0);
  return codec.decode(bytes.subarray(start, end), options);
}

/** For the server: calls `use` with the encoded message, which is in `bytes` only until `use` returns. */
export function encodeInto<T>(codec: ProtoCodec<T>, value: T, use: (bytes: Uint8Array, length: number) => void): void {
  const internal = (codec as InternalCodec<T>)[INTERNAL_ENCODE];
  if (internal === undefined) {
    const encoded = codec.encode(value);
    use(encoded, encoded.byteLength);
    return;
  }
  const writer = (writers[writersInUse++] ??= new ByteWriter());
  try {
    internal(writer, value);
    use(writer.buf, writer.pos);
  } finally {
    writer.reset();
    writersInUse--;
  }
}

function decodeWithDepth(
  codec: ProtoCodec<any>,
  bytes: Uint8Array,
  maxDepth: number,
  depth: number,
  target?: Record<string, any>
): any {
  const internal = (codec as InternalCodec<any>)[INTERNAL_DECODE];
  if (internal) return internal(bytes, 0, bytes.byteLength, maxDepth, depth, target);
  if (depth > maxDepth) {
    throw new Error(`[BareJS gRPC] Protobuf nesting depth exceeds maxDepth (${maxDepth})`);
  }
  const decoded = codec.decode(bytes, { maxDepth: maxDepth - depth });
  return target && decoded && typeof decoded === 'object' ? Object.assign(target, decoded) : decoded;
}

function scalarField<T>(kind: ProtoScalarKind, fieldNumber: number): ProtoFieldDef<T> {
  validateFieldNumber(fieldNumber);
  return { kind, fieldNumber };
}

/** Explicit public interface for the zero-codegen Proto3 schema builder (JSR slow-types compliant). */
export interface ProtoBuilder {
  int32(fieldNumber: number): ProtoFieldDef<number>;
  int64(fieldNumber: number): ProtoFieldDef<bigint>;
  uint32(fieldNumber: number): ProtoFieldDef<number>;
  uint64(fieldNumber: number): ProtoFieldDef<bigint>;
  sint32(fieldNumber: number): ProtoFieldDef<number>;
  sint64(fieldNumber: number): ProtoFieldDef<bigint>;
  fixed32(fieldNumber: number): ProtoFieldDef<number>;
  fixed64(fieldNumber: number): ProtoFieldDef<bigint>;
  sfixed32(fieldNumber: number): ProtoFieldDef<number>;
  sfixed64(fieldNumber: number): ProtoFieldDef<bigint>;
  float(fieldNumber: number): ProtoFieldDef<number>;
  double(fieldNumber: number): ProtoFieldDef<number>;
  bool(fieldNumber: number): ProtoFieldDef<boolean>;
  string(fieldNumber: number): ProtoFieldDef<string>;
  bytes(fieldNumber: number): ProtoFieldDef<Uint8Array>;
  enum<E extends Record<string, number>>(fieldNumber: number, values: E): ProtoFieldDef<E[keyof E]>;
  nested<T>(fieldNumber: number, messageCodec: ProtoCodec<T>): ProtoFieldDef<T | undefined>;
  optional<T>(field: ProtoFieldDef<T>): ProtoFieldDef<T | undefined>;
  repeated<T>(field: ProtoFieldDef<T>): ProtoFieldDef<Array<Exclude<T, undefined>>>;
  map<K extends string | number | bigint | boolean, V>(
    fieldNumber: number,
    keyField: ProtoFieldDef<K>,
    valueField: ProtoFieldDef<V>
  ): ProtoFieldDef<Record<string, Exclude<V, undefined>>>;
  message<F extends ProtoFieldMap>(fields: F, name?: string): ProtoCodec<ProtoMessageType<F>>;
}

/** Zero-codegen Proto3 schema builder for `barejs/grpc`. */
export const proto: ProtoBuilder = {
  int32(fieldNumber: number): ProtoFieldDef<number> {
    return scalarField<number>('int32', fieldNumber);
  },
  int64(fieldNumber: number): ProtoFieldDef<bigint> {
    return scalarField<bigint>('int64', fieldNumber);
  },
  uint32(fieldNumber: number): ProtoFieldDef<number> {
    return scalarField<number>('uint32', fieldNumber);
  },
  uint64(fieldNumber: number): ProtoFieldDef<bigint> {
    return scalarField<bigint>('uint64', fieldNumber);
  },
  sint32(fieldNumber: number): ProtoFieldDef<number> {
    return scalarField<number>('sint32', fieldNumber);
  },
  sint64(fieldNumber: number): ProtoFieldDef<bigint> {
    return scalarField<bigint>('sint64', fieldNumber);
  },
  fixed32(fieldNumber: number): ProtoFieldDef<number> {
    return scalarField<number>('fixed32', fieldNumber);
  },
  fixed64(fieldNumber: number): ProtoFieldDef<bigint> {
    return scalarField<bigint>('fixed64', fieldNumber);
  },
  sfixed32(fieldNumber: number): ProtoFieldDef<number> {
    return scalarField<number>('sfixed32', fieldNumber);
  },
  sfixed64(fieldNumber: number): ProtoFieldDef<bigint> {
    return scalarField<bigint>('sfixed64', fieldNumber);
  },
  float(fieldNumber: number): ProtoFieldDef<number> {
    return scalarField<number>('float', fieldNumber);
  },
  double(fieldNumber: number): ProtoFieldDef<number> {
    return scalarField<number>('double', fieldNumber);
  },
  bool(fieldNumber: number): ProtoFieldDef<boolean> {
    return scalarField<boolean>('bool', fieldNumber);
  },
  string(fieldNumber: number): ProtoFieldDef<string> {
    return scalarField<string>('string', fieldNumber);
  },
  bytes(fieldNumber: number): ProtoFieldDef<Uint8Array> {
    return scalarField<Uint8Array>('bytes', fieldNumber);
  },
  enum<E extends Record<string, number>>(fieldNumber: number, values: E): ProtoFieldDef<E[keyof E]> {
    validateFieldNumber(fieldNumber);
    const numericEntries = Object.entries(values).filter(([, v]) => typeof v === 'number');
    if (numericEntries.length === 0) {
      throw new RangeError('[BareJS gRPC] Proto3 enum must define at least one numeric value starting with 0');
    }
    for (const [k, v] of numericEntries) {
      if (!Number.isInteger(v) || v < -2147483648 || v > 2147483647) {
        throw new RangeError(`[BareJS gRPC] Proto3 enum value "${k}" must be a 32-bit signed integer (got ${v})`);
      }
    }
    if (numericEntries[0]![1] !== 0) {
      throw new RangeError(
        `[BareJS gRPC] Proto3 enum first value must be 0 (got "${numericEntries[0]![0]}" = ${numericEntries[0]![1]})`
      );
    }
    const cleanValues: Record<string, number> = {};
    for (const [k, v] of numericEntries) {
      cleanValues[k] = v;
    }
    return { kind: 'enum', fieldNumber, enumValues: cleanValues, enumSource: values };
  },
  nested<T>(fieldNumber: number, messageCodec: ProtoCodec<T>): ProtoFieldDef<T | undefined> {
    validateFieldNumber(fieldNumber);
    return { kind: 'message', fieldNumber, messageCodec };
  },
  optional<T>(field: ProtoFieldDef<T>): ProtoFieldDef<T | undefined> {
    if (field.kind === 'repeated' || field.kind === 'map' || field.kind === 'optional') {
      throw new Error(`[BareJS gRPC] proto.optional() cannot wrap ${field.kind} fields`);
    }
    return { kind: 'optional', fieldNumber: field.fieldNumber, inner: field };
  },
  repeated<T>(field: ProtoFieldDef<T>): ProtoFieldDef<Array<Exclude<T, undefined>>> {
    if (field.kind === 'repeated' || field.kind === 'map' || field.kind === 'optional') {
      throw new Error(`[BareJS gRPC] proto.repeated() cannot wrap ${field.kind} fields`);
    }
    return { kind: 'repeated', fieldNumber: field.fieldNumber, inner: field };
  },
  map<K extends string | number | bigint | boolean, V>(
    fieldNumber: number,
    keyField: ProtoFieldDef<K>,
    valueField: ProtoFieldDef<V>
  ): ProtoFieldDef<Record<string, Exclude<V, undefined>>> {
    validateFieldNumber(fieldNumber);
    if (
      keyField.kind === 'float' ||
      keyField.kind === 'double' ||
      keyField.kind === 'bytes' ||
      keyField.kind === 'enum' ||
      keyField.kind === 'message' ||
      keyField.kind === 'repeated' ||
      keyField.kind === 'map' ||
      keyField.kind === 'optional'
    ) {
      throw new Error(`[BareJS gRPC] Invalid Proto3 map key type "${keyField.kind}"`);
    }
    if (valueField.kind === 'repeated' || valueField.kind === 'map' || valueField.kind === 'optional') {
      throw new Error(`[BareJS gRPC] Invalid Proto3 map value type "${valueField.kind}"`);
    }
    return { kind: 'map', fieldNumber, keyField, valueField };
  },
  message<F extends ProtoFieldMap>(fields: F, name?: string): ProtoCodec<ProtoMessageType<F>> {
    const protoOf = Object.getPrototypeOf(fields);
    if (
      Object.prototype.hasOwnProperty.call(fields, '__proto__') ||
      (protoOf !== null && protoOf !== Object.prototype && typeof protoOf === 'object' && 'fieldNumber' in protoOf)
    ) {
      throw new Error('[BareJS gRPC] Proto3 message field name "__proto__" is not allowed');
    }
    const entries = Object.entries(fields);
    const byNumber = new Map<number, { name: string; field: ProtoFieldDef<any> }>();
    for (const [propName, field] of entries) {
      validateFieldNumber(field.fieldNumber);
      if (byNumber.has(field.fieldNumber)) {
        const existing = byNumber.get(field.fieldNumber)!;
        throw new Error(
          `[BareJS gRPC] Duplicate Proto3 field number ${field.fieldNumber} for "${existing.name}" and "${propName}"`
        );
      }
      byNumber.set(field.fieldNumber, { name: propName, field });
    }

    const decodeInternal = (
      bytes: Uint8Array,
      start: number,
      end: number,
      maxDepth: number,
      depth: number,
      target?: Record<string, any>
    ): ProtoMessageType<F> =>
      decodeMessageInternal<F>(entries, byNumber, bytes, start, end, maxDepth, depth, target);

    const encodeInternal = (writer: ByteWriter, value: ProtoMessageType<F>): void => {
      const obj = value as Record<string, any>;
      for (let i = 0; i < entries.length; i++) {
        const [propName, field] = entries[i]!;
        const fieldValue = obj[propName];
        // A field may be called "constructor" or "toString": when it is not set, the read finds the one of Object
        if (fieldValue === (Object.prototype as any)[propName] && !Object.prototype.hasOwnProperty.call(obj, propName)) continue;
        encodeField(writer, field, fieldValue, false);
      }
    };

    const codec: InternalCodec<ProtoMessageType<F>> = {
      ...(name ? { name } : {}),
      fields,
      [INTERNAL_DECODE]: decodeInternal,
      [INTERNAL_ENCODE]: encodeInternal,
      encode(value: ProtoMessageType<F>): Uint8Array {
        const writer = (writers[writersInUse++] ??= new ByteWriter());
        try {
          encodeInternal(writer, value);
          return writer.finish();
        } finally {
          writer.reset();
          writersInUse--;
        }
      },
      decode(bytes: Uint8Array, options?: ProtoDecodeOptions): ProtoMessageType<F> {
        const maxDepth = options?.maxDepth ?? DEFAULT_MAX_PROTO_DEPTH;
        if (!Number.isInteger(maxDepth) || maxDepth < 1) {
          throw new RangeError('[BareJS gRPC] maxDepth must be a positive integer');
        }
        return decodeInternal(bytes, 0, bytes.byteLength, maxDepth, 0);
      }
    };
    return codec;
  }
};

const PROTO_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROTO_PKG_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** Turns any name into a Proto3 identifier. */
function toProtoIdent(name: string, fallback: string): string {
  const safe = name.replace(/[^A-Za-z0-9_]/g, '_') || fallback;
  return /^[0-9]/.test(safe) ? `_${safe}` : safe;
}

/** The name of a field in JSON. protoc refuses two fields of a message that share one. */
function jsonFieldName(name: string): string {
  return name.replace(/_+(.?)/g, (_, next: string) => next.toUpperCase());
}

/** protoc refuses two values of an enum that differ only in case, "_" and the name of the enum in front. */
function shortEnumValue(name: string, enumName: string): string {
  const short = name.replace(/_/g, '').toLowerCase();
  const prefix = enumName.replace(/_/g, '').toLowerCase();
  return short.startsWith(prefix) && short.length > prefix.length ? short.slice(prefix.length) : short;
}

function protoTypeName(
  field: ProtoFieldDef<any>,
  messageNames: Map<ProtoCodec<any>, string>,
  enumNames: Map<object, string>,
  enumDefs: Map<string, Record<string, number>>,
  takenNames: Set<string>
): string {
  switch (field.kind) {
    case 'optional':
      return protoTypeName(field.inner!, messageNames, enumNames, enumDefs, takenNames);
    case 'message':
      return messageNames.get(field.messageCodec!) ?? 'bytes';
    case 'enum': {
      const values = field.enumValues ?? {};
      const key = field.enumSource ?? values;
      const existing = enumNames.get(key);
      if (existing) return existing;
      let enumName = `Enum_${field.fieldNumber}`;
      let idx = 2;
      while (takenNames.has(enumName)) {
        enumName = `Enum_${field.fieldNumber}_${idx++}`;
      }
      enumNames.set(key, enumName);
      enumDefs.set(enumName, values);
      takenNames.add(enumName);
      return enumName;
    }
    default:
      return field.kind;
  }
}

/**
 * Generates a `syntax = "proto3";` IDL string from registered gRPC service definitions.
 * Throws if services span multiple packages or conflict with `packageName`, so emitted
 * service paths always match what the server routes.
 */
export function toProto(
  services: Record<string, ProtoServiceLike> | ReadonlyArray<{ readonly name: string; readonly methods: ProtoServiceLike }>,
  packageName?: string
): string {
  if (packageName !== undefined && (typeof packageName !== 'string' || !PROTO_PKG_RE.test(packageName))) {
    throw new Error(`[BareJS gRPC] Invalid Proto3 package name "${String(packageName)}"`);
  }

  const entries: Array<[string, ProtoServiceLike]> = Array.isArray(services)
    ? services.map((s) => [s.name, s.methods])
    : Object.entries(services);

  const seenServices = new Set<string>();
  const parsedServices: Array<{ svcName: string; svcPkg: string | undefined; shortName: string; svc: ProtoServiceLike }> = [];
  const pkgSet = new Set<string>();
  for (const [svcName, svc] of entries) {
    if (seenServices.has(svcName)) {
      throw new Error(`[BareJS gRPC] Duplicate Proto3 service name "${svcName}" in toProto()`);
    }
    seenServices.add(svcName);
    const lastDot = svcName.lastIndexOf('.');
    const svcPkg = lastDot === -1 ? undefined : svcName.slice(0, lastDot);
    const shortName = lastDot === -1 ? svcName : svcName.slice(lastDot + 1);
    if (!PROTO_IDENT_RE.test(shortName) || (svcPkg !== undefined && !PROTO_PKG_RE.test(svcPkg))) {
      throw new Error(
        `[BareJS gRPC] Invalid Proto3 service name "${svcName}". Use "ServiceName" or "package.ServiceName".`
      );
    }
    pkgSet.add(svcPkg ?? '');
    parsedServices.push({ svcName, svcPkg, shortName, svc });
  }

  if (pkgSet.size > 1) {
    const list = parsedServices.map((s) => s.svcName).join(', ');
    throw new Error(
      `[BareJS gRPC] A single .proto file can only declare one package, but services span multiple packages (${list}). Put all services in the same package or call toProto() separately for each package.`
    );
  }

  const inferredPkg = parsedServices.length > 0 ? parsedServices[0]!.svcPkg : undefined;
  if (packageName !== undefined && parsedServices.length > 0 && packageName !== inferredPkg) {
    const first = parsedServices[0]!;
    const fix = inferredPkg
      ? `pass toProto(services, '${inferredPkg}')`
      : 'omit packageName or omit it from the service name';
    throw new Error(
      `[BareJS gRPC] Package mismatch: toProto(..., "${packageName}") does not match service "${first.svcName}" (package ${inferredPkg ?? '(none)'}). Register the service as "${packageName}.${first.shortName}" or ${fix}.`
    );
  }

  const effectivePackage = packageName ?? inferredPkg;

  const messageNames = new Map<ProtoCodec<any>, string>();
  const messageOrder: ProtoCodec<any>[] = [];
  const enumNames = new Map<object, string>();
  const enumDefs = new Map<string, Record<string, number>>();
  // Messages, enums, enum values and services share one set of names in a .proto file
  const takenNames = new Set<string>(parsedServices.map((s) => s.shortName));
  let autoIndex = 1;

  const ensureName = (codec: ProtoCodec<any>, hint?: string): string => {
    const existing = messageNames.get(codec);
    if (existing) return existing;
    const raw = codec.name || hint || `Message${autoIndex++}`;
    const safe = toProtoIdent(raw, 'Message');
    let finalName = safe;
    while (takenNames.has(finalName)) {
      finalName = `${safe}_${autoIndex++}`;
    }
    messageNames.set(codec, finalName);
    takenNames.add(finalName);
    messageOrder.push(codec);
    if (codec.fields) {
      for (const field of Object.values(codec.fields)) {
        const inner = field.kind === 'optional' ? field.inner! : field;
        if (inner.kind === 'message' && inner.messageCodec) {
          ensureName(inner.messageCodec);
        } else if (inner.kind === 'repeated' && inner.inner?.kind === 'message' && inner.inner.messageCodec) {
          ensureName(inner.inner.messageCodec);
        } else if (inner.kind === 'map' && inner.valueField?.kind === 'message' && inner.valueField.messageCodec) {
          ensureName(inner.valueField.messageCodec);
        }
      }
    }
    return finalName;
  };

  for (const { svcName, svc } of parsedServices) {
    for (const [methodName, spec] of Object.entries(svc)) {
      if (!PROTO_IDENT_RE.test(methodName)) {
        throw new Error(
          `[BareJS gRPC] "${svcName}/${methodName}" cannot be written in a .proto file. Use letters, digits and "_" in the method name.`
        );
      }
      ensureName(spec.request, `${methodName}Request`);
      ensureName(spec.response, `${methodName}Reply`);
    }
  }

  const lines: string[] = ['syntax = "proto3";'];
  if (effectivePackage) lines.push(`package ${effectivePackage};`);
  lines.push('');

  for (const codec of messageOrder) {
    const msgName = messageNames.get(codec)!;
    lines.push(`message ${msgName} {`);
    if (codec.fields) {
      const usedFieldNames = new Set<string>();
      for (const [ownName, field] of Object.entries(codec.fields)) {
        // The name of a field is not sent, only its number, so another spelling still works
        const baseName = toProtoIdent(ownName, 'field');
        let propName = baseName;
        while (usedFieldNames.has(jsonFieldName(propName))) propName += `_${field.fieldNumber}`;
        usedFieldNames.add(jsonFieldName(propName));
        if (field.kind === 'optional') {
          lines.push(`  optional ${protoTypeName(field.inner!, messageNames, enumNames, enumDefs, takenNames)} ${propName} = ${field.fieldNumber};`);
        } else if (field.kind === 'repeated') {
          lines.push(`  repeated ${protoTypeName(field.inner!, messageNames, enumNames, enumDefs, takenNames)} ${propName} = ${field.fieldNumber};`);
        } else if (field.kind === 'map') {
          const kType = protoTypeName(field.keyField!, messageNames, enumNames, enumDefs, takenNames);
          const vType = protoTypeName(field.valueField!, messageNames, enumNames, enumDefs, takenNames);
          lines.push(`  map<${kType}, ${vType}> ${propName} = ${field.fieldNumber};`);
        } else {
          lines.push(`  ${protoTypeName(field, messageNames, enumNames, enumDefs, takenNames)} ${propName} = ${field.fieldNumber};`);
        }
      }
    }
    lines.push('}');
    lines.push('');
  }

  for (const [enumName, rawValues] of enumDefs.entries()) {
    const numEntries = Object.entries(rawValues).filter(([, v]) => typeof v === 'number');
    const seenNums = new Set<number>();
    let hasAlias = false;
    for (const [, v] of numEntries) {
      if (seenNums.has(v)) {
        hasAlias = true;
        break;
      }
      seenNums.add(v);
    }
    const shortValues = new Map<string, number>();
    lines.push(`enum ${enumName} {`);
    if (hasAlias) lines.push('  option allow_alias = true;');
    for (const [k, v] of numEntries) {
      const baseName = toProtoIdent(k, 'VALUE');
      const prefixed = `${enumName.toUpperCase()}_${baseName}`;
      let emitName = baseName;
      let suffix = 1;
      while (takenNames.has(emitName) || (shortValues.get(shortEnumValue(emitName, enumName)) ?? v) !== v) {
        emitName = suffix === 1 ? prefixed : `${prefixed}_${suffix}`;
        suffix++;
      }
      takenNames.add(emitName);
      shortValues.set(shortEnumValue(emitName, enumName), v);
      lines.push(`  ${emitName} = ${v};`);
    }
    lines.push('}');
    lines.push('');
  }

  for (const { shortName, svc } of parsedServices) {
    lines.push(`service ${shortName} {`);
    for (const [methodName, spec] of Object.entries(svc)) {
      const kind = spec.kind ?? 'unary';
      const reqStream = kind === 'client-stream' || kind === 'bidi-stream' ? 'stream ' : '';
      const resStream = kind === 'server-stream' || kind === 'bidi-stream' ? 'stream ' : '';
      const reqName = messageNames.get(spec.request)!;
      const resName = messageNames.get(spec.response)!;
      lines.push(`  rpc ${methodName} (${reqStream}${reqName}) returns (${resStream}${resName});`);
    }
    lines.push('}');
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}
