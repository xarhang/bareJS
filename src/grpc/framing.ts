import { GrpcError, GrpcStatus } from './status';

/** Default maximum gRPC message payload size in bytes (4 MiB). */
export const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

const EMPTY = new Uint8Array(0);
const IDLE_SHRINK_THRESHOLD = 65_536;

/** Prepends the 5-byte gRPC length-prefixed header to `payload`. */
export function frameGrpcMessage(payload: Uint8Array, compressed = false): Uint8Array {
  const frame = new Uint8Array(5 + payload.byteLength);
  frame[0] = compressed === true ? 1 : 0;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(1, payload.byteLength, false);
  frame.set(payload, 5);
  return frame;
}

/** Incremental decoder for gRPC 5-byte length-prefixed frames. */
export interface GrpcFrameDecoder {
  push(chunk: Uint8Array): void;
  hasIncomplete(): boolean;
  reset(): void;
}

/** For the server, which counts what a connection holds. */
export interface SizedFrameDecoder extends GrpcFrameDecoder {
  /** Bytes of messages that are not complete yet, or that were not taken. */
  size(): number;
  /** Offers the message that `onFrame` did not take again, and those behind it. */
  resume(): void;
}

/** Options for gRPC frame decoders. */
export interface GrpcFrameDecoderOptions {
  /** Allow frames with compression flag `1` (default: `false`). */
  allowCompressed?: boolean;
}

/**
 * Creates a streaming gRPC frame decoder backed by a single geometrically growing buffer
 * (capped at `5 + maxMessageBytes` and never preallocated from the 5-byte header).
 * Handles split 1-byte chunks and coalesced frames in O(n) time and O(maxMessageBytes) memory.
 */
export function createGrpcFrameDecoder(
  maxMessageBytes: number,
  onFrame: (payload: Uint8Array, compressed: boolean) => void,
  options?: GrpcFrameDecoderOptions
): GrpcFrameDecoder {
  return createSizedFrameDecoder(maxMessageBytes, (payload, compressed) => void onFrame(payload, compressed), options);
}

/**
 * The same decoder, for the server and the client. When `onFrame` returns `false` for a compressed message, the message
 * stays here until `resume()` or the next `push()`. A compressed payload is only valid during the call.
 */
export function createSizedFrameDecoder(
  maxMessageBytes: number,
  onFrame: (payload: Uint8Array, compressed: boolean) => boolean | void,
  options?: GrpcFrameDecoderOptions
): SizedFrameDecoder {
  const allowCompressed = options?.allowCompressed === true;
  let buf: Uint8Array = EMPTY;
  let readPos = 0;
  let writePos = 0;
  const frameCap = 5 + maxMessageBytes;

  const reset = (): void => {
    buf = EMPTY;
    readPos = 0;
    writePos = 0;
  };

  const validateHeader = (flag: number, messageLength: number): void => {
    if (flag === 1 && !allowCompressed) {
      reset();
      throw new GrpcError(GrpcStatus.UNIMPLEMENTED, 'gRPC message compression is not supported');
    }
    if (flag !== 0 && flag !== 1) {
      reset();
      throw new GrpcError(GrpcStatus.INTERNAL, 'Invalid gRPC compression flag');
    }
    if (messageLength > maxMessageBytes) {
      reset();
      throw new GrpcError(
        GrpcStatus.RESOURCE_EXHAUSTED,
        `gRPC message size ${messageLength} exceeds limit ${maxMessageBytes}`
      );
    }
  };

  const ensureCapacity = (extra: number): void => {
    const avail = writePos - readPos;
    if (avail === 0) {
      readPos = 0;
      writePos = 0;
    }
    if (buf.byteLength - writePos >= extra) return;
    if (readPos > 0 && buf.byteLength - avail >= extra) {
      buf.copyWithin(0, readPos, writePos);
      writePos = avail;
      readPos = 0;
      return;
    }
    const needed = avail + extra;
    let nextCap = buf.byteLength === 0 ? 256 : buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    if (needed <= frameCap && nextCap > frameCap) nextCap = frameCap;
    const next = new Uint8Array(nextCap);
    if (avail > 0) next.set(buf.subarray(readPos, writePos), 0);
    buf = next;
    writePos = avail;
    readPos = 0;
  };

  const readBuffered = (): void => {
    while (writePos - readPos >= 5) {
      const flag = buf[readPos]!;
      const messageLength =
        ((buf[readPos + 1]! << 24) |
          (buf[readPos + 2]! << 16) |
          (buf[readPos + 3]! << 8) |
          buf[readPos + 4]!) >>>
        0;
      validateHeader(flag, messageLength);
      if (writePos - readPos - 5 < messageLength) break;
      const start = readPos + 5;
      const end = start + messageLength;
      const payload = flag === 1 ? buf.subarray(start, end) : buf.slice(start, end);
      if (onFrame(payload, flag === 1) === false) break;
      readPos = end;
    }

    if (readPos === writePos) {
      readPos = 0;
      writePos = 0;
      if (buf.byteLength > IDLE_SHRINK_THRESHOLD) buf = EMPTY;
    }
  };

  return {
    push(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;

      // Fast path when no partial bytes are buffered: avoid copying complete frames.
      if (writePos === readPos) {
        readPos = 0;
        writePos = 0;
        let offset = 0;
        while (chunk.byteLength - offset >= 5) {
          const flag = chunk[offset]!;
          const messageLength =
            ((chunk[offset + 1]! << 24) |
              (chunk[offset + 2]! << 16) |
              (chunk[offset + 3]! << 8) |
              chunk[offset + 4]!) >>>
            0;
          validateHeader(flag, messageLength);
          if (chunk.byteLength - offset - 5 < messageLength) break;
          const payload = chunk.subarray(offset + 5, offset + 5 + messageLength);
          if (onFrame(payload, flag === 1) === false) break;
          offset += 5 + messageLength;
        }
        if (offset >= chunk.byteLength) {
          if (buf.byteLength > IDLE_SHRINK_THRESHOLD) buf = EMPTY;
          return;
        }
        const tail = chunk.subarray(offset);
        ensureCapacity(tail.byteLength);
        buf.set(tail, writePos);
        writePos += tail.byteLength;
        return;
      }

      // Buffered path: copy into the growing buffer so small 1-byte chunks do not retain object wrappers.
      ensureCapacity(chunk.byteLength);
      buf.set(chunk, writePos);
      writePos += chunk.byteLength;
      readBuffered();
    },

    hasIncomplete(): boolean {
      return writePos > readPos;
    },

    size(): number {
      return writePos - readPos;
    },

    resume: readBuffered,

    reset
  };
}
