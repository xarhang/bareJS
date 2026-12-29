import { Buffer } from 'node:buffer';
import { HpackDecoder, HpackError, type HeaderBlock } from './hpack';

/**
 * The server side of one HTTP/2 connection (RFC 9113), for gRPC: no push, no priorities, no HTTP/1.1.
 * It knows nothing of sockets. Bytes come in through `receive()`, and go out through the `H2Socket`.
 */

/** Error codes of RST_STREAM and GOAWAY. */
export const H2Error = {
  NO_ERROR: 0,
  PROTOCOL_ERROR: 1,
  INTERNAL_ERROR: 2,
  FLOW_CONTROL_ERROR: 3,
  STREAM_CLOSED: 5,
  FRAME_SIZE_ERROR: 6,
  REFUSED_STREAM: 7,
  CANCEL: 8,
  COMPRESSION_ERROR: 9,
  ENHANCE_YOUR_CALM: 11
} as const;

/** What the connection needs of its socket. */
export interface H2Socket {
  /** Sends the first `length` bytes of `bytes`. True when the socket keeps the buffer: do not write to it again. */
  write(bytes: Buffer, length: number): boolean;
  /** Bytes that the network has not taken yet. The connection waits for `onDrain()` while there are too many. */
  pending(): number;
  pause(): void;
  resume(): void;
  /** Closes the socket when everything is sent, or soon if `hurry` is set. */
  end(hurry: boolean): void;
  destroy(): void;
}

export interface H2Options {
  maxConcurrentStreams: number;
  /** Bytes of unfinished messages that a connection may hold. One message may be larger than that. */
  maxBufferedBytes: number;
  maxHeaderListBytes: number;
  maxHeaderListPairs: number;
  /** Streams that may end early, per second. */
  maxResetsPerSecond: number;
}

export interface H2Handler {
  /** A request has started. Its body, or its end, follows. */
  open(connection: H2Connection, id: number, sendWindow: number, headers: HeaderBlock): H2Stream;
  /** After each piece of input, before the output is sent. */
  settle(): void;
}

/** Output of a stream that waits for room. */
interface Waiting {
  messages: Buffer[];
  /** What is sent of the first one. */
  at: number;
  trailers: Uint8Array | undefined;
}

/**
 * A request and its reply. The server above extends it, and its methods are called while the connection reads its input.
 * There is one object for each call and no more, because making and clearing them is a large part of the work.
 */
export abstract class H2Stream {
  public readonly id: number;
  /** The client has sent all of the request. */
  public remoteEnded = false;
  /** The end of the reply has been sent. */
  public localEnded = false;
  public closed = false;
  public headersSent = false;
  /** The connection gives the client no more room for this request. */
  public paused = false;
  /** What the client lets us send. */
  public sendWindow: number;
  /** Bytes taken in, for which the client has not got new room yet. */
  public owed = 0;
  /** Bytes that the server above holds of this request. */
  public held = 0;
  /** What is left of `content-length`, or -1 without one. */
  public expected: number;
  public queuedBytes = 0;
  public waiting: Waiting | undefined = undefined;

  public constructor(id: number, sendWindow: number, headers: HeaderBlock) {
    this.id = id;
    this.sendWindow = sendWindow;
    this.expected = headers.contentLength;
  }

  /** The connection knows the stream now. */
  public abstract onOpen(): void;
  /** Part of the body, `last` when `onEnd()` follows at once. Copy what has to stay longer than that. */
  public abstract onData(bytes: Buffer, start: number, end: number, last: boolean): void;
  public abstract onEnd(): void;
  /** The stream is gone. */
  public abstract onClose(): void;
  /** Some of the output that was waiting has been sent. */
  public abstract onDrain(): void;
  /** There may be room again for what `mayHold()` refused. */
  public abstract onRoom(): void;
}

const FRAME_HEADER = 9;
const FRAME_SIZE = 16_384;
const DEFAULT_WINDOW = 65_535;
const MAX_WINDOW = 0x7fffffff;
/** Room for the body of each stream. More comes as the server takes the bytes. */
const STREAM_WINDOW = 65_536;
/** Of the connection. It never holds a stream back: the windows of the streams limit what we keep. */
const CONNECTION_WINDOW = 0x3fffffff;
/** The connection sends no more, and reads no more, while this much waits in the socket. */
const MAX_UNSENT = 1024 * 1024;
const KEPT_OUTPUT = 256 * 1024;
/** A stream of messages is sent in pieces of about this size. */
const OUTPUT_AT_ONCE = 64 * 1024;
const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'latin1');

const DATA = 0;
const HEADERS = 1;
const PRIORITY = 2;
const RST_STREAM = 3;
const SETTINGS = 4;
const PUSH_PROMISE = 5;
const PING = 6;
const GOAWAY = 7;
const WINDOW_UPDATE = 8;
const CONTINUATION = 9;

const END_STREAM = 1;
const ACK = 1;
const END_HEADERS = 4;
const PADDED = 8;
const HAS_PRIORITY = 32;

const EMPTY = Buffer.alloc(0);

/** `:status 200` and `content-type: application/grpc`. The second one enters the table of the client. */
const REPLY_FIRST = Uint8Array.from([0x88, 0x5f, 16, ...Buffer.from('application/grpc')]);
const REPLY_PLAIN = Uint8Array.from([0x88, 0x0f, 16, 16, ...Buffer.from('application/grpc')]);
/** `grpc-status: 0`, which enters the table of the client too. */
const OK_FIRST = Uint8Array.from([0x40, 11, ...Buffer.from('grpc-status'), 1, 48]);
const OK_PLAIN = Uint8Array.from([0, 11, ...Buffer.from('grpc-status'), 1, 48]);

/** RFC 7541, 6.3. */
function tableSizeUpdate(size: number): Uint8Array {
  if (size < 31) return Uint8Array.of(0x20 | size);
  const bytes = [0x3f];
  let rest = size - 31;
  while (rest >= 128) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return Uint8Array.from(bytes);
}

/** Ends the connection with this code. */
class ConnectionError extends Error {
  public readonly code: number;
  public constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class H2Connection {
  /** For the server above: where the client is. */
  public readonly peerIp: string;
  public closed = false;
  private readonly socket: H2Socket;
  private readonly handler: H2Handler;
  private readonly options: H2Options;
  private readonly hpack: HpackDecoder;
  private readonly streams = new Map<number, H2Stream>();
  /** Streams that we have ended early. The client may not know yet, so what it still sends is not an error. */
  private readonly cut = new Set<number>();
  private lastId = 0;

  /** The start of a frame, whose rest has not come yet. */
  private partial: Buffer = EMPTY;
  private partialLength = 0;
  private prefaceLeft = PREFACE.length;
  private settingsSeen = false;
  /** A header block that goes on in CONTINUATION frames. */
  private block: Buffer[] | undefined = undefined;
  private blockBytes = 0;
  private blockId = 0;
  private blockFlags = 0;

  private out: Buffer = Buffer.allocUnsafe(16_384);
  private outLength = 0;
  private reading = false;
  private flushPlanned = false;
  private laterPlanned = false;
  private stalled = false;
  private ending = false;
  private goawaySent = false;
  /** Streams above this one are not taken any more. */
  private acceptUpTo = MAX_WINDOW;

  private sendWindow = DEFAULT_WINDOW;
  private initialSendWindow = DEFAULT_WINDOW;
  private peerFrameSize = FRAME_SIZE;
  private receiveWindow = CONNECTION_WINDOW;
  /** Streams whose output waits for room. */
  private readonly waiting = new Set<H2Stream>();
  /** Bytes that the streams hold, and the one stream that may go over the limit. */
  private heldBytes = 0;
  private overLimit: H2Stream | undefined = undefined;
  private readonly starved = new Set<H2Stream>();
  /** Streams with a compressed message that had no room. */
  private readonly refused = new Set<H2Stream>();
  private roomPlanned = false;

  /** The table that the client keeps for us. It is never made larger again. */
  private peerTableSize = 4096;
  private tableSizeChanged = false;
  private needsSending = false;
  private typeInTable = false;
  private statusInTable = false;

  private resetCount = 0;
  private resetSince = 0;

  public constructor(socket: H2Socket, handler: H2Handler, options: H2Options, peerIp: string) {
    this.socket = socket;
    this.handler = handler;
    this.options = options;
    this.peerIp = peerIp;
    this.hpack = new HpackDecoder(options.maxHeaderListBytes, options.maxHeaderListPairs);

    const settings = [
      3, options.maxConcurrentStreams,
      4, STREAM_WINDOW,
      6, options.maxHeaderListBytes
    ];
    this.frame((settings.length / 2) * 6, SETTINGS, 0, 0);
    for (let i = 0; i < settings.length; i += 2) {
      this.outLength = this.out.writeUInt16BE(settings[i]!, this.outLength);
      this.outLength = this.out.writeUInt32BE(Math.min(settings[i + 1]!, 0xffffffff), this.outLength);
    }
    this.windowUpdate(0, CONNECTION_WINDOW - DEFAULT_WINDOW);
    this.flush();
  }

  // ---------------------------------------------------------------- input

  public receive(chunk: Buffer): void {
    if (this.closed || this.ending) return;
    this.reading = true;
    try {
      this.parse(chunk);
    } catch (err) {
      if (err instanceof ConnectionError) this.fail(err.code);
      else if (err instanceof HpackError) this.fail(H2Error.COMPRESSION_ERROR);
      else {
        console.error('[BareJS gRPC] Connection closed after an unexpected error:', err);
        this.fail(H2Error.INTERNAL_ERROR);
      }
    } finally {
      this.reading = false;
    }
    this.handler.settle();
    this.flush();
  }

  private parse(chunk: Buffer): void {
    const bytes = chunk;
    const end = chunk.length;
    let pos = 0;

    if (this.prefaceLeft > 0) {
      const n = Math.min(this.prefaceLeft, end);
      const from = PREFACE.length - this.prefaceLeft;
      for (; pos < n; pos++) {
        if (bytes[pos] !== PREFACE[from + pos]) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'not HTTP/2');
      }
      this.prefaceLeft -= n;
      if (this.prefaceLeft > 0) return;
    }

    // Finish the frame that began in an earlier chunk
    while (this.partialLength > 0 && pos < end) {
      if (this.partialLength < FRAME_HEADER) {
        pos += this.keep(bytes, pos, Math.min(end, pos + FRAME_HEADER - this.partialLength));
        if (this.partialLength < FRAME_HEADER) return;
      }
      const length = this.partial.readUIntBE(0, 3);
      if (length > FRAME_SIZE) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'frame too large');
      const total = FRAME_HEADER + length;
      pos += this.keep(bytes, pos, Math.min(end, pos + total - this.partialLength));
      if (this.partialLength < total) return;
      const whole = this.partial;
      this.partial = EMPTY;
      this.partialLength = 0;
      this.onFrame(whole, 0, length);
      if (this.ending) return;
    }

    while (end - pos >= FRAME_HEADER) {
      const length = (bytes[pos]! << 16) | (bytes[pos + 1]! << 8) | bytes[pos + 2]!;
      if (length > FRAME_SIZE) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'frame too large');
      if (end - pos - FRAME_HEADER < length) break;
      this.onFrame(bytes, pos, length);
      if (this.ending) return;
      pos += FRAME_HEADER + length;
    }
    if (pos < end) this.keep(bytes, pos, end);
  }

  /** Copies the start of a frame. The room grows with what has come, not with the length that the frame claims. */
  private keep(bytes: Buffer, start: number, end: number): number {
    const needed = this.partialLength + end - start;
    if (this.partial.length < needed) {
      const next = Buffer.allocUnsafe(Math.min(FRAME_HEADER + FRAME_SIZE, Math.max(64, needed, this.partial.length * 2)));
      this.partial.copy(next, 0, 0, this.partialLength);
      this.partial = next;
    }
    bytes.copy(this.partial, this.partialLength, start, end);
    this.partialLength = needed;
    return end - start;
  }

  private onFrame(b: Buffer, at: number, length: number): void {
    const type = b[at + 3]!;
    const flags = b[at + 4]!;
    const id = ((b[at + 5]! & 0x7f) << 24) | (b[at + 6]! << 16) | (b[at + 7]! << 8) | b[at + 8]!;
    const start = at + FRAME_HEADER;
    const end = start + length;

    if (!this.settingsSeen) {
      if (type !== SETTINGS || flags & ACK) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'no SETTINGS');
      this.settingsSeen = true;
    }
    if (this.block !== undefined && (type !== CONTINUATION || id !== this.blockId)) {
      throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'header block interrupted');
    }

    switch (type) {
      case DATA:
        this.onData(b, start, end, flags, id);
        return;
      case HEADERS:
        this.onHeaders(b, start, end, flags, id);
        return;
      case CONTINUATION:
        this.onContinuation(b, start, end, flags);
        return;
      case WINDOW_UPDATE:
        this.onWindowUpdate(b, start, length, id);
        return;
      case RST_STREAM: {
        if (length !== 4) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'RST_STREAM');
        if (id === 0 || id > this.lastId) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'RST_STREAM');
        const stream = this.streams.get(id);
        if (stream !== undefined) {
          // Not when the reply is complete and only waits for room: that call was no work for nothing
          if (!stream.localEnded && stream.waiting?.trailers === undefined) this.countReset();
          this.close(stream);
        }
        return;
      }
      case SETTINGS:
        this.onSettings(b, start, length, flags, id);
        return;
      case PING:
        if (id !== 0) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'PING');
        if (length !== 8) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'PING');
        if ((flags & ACK) === 0) {
          this.frame(8, PING, ACK, 0);
          this.outLength += b.copy(this.out, this.outLength, start, end);
        }
        return;
      case PRIORITY:
        if (id === 0) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'PRIORITY');
        if (length !== 5) {
          this.streamError(id, H2Error.FRAME_SIZE_ERROR);
        } else if ((b.readUInt32BE(start) & 0x7fffffff) === id) {
          this.streamError(id, H2Error.PROTOCOL_ERROR);
        }
        return;
      case GOAWAY:
        if (id !== 0) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'GOAWAY');
        if (length < 8) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'GOAWAY');
        // Whatever the reason: the client opens no more streams, and may still wait for those that run
        this.drain();
        return;
      case PUSH_PROMISE:
        throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'PUSH_PROMISE');
      default:
        // Unknown types are for later versions (RFC 9113, 4.1)
    }
  }

  private onHeaders(b: Buffer, start: number, end: number, flags: number, id: number): void {
    if ((id & 1) === 0) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'stream id');
    if (flags & PADDED) {
      if (start === end) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'HEADERS');
      end -= b[start++]!;
    }
    let selfDependent = false;
    if (flags & HAS_PRIORITY) {
      if (end - start < 5) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'HEADERS');
      selfDependent = (b.readUInt32BE(start) & 0x7fffffff) === id;
      start += 5;
    }
    if (end < start) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'padding');

    if (flags & END_HEADERS) {
      this.onBlock(b, start, end, flags, id, selfDependent);
      return;
    }
    this.block = [Buffer.from(b.subarray(start, end))];
    this.blockBytes = end - start;
    this.blockId = id;
    this.blockFlags = flags | (selfDependent ? 0x100 : 0);
  }

  private onContinuation(b: Buffer, start: number, end: number, flags: number): void {
    const parts = this.block;
    if (parts === undefined) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'CONTINUATION');
    parts.push(Buffer.from(b.subarray(start, end)));
    this.blockBytes += end - start;
    // Text in a header takes at least 5 bits, so a block of this size is over the limit in any case
    if (this.blockBytes > this.options.maxHeaderListBytes + FRAME_SIZE || parts.length > 64) {
      throw new ConnectionError(H2Error.ENHANCE_YOUR_CALM, 'header block too large');
    }
    if ((flags & END_HEADERS) === 0) return;
    this.block = undefined;
    const whole = Buffer.concat(parts);
    this.onBlock(whole, 0, whole.length, this.blockFlags & 0xff, this.blockId, (this.blockFlags & 0x100) !== 0);
  }

  private onBlock(b: Buffer, start: number, end: number, flags: number, id: number, selfDependent: boolean): void {
    // Always decoded, also for a stream that is refused: it changes the table
    const headers = this.hpack.decode(b, start, end);
    const ended = (flags & END_STREAM) !== 0;

    if (id <= this.lastId) {
      const stream = this.streams.get(id);
      if (stream === undefined) {
        if (this.cut.has(id)) return;
        throw new ConnectionError(H2Error.STREAM_CLOSED, 'HEADERS on a closed stream');
      }
      if (stream.remoteEnded) {
        this.streamError(id, H2Error.STREAM_CLOSED);
      } else if (!ended || headers.malformed || headers.method || headers.path || headers.scheme || headers.authority !== undefined) {
        this.streamError(id, H2Error.PROTOCOL_ERROR);
      } else {
        this.requestEnded(stream);
      }
      return;
    }

    this.lastId = id;
    if (id > this.acceptUpTo) return;
    if (this.streams.size >= this.options.maxConcurrentStreams) {
      this.reset(id, H2Error.REFUSED_STREAM);
      return;
    }
    if (
      selfDependent ||
      headers.malformed ||
      // With too many headers, the ones that are missing may be among those that were left out
      ((!headers.method || !headers.path || !headers.scheme) && headers.fields.length === headers.count)
    ) {
      this.countReset();
      this.reset(id, H2Error.PROTOCOL_ERROR);
      return;
    }

    const stream = this.handler.open(this, id, this.initialSendWindow, headers);
    this.streams.set(id, stream);
    stream.onOpen();
    if (ended && !stream.closed) this.requestEnded(stream);
  }

  private onData(b: Buffer, start: number, end: number, flags: number, id: number): void {
    if (id === 0) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'DATA');
    // Padding counts too
    const taken = end - start;
    this.receiveWindow -= taken;
    if (this.receiveWindow < 0) throw new ConnectionError(H2Error.FLOW_CONTROL_ERROR, 'connection window');
    if (this.receiveWindow < CONNECTION_WINDOW / 2) {
      this.windowUpdate(0, CONNECTION_WINDOW - this.receiveWindow);
      this.receiveWindow = CONNECTION_WINDOW;
    }
    if (flags & PADDED) {
      if (start === end) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'DATA');
      end -= b[start++]!;
      if (end < start) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'padding');
    }

    const stream = this.streams.get(id);
    if (stream === undefined) {
      if (id > this.lastId) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'DATA on an idle stream');
      if (!this.cut.has(id) && id <= this.acceptUpTo) this.streamError(id, H2Error.STREAM_CLOSED);
      return;
    }
    if (stream.remoteEnded) {
      this.streamError(id, H2Error.STREAM_CLOSED);
      return;
    }
    stream.owed += taken;
    if (stream.owed > STREAM_WINDOW) {
      this.streamError(id, H2Error.FLOW_CONTROL_ERROR);
      return;
    }
    if (stream.expected >= 0) {
      stream.expected -= end - start;
      if (stream.expected < 0) {
        this.streamError(id, H2Error.PROTOCOL_ERROR);
        return;
      }
    }
    if (end > start) stream.onData(b, start, end, (flags & END_STREAM) !== 0);
    if (stream.closed) return;
    if (flags & END_STREAM) this.requestEnded(stream);
    else if (stream.owed >= STREAM_WINDOW / 2) this.giveRoom(stream);
  }

  private requestEnded(stream: H2Stream): void {
    if (stream.expected > 0) {
      this.streamError(stream.id, H2Error.PROTOCOL_ERROR);
      return;
    }
    stream.remoteEnded = true;
    if (stream.localEnded) this.close(stream);
    else stream.onEnd();
  }

  private onSettings(b: Buffer, start: number, length: number, flags: number, id: number): void {
    if (id !== 0) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'SETTINGS');
    if (length % 6 !== 0 || (flags & ACK && length > 0)) {
      throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'SETTINGS');
    }
    if (flags & ACK) return;
    let window = this.initialSendWindow;
    for (let at = start; at < start + length; at += 6) {
      const value = b.readUInt32BE(at + 2);
      switch (b.readUInt16BE(at)) {
        case 1:
          if (value < this.peerTableSize) {
            this.peerTableSize = value;
            this.tableSizeChanged = true;
            // Our two entries take 104 bytes
            if (value < 104) this.typeInTable = this.statusInTable = false;
          }
          break;
        case 2:
          if (value > 1) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'ENABLE_PUSH');
          break;
        case 4:
          if (value > MAX_WINDOW) throw new ConnectionError(H2Error.FLOW_CONTROL_ERROR, 'window');
          window = value;
          break;
        case 5:
          if (value < 16_384 || value > 16_777_215) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'frame size');
          this.peerFrameSize = Math.min(value, FRAME_SIZE);
          break;
      }
    }
    const change = window - this.initialSendWindow;
    this.initialSendWindow = window;
    if (change !== 0) {
      for (const stream of this.streams.values()) {
        stream.sendWindow += change;
        if (stream.sendWindow > MAX_WINDOW) throw new ConnectionError(H2Error.FLOW_CONTROL_ERROR, 'window');
      }
    }
    this.frame(0, SETTINGS, ACK, 0);
    if (change > 0) this.needsSending = true;
  }

  private onWindowUpdate(b: Buffer, start: number, length: number, id: number): void {
    if (length !== 4) throw new ConnectionError(H2Error.FRAME_SIZE_ERROR, 'WINDOW_UPDATE');
    const n = b.readUInt32BE(start) & 0x7fffffff;
    if (id === 0) {
      if (n === 0) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'WINDOW_UPDATE');
      this.sendWindow += n;
      if (this.sendWindow > MAX_WINDOW) throw new ConnectionError(H2Error.FLOW_CONTROL_ERROR, 'window');
    } else {
      if (id > this.lastId) throw new ConnectionError(H2Error.PROTOCOL_ERROR, 'WINDOW_UPDATE on an idle stream');
      const stream = this.streams.get(id);
      if (stream === undefined) return;
      if (n === 0) {
        this.streamError(id, H2Error.PROTOCOL_ERROR);
        return;
      }
      stream.sendWindow += n;
      if (stream.sendWindow > MAX_WINDOW) {
        this.streamError(id, H2Error.FLOW_CONTROL_ERROR);
        return;
      }
    }
    if (this.waiting.size > 0) this.needsSending = true;
  }

  // ---------------------------------------------------------------- room for the body of a request

  /** The server above holds this many bytes of the request now. More room is given only within the limit. */
  public setHeld(stream: H2Stream, bytes: number): void {
    this.heldBytes += bytes - stream.held;
    const less = bytes < stream.held;
    stream.held = bytes;
    const freed = this.overLimit === stream && bytes <= STREAM_WINDOW;
    if (freed) this.overLimit = undefined;
    if (!less && !freed) return;
    if (this.starved.size > 0) this.feedStarved();
    if (this.refused.size > 0) this.planRoom();
  }

  /** Whether a stream may unpack a message whose size nobody knows yet. If not, `onRoom()` follows when it may try again. */
  public mayHold(stream: H2Stream): boolean {
    if (this.heldBytes <= this.options.maxBufferedBytes || this.overLimit === stream) return true;
    if (this.overLimit === undefined) {
      this.overLimit = stream;
      return true;
    }
    this.refused.add(stream);
    return false;
  }

  private planRoom(): void {
    if (this.roomPlanned || (this.overLimit !== undefined && this.heldBytes > this.options.maxBufferedBytes)) return;
    this.roomPlanned = true;
    setImmediate(() => {
      this.roomPlanned = false;
      if (this.closed) return;
      const streams = [...this.refused];
      this.refused.clear();
      for (const stream of streams) if (!stream.closed) stream.onRoom();
    });
  }

  public pauseBody(stream: H2Stream): void {
    stream.paused = true;
  }

  public resumeBody(stream: H2Stream): void {
    stream.paused = false;
    if (stream.owed >= STREAM_WINDOW / 2) this.giveRoom(stream);
    this.wake();
  }

  private giveRoom(stream: H2Stream): void {
    if (stream.paused || stream.remoteEnded || stream.closed) return;
    if (stream.held > STREAM_WINDOW && this.heldBytes > this.options.maxBufferedBytes && this.overLimit !== stream) {
      // One stream may always go on, so that the others get their turn when it is done
      if (this.overLimit !== undefined) {
        this.starved.add(stream);
        return;
      }
      this.overLimit = stream;
    }
    this.windowUpdate(stream.id, stream.owed);
    stream.owed = 0;
  }

  private feedStarved(): void {
    const streams = [...this.starved];
    this.starved.clear();
    for (const stream of streams) this.giveRoom(stream);
    this.wake();
  }

  // ---------------------------------------------------------------- output

  /** Whether output of this stream still waits, so that a handler should make no more. */
  public isFull(stream: H2Stream): boolean {
    if (this.outLength > OUTPUT_AT_ONCE && !this.reading) this.push();
    return stream.queuedBytes > 0 || this.stalled;
  }

  /** The reply of a unary call: headers, one message and `grpc-status: 0`. The bytes are copied. */
  public sendUnary(stream: H2Stream, message: Uint8Array, messageLength: number): void {
    this.sendHeaders(stream, undefined);
    const length = messageLength + 5;
    if (length > this.peerFrameSize || length > stream.sendWindow || length > this.sendWindow || this.stalled) {
      this.sendMessage(stream, message, messageLength);
      this.sendTrailers(stream, undefined);
      return;
    }
    this.frame(length, DATA, 0, stream.id);
    this.message(message, messageLength);
    stream.sendWindow -= length;
    this.sendWindow -= length;
    this.sendTrailers(stream, undefined);
  }

  /** `extra` holds the encoded metadata of the app. */
  public sendHeaders(stream: H2Stream, extra: Uint8Array | undefined): void {
    if (stream.closed || stream.headersSent) return;
    stream.headersSent = true;
    if (this.typeInTable && extra === undefined && !this.tableSizeChanged) {
      this.frame(2, HEADERS, END_HEADERS, stream.id);
      this.out[this.outLength++] = 0x88;
      this.out[this.outLength++] = 0x80 | (this.statusInTable ? 63 : 62);
      this.wake();
      return;
    }
    let head: Uint8Array;
    if (this.typeInTable) head = Uint8Array.of(0x88, 0x80 | (this.statusInTable ? 63 : 62));
    else if (this.peerTableSize >= 104) {
      head = REPLY_FIRST;
      this.typeInTable = true;
    } else head = REPLY_PLAIN;
    this.headerFrames(stream.id, 0, head, extra);
    this.wake();
  }

  /** Sends a message, or keeps it until the client has room for it. */
  public sendMessage(stream: H2Stream, message: Uint8Array, messageLength: number, compressed = false): void {
    if (stream.closed || stream.localEnded) return;
    const length = messageLength + 5;
    if (length <= this.peerFrameSize && length <= stream.sendWindow && length <= this.sendWindow && !this.stalled && stream.queuedBytes === 0) {
      this.frame(length, DATA, 0, stream.id);
      this.message(message, messageLength, compressed);
      stream.sendWindow -= length;
      this.sendWindow -= length;
    } else {
      const bytes = Buffer.allocUnsafe(length);
      bytes[0] = compressed ? 1 : 0;
      bytes.writeUInt32BE(messageLength, 1);
      bytes.set(message.length === messageLength ? message : message.subarray(0, messageLength), 5);
      (stream.waiting ??= { messages: [], at: 0, trailers: undefined }).messages.push(bytes);
      stream.queuedBytes += length;
      this.waiting.add(stream);
      this.needsSending = true;
    }
    // Later than for a reply that ends here: more messages may follow at once
    if (this.reading || this.flushPlanned || this.laterPlanned || this.closed) return;
    this.laterPlanned = true;
    setImmediate(() => {
      this.laterPlanned = false;
      this.flush();
    });
  }

  /** Ends the reply. `undefined` stands for `grpc-status: 0` alone. */
  public sendTrailers(stream: H2Stream, block: Uint8Array | undefined): void {
    if (stream.closed || stream.localEnded) return;
    if (stream.queuedBytes > 0) {
      stream.waiting!.trailers = block ?? OK_PLAIN;
      return;
    }
    if (block !== undefined) this.headerFrames(stream.id, END_STREAM, block, undefined);
    else if (this.statusInTable && !this.tableSizeChanged) {
      this.frame(1, HEADERS, END_HEADERS | END_STREAM, stream.id);
      this.out[this.outLength++] = 0x80 | 62;
    } else if (this.typeInTable && !this.statusInTable) {
      this.headerFrames(stream.id, END_STREAM, OK_FIRST, undefined);
      this.statusInTable = true;
    } else this.headerFrames(stream.id, END_STREAM, OK_PLAIN, undefined);
    this.replyEnded(stream);
    this.wake();
  }

  /** A reply that is only a status: one block, which holds everything. */
  public sendStatusOnly(stream: H2Stream, block: Uint8Array): void {
    if (stream.closed || stream.headersSent) return;
    stream.headersSent = true;
    this.headerFrames(stream.id, END_STREAM, REPLY_PLAIN, block);
    this.replyEnded(stream);
    this.wake();
  }

  private replyEnded(stream: H2Stream): void {
    stream.localEnded = true;
    if (stream.remoteEnded) {
      this.close(stream);
      return;
    }
    // The client is still sending. Its stream would stay open, and take up a place in `maxConcurrentStreams`.
    // The frames that came together with these are looked at first.
    setImmediate(() => {
      if (stream.closed || this.closed) return;
      this.reset(stream.id, H2Error.NO_ERROR);
      this.close(stream);
      this.wake();
    });
  }

  private sendWaiting(): void {
    // One frame each in turn, so that a large reply does not hold up the others
    let sent = true;
    while (sent && !this.stalled && this.sendWindow > 0) {
      sent = false;
      for (const stream of this.waiting) {
        const output = stream.waiting!;
        const first = output.messages[0]!;
        const n = Math.min(first.length - output.at, this.peerFrameSize, stream.sendWindow, this.sendWindow);
        if (n <= 0) continue;
        this.frame(n, DATA, 0, stream.id);
        this.room(n);
        this.outLength += first.copy(this.out, this.outLength, output.at, output.at + n);
        output.at += n;
        stream.queuedBytes -= n;
        stream.sendWindow -= n;
        this.sendWindow -= n;
        sent = true;
        if (output.at === first.length) {
          output.messages.shift();
          output.at = 0;
        }
        if (stream.queuedBytes === 0) {
          this.waiting.delete(stream);
          if (output.trailers !== undefined) {
            this.headerFrames(stream.id, END_STREAM, output.trailers, undefined);
            this.replyEnded(stream);
          }
          stream.onDrain();
        }
        if (this.outLength >= OUTPUT_AT_ONCE) {
          this.push();
          if (this.stalled) return;
        }
      }
    }
  }

  private headerFrames(id: number, flags: number, head: Uint8Array, tail: Uint8Array | undefined): void {
    if (this.tableSizeChanged) {
      this.tableSizeChanged = false;
      head = Buffer.concat([tableSizeUpdate(this.peerTableSize), head]);
    }
    const length = head.length + (tail === undefined ? 0 : tail.length);
    if (length <= this.peerFrameSize) {
      this.frame(length, HEADERS, flags | END_HEADERS, id);
      this.bytes(head);
      if (tail !== undefined) this.bytes(tail);
      return;
    }
    const all = Buffer.concat(tail === undefined ? [head] : [head, tail]);
    for (let at = 0; at < length; at += this.peerFrameSize) {
      const n = Math.min(this.peerFrameSize, length - at);
      const last = at + n === length ? END_HEADERS : 0;
      this.frame(n, at === 0 ? HEADERS : CONTINUATION, at === 0 ? flags | last : last, id);
      this.bytes(all.subarray(at, at + n));
    }
  }

  /** The header of a frame, with room for a small payload after it. */
  private frame(length: number, type: number, flags: number, id: number): void {
    if (this.outLength + 64 > this.out.length) this.room(64);
    const out = this.out;
    let at = this.outLength;
    out[at++] = length >>> 16;
    out[at++] = length >>> 8;
    out[at++] = length;
    out[at++] = type;
    out[at++] = flags;
    out[at++] = id >>> 24;
    out[at++] = id >>> 16;
    out[at++] = id >>> 8;
    out[at++] = id;
    this.outLength = at;
  }

  private message(payload: Uint8Array, length: number, compressed = false): void {
    this.room(length + 5);
    const out = this.out;
    let at = this.outLength;
    out[at++] = compressed ? 1 : 0;
    out[at++] = length >>> 24;
    out[at++] = length >>> 16;
    out[at++] = length >>> 8;
    out[at++] = length;
    if (length < 32) for (let i = 0; i < length; i++) out[at + i] = payload[i]!;
    else out.set(payload.length === length ? payload : payload.subarray(0, length), at);
    this.outLength = at + length;
  }

  private bytes(b: Uint8Array): void {
    this.room(b.length);
    this.out.set(b, this.outLength);
    this.outLength += b.length;
  }

  private room(n: number): void {
    if (this.outLength + n <= this.out.length) return;
    const next = Buffer.allocUnsafe(Math.max(this.out.length * 2, this.outLength + n));
    this.out.copy(next, 0, 0, this.outLength);
    this.out = next;
  }

  private windowUpdate(id: number, n: number): void {
    this.frame(4, WINDOW_UPDATE, 0, id);
    this.outLength = this.out.writeUInt32BE(n, this.outLength);
  }

  /** Output that is made outside of `receive()` goes out together at the end of the current task. */
  private wake(): void {
    if (this.reading || this.flushPlanned || this.closed) return;
    this.flushPlanned = true;
    queueMicrotask(() => {
      this.flushPlanned = false;
      this.flush();
    });
  }

  private flush(): void {
    if (this.closed) return;
    if (this.needsSending && !this.ending) {
      this.needsSending = false;
      this.sendWaiting();
    }
    this.push();
    if (this.closed) return;
    if (this.ending || (this.goawaySent && this.streams.size === 0)) {
      this.closed = true;
      this.socket.end(this.ending);
    }
  }

  private push(): void {
    if (this.outLength > 0) {
      const n = this.outLength;
      this.outLength = 0;
      if (this.socket.write(this.out, n) || this.out.length > KEPT_OUTPUT) {
        // As large as it was needed, so that the next piece does not have to grow
        this.out = Buffer.allocUnsafeSlow(n > 32_768 ? OUTPUT_AT_ONCE + 2 * FRAME_SIZE : 16_384);
      }
    }
    if (!this.stalled && this.socket.pending() > MAX_UNSENT) {
      // A client that sends but does not read
      this.stalled = true;
      this.socket.pause();
    }
  }

  /** The network has taken what was waiting in the socket. */
  public onDrain(): void {
    if (this.closed || !this.stalled) return;
    this.stalled = false;
    this.socket.resume();
    this.needsSending = true;
    for (const stream of [...this.streams.values()]) {
      if (stream.queuedBytes === 0 && !stream.closed) stream.onDrain();
    }
    this.flush();
  }

  // ---------------------------------------------------------------- the end of streams and connections

  private reset(id: number, code: number): void {
    this.cut.add(id);
    if (this.cut.size > 1000) this.cut.delete(this.cut.values().next().value!);
    this.frame(4, RST_STREAM, 0, id);
    this.outLength = this.out.writeUInt32BE(code, this.outLength);
  }

  /** The client has broken a rule in one stream. This counts as a reset, because it costs the server as much. */
  private streamError(id: number, code: number): void {
    this.countReset();
    this.reset(id, code);
    const stream = this.streams.get(id);
    if (stream !== undefined) this.close(stream);
  }

  private countReset(): void {
    const now = performance.now();
    if (this.resetCount === 0 || now - this.resetSince >= 1000) {
      this.resetSince = now;
      this.resetCount = 1;
      return;
    }
    if (++this.resetCount > this.options.maxResetsPerSecond) {
      throw new ConnectionError(H2Error.ENHANCE_YOUR_CALM, 'too many resets');
    }
  }

  private close(stream: H2Stream): void {
    if (stream.closed) return;
    stream.closed = true;
    this.streams.delete(stream.id);
    if (stream.waiting !== undefined) {
      stream.waiting = undefined;
      stream.queuedBytes = 0;
      this.waiting.delete(stream);
    }
    this.starved.delete(stream);
    this.refused.delete(stream);
    stream.onClose();
    if (stream.held > 0 || this.overLimit === stream) this.setHeld(stream, 0);
    if (this.goawaySent && this.streams.size === 0) this.wake();
  }

  private goaway(code: number): void {
    this.goawaySent = true;
    this.frame(8, GOAWAY, 0, 0);
    this.outLength = this.out.writeUInt32BE(this.lastId, this.outLength);
    this.outLength = this.out.writeUInt32BE(code, this.outLength);
  }

  private fail(code: number): void {
    if (this.ending) return;
    this.goaway(code);
    this.ending = true;
    this.closeAll();
  }

  private closeAll(): void {
    for (const stream of [...this.streams.values()]) this.close(stream);
  }

  /** Lets the calls that run finish, takes no new ones, and closes the connection after the last one. */
  public drain(): void {
    if (this.closed || this.goawaySent) return;
    this.goaway(H2Error.NO_ERROR);
    this.acceptUpTo = this.lastId;
    if (!this.reading) this.flush();
  }

  /** Cuts the connection. Also for a socket that has closed by itself. */
  public abort(): void {
    if (this.closed) return;
    this.closed = true;
    this.ending = true;
    this.closeAll();
    this.socket.destroy();
  }
}
