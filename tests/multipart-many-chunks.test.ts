import { describe, expect, it } from 'bun:test';
import { streamMultipartUpload } from '../src/core/multipart';

const request = (body: Uint8Array, chunkSize: number) => {
  let at = 0;
  return new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=XbX' },
    body: new ReadableStream({
      pull(c) {
        if (at >= body.length) return c.close();
        c.enqueue(body.slice(at, at + chunkSize));
        at += chunkSize;
      }
    }),
    duplex: 'half'
  } as any);
};

const multipart = (parts: Array<[name: string, value: string, filename?: string]>) => new TextEncoder().encode(
  parts.map(([name, value, filename]) =>
    `--XbX\r\ncontent-disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}\r\n\r\n${value}\r\n`
  ).join('') + '--XbX--\r\n'
);

const collect = async (body: Uint8Array, chunkSize: number, options: any = {}) => {
  const out: Array<[string, string]> = [];
  for await (const part of streamMultipartUpload(request(body, chunkSize), options) as AsyncGenerator<any>) {
    out.push([part.fieldName, part.stream ? await new Response(part.stream).text() : part.value]);
  }
  return out;
};

describe('streamed multipart in many small chunks', () => {
  it('returns the same parts for every chunk size', async () => {
    const tricky = `start\r\n--Xb\r\n--XbXnot-a-boundary\r\n${'z'.repeat(9_000)}\r\n--`;
    const parts: Array<[string, string, string?]> = [['a', tricky], ['f', tricky, 'f.txt'], ['b', 'y'.repeat(6_000)], ['c', '']];
    const body = multipart(parts);
    const expected = parts.map(([n, v]) => [n, v]) as Array<[string, string]>;
    for (const size of [1, 2, 3, 7, 64, 100, 1_000, 4_096, 5_000, body.length]) {
      expect(await collect(body, size)).toEqual(expected);
    }
  });

  it('reads a large field in time proportional to its size', async () => {
    const value = 'v'.repeat(2_000_000);
    const startedAt = performance.now();
    const out = await collect(multipart([['big', value]]), 100, { maxFieldSize: 4_000_000 });
    expect(out[0]![1].length).toBe(value.length);
    expect(performance.now() - startedAt).toBeLessThan(1_500);
  });
});
