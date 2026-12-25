/** Chunks from this size on are kept as they are, because a copy would cost more than the object. */
const SMALL_CHUNK = 4096;
const MAX_BLOCK = 64 * 1024;

/**
 * Collects the chunks of a body. A client can send a body in chunks of one byte, and an object for each of them takes
 * hundreds of times the memory of the body, so small chunks are copied together into blocks.
 */
export class ChunkList {
  public size = 0;
  private _parts: Uint8Array[] = [];
  private _block: Uint8Array | undefined = undefined;
  private _used = 0;

  public add(chunk: Uint8Array): void {
    const { byteLength } = chunk;
    if (byteLength === 0) return;
    const isFirst = this.size === 0;
    this.size += byteLength;
    let block = this._block;
    if (block !== undefined && byteLength <= block.byteLength - this._used) {
      block.set(chunk, this._used);
      this._used += byteLength;
      return;
    }
    const nextBlock = block === undefined ? 1024 : Math.min(block.byteLength * 2, MAX_BLOCK);
    this._closeBlock();
    // Most bodies are a single chunk
    if (isFirst || byteLength >= SMALL_CHUNK) {
      this._parts.push(chunk);
      return;
    }
    block = this._block = new Uint8Array(Math.max(nextBlock, byteLength));
    block.set(chunk);
    this._used = byteLength;
  }

  private _closeBlock(): void {
    if (this._block !== undefined) this._parts.push(this._block.subarray(0, this._used));
    this._block = undefined;
  }

  /** What was added, in order, in as few parts as there are. */
  public parts(): Uint8Array[] {
    this._closeBlock();
    return this._parts;
  }

  public bytes(): Uint8Array {
    const parts = this.parts();
    if (parts.length === 1) return parts[0]!;
    const all = new Uint8Array(this.size);
    let offset = 0;
    for (const part of parts) {
      all.set(part, offset);
      offset += part.byteLength;
    }
    return all;
  }
}

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/** A body that was read in part. */
export interface OpenBody {
  chunks: Uint8Array[];
  reader: Reader;
  /** The read that has not settled yet. */
  pending?: ReturnType<Reader['read']>;
}

/** Result of `readBody()`: all bytes, or why there are none. */
export type ReadBody =
  | { bytes: Uint8Array }
  /** Larger than `maxSize`, or slower than `waitMs`. What was read so far, so the caller can go on or cancel. */
  | OpenBody
  /** The client left, so the source was cancelled. */
  | { gone: true };

/** Tells when nobody waits for a body any more. */
export interface BodyReader {
  signal?: AbortSignal;
  /** The request was already answered, for example by `timeout()`. */
  isDetached?: () => boolean;
  /** Go on reading for this long after the client left, for a result that is stored for its retry (default: 0). */
  graceMs?: number;
  /** Return what is there after this long, so that a slow stream still reaches its client (default: no limit). */
  waitMs?: number;
}

/**
 * Reads a body into memory, up to `maxSize` bytes, and cancels the source when the client leaves.
 * A plain `arrayBuffer()` never ends on an endless source: it would run on, and hold what it sent, for as long as the process lives.
 */
export async function readBody(body: ReadableStream<Uint8Array>, maxSize: number, who: BodyReader = {}): Promise<ReadBody> {
  const reader = body.getReader() as Reader;
  const { signal, isDetached, graceMs = 0, waitMs } = who;
  const chunks = new ChunkList();
  let gone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    gone = true;
    // Settles the pending read below with `done`
    reader.cancel().catch(() => {});
  };
  const onAbort = () => {
    if (graceMs > 0) timer = setTimeout(stop, graceMs);
    else stop();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = waitMs === undefined
    ? undefined
    : new Promise<'slow'>((resolve) => { waitTimer = setTimeout(resolve, waitMs, 'slow'); });
  try {
    while (true) {
      const pending = reader.read();
      const read = tooSlow ? await Promise.race([pending, tooSlow]) : await pending;
      if (gone) return { gone };
      if (read === 'slow') return { chunks: chunks.parts(), reader, pending };
      const { done, value } = read;
      if (done) break;
      if (isDetached?.()) {
        stop();
        return { gone: true };
      }
      if (value) {
        chunks.add(value);
        if (chunks.size > maxSize) return { chunks: chunks.parts(), reader };
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (timer !== undefined) clearTimeout(timer);
    if (waitTimer !== undefined) clearTimeout(waitTimer);
  }
  return { bytes: chunks.bytes() };
}

/** A stream of the chunks that were read already, followed by the rest of the source. */
export const resumeBody = ({ chunks, reader, pending }: OpenBody): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      chunks = [];
    },
    async pull(controller) {
      try {
        const next = await (pending ?? reader.read());
        pending = undefined;
        if (next.done) controller.close();
        else if (next.value) controller.enqueue(next.value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });

/** Reads a request body into memory. Throws an error with status 413 once it is larger than `maxBytes`. */
export async function readLimited(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = body.getReader() as Reader;
  const chunks = new ChunkList();
  while (true) {
    const { done, value } = await reader.read();
    if (done) return chunks.bytes();
    if (!value) continue;
    if (chunks.size + value.byteLength > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw Object.assign(new Error('Payload Too Large'), { status: 413 });
    }
    chunks.add(value);
  }
}
