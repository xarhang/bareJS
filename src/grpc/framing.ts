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
 * Creates a streaming gRPC frame decoder that handles split TCP chunks and coalesced frames.
 * Rejects compressed frames (`UNIMPLEMENTED`) and oversized frames (`RESOURCE_EXHAUSTED`)
 * before buffering beyond `maxMessageBytes`.
 */
export function createGrpcFrameDecoder(
  maxMessageBytes: number,
  onFrame: (payload: Uint8Array) => void
): GrpcFrameDecoder {
  let pending: Uint8Array = new Uint8Array(0);

  return {
    push(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;

      if (pending.byteLength === 0) {
        pending = chunk;
      } else {
        const merged = new Uint8Array(pending.byteLength + chunk.byteLength);
        merged.set(pending, 0);
        merged.set(chunk, pending.byteLength);
        pending = merged;
      }

      let offset = 0;
      while (pending.byteLength - offset >= 5) {
        const compressedFlag = pending[offset];
        if (compressedFlag === 1) {
          pending = new Uint8Array(0);
          throw new GrpcError(GrpcStatus.UNIMPLEMENTED, 'gRPC message compression is not supported');
        }
        if (compressedFlag !== 0) {
          pending = new Uint8Array(0);
          throw new GrpcError(GrpcStatus.INTERNAL, 'Invalid gRPC compression flag');
        }
        const view = new DataView(pending.buffer, pending.byteOffset + offset, 5);
        const messageLength = view.getUint32(1, false);
        if (messageLength > maxMessageBytes) {
          pending = new Uint8Array(0);
          throw new GrpcError(
            GrpcStatus.RESOURCE_EXHAUSTED,
            `gRPC message size ${messageLength} exceeds limit ${maxMessageBytes}`
          );
        }
        const remaining = pending.byteLength - offset - 5;
        if (remaining < messageLength) {
          break;
        }
        const payload = pending.subarray(offset + 5, offset + 5 + messageLength);
        offset += 5 + messageLength;
        onFrame(payload);
      }

      if (offset === 0) {
        // Still waiting for the first frame; make sure we own a copy when buffers are small/short
        return;
      }
      if (offset >= pending.byteLength) {
        pending = new Uint8Array(0);
      } else {
        pending = pending.slice(offset);
      }
    },

    hasIncomplete(): boolean {
      return pending.byteLength > 0;
    },

    reset(): void {
      pending = new Uint8Array(0);
    }
  };
}
