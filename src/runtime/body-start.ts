type Read = { done: boolean; value?: Uint8Array };

/** What is known about a response body without waiting for I/O or timers. */
export interface BodyStart {
  /** The body has ended: `chunk` (or nothing) is all of it. */
  complete: boolean;
  chunk?: Uint8Array;
  /** The chunk after `chunk`, when it was ready too. The body goes on with a new read. */
  second?: Uint8Array;
  /** The read that has not settled yet, to go on from when the body is not complete. */
  next?: Promise<Read>;
}

/** Microtask turns in which a buffered body gives its chunk and then its end. */
const MAX_TICKS = 24;
/** Waiting for the same promise is one microtask, without a new promise each time. */
const TICK = Promise.resolve();
const noop = () => {};

/**
 * Finds out if a body is already in memory, so it can go out in one write with a `Content-Length`.
 * A real stream only waits for a few microtasks, so its headers and first chunk still go out at once.
 */
export async function readBodyStart(reader: { read(): Promise<any> }): Promise<BodyStart> {
  let settled: Read | undefined;
  const onRead = (r: Read) => { settled = r; };
  let next: Promise<Read> = reader.read();
  next.then(onRead, noop);
  let chunk: Uint8Array | undefined;
  for (let i = 0; i < MAX_TICKS; i++) {
    if (settled !== undefined) {
      const { done, value } = settled as Read;
      if (done) return { complete: true, chunk };
      if (value && value.byteLength > 0) {
        if (chunk !== undefined) return { complete: false, chunk, second: value };
        chunk = value;
      }
      settled = undefined;
      next = reader.read();
      next.then(onRead, noop);
    }
    await TICK;
  }
  return { complete: false, chunk, next };
}
