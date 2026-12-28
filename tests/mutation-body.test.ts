import { describe, expect, it } from 'bun:test';
import { parseMultipartUpload, streamMultipartUpload } from '../src/core/multipart';
import { generatorToResponse, isRawBody, rawBodyResponse, unshareResponse } from '../src/core/raw-body';
import { ChunkList, readBody, readLimited, resumeBody } from '../src/core/read-body';

/** Each case here fails when one check in the readers of bodies is taken out or turned around. */

const enc = new TextEncoder();
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** A body that comes in the given chunks. `end: false` leaves it open. */
const source = (chunks: Array<Uint8Array | string>, { end = true, fail }: { end?: boolean; fail?: unknown } = {}) => {
  const seen = { cancelled: undefined as unknown, isCancelled: false };
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) {
        const chunk = chunks[i++]!;
        c.enqueue(typeof chunk === 'string' ? enc.encode(chunk) : chunk);
      } else if (fail) c.error(fail);
      else if (end) c.close();
      else return new Promise<void>(() => {});
    },
    cancel(reason) { seen.isCancelled = true; seen.cancelled = reason; }
  }, { highWaterMark: 0 });
  return { stream, seen };
};
const text = async (stream: ReadableStream<Uint8Array>) => new Response(stream).text();

describe('ChunkList', () => {
  it('keeps the bytes in order for every mix of sizes', () => {
    const sizes = [[], [0], [1], [0, 5], [5000], [1, 1], [1, 1023, 1, 1], [1, 1024, 1025, 4095, 4096, 1], [10, 4096, 10, 70_000, 3], Array(3000).fill(7), [4095, 4095, 4095], [1, 1024, 2048, 2048]];
    for (const list of sizes) {
      const chunks = new ChunkList();
      let n = 0;
      const all: number[] = [];
      for (const size of list) {
        const chunk = Uint8Array.from({ length: size }, () => n++ % 251);
        for (const b of chunk) all.push(b);
        chunks.add(chunk);
      }
      expect(chunks.size).toBe(all.length);
      expect(Buffer.from(chunks.bytes()).equals(Buffer.from(all))).toBe(true);
    }
  });

  it('copies small chunks together, and leaves the first and large ones as they are', () => {
    const chunks = new ChunkList();
    const first = new Uint8Array([1]);
    const large = new Uint8Array(4096);
    chunks.add(first);
    for (let i = 0; i < 1024; i++) chunks.add(new Uint8Array([2]));
    chunks.add(large);
    const parts = chunks.parts();
    expect(parts.map((p) => p.byteLength)).toEqual([1, 1024, 4096]);
    expect(parts[0]).toBe(first);
    expect(parts[1]!.buffer.byteLength).toBe(1024);
    expect(parts[2]).toBe(large);
    const single = new ChunkList();
    single.add(first);
    expect(single.bytes()).toBe(first);
    const blocks = new ChunkList();
    for (let i = 0; i < 200_000; i++) blocks.add(first);
    expect(Math.max(...blocks.parts().map((p) => p.buffer.byteLength))).toBe(64 * 1024);
    expect(blocks.parts().length).toBeLessThan(12);
  });
});

describe('readBody()', () => {
  it('reads up to the limit, and hands back the rest above it', async () => {
    const whole: any = await readBody(source(['ab', 'cd']).stream, 4);
    expect(new TextDecoder().decode(whole.bytes)).toBe('abcd');
    const over: any = await readBody(source(['ab', 'cd', 'ef']).stream, 3);
    expect(over.bytes).toBeUndefined();
    expect(await text(resumeBody(over))).toBe('abcdef');
  });

  it('goes on after a slow start, without losing the read that was waiting', async () => {
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { push = c; } });
    push.enqueue(enc.encode('a'));
    const open: any = await readBody(stream, 100, { waitMs: 10 });
    expect(open.pending).toBeDefined();
    const rest = text(resumeBody(open));
    push.enqueue(enc.encode('b'));
    push.enqueue(enc.encode('c'));
    push.close();
    expect(await rest).toBe('abc');
    const quick: any = await readBody(source(['ab']).stream, 10, { waitMs: 1000 });
    expect(quick.bytes.byteLength).toBe(2);
  });

  it('gives errors and a cancel to the other side', async () => {
    const open: any = await readBody(source(['ab', 'cd'], { fail: new Error('broken') }).stream, 1);
    await expect(text(resumeBody(open))).rejects.toThrow('broken');
    await expect(readBody(source(['ab'], { fail: new Error('broken') }).stream, 10)).rejects.toThrow('broken');
    const { stream, seen } = source(['ab', 'cd'], { end: false });
    const rest = resumeBody(await readBody(stream, 1) as any);
    await rest.cancel('enough');
    expect(seen.cancelled).toBe('enough');
  });

  it('stops when the client leaves, before or while it reads', async () => {
    for (const when of ['before', 'while']) {
      const { stream, seen } = source(['ab'], { end: false });
      const ac = new AbortController();
      if (when === 'before') ac.abort();
      const read = readBody(stream, 100, { signal: ac.signal });
      if (when === 'while') setTimeout(() => ac.abort(), 5);
      expect(await read).toEqual({ gone: true });
      expect(seen.isCancelled).toBe(true);
    }
  });

  it('goes on for a while after the client has left, when asked', async () => {
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const make = () => new ReadableStream<Uint8Array>({ start(c) { push = c; } });
    const ac = new AbortController();
    const read = readBody(make(), 100, { signal: ac.signal, graceMs: 2000 });
    ac.abort();
    await later(5);
    push.enqueue(enc.encode('late'));
    push.close();
    expect(new TextDecoder().decode((await read as any).bytes)).toBe('late');
    const gone = new AbortController();
    const slow = readBody(make(), 100, { signal: gone.signal, graceMs: 10 });
    gone.abort();
    expect(await slow).toEqual({ gone: true });
  });

  it('leaves no listener and no timer behind', async () => {
    const ac = new AbortController();
    const listeners = new Set<unknown>();
    const signal: any = {
      aborted: false,
      addEventListener: (_: string, fn: unknown) => listeners.add(fn),
      removeEventListener: (_: string, fn: unknown) => listeners.delete(fn)
    };
    await readBody(source(['ab']).stream, 100, { signal });
    expect(listeners.size).toBe(0);
    const { stream, seen } = source(['ab'], {});
    const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
    const open = new Set<unknown>();
    (globalThis as any).setTimeout = (fn: any, ms: number, ...rest: any[]) => { const t = real.set(fn, ms, ...rest); open.add(t); return t; };
    (globalThis as any).clearTimeout = (t: any) => { open.delete(t); real.clear(t); };
    try {
      ac.abort();
      await readBody(stream, 100, { signal: ac.signal, graceMs: 60_000, waitMs: 60_000 });
      expect(open.size).toBe(0);
    } finally {
      globalThis.setTimeout = real.set;
      globalThis.clearTimeout = real.clear;
    }
    expect(seen.isCancelled).toBe(false);
  });

  it('stops when the request was answered by something else', async () => {
    const { stream, seen } = source(['ab', 'cd'], { end: false });
    expect(await readBody(stream, 100, { isDetached: () => true })).toEqual({ gone: true });
    expect(seen.isCancelled).toBe(true);
    expect((await readBody(source(['ab']).stream, 100, { isDetached: () => false }) as any).bytes.byteLength).toBe(2);
  });
});

it('readLimited() counts the limit exactly, and cancels what is above it', async () => {
  expect((await readLimited(source(['ab', 'cd']).stream, 4)).byteLength).toBe(4);
  const { stream, seen } = source(['ab', 'cd'], { end: false });
  await expect(readLimited(stream, 3)).rejects.toMatchObject({ status: 413 });
  expect(seen.isCancelled).toBe(true);
});

describe('raw bodies', () => {
  it('knows what is a body already', () => {
    for (const v of [new ArrayBuffer(1), new Uint8Array(1), new DataView(new ArrayBuffer(1)), new Blob(['x']), new ReadableStream()]) expect(isRawBody(v)).toBe(true);
    for (const v of [null, undefined, 'x', 1, {}, []]) expect(isRawBody(v)).toBe(false);
  });

  it('chooses the type: the header, then the blob, then bytes', async () => {
    const type = (r: Response) => r.headers.get('content-type');
    const png = new Blob(['x'], { type: 'image/png' });
    expect(type(rawBodyResponse(png))).toBe('image/png');
    expect(type(rawBodyResponse(png, 200, { 'content-type': 'a/b' }))).toBe('a/b');
    expect(type(rawBodyResponse(new Blob(['x'])))).toBe('application/octet-stream');
    expect(type(rawBodyResponse(new Uint8Array(1), 201, {}))).toBe('application/octet-stream');
    for (const status of [204, 205, 304]) {
      const r = rawBodyResponse(new Uint8Array(1), status);
      expect([r.status, r.body, type(r)]).toEqual([status, null, null]);
    }
    const streaming = Symbol.for('barejs.streaming');
    expect((rawBodyResponse(new ReadableStream()) as any)[streaming]).toBe(true);
    expect((rawBodyResponse(new Uint8Array(1)) as any)[streaming]).toBeUndefined();
  });

  it('streams the values of a generator', async () => {
    const values = async function* () { yield 'a'; yield null; yield undefined; yield new Uint8Array([98]); yield { c: 1 }; yield 0; };
    const res = generatorToResponse(values(), 201);
    expect([res.status, res.headers.get('content-type')]).toEqual([201, 'text/plain; charset=utf-8']);
    expect(await res.text()).toBe('ab{"c":1}\n0\n');
    for (const name of ['content-type', 'Content-Type']) expect(generatorToResponse(values(), 200, { [name]: 'x/y' }).headers.get('content-type')).toBe('x/y');
    const fails = generatorToResponse((async function* () { yield 'a'; throw new Error('mid'); })(), 200);
    await expect(fails.text()).rejects.toThrow('mid');
    let ended = false;
    const endless = generatorToResponse((async function* () { try { while (true) yield 'x'; } finally { ended = true; } })(), 200);
    const reader = endless.body!.getReader();
    await reader.read();
    await reader.cancel();
    await later(1);
    expect(ended).toBe(true);
    // An iterator does not need `return()`
    await generatorToResponse({ next: async () => ({ done: false, value: 'x' }) }, 200).body!.cancel();
  });

  it('copies an empty response that a second request gets, with the headers it had', () => {
    for (const status of [204, 205, 304]) {
      const shared = new Response(null, { status, headers: { 'x-own': '1' } });
      const copy = unshareResponse(shared, {});
      expect(copy).not.toBe(shared);
      expect([copy.status, copy.headers.get('x-own')]).toEqual([status, '1']);
    }
    const typed = new Response('x', { headers: { 'content-type': 'a/b' } });
    expect(unshareResponse(typed, {})).toBe(typed);
    // The same object for a second request: one with a type or a socket is never replaced by an empty copy
    expect(unshareResponse(typed, {})).toBe(typed);
    const socket: any = { status: 101, headers: new Headers(), body: null };
    expect(unshareResponse(unshareResponse(socket, {}), {})).toBe(socket);
    const text = new Response('x');
    expect(unshareResponse(text, {}).headers.get('content-type')).toBe(new Response('x').headers.get('content-type'));
    for (const own of [{}, { 'x-own': '1' }] as Array<Record<string, string>>) {
      const shared = new Response(null, { status: 401, statusText: 'No', headers: own });
      const [a, b] = [{}, {}];
      const first = unshareResponse(shared, a);
      first.headers.set('set-cookie', 'secret=1');
      expect(unshareResponse(first, a).headers.get('set-cookie')).toBe('secret=1');
      const second = unshareResponse(shared, b);
      expect([second.status, second.statusText]).toEqual([401, 'No']);
      if (second !== shared) expect([second.headers.get('set-cookie'), second.headers.get('x-own')]).toEqual([null, own['x-own'] ?? null]);
      expect(second === shared && first === shared).toBe(false);
    }
  });
});

const B = 'XbX';
const form = (body: string | Uint8Array, { size = 0, type = `multipart/form-data; boundary=${B}`, length }: { size?: number; type?: string; length?: string } = {}): Request => {
  const bytes = typeof body === 'string' ? enc.encode(body) : body;
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size || bytes.length) chunks.push(bytes.slice(i, i + (size || bytes.length)));
  return new Request('http://a.test/', {
    method: 'POST', body: source(chunks).stream, duplex: 'half',
    headers: { 'content-type': type, ...(length ? { 'content-length': length } : {}) }
  } as any);
};
const part = (head: string, value: string) => `--${B}\r\n${head}\r\n\r\n${value}\r\n`;
const field = (name: string, value: string) => part(`Content-Disposition: form-data; name="${name}"`, value);
const file = (name: string, filename: string, value: string, type = 'text/plain') =>
  part(`Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}`, value);
const END = `--${B}--\r\n`;

/** All parts, or the status and message of the error. */
const stream = async (req: Request, options: any = {}, use: (part: any) => Promise<unknown> = (p) => new Response(p.stream).text()) => {
  const out: any[] = [];
  try {
    for await (const p of streamMultipartUpload(req, options) as AsyncGenerator<any>) {
      if (p.type === 'field') out.push([p.fieldName, p.value]);
      else {
        const entry: any[] = [p.fieldName, p.filename, p.safeName, p.contentType];
        out.push(entry);
        entry.push(await use(p));
      }
    }
  } catch (e: any) {
    out.push(`${e.status}: ${e.message}`);
  }
  return out;
};
/** The same for whole bodies, and chunks of 1, 3 and 50 bytes. */
const every = async (body: string, options: any = {}, use?: (part: any) => Promise<unknown>) => {
  const whole = await stream(form(body), options, use);
  for (const size of [1, 3, 50]) expect([size, await stream(form(body, { size }), options, use)]).toEqual([size, whole]);
  return whole;
};
const BAD = '400: Malformed multipart/form-data payload';

describe('ctx.uploadStream()', () => {
  it('reads fields and files', async () => {
    expect(await every(field('a', '1') + file('f', 'x.txt', 'data') + field('e', '') + END)).toEqual([
      ['a', '1'], ['f', 'x.txt', 'x.txt', 'text/plain', 'data'], ['e', '']
    ]);
    expect(await every(END)).toEqual([]);
    expect(await every(`text before\r\n${field('a', '1')}${END}text after`)).toEqual([['a', '1']]);
  });

  it('checks the content type and the boundary', async () => {
    const at = (type: string) => stream(form(field('a', '1') + END, { type }));
    expect(await at('text/plain')).toEqual(['400: Expected multipart/form-data']);
    expect(await at('multipart/form-data')).toEqual(['400: Missing multipart boundary']);
    expect(await at(`Multipart/Form-Data; charset=x; Boundary="${B}"`)).toEqual([['a', '1']]);
    const long = (n: number) => 'b'.repeat(n);
    const own = (n: number) => stream(form(`--${long(n)}\r\ncontent-disposition: form-data; name=a\r\n\r\n1\r\n--${long(n)}--`, { type: `multipart/form-data; boundary=${long(n)}` }));
    expect(await own(70)).toEqual([['a', '1']]);
    expect(await own(71)).toEqual(['400: Multipart boundary too long']);
    expect(await stream(new Request('http://a.test/', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${B}` } }))).toEqual([BAD]);
  });

  it('knows a boundary from text that only starts like one', async () => {
    for (const value of [`\r\n--${B}x`, `\r\n--${B}-x`, `\r\n--${B}\rx`, `\r\n--${B} x`, `\r\n--${B} \rx`, `\r\n--${B}${' '.repeat(65)}\r\nx`, `\r\n--${B.slice(0, -1)}`, '\r\n--', '\r', `\r\n\r\n--${B}x`]) {
      expect(await every(field('a', value) + file('f', 'f', value, 'a/b') + END)).toEqual([['a', value], ['f', 'f', 'f', 'a/b', value]]);
    }
  });

  it('allows padding and a bare line feed after a boundary', async () => {
    for (const pad of [' ', '\t', ' \t ', ' '.repeat(64)]) {
      expect(await every(`--${B}${pad}\r\ncontent-disposition: form-data; name=a\r\n\r\n1\r\n--${B}${pad}\r\ncontent-disposition: form-data; name=b; filename=f\r\n\r\n2\r\n--${B}--`)).toEqual([['a', '1'], ['b', 'f', 'f', 'application/octet-stream', '2']]);
    }
    expect(await every(`--${B}\ncontent-disposition: form-data; name=a\r\n\r\n1\r\n--${B} \ncontent-disposition: form-data; name=b\r\n\r\n2\r\n--${B}--`)).toEqual([['a', '1'], ['b', '2']]);
  });

  it('refuses a body that ends early, wherever that is', async () => {
    const whole = field('a', '1') + file('f', 'x', 'data') + `--${B}--`;
    for (let n = 1; n < whole.length; n++) {
      const out = await stream(form(whole.slice(0, n)));
      expect([n, out.at(-1)]).toEqual([n, BAD]);
      if (n % 9 === 0) expect(await stream(form(whole.slice(0, n), { size: 1 }))).toEqual(out);
      if (n % 7 === 0) expect((await stream(form(whole.slice(0, n)), {}, async () => 'not read')).at(-1)).toBe(BAD);
      if (n % 7 === 0) expect((await stream(form(whole.slice(0, n)), {}, async (p) => { await p.stream.cancel(); })).at(-1)).toBe(BAD);
    }
    expect(await stream(form(whole))).toHaveLength(2);
  });

  it('reads the names of a part as browsers and curl send them', async () => {
    const name = async (disposition: string) => (await stream(form(part(`Content-Disposition: ${disposition}`, '1') + END)))[0];
    expect(await name('form-data; name=a')).toEqual(['a', '1']);
    expect(await name('form-data;\\t name = "a;b=c" ; x=y'.replace('\\t', '\t'))).toEqual(['a;b=c', '1']);
    expect(await name('form-data; name="a\\"b\\\\c"')).toEqual(['a"b\\c', '1']);
    expect(await name('form-data; name="open')).toEqual(['open', '1']);
    expect(await name('form-data; name="end\\')).toEqual(['end\\', '1']);
    expect(await name('form-data; name=a; name=b')).toEqual(['a', '1']);
    expect(await name('form-data; name=a; filename=x; filename=y')).toEqual(['a', 'x', 'x', 'application/octet-stream', '1']);
    expect(await name("form-data; name=a; filename=x; filename*=UTF-8''%E0%BA%81.txt; filename*=UTF-8''no")).toEqual(['a', 'ກ.txt', '_.txt', 'application/octet-stream', '1']);
    expect((await name('form-data; name=a; filename*=plain'))[1]).toBe('plain');
    expect((await name("form-data; name=a; filename*=UTF-8'plain"))[1]).toBe("UTF-8'plain");
    expect((await name("form-data; name=a; filename*=UTF-8''%zz"))[1]).toBe('%zz');
    expect(await name('form-data; name')).toEqual(['', '1']);
    expect(await name('form-data')).toEqual(['', '1']);
    expect(await name('form-data; name=')).toEqual(['', '1']);
    expect(await stream(form(part('no colon\r\nX-Other: 1\r\ncontent-DISPOSITION: form-data; name=a', '1') + END))).toEqual([['a', '1']]);
    expect(await stream(form(field('__proto__', '1') + field('constructor', '1') + field('prototype', '1') + field('ok', '1') + END))).toEqual([['ok', '1']]);
  });

  it('makes a name that is safe to write to a disk', async () => {
    const safe = async (filename: string) => (await stream(form(part(`Content-Disposition: form-data; name=f; filename=${filename}`, '') + END)))[0][2];
    expect(await safe('../../etc/passwd')).toBe('passwd');
    expect(await safe('..\\win.ini')).toBe('win.ini');
    expect(await safe('...hidden')).toBe('hidden');
    expect(await safe('a b?.txt')).toBe('a_b_.txt');
    expect(await safe('dir/')).toBe('file');
    expect(await safe('...')).toBe('file');
    expect(await safe('a'.repeat(200))).toBe('a'.repeat(200));
    expect(await safe('a'.repeat(201))).toBe('a'.repeat(200));
    expect(await safe(`${'a'.repeat(250)}.txt`)).toBe(`${'a'.repeat(196)}.txt`);
    expect(await safe(`${'a'.repeat(250)}.${'e'.repeat(19)}`)).toBe(`${'a'.repeat(180)}.${'e'.repeat(19)}`);
    expect(await safe(`${'a'.repeat(250)}.${'e'.repeat(20)}`)).toBe('a'.repeat(200));
    expect(await safe(`a.${'e'.repeat(250)}`)).toBe(`a.${'e'.repeat(198)}`);
  });

  it('counts each limit exactly', async () => {
    expect(await every(field('a', '123') + END, { maxFieldSize: 3 })).toEqual([['a', '123']]);
    expect(await every(field('a', '1234') + END, { maxFieldSize: 3 })).toEqual(['413: Field size exceeds 3 bytes']);
    expect(await every(field('a', 'x'.repeat(500)) + END, { maxFieldSize: 3 })).toEqual(['413: Field size exceeds 3 bytes']);
    expect(await every(field('a', '1') + field('b', '2') + END, { maxFields: 2 })).toHaveLength(2);
    expect(await every(field('a', '1') + field('b', '2') + END, { maxFields: 1 })).toEqual([['a', '1'], '413: Too many fields (max 1)']);
    const files = file('a', 'a', '1') + file('b', 'b', '2') + END;
    expect(await every(files, { maxFiles: 2 })).toHaveLength(2);
    expect((await every(files, { maxFiles: 1 }))[1]).toBe('413: Too many files (max 1)');
    // Read, left alone, and cancelled files all count
    const uses: Array<(p: any) => Promise<unknown>> = [(p) => new Response(p.stream).text().catch(() => 'error'), async () => {}, async (p) => { await p.stream.cancel().catch(() => {}); }];
    for (const use of uses) {
      expect(await every(file('a', 'a', '123') + field('z', '1') + END, { maxFileSize: 3 }, use)).toHaveLength(2);
      for (const size of [4, 500]) {
        const out = await every(file('a', 'a', 'x'.repeat(size)) + field('z', '1') + END, { maxFileSize: 3 }, use);
        expect(out[1]).toBe('413: File exceeds max size of 3 bytes');
      }
    }
  });

  it('allows only the listed types', async () => {
    const at = async (type: string) => (await stream(form(file('a', 'a', '1', type) + END), { allowedTypes: [' Image/PNG '] })).at(-1);
    expect((await at('image/png'))[4]).toBe('1');
    expect((await at('IMAGE/png; x=1'))[4]).toBe('1');
    expect(await at('text/html')).toBe('415: Unsupported file type: text/html');
    expect(await at('')).toBe('415: Unsupported file type: unknown');
  });

  it('limits the text before the first boundary and the headers of a part', async () => {
    const before = (n: number) => 'p'.repeat(n - 2) + '\r\n' + field('a', '1') + END;
    for (const size of [0, 1000]) {
      expect(await stream(form(before(65_536), { size }))).toEqual([['a', '1']]);
      expect(await stream(form(before(65_536), { size: 1 }))).toEqual([['a', '1']]);
      expect(await stream(form(before(65_537), { size }))).toEqual(['413: Multipart preamble too large']);
      expect(await stream(form(before(200_000), { size }))).toEqual(['413: Multipart preamble too large']);
      expect(await stream(form('p'.repeat(60_000), { size }))).toEqual([BAD]);
      expect(await stream(form('p'.repeat(65_536 + B.length + 4), { size }))).toEqual([BAD]);
      const head = (n: number) => { const h = 'content-disposition: form-data; name=a\r\nx: '; return part(h + 'y'.repeat(n - h.length), '1') + END; };
      expect(await stream(form(head(16_384), { size }))).toEqual([['a', '1']]);
      expect(await stream(form(head(16_384), { size: 1 }))).toEqual([['a', '1']]);
      expect(await stream(form(head(16_385), { size }))).toEqual(['400: Multipart header too large']);
      expect(await stream(form(head(40_000), { size }))).toEqual(['400: Multipart header too large']);
    }
  });

  it('gives a file in pieces while the rest is still on its way', async () => {
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const req = new Request('http://a.test/', {
      method: 'POST', body: new ReadableStream({ start(c) { push = c; } }), duplex: 'half',
      headers: { 'content-type': `multipart/form-data; boundary=${B}` }
    } as any);
    push.enqueue(enc.encode(file('f', 'f', 'x'.repeat(100)).slice(0, -2)));
    const parts = streamMultipartUpload(req) as AsyncGenerator<any>;
    const { value } = await parts.next();
    const reader = value.stream.getReader();
    // All but what could be the start of a boundary
    expect((await reader.read()).value.byteLength).toBe(100 - B.length - 4 - 2);
    push.enqueue(enc.encode(`\r\n${END}`));
    push.close();
    expect((await reader.read()).value.byteLength).toBe(B.length + 6);
    expect((await reader.read()).done).toBe(true);
    expect((await parts.next()).done).toBe(true);
  });

  it('answers the same for a damaged form, whatever splits it', async () => {
    // Found by comparing changed copies of the parser with the real one on random forms
    const drop = (p: any) => p.stream.cancel().catch(() => {});
    const lock = async (p: any) => { p.stream.getReader(); };
    const peek = async (p: any) => { p.stream.getReader().read().catch(() => {}); };
    const cases: Array<[body: string, size: number, options: any, use: any, last: any]> = [
      [file('f', 'f', 'x'.repeat(7)).slice(0, -2) + `\r\n--${B}-`, 500, { maxFileSize: 7 }, peek, BAD],
      [file('f', 'f', 'x'.repeat(7)).slice(0, -2) + `\r\n--${B}`, 500, { maxFileSize: 7 }, drop, BAD],
      [file('f', 'f', 'x'.repeat(7)).slice(0, -2) + `\r\n--${B}`, 1, { maxFileSize: 7 }, drop, BAD],
      [file('f', 'f', 'x'.repeat(16)), 1, { maxFileSize: 7 }, drop, '413: File exceeds max size of 7 bytes'],
      [file('f', 'f', 'x'.repeat(14)), 500, { maxFileSize: 7 }, drop, BAD],
      [file('f', 'f', 'x'.repeat(14)), 1, { maxFileSize: 7 }, lock, BAD],
      [field('f', 'x'.repeat(78)), 500, { maxFieldSize: 7 }, drop, BAD],
      [field('f', 'x'.repeat(79)), 500, { maxFieldSize: 7 }, drop, '413: Field size exceeds 7 bytes']
    ];
    for (const [body, size, options, use, last] of cases) expect([body.length, size, (await stream(form(body, { size }), options, use)).at(-1)]).toEqual([body.length, size, last]);
    for (const n of [1, 3, 5, 9, 20]) for (let size = 1; size < 12; size++) {
      const out = await stream(form(file('f', 'f', 'x'.repeat(n)) + field('z', '1') + END, { size }), {}, peek);
      expect([n, size, out.at(-1)]).toEqual([n, size, ['z', '1']]);
    }
  });

  it('goes on to the next part while a file is read or locked elsewhere', async () => {
    const body = file('f', 'f', 'x'.repeat(300)) + field('z', '1') + END;
    expect((await every(body, {}, async (p) => { p.stream.getReader(); })).at(-1)).toEqual(['z', '1']);
    expect((await every(body, {}, async (p) => { void p.stream.getReader().read(); })).at(-1)).toEqual(['z', '1']);
    expect((await every(body, {}, async (p) => { const r = p.stream.getReader(); await r.read(); await r.cancel(); })).at(-1)).toEqual(['z', '1']);
  });

  it('never gives the bytes of a later part to a file that is read in the background', async () => {
    const value = (c: string) => c.repeat(300);
    const body = file('f1', 'f1', value('A')) + field('role', 'user') + file('f2', 'f2', value('B')) + field('z', '1') + END;
    for (const size of [0, 100, 50, 7, 1]) {
      const reads: Promise<string>[] = [];
      const out = await stream(form(body, { size }), {}, async (p) => {
        reads.push(new Response(p.stream).text().catch((e) => e.message));
      });
      expect(out.map((p) => p[0])).toEqual(['f1', 'role', 'f2', 'z']);
      expect([out[1][1], out[3][1]]).toEqual(['user', '1']);
      const [a, b] = await Promise.all(reads);
      const error = 'This file was not read to its end before the next part was asked for';
      expect([value('A'), error]).toContain(a!);
      expect([value('B'), error]).toContain(b!);
      if (size === 1) expect([a, b]).toEqual([error, error]);
    }
  });

  it('reads the text after the last boundary, up to a limit', async () => {
    const at = async (n: number) => {
      const body = source([field('a', '1') + END, ...Array<Uint8Array>(n).fill(new Uint8Array(10_000))], { end: false });
      const req = new Request('http://a.test/', { method: 'POST', body: body.stream, duplex: 'half', headers: { 'content-type': `multipart/form-data; boundary=${B}` } } as any);
      return Promise.race([stream(req), later(60).then(() => 'waits')]);
    };
    expect(await at(3)).toBe('waits');
    expect(await at(9)).toEqual([['a', '1']]);
    // `--`, CRLF and 65,532 bytes are the limit
    const exact = (n: number) => Promise.race([stream(open([field('a', '1') + `--${B}`, '--\r\n', new Uint8Array(n)])), later(60).then(() => 'waits')]);
    expect(await exact(65_532)).toBe('waits');
    expect(await exact(65_533)).toEqual([['a', '1']]);
  });
});

/** A request that never ends. */
const open = (chunks: Array<Uint8Array | string>): Request => new Request('http://a.test/', {
  method: 'POST', body: source(chunks, { end: false }).stream, duplex: 'half', headers: { 'content-type': `multipart/form-data; boundary=${B}` }
} as any);

it('ctx.uploadStream() stops at each limit while the request is still open', async () => {
  const many = Array<string>(40).fill('x'.repeat(1000));
  const last = async (first: string, options: any, use?: any) => (await Promise.race([stream(open([first, ...many]), options, use), later(1000).then(() => ['waits'])])).at(-1);
  expect(await last(field('a', '').slice(0, -2), { maxFieldSize: 5000 })).toBe('413: Field size exceeds 5000 bytes');
  expect(await last(`--${B}\r\nx: `, {})).toBe('400: Multipart header too large');
  expect(await last('', {})).toBe('waits');
  for (const use of [(p: any) => new Response(p.stream).text().catch(() => ''), async () => {}, (p: any) => p.stream.cancel(), async (p: any) => { p.stream.getReader(); }]) {
    expect(await last(file('a', 'a', '').slice(0, -2), { maxFileSize: 5000 }, use)).toBe('413: File exceeds max size of 5000 bytes');
  }
});

it('ctx.uploadStream() gives no empty pieces, and takes no type from a line without a colon', async () => {
  const pieces = await stream(form(file('a', 'a', '') + END), {}, async (p) => (await p.stream.getReader().read()).done);
  expect(pieces[0][4]).toBe(true);
  const [first] = await stream(form(part('content-disposition: form-data; name=a; filename=a\r\ncontent-typeX', '1') + END));
  expect(first[3]).toBe('application/octet-stream');
});

describe('ctx.upload()', () => {
  const upload = async (req: Request, options?: any, limit?: (n: number) => void) => {
    try {
      const { fields, files } = await parseMultipartUpload(req, (max) => { limit?.(max); return readLimited(req.body!, max); }, options);
      return { fields, files: files.map((f) => [f.fieldName, f.filename, f.safeName, f.type.split(';')[0], f.size]) };
    } catch (e: any) {
      return `${e.status}: ${e.message}`;
    }
  };

  it('reads fields and files', async () => {
    expect(await upload(form(field('a', '1') + field('__proto__', 'x') + field('constructor', 'x') + field('prototype', 'x') + file('f', 'd\\x y.txt', 'data') + END))).toEqual({
      fields: { a: '1' }, files: [['f', 'd\\x y.txt', 'x_y.txt', 'text/plain', 4]]
    });
    expect(await upload(form('x', { type: 'text/plain' }))).toBe('400: Expected multipart/form-data');
    expect(await upload(form('no form'))).toBe(BAD);
  });

  it('counts each limit exactly', async () => {
    const two = file('a', 'a', '123') + file('b', 'b', '456') + END;
    expect((await upload(form(two), { maxFiles: 2, maxFileSize: 3 }) as any).files).toHaveLength(2);
    expect(await upload(form(two), { maxFiles: 1, maxFileSize: 3 })).toBe('413: Too many files (max 1)');
    expect(await upload(form(two), { maxFiles: 2, maxFileSize: 2 })).toBe('413: File exceeds max size of 2 bytes');
    expect(await upload(form(two + ''), { maxFiles: 0, maxFileSize: 3 })).toBe('413: Too many files (max 0)');
    expect((await upload(form(field('z', '123') + file('a', 'a', '123') + END), { maxFiles: 2, maxFileSize: 3 }) as any).files).toHaveLength(1);
    expect(await upload(form(field('z', '1234') + file('a', 'a', '123') + END), { maxFiles: 2, maxFileSize: 3 })).toBe('413: Total upload size exceeds 6 bytes');
    expect(await upload(form(field('z', '1234567') + END), { maxFiles: 2, maxFileSize: 3 })).toBe('413: Total upload size exceeds 6 bytes');
    expect(await upload(form(field('z', '123456') + END), { maxFiles: 2, maxFileSize: 3 })).toEqual({ fields: { z: '123456' }, files: [] });
    expect(await upload(form(field('z', '1234') + END), { maxFiles: 0, maxFileSize: 3 })).toBe('413: Total upload size exceeds 3 bytes');
    expect(await upload(form(field('z', '1234') + END), { maxFiles: 0, maxFileSize: 0 })).toEqual({ fields: { z: '1234' }, files: [] });
  });

  it('refuses by Content-Length before it reads, and while it reads', async () => {
    let max = 0;
    const small = field('a', '1') + END;
    expect(await upload(form(small, { length: String(65_536 + 6) }), { maxFiles: 2, maxFileSize: 3 }, (n) => { max = n; })).toEqual({ fields: { a: '1' }, files: [] });
    expect(max).toBe(65_542);
    max = 0;
    expect(await upload(form(small, { length: String(65_536 + 7) }), { maxFiles: 2, maxFileSize: 3 }, (n) => { max = n; })).toBe('413: Payload Too Large');
    expect(max).toBe(0);
    expect(await upload(form(small + 'x'.repeat(70_000)), { maxFiles: 2, maxFileSize: 3 })).toBe('413: Payload Too Large');
  });

  it('allows only the listed types', async () => {
    const at = (type: string) => upload(form(file('a', 'a', '1', type) + END), { allowedTypes: [' Image/PNG '] });
    expect((await at('image/png') as any).files).toHaveLength(1);
    expect(await at('text/html')).toMatch(/^415: Unsupported file type: text\/html/);
  });
});
