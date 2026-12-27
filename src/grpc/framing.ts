import { GrpcError, GrpcStatus } from './status';

/** Default maximum gRPC message payload size in bytes (4 MiB). */
export const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** Prepends the 5-byte gRPC uncompressed length-prefixed header to `payload`. */
export function frameGrpcMessage(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + payload.byteLength);
  frame[0] = 0;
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

/**
 * Creates a streaming gRPC frame decoder that handles split TCP chunks and coalesced frames
 * in O(n) time without reallocating pending bytes on each chunk.
 * Rejects compressed frames (`UNIMPLEMENTED`) and oversized frames (`RESOURCE_EXHAUSTED`)
 * before buffering beyond `maxMessageBytes` or allocating from the length prefix.
 */
export function createGrpcFrameDecoder(
  maxMessageBytes: number,
  onFrame: (payload: Uint8Array) => void
): GrpcFrameDecoder {
  let chunks: Uint8Array[] = [];
  let headIndex = 0;
  let headOffset = 0;
  let totalBytes = 0;
  const headerScratch = new Uint8Array(5);
  const headerView = new DataView(headerScratch.buffer);

  const reset = (): void => {
    chunks = [];
    headIndex = 0;
    headOffset = 0;
    totalBytes = 0;
  };

  const compact = (): void => {
    if (headIndex >= chunks.length) {
      chunks = [];
      headIndex = 0;
      headOffset = 0;
    } else if (headIndex > 1024 && headIndex * 2 >= chunks.length) {
      chunks = chunks.slice(headIndex);
      headIndex = 0;
    }
  };

  const peekHeader5 = (): void => {
    let copied = 0;
    let idx = headIndex;
    let off = headOffset;
    while (copied < 5) {
      const c = chunks[idx]!;
      const avail = c.byteLength - off;
      const take = Math.min(5 - copied, avail);
      if (take === 1) {
        headerScratch[copied] = c[off]!;
      } else {
        headerScratch.set(c.subarray(off, off + take), copied);
      }
      copied += take;
      off += take;
      if (off >= c.byteLength) {
        idx++;
        off = 0;
      }
    }
  };

  const consume = (n: number): void => {
    let remaining = n;
    totalBytes -= n;
    while (remaining > 0) {
      const c = chunks[headIndex]!;
      const avail = c.byteLength - headOffset;
      if (avail > remaining) {
        headOffset += remaining;
        return;
      }
      remaining -= avail;
      headIndex++;
      headOffset = 0;
    }
    compact();
  };

  const takeBytes = (n: number): Uint8Array => {
    if (n === 0) return new Uint8Array(0);
    const first = chunks[headIndex]!;
    if (first.byteLength - headOffset >= n) {
      const slice = first.subarray(headOffset, headOffset + n);
      consume(n);
      return slice;
    }
    // Only allocated after totalBytes >= 5 + n, never preallocated from header.
    const out = new Uint8Array(n);
    let written = 0;
    totalBytes -= n;
    while (written < n) {
      const c = chunks[headIndex]!;
      const avail = c.byteLength - headOffset;
      const take = Math.min(n - written, avail);
      out.set(c.subarray(headOffset, headOffset + take), written);
      written += take;
      headOffset += take;
      if (headOffset >= c.byteLength) {
        headIndex++;
        headOffset = 0;
      }
    }
    compact();
    return out;
  };

  return {
    push(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;

      chunks.push(chunk);
      totalBytes += chunk.byteLength;

      while (totalBytes >= 5) {
        peekHeader5();
        const compressedFlag = headerScratch[0];
        if (compressedFlag === 1) {
          reset();
          throw new GrpcError(GrpcStatus.UNIMPLEMENTED, 'gRPC message compression is not supported');
        }
        if (compressedFlag !== 0) {
          reset();
          throw new GrpcError(GrpcStatus.INTERNAL, 'Invalid gRPC compression flag');
        }
        const messageLength = headerView.getUint32(1, false);
        if (messageLength > maxMessageBytes) {
          reset();
          throw new GrpcError(
            GrpcStatus.RESOURCE_EXHAUSTED,
            `gRPC message size ${messageLength} exceeds limit ${maxMessageBytes}`
          );
        }
        if (totalBytes - 5 < messageLength) {
          break;
        }
        consume(5);
        const payload = takeBytes(messageLength);
        onFrame(payload);
      }
    },

    hasIncomplete(): boolean {
      return totalBytes > 0;
    },

    reset
  };
}
