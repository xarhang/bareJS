import { Readable } from 'node:stream';

/**
 * A file stream that opens its file at the first read. A stream that is never read, because the handler threw or
 * another response was sent, would keep the file open for as long as the process runs.
 */
export const lazyFileStream = (open: () => Readable): ReadableStream<Uint8Array> => {
  let reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(reason?: unknown): Promise<void> } | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      reader ??= Readable.toWeb(open()).getReader();
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value!);
    },
    cancel(reason) {
      return reader?.cancel(reason);
    }
  }, { highWaterMark: 0 });
};
