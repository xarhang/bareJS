/** HTTP on the wire: every answer belongs to its request, has the length it promises and carries no injected header, and no body hides a second request. */
import type { Rng } from '../../prng.ts';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fail, sleep, text, type Area, type Target } from '../core.ts';
import { exchange, header, headerSafe, parseResponses, rawRequest } from '../net.ts';

const ANSWERS: Record<string, (id: string, n: number, s: string) => any> = {
  text: (id) => new Response(`id=${id}`),
  length: (id, n) => new Response(`id=${id};` + 'x'.repeat(n), { headers: { 'content-length': String(Math.max(0, n)) } }),
  wronglength: (id, n) => new Response(`id=${id};HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nPWNED!`, { headers: { 'content-length': String(id.length + 4 + (n % 9)) } }),
  streamlength: (id, n) => new Response(new ReadableStream({ async start(k) { k.enqueue(new TextEncoder().encode(`id=${id};`)); await sleep(1); k.enqueue(new Uint8Array(n % 5000).fill(65)); k.close(); } }), { headers: { 'content-length': String(id.length + 4 + (n % 97)) } }),
  stream: (id, n) => new Response(new ReadableStream({ async start(k) { for (let i = 0; i < 3; i++) { k.enqueue(new TextEncoder().encode(i === 0 ? `id=${id};` : 'y'.repeat(n % 3000 + 1))); await sleep(1); } k.close(); } })),
  streamfail: (id) => new Response(new ReadableStream({ async start(k) { k.enqueue(new TextEncoder().encode(`id=${id};`)); await sleep(2); k.error(new Error('upstream')); } })),
  empty: () => new Response(null, { status: 204 }),
  notmodified: () => new Response(null, { status: 304, headers: { etag: '"a"' } }),
  big: (id, n) => new Response(`id=${id};` + 'z'.repeat(200_000 + n)),
  encoded: (id) => new Response(`id=${id}`, { headers: { 'transfer-encoding': 'chunked' } })
};
interface Req { method: string; answer: string; n: number; value: string; body: string; chunked: boolean; extra: Array<{ name: string; value: string }> }
interface Case { reqs: Req[]; gap: number; split: number; cut: number; framing?: Framing }

// --- Request framing (RFC 9112 sections 2.2, 5, 6 and 7.1): one POST whose payload hides a second request ---

/** `h` + `c` + `v` + `e` is one header line as sent. `{all}` = payload length, `{pre}` = bytes before the hidden request. */
interface Line { h: string; c: string; v: string; e: string }
/** Chunked layout: the hidden request is inside the data chunk, or after the last chunk. `{n}` = data length in hex. */
interface Chunked { inside: boolean; size: string; ext: string; e1: string; e2: string; last: string; trail: string }
interface Framing { head: Line[]; pre: string; chunked: Chunked | null; read: boolean }

const HIDDEN = 'GET /r/SMUGGLED HTTP/1.1\r\nHost: localhost\r\n\r\n';
const PROBE = 'GET /r/PROBE HTTP/1.1\r\nHost: localhost\r\n\r\n';

const wire = (f: Framing): { head: string; payload: string } => {
  const pre = f.pre.toWellFormed();
  const c = f.chunked;
  let payload = pre + HIDDEN;
  let at = Buffer.byteLength(pre);
  if (c) {
    const data = pre + HIDDEN;
    const open = c.inside ? c.size.replaceAll('{n}', Buffer.byteLength(data).toString(16)) + c.ext + c.e1 : '';
    const end = `${c.last}\r\n${c.trail}\r\n`;
    payload = c.inside ? open + data + c.e2 + end : end + HIDDEN;
    at = Buffer.byteLength(c.inside ? open + pre : end);
  }
  const all = Buffer.byteLength(payload);
  const fill = (s: string) => s.replaceAll('{all}', String(all)).replaceAll('{pre}', String(at)).replaceAll('{hex}', all.toString(16));
  return { head: 'POST /r/f HTTP/1.1\r\nHost: localhost\r\n' + f.head.map((l) => l.h + l.c + fill(l.v) + l.e).join('') + '\r\n', payload };
};

/** `coding`: the only fault is a `Transfer-Encoding` that does not name chunked once and last. */
type Reading = { kind: 'invalid' | 'incomplete' | 'none'; coding?: boolean; /** The whole body, when only the end of the trailers is missing or wrong */ known?: Buffer } | { kind: 'ok'; body: Buffer; rest: Buffer; close: boolean };

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const EXT = /^(?:[ \t]*;[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*=[ \t]*(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+|"(?:[\t !#-\[\]-~\x80-\xff]|\\[\t -~\x80-\xff])*"))?)*$/;
const ows = (s: string) => s.replace(/^[ \t]+|[ \t]+$/g, '');

/** The one reading that RFC 9112 allows for these bytes, computed from the bytes so that every mutated case is fair. */
const read9112 = (bytes: Buffer, lfChunks: boolean): Reading => {
  const s = bytes.toString('latin1');
  let pos = 0;
  // A recipient may take a lone LF as the end of a start or field line, never inside the chunked coding
  const line = (lf: boolean): string | undefined => {
    const nl = s.indexOf('\n', pos);
    if (nl === -1) return undefined;
    const l = s.slice(pos, nl);
    pos = nl + 1;
    return l.endsWith('\r') ? l.slice(0, -1) : lf ? l : '\n';
  };
  line(true);
  const fields: string[] = [];
  for (let l = line(true); l !== ''; l = line(true)) {
    // The head has no end: nothing is dispatched
    if (l === undefined) return { kind: 'none' };
    if (l.includes('\r') || l.includes('\0')) return { kind: 'invalid' };
    // obs-fold: refuse, or read as one space
    if (/^[ \t]/.test(l) && fields.length > 0) fields[fields.length - 1] += ' ' + ows(l);
    else fields.push(l);
  }
  const lengths: string[] = [];
  const codings: string[] = [];
  let te = false;
  let cl = false;
  for (const [i, f] of fields.entries()) {
    const colon = f.indexOf(':');
    const name = f.slice(0, Math.max(0, colon)).toLowerCase();
    if (colon < 1 || !TOKEN.test(name)) return { kind: 'invalid' };
    const value = ows(f.slice(colon + 1));
    if (name === 'host' && (i > 0 || value !== 'localhost')) return { kind: 'invalid' };
    if (name === 'content-length') { cl = true; lengths.push(...value.split(',').map(ows)); }
    if (name === 'transfer-encoding') { te = true; codings.push(...value.split(',').map((v) => ows(v).toLowerCase()).filter(Boolean)); }
  }
  const done = (body: Buffer, close: boolean): Reading => ({ kind: 'ok', body, rest: bytes.subarray(pos), close });
  if (te) {
    // chunked must come last and only once. A coding before it (even an unknown one) does not change the length.
    if (codings.at(-1) !== 'chunked' || codings.indexOf('chunked') !== codings.length - 1) return { kind: 'invalid', coding: true };
    const parts: Buffer[] = [];
    while (true) {
      const l = line(lfChunks);
      if (l === undefined) return { kind: 'incomplete' };
      const m = /^([0-9A-Fa-f]+)(.*)$/s.exec(l);
      // uWebSockets.js 20.72 takes an empty line for the size 0. A proxy in front refuses it, and what follows is read as trailers.
      if (l === '' && lfChunks) return { kind: 'none' };
      // Bun takes a `;` with nothing after it. The length of the message is the same.
      if (!m || !EXT.test(m[2]!.replace(/;[ \t]*$/, ''))) return { kind: 'invalid' };
      const size = BigInt('0x' + m[1]);
      if (size === 0n) break;
      if (size + 2n > BigInt(bytes.length - pos)) return { kind: 'incomplete' };
      const n = Number(size);
      if (s.slice(pos + n, pos + n + 2) !== '\r\n') return { kind: 'invalid' };
      parts.push(bytes.subarray(pos, pos + n));
      pos += n + 2;
    }
    for (let l = line(true); l !== ''; l = line(true)) {
      if (l === undefined) return { kind: 'incomplete', known: Buffer.concat(parts) };
      // Bun skips a trailer that is no field. The length of the message is the same.
      if (l.includes('\r')) return { kind: 'invalid', known: Buffer.concat(parts) };
    }
    return done(Buffer.concat(parts), cl);
  }
  if (!cl) return done(Buffer.alloc(0), false);
  // The same length twice may be read as one. Anything else is no length.
  if (!lengths.every((v) => /^\d+$/.test(v) && BigInt(v) === BigInt(lengths[0]!.replace(/\D/g, '') || '-1'))) return { kind: 'invalid' };
  const n = BigInt(lengths[0]!);
  if (n > BigInt(bytes.length - pos)) return { kind: 'incomplete' };
  const body = bytes.subarray(pos, pos + Number(n));
  pos += Number(n);
  return done(body, false);
};

/** True when the RFC reading itself puts a request for `/r/SMUGGLED` after the message. How strict a method must be is not framing. */
const nextIsHidden = (x: Reading) => x.kind === 'ok' && !x.close && /^(?:\r?\n)*[^ \r\n]+ \/r\/SMUGGLED HTTP\/1\.1\r?\n/.test(x.rest.toString('latin1'));

/** Sends the message, then (when `probe`) one more request after the first answer: an answer to it proves the connection stayed open. */
const attack = (port: number, bytes: Buffer, split: number, gap: number, probe: boolean, served: string[]): Promise<{ status: number; answers: number }> =>
  new Promise((resolve) => {
    let data = Buffer.alloc(0);
    let written = false;
    let probed = false;
    let done = false;
    let idle: any;
    const socket = net.connect(port, '127.0.0.1');
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(idle);
      socket.destroy();
      const { list } = parseResponses(data, [], true);
      resolve({ status: list[0]?.status ?? 0, answers: list.length });
    };
    const timer = setTimeout(finish, 900);
    const next = () => {
      const { list } = parseResponses(data, [], false);
      if (done || !written) return;
      clearTimeout(idle);
      // Without an answer the server waits for more of the body: nothing else will come
      idle = setTimeout(finish, list.length === 0 ? 60 : probe ? 120 : 8);
      if (list.length === 0 || !probe) return;
      if (!probed) { probed = true; socket.write(PROBE); }
      else if (served.includes('PROBE')) { clearTimeout(idle); idle = setTimeout(finish, 3); }
    };
    socket.on('data', (d) => { data = Buffer.concat([data, d as Buffer]); next(); });
    socket.on('error', finish);
    socket.on('close', finish);
    socket.on('connect', async () => {
      const step = split > 0 ? Math.max(split, Math.ceil(bytes.length / 100)) : bytes.length;
      for (let i = 0; i < bytes.length && !done && !socket.destroyed; i += step) {
        socket.write(bytes.subarray(i, i + step));
        if (gap > 0) await sleep(gap);
      }
      written = true;
      next();
    });
  });

/** The body that a handler gets from the same bytes when the server of the runtime runs without BareJS, and whether the hidden request runs there. */
const plainRead = async (t: Target, bytes: Buffer, split: number, gap: number): Promise<{ body: string | undefined; smuggled: boolean }> => {
  let body: string | undefined;
  let smuggled = false;
  const isMine = (url: string) => {
    const path = new URL(url, 'http://localhost').pathname;
    if (path === '/r/SMUGGLED') smuggled = true;
    return path === '/r/f';
  };
  let port: number;
  if (t.engine === 'bun') {
    const server = (globalThis as any).Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req: Request) { const text = await req.text(); if (isMine(req.url)) body = text; return new Response('ok'); }
    });
    t.cleanup(() => server.stop(true));
    port = server.port;
  } else if (t.engine === 'uws') {
    const uws = createRequire(join(process.cwd(), 'index.js'))('uWebSockets.js');
    port = await new Promise<number>((resolve) => {
      const app = uws.App().any('/*', (res: any, req: any) => {
        const url = req.getUrl();
        const parts: Buffer[] = [];
        res.onAborted(() => {});
        res.onData((part: ArrayBuffer, isLast: boolean) => {
          parts.push(Buffer.from(part.slice(0)));
          if (!isLast) return;
          if (isMine(url)) body = new TextDecoder().decode(Buffer.concat(parts));
          res.end('ok');
        });
      });
      t.cleanup(() => app.close());
      app.listen('127.0.0.1', 0, (socket: any) => resolve(uws.us_socket_local_port(socket)));
    });
  } else {
    const server = createServer(async (req, res) => {
      const parts: Buffer[] = [];
      try { for await (const part of req) parts.push(part as Buffer); } catch { return; }
      if (isMine(req.url!)) body = new TextDecoder().decode(Buffer.concat(parts));
      res.end('ok');
    });
    t.cleanup(() => { server.closeAllConnections(); server.close(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  }
  // With a probe, so that a hidden request has the time to run
  await attack(port, bytes, split, gap, true, []);
  await sleep(2);
  return { body, smuggled };
};

const frame = async (c: Case, f: Framing, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const app = new BareJS();
  const served: string[] = [];
  let got: string | undefined;
  app.all('/r/:id', (ctx: any) => {
    served.push(ctx.params.id);
    if (ctx.params.id !== 'f' || !f.read) return new Response('ok');
    return ctx.req.text().then((body: string) => { got = body; return new Response('ok'); });
  });
  const port = await t.serve(app);
  const { head, payload } = wire(f);
  const bytes = Buffer.from(head + payload);
  // Excluded: plain uWebSockets.js (20.44 to 20.72) takes a lone LF after a chunk size, and BareJS never sees those bytes
  const x = read9112(bytes, t.engine === 'uws');
  const a = await attack(port, bytes, Math.min(c.split, 100), Math.min(c.gap, 2), x.kind !== 'incomplete' && x.kind !== 'none', served);
  // The handler of a refused message may still be settling
  await sleep(2);
  const sent = { head, payload: payload.slice(0, 300), rfc: x.kind, status: a.status, served, got: got?.slice(0, 200) };
  /** For a message that BareJS cannot see in full: true when the server of the runtime reads the same without BareJS. */
  const isRuntime = async (): Promise<boolean> => {
    const plain = await plainRead(t, bytes, Math.min(c.split, 100), Math.min(c.gap, 2));
    return plain.body !== undefined && (got === undefined || plain.body === got) && (plain.smuggled || !served.includes('SMUGGLED'));
  };
  // Excluded: plain uWebSockets.js, also 20.72, takes every last coding that ends in "chunked" ("xchunked", "chunked, chunked") as chunked, and frames it right.
  // It reads only the first of several Transfer-Encoding lines. With a Content-Length it refuses all of these.
  const looksChunked = t.engine === 'uws' && /transfer-encoding[^\n]*chunked[ \t]*\r?\n/i.test(head) && !/^content-length/im.test(head);
  if (x.kind === 'invalid' && x.coding && looksChunked) return ['framing:uws-coding'];
  // uWebSockets.js trims bytes above 0x7f, so a length of only those is an empty one. No proxy forwards that.
  if (x.kind === 'invalid' && t.engine === 'uws' && /^content-length:[^\r\n]*[^\x00-\x7f]/im.test(head)) return ['framing:uws-length'];
  if (served.includes('SMUGGLED') && x.kind !== 'none' && !nextIsHidden(x) && !(await isRuntime())) fail('http: a second request hidden in a body runs a handler', sent);
  // Excluded: node:http of Deno runs the handler, without a body, for an empty `Transfer-Encoding`, and then answers 400
  if (x.kind === 'invalid' && x.coding && !(t.engine === 'deno' && got === '' && a.status === 400) && (got !== undefined || (a.status < 400 && served.includes('PROBE') && served.includes('f'))) && !(await isRuntime())) fail('http: a Transfer-Encoding that does not end in one chunked is accepted', sent);
  if (got !== undefined && x.kind !== 'none' && !(x.kind === 'invalid' && x.coding)) {
    const want = x.kind === 'ok' ? new TextDecoder().decode(x.body) : undefined;
    // uWebSockets.js and Bun run the handler when they have the body, before the end of the trailers
    const early = 'known' in x && x.known !== undefined && got === new TextDecoder().decode(x.known);
    if (got !== want && !early) {
      if (await isRuntime()) return ['framing:runtime'];
      fail('http: handler reads a body cut at another length than RFC 9112 gives', sent);
    }
  }
  if (served.includes('PROBE') && served.includes('f') && a.status < 400) {
    if (x.kind === 'invalid' && !(await isRuntime())) fail('http: a request with an ambiguous length is served and the connection stays open', sent);
    if (x.kind === 'ok' && x.close) fail('http: the connection stays open after Content-Length together with Transfer-Encoding', sent);
  }
  const ok = await exchange(port, [rawRequest('GET', '/none')], ['GET']);
  if (ok.list[0]?.status !== 404) fail('http: server stops answering', { status: ok.list[0]?.status });
  return [`framing:${x.kind}:${a.status}:${Math.min(a.answers, 3)}:${f.read}:${served.join()}`];
};

const CL = 'Content-Length';
const TE = 'Transfer-Encoding';
const line = (h: string, v: string, c = ': ', e = '\r\n'): Line => ({ h, c, v, e });
const plainChunk: Chunked = { inside: true, size: '{n}', ext: '', e1: '\r\n', e2: '\r\n', last: '0', trail: '' };
const framed = (head: Line[], chunked: Chunked | null = null, read = false, pre = 'a=1&'): Case => ({ reqs: [], gap: 0, split: 0, cut: 0, framing: { head, pre, chunked, read } });

const genFraming = (r: Rng): Framing => {
  const chunked: Chunked | null = r.bool(0.35) ? {
    inside: r.bool(0.6), size: r.pick(['{n}', '{n}', '{n}', '0x{n}', '+{n}', '-{n}', ' {n}', '{n} ', '000{n}', '{n}g', '10000000000000000{n}', 'ffffffff', '{n}_0', '']),
    ext: r.pick(['', '', ';a', ';a=b', ';a="b;c"', '; a = b', ';', ';a="', ';a\nb', ' x', ';a="\r\n"', ';\0']),
    e1: r.pick(['\r\n', '\r\n', '\r\n', '\n', '\r', '\r\r\n']), e2: r.pick(['\r\n', '\r\n', '\r\n', '\n', '', 'xx\r\n', '\r']),
    last: r.pick(['0', '0', '00', '0;a', '0x0', '+0', '-0', ' 0', '0 ']), trail: r.pick(['', '', 'X-T: 1\r\n', 'Content-Length: 0\r\n', 'bad\r\n'])
  } : null;
  const value = () => r.pick(['{all}', '{all}', '{pre}', '{pre}', '0', '{all}, {all}', '{all}, {pre}', '{pre}, {all}', '{all},{pre}', '{pre},{all}', '{pre} {all}', '+{pre}', '-{pre}', '0x{pre}', '{hex}', '{pre}a', ' {pre} ', '\t{pre}', '{pre}\t', '', '000{pre}', '000{all}', '{pre}.0', '{pre}e0', '{pre};', '{all},', ',{pre}', '99999999999999999999', '4294967296{pre}', '18446744073709551616', `${r.int(0, 60)}`]);
  const coding = () => r.pick(['chunked', 'chunked', 'Chunked', 'CHUNKED', 'identity', 'chunked, identity', 'identity, chunked', 'xchunked', 'chunked, chunked', 'gzip, chunked', 'chunked, gzip', ', chunked', 'chunked,', 'chunked;q=1', '"chunked"', '\tchunked', 'chunked\x0b', '\x0cchunked', 'chunk', '']);
  const odd = (name: string): string => r.pick([name, name, name, name, name.toLowerCase(), name.toUpperCase(), ` ${name}`, `\t${name}`, name.replace('-', ' '), name.replace('-', '_'), `${name} `]);
  const one = (name: string, v: string) => line(odd(name), v, r.pick([': ', ': ', ': ', ':', ' : ', '\t: ', ':\t', ':\r\n ']), r.pick(['\r\n', '\r\n', '\r\n', '\r\n', '\n', '\r', '\r\n ']));
  const head = Array.from({ length: r.int(1, 3) }, () => (r.bool(chunked ? 0.45 : 0.1) ? one(TE, coding()) : one(CL, value())));
  if (chunked && !head.some((l) => /transfer/i.test(l.h))) head.splice(r.int(0, head.length), 0, r.bool(0.6) ? line(TE, 'chunked') : one(TE, coding()));
  if (r.bool(0.15)) head.splice(r.int(0, head.length), 0, line('X-A', r.pick(['1', '1\r\n Content-Length: 0', 'a\nContent-Length: {pre}', 'a\rContent-Length: {pre}'])));
  return { head, pre: r.pick(['', 'a=1&', 'a=1&', 'x'.repeat(3000) + '&', text(r) + '&']), chunked, read: r.bool() };
};

const area: Area<Case> = {
  id: 5, name: 'raw-http', title: 'Raw HTTP: pipelining, lengths and header injection', engines: ['http', 'bun', 'uws'],
  free: ['n', 'value', 'body', 'gap', 'split', 'cut', 'v', 'pre', 'size', 'ext', 'last', 'trail'],
  seeds: [
    { reqs: Object.keys(ANSWERS).filter((a) => a !== 'streamfail').map((answer) => ({ method: 'GET', answer, n: 5000, value: 'v', body: '', chunked: false, extra: [] })), gap: 0, split: 0, cut: 0 },
    { reqs: ['length', 'wronglength', 'streamlength'].flatMap((answer) => [{ method: 'GET', answer, n: 41, value: 'v', body: '', chunked: false, extra: [] }, { method: 'GET', answer: 'text', n: 0, value: 'v', body: '', chunked: false, extra: [] }]), gap: 0, split: 0, cut: 0 },
    { reqs: [{ method: 'POST', answer: 'text', n: 0, value: 'a\r\nX-Evil: 1', body: 'GET /x HTTP/1.1\r\n\r\n', chunked: true, extra: [] }, { method: 'HEAD', answer: 'big', n: 0, value: 'a', body: '', chunked: false, extra: [] }, { method: 'GET', answer: 'text', n: 0, value: 'a', body: '', chunked: false, extra: [] }], gap: 0, split: 3, cut: 0 },
    { reqs: [{ method: 'GET', answer: 'streamfail', n: 0, value: 'a', body: '', chunked: false, extra: [] }, { method: 'GET', answer: 'text', n: 0, value: 'a', body: '', chunked: false, extra: [] }], gap: 0, split: 0, cut: 0 },
    // Two different lengths, in both orders: uWebSockets.js 20.44 to 20.69 takes the first
    framed([line(CL, '{pre}'), line(CL, '{all}')]),
    framed([line(CL, '{all}'), line(CL.toLowerCase(), '{pre}')], null, true),
    framed([line(CL, '0'), line(CL, '{all}')], null, false, ''),
    framed([line(CL, '{all}'), line(CL, '{all}')], null, true),
    ...['{all}, {all}', '{pre},{all}', '{pre}, {all}', '+{pre}', '0x{pre}', '{hex}', ' {pre} ', '', '000{all}', '99999999999999999999', '-1'].map((v) => framed([line(CL, v)], null, true)),
    framed([line(CL, '{pre}'), line(TE, 'chunked')], plainChunk),
    framed([line(TE, 'chunked'), line(CL, '{all}')], { ...plainChunk, inside: false }, true),
    ...['chunked', 'chunked, identity', 'identity', 'xchunked', 'chunked, chunked'].map((v) => framed([line(TE, v)], plainChunk, true)),
    framed([line(TE, 'chunked'), line(TE, 'identity'), line(CL, '{pre}')], plainChunk),
    framed([line(TE, 'chunked', ' : ')], plainChunk, true),
    framed([line(TE, 'chunked', '\t: ')], plainChunk, true),
    framed([line(CL, '{all}', ' : ')], null, true),
    framed([line(CL.replace('-', ' '), '{all}')]),
    framed([line('X-A', '1'), line(' ' + CL, '{all}')]),
    framed([line(CL, '{all}', ': ', '\n')], null, true),
    framed([line(CL, '{pre}', ':\r\n ')], null, true),
    ...[{ size: '0x{n}' }, { size: '10000000000000000{n}' }, { ext: ';a="b"' }, { ext: ';a\nb' }, { e1: '\n' }, { e2: '' }, { last: '0;a', trail: 'X-T: 1\r\n' }].map((o) => framed([line(TE, 'chunked')], { ...plainChunk, ...o }, true)),
    framed([line(CL, '{all}')], null, true, '\ufeffa=1&')
  ],
  gen(r: Rng): Case {
    if (r.bool(0.5)) return { reqs: [], gap: r.pick([0, 0, 0, 1]), split: r.pick([0, 0, 0, 7, 40]), cut: 0, framing: genFraming(r) };
    return {
      reqs: Array.from({ length: r.int(1, 7) }, () => ({
        method: r.pick(['GET', 'GET', 'POST', 'HEAD', 'DELETE', 'PUT', 'OPTIONS', 'PATCH']), answer: r.pick(Object.keys(ANSWERS)), n: r.pick([0, 1, 5, 41, 5000, 70_000]),
        value: r.bool(0.3) ? r.pick(['a\r\nX-Evil: 1', 'a\nX-Evil: 1', 'a\rX-Evil: 1', 'a\r\n\r\nPWNED']) : text(r), body: r.bool(0.4) ? r.pick(['GET /r?x HTTP/1.1\r\nHost: a\r\n\r\n', '0\r\n\r\n', 'x'.repeat(70_000)]) : text(r), chunked: r.bool(),
        extra: Array.from({ length: r.int(0, 3) }, () => ({ name: r.pick(['Expect', 'Connection', 'X-A', 'Range', 'Upgrade', 'TE', 'Accept-Encoding', 'If-None-Match', 'Cookie', 'X-HTTP-Method-Override', 'Content-Type']), value: r.pick(['100-continue', 'keep-alive', 'bytes=0-1', 'h2c', 'trailers', 'gzip', '*', '"a"', 'DELETE', text(r)]) }))
      })),
      gap: r.pick([0, 0, 0, 1]), split: r.pick([0, 0, 1, 7, 100]), cut: r.bool(0.1) ? r.int(1, 200) : 0
    };
  },
  async run(c, t) {
    if (c.framing) return frame(c, c.framing, t);
    const { BareJS } = await t.lib();
    const app = new BareJS();
    const served: string[] = [];
    app.all('/r/:id', async (ctx: any) => {
      const { id } = ctx.params;
      served.push(id);
      const q = c.reqs[Number(id.slice(1))]!;
      // Only some handlers read the body: an unread one must not become the next request
      const got = q.n % 2 === 1 && !['GET', 'HEAD', 'OPTIONS'].includes(q.method) ? await ctx.req.text() : undefined;
      if (got !== undefined && got.replace(/^\ufeff+/, '') !== q.body.toWellFormed().replace(/^\ufeff+/, '')) served.push(`body of ${id} differs`);
      try { ctx.setHeader('x-value', q.value); } catch { ctx.setHeader('x-value', 'refused'); }
      try { ctx.setCookie('c', q.value); } catch {}
      return (ANSWERS[q.answer] ?? ANSWERS.text)!(id, Math.min(q.n, 300_000), q.value);
    });
    const port = await t.serve(app);
    const requests = c.reqs.map((q, i) => {
      const bodyless = q.method === 'GET' || q.method === 'HEAD' || q.method === 'OPTIONS';
      const body = Buffer.from(q.body.toWellFormed());
      const extra = q.extra.map((h): [string, string] => [h.name, headerSafe(h.value)]).filter(([k, v]) => !(k === 'Connection' && /close|upgrade/i.test(v)) && !(k === 'Upgrade') && !(k === 'Expect' && (bodyless || v !== '100-continue')));
      if (bodyless) return rawRequest(q.method, `/r/q${i}`, extra);
      if (!q.chunked) return rawRequest(q.method, `/r/q${i}`, extra, body);
      return Buffer.concat([rawRequest(q.method, `/r/q${i}`, [...extra, ['Transfer-Encoding', 'chunked']]), body.length > 0 ? Buffer.concat([Buffer.from(body.length.toString(16) + '\r\n'), body, Buffer.from('\r\n')]) : Buffer.alloc(0), Buffer.from('0\r\n\r\n')]);
    });
    const all = Buffer.concat(requests);
    const alive = async () => {
      const ok = await exchange(port, [rawRequest('GET', '/none')], ['GET']);
      if (ok.list[0]?.status !== 404) fail('http: server stops answering', { status: ok.list[0]?.status });
    };
    if (c.cut > 0) {
      await new Promise<void>((done) => {
        const s = net.connect(port, '127.0.0.1', () => { s.write(all.subarray(0, c.cut)); setTimeout(() => { s.resetAndDestroy(); done(); }, 2); });
        s.on('error', () => done());
      });
      await sleep(4);
      await alive();
      return ['cut'];
    }
    const chunks: Buffer[] = [];
    const step = c.split > 0 ? Math.max(c.split, Math.ceil(all.length / 200)) : all.length;
    for (let i = 0; i < all.length; i += step) chunks.push(all.subarray(i, i + step));
    const x = await exchange(port, chunks, c.reqs.map((q) => q.method), { ms: 900 + chunks.length * 5 * c.gap, gap: c.gap, settle: 4 });
    const seen: string[] = [];
    if (/^x-evil:/im.test(x.data.toString('latin1'))) fail('http: header injected through a header or cookie value', { head: x.data.toString('latin1', 0, 400) });
    const bad = served.find((s) => s.includes('differs'));
    if (bad) fail('http: handler reads another body than was sent', bad);
    if (x.list.length > c.reqs.length) fail('http: more answers than requests', { sent: c.reqs.length, got: x.list.length });
    for (const [i, a] of x.list.entries()) {
      const q = c.reqs[i]!;
      seen.push(`${q.answer}:${a.status}:${q.method}:${a.complete}`);
      const body = a.body.toString('latin1');
      if (body.includes('HTTP/1.1 200') && !body.includes(`id=q${i}`)) fail('http: answer of another request', { i, body: body.slice(0, 200) });
      if (a.status === 200 && q.method !== 'HEAD' && body.length > 0 && !body.startsWith(`id=q${i}`.slice(0, body.length))) fail('http: answer of another request', { i, body: body.slice(0, 200), answer: q.answer });
      if (!a.complete && !x.closed) fail('http: answer never ends', { i, answer: q.answer, method: q.method });
      if ((header(a, 'transfer-encoding') ?? '') !== '' && header(a, 'content-length') !== undefined) fail('http: answer has both Content-Length and Transfer-Encoding', { answer: q.answer, headers: a.headers });
      if (a.complete && q.answer === 'streamfail' && q.method !== 'HEAD' && header(a, 'transfer-encoding')) fail('http: a failed stream looks like a complete answer', { headers: a.headers });
    }
    if (x.rest.length > 0 && !x.closed) fail('http: bytes that are not an answer', x.rest.toString('latin1', 0, 200));
    // A server may close after an answer whose length it could not keep, never because of a normal one
    const last = c.reqs[x.list.length - 1];
    // uWebSockets.js and Bun close a connection that sends the next request before an asynchronous answer is ready
    // A failed or cut answer closes the connection, also when it belongs to a later request and an earlier answer is still being sent
    const breaks = x.closed && c.reqs.some((q) => ['wronglength', 'streamlength', 'length', 'streamfail'].includes(q.answer));
    if (x.list.length < c.reqs.length && !breaks && !(t.engine !== 'http' && x.closed) && !c.reqs.slice(0, x.list.length + 1).some((q) => ['wronglength', 'streamlength', 'length', 'streamfail', 'encoded'].includes(q.answer) || q.extra.length > 0 || q.body.length > 20_000)) fail('http: a request gets no answer', { got: x.list.length, sent: c.reqs.length, last });
    await alive();
    return seen;
  }
};
export default area;
