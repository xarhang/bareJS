/**
 * The gRPC client, gzip, health checking and reflection: a server and clients in one process. Each kind has a model of
 * what the app must see, and memory is measured while one side does not read.
 */
import http2 from 'node:http2';
import type { Rng } from '../../prng.ts';
import { gzipSync } from 'node:zlib';
import { fail, sleep, text, type Area, type Target } from '../core.ts';

type Gzip = 'none' | 'gzip';
type Leave = 'read' | 'break' | 'throw' | 'abort' | 'pause';
interface HealthOp { op: 'set' | 'clear' | 'shutdown' | 'resume' | 'restart' | 'second'; name: string; to: number }
interface Part { flag: number; body: number[]; claim: number }
type Case =
  | { kind: 'down'; gzip: Gzip; count: number; size: number; reads: number; leave: Leave; calls: number }
  | { kind: 'up'; gzip: Gzip; count: number; size: number; answer: 'all' | 'early' | 'late' | 'fail'; input: 'ok' | 'throw' }
  | { kind: 'flood'; size: number; streams: number; each: number; room: number; cut: number; tail: boolean }
  | { kind: 'answer'; call: 'unary' | 'stream'; http: number; type: string; encoding: string; parts: Part[]; status: string; end: 'trailers' | 'none' | 'reset' | 'cut' | 'hang'; code: number }
  | { kind: 'life'; steps: Array<{ does: 'call' | 'hang' | 'instant' | 'restart' | 'abort' }>; close: number }
  | { kind: 'meta'; metas: Array<{ name: string; value: string }>; perCall: boolean }
  | { kind: 'health'; start: Array<{ name: string; to: number }>; hops: HealthOp[] }
  | { kind: 'reflect'; asks: Array<{ by: 'list' | 'file' | 'symbol' | 'extension' | 'none'; name: string }>; alpha: boolean }
  | { kind: 'timeout'; ms: number; header: string };

const MB = 1024 * 1024;
const empty = new Uint8Array();
const OK_HEADERS = { ':status': 200, 'content-type': 'application/grpc' };
const isBun = typeof (globalThis as any).Bun !== 'undefined';

/** Buffers and native memory that are in use. What is garbage does not count. */
const used = async (): Promise<number> => {
  const free = () => (isBun ? (globalThis as any).Bun.gc(true) : (globalThis as any).gc?.());
  free();
  await sleep(1);
  free();
  const m = process.memoryUsage();
  return m.arrayBuffers + m.external;
};
const until = async (done: () => boolean, ms: number): Promise<boolean> => {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(5)) if (done()) return true;
  return done();
};
/** The result of a call, or `late` when it has none in time. */
const settle = async <T>(p: Promise<T>, ms: number): Promise<{ value?: T; error?: any; late?: boolean }> => {
  let timer: any;
  try {
    return await Promise.race([
      p.then((value) => ({ value }), (error) => ({ error: error ?? new Error('threw nothing') })),
      new Promise<{ late: boolean }>((r) => { timer = setTimeout(() => r({ late: true }), ms); })
    ]);
  } finally { clearTimeout(timer); }
};
const load = async (t: Target) => {
  const g = await t.lib('grpc');
  const Msg = g.proto.message({ data: g.proto.bytes(1), num: g.proto.int32(2) }, 'Msg');
  const listen = async (services: any[], options: any = {}, port = 0) => {
    const server = g.createGrpcServer(options);
    for (const s of services) server.service(s.name, s.methods);
    const handle = await server.listen(port, { host: '127.0.0.1' });
    t.cleanup(() => handle.stop(0));
    return handle;
  };
  const connect = (port: number, service: any, options: any = {}) => {
    const client = g.createGrpcClient(`http://127.0.0.1:${port}`, service, options);
    t.cleanup(() => client.close(0));
    return client;
  };
  return { g, Msg, listen, connect };
};
/** Every failed call is a GrpcError with a status that means "failed". */
const isGrpcError = (g: any, e: any): boolean => e instanceof g.GrpcError && Number.isInteger(e.status) && e.status >= 1 && e.status <= 16;

// ---- streams from the server: the app may read slowly, stop, or leave

const runDown = async (c: Extract<Case, { kind: 'down' }>, t: Target): Promise<string[]> => {
  const { g, Msg, listen, connect } = await load(t);
  const size = Math.min(c.size, MB);
  const count = Math.max(1, Math.min(c.count, 20_000, Math.ceil((64 * MB) / (size + 1))));
  const data = new Uint8Array(size);
  let sent = 0;
  let ended = 0;
  const svc = g.defineService('f.Down', {
    Down: { kind: 'server-stream', request: Msg, response: Msg, async *handler(req: any) { try { for (let num = 0; num < req.num; num++) { sent++; yield { data, num }; } } finally { ended++; } } },
    Ping: { request: Msg, response: Msg, handler: (r: any) => r }
  });
  const handle = await listen([svc], { compression: c.gzip });
  const client = connect(handle.port, svc, { compression: c.gzip });
  await client.Ping({ data: empty, num: 1 });
  const before = await used();
  const calls = Math.max(1, Math.min(c.calls, 4));
  const one = async (): Promise<void> => {
    const stop = new AbortController();
    const mine = new Error('of the app');
    let n = 0;
    const reads = Math.min(c.reads, count);
    const loop = async () => {
      for await (const m of client.Down({ data: empty, num: count }, { signal: stop.signal })) {
        if (m.num !== n || m.data.length !== size) fail('grpc client: a stream loses or changes messages', { expected: n, got: m.num, size: m.data.length });
        n++;
        if (n !== reads || c.leave === 'read') continue;
        if (c.leave === 'break') break;
        if (c.leave === 'throw') throw mine;
        if (c.leave === 'abort') { stop.abort(); continue; }
        await sleep(250);
        let kept = (await used()) - before;
        // The windows of HTTP/2, 16 messages for the app, and what is on its way, for each call
        const most = 12 * MB + calls * (2 * MB + 20 * size);
        // Until the server is done with the messages that it packs now
        for (let i = 0; i < 10 && kept > most; i++) { await sleep(200); kept = (await used()) - before; }
        if (kept > most) fail('grpc client: a stream that the app does not read fills the memory', `${Math.round(kept / MB)} MB for ${calls} calls with messages of ${size} bytes, ${sent} sent, ${n} read`);
        const ping = await settle(client.Ping({ data: empty, num: 7 }) as Promise<any>, 3000);
        if (ping.value?.num !== 7) fail('grpc client: a slow stream holds up other calls', String(ping.error ?? 'no answer'));
      }
    };
    const r = await settle(loop(), 12_000);
    if (r.error?.rule) throw r.error;
    if (r.late) fail('grpc client: a stream does not end', { read: n, count });
    const cut = reads >= 1 && reads < count;
    if (c.leave === 'throw' && reads >= 1) { if (r.error !== mine) fail('grpc client: the error of the app is lost', String(r.error)); }
    else if (c.leave === 'abort' && cut) { if (r.error?.status !== g.GrpcStatus.CANCELLED) fail('grpc client: an aborted stream does not say CANCELLED', String(r.error)); }
    else if (c.leave !== 'abort' && r.error) fail('grpc client: a good stream fails', String(r.error));
    else if ((c.leave === 'read' || c.leave === 'pause') && n !== count) fail('grpc client: a stream loses or changes messages', { read: n, count });
  };
  await Promise.all(Array.from({ length: calls }, one));
  // Packed, all of it can fit into the windows of HTTP/2 before the app leaves
  const wasted = c.gzip === 'none' && c.leave !== 'read' && c.leave !== 'pause' && Math.min(c.reads, count) >= 1 && sent === calls * count && (count - c.reads) * size > 12 * MB;
  if (wasted || !(await until(() => ended === calls, 2000))) fail('grpc client: the server works on after the app has left', { leave: c.leave, sent, count, ended, calls });
  return [`down:${c.leave}:${c.gzip}`];
};

// ---- streams to the server

const runUp = async (c: Extract<Case, { kind: 'up' }>, t: Target): Promise<string[]> => {
  const { g, Msg, listen, connect } = await load(t);
  const size = Math.min(c.size, MB);
  const count = Math.max(1, Math.min(c.count, 5000, Math.ceil((64 * MB) / (size + 1))));
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  t.cleanup(open);
  let got = 0;
  const svc = g.defineService('f.Up', {
    Up: {
      kind: 'client-stream', request: Msg, response: Msg,
      async handler(input: AsyncIterable<any>) {
        if (c.answer === 'early') return { data: empty, num: -1 };
        if (c.answer === 'fail') throw new g.GrpcError(g.GrpcStatus.ABORTED, 'no');
        if (c.answer === 'late') await gate;
        for await (const m of input) { if (m.num !== got || m.data.length !== size) return { data: empty, num: -2 }; got++; }
        return { data: empty, num: got };
      }
    }
  });
  const handle = await listen([svc], { compression: c.gzip });
  const client = connect(handle.port, svc, { compression: c.gzip });
  const data = new Uint8Array(size);
  const mine = new Error('of the app');
  let made = 0;
  const input = async function* () {
    for (let num = 0; num < count; num++) { made++; yield { data, num }; }
    if (c.input === 'throw') throw mine;
  };
  const before = await used();
  const call = settle(client.Up(input()) as Promise<any>, 12_000);
  if (c.answer === 'late') {
    await sleep(250);
    const kept = (await used()) - before;
    if (kept > 16 * MB + 20 * size) fail('grpc: an upload that the server does not read fills the memory', `${Math.round(kept / MB)} MB with messages of ${size} bytes, ${made} of ${count} made`);
    open();
  }
  const r = await call;
  if (r.late) fail('grpc client: an upload does not end', { made, count, got });
  if (c.answer === 'fail') { if (!r.error || (r.error !== mine && r.error.status !== g.GrpcStatus.ABORTED)) fail('grpc client: the status of a refused upload is lost', String(r.error ?? r.value?.num)); }
  else if (c.answer === 'early') { if (r.error ? r.error !== mine : r.value.num !== -1) fail('grpc client: an early answer to an upload is lost', String(r.error ?? r.value.num)); }
  else if (c.input === 'throw') { if (r.error !== mine) fail('grpc client: the error of the input is lost', String(r.error ?? r.value?.num)); }
  else if (r.value?.num !== count) fail('grpc client: an upload loses or changes messages', { count, error: String(r.error), num: r.value?.num });
  return [`up:${c.answer}:${c.input}:${c.gzip}`];
};

// ---- small packed messages that become large

const runFlood = async (c: Extract<Case, { kind: 'flood' }>, t: Target): Promise<string[]> => {
  const { g, Msg, listen } = await load(t);
  const size = Math.max(1000, Math.min(c.size, 2 * MB));
  const streams = Math.max(1, Math.min(c.streams, 60));
  const each = Math.max(1, Math.min(c.each, 20, Math.ceil((256 * MB) / size / streams)));
  const room = Math.max(64 * 1024, Math.min(c.room, 4 * MB));
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  t.cleanup(open);
  const svc = g.defineService('f.Flood', {
    Up: { kind: 'client-stream', request: Msg, response: Msg, async handler(input: AsyncIterable<any>) { await gate; let num = 0; for await (const m of input) if (m.num === num) num++; return { data: empty, num }; } }
  });
  const handle = await listen([svc], { compression: 'gzip', maxMessageBytes: size + 64, maxSessionMemory: room });
  const client = http2.connect(`http://127.0.0.1:${handle.port}`);
  client.on('error', () => {});
  t.cleanup(() => client.destroy());
  await new Promise<void>((r) => client.once('remoteSettings', () => r()));
  const total = each + (c.tail ? 1 : 0);
  const bytes = Buffer.concat(Array.from({ length: total }, (_, num) => {
    const m = Msg.encode({ data: num < each ? new Uint8Array(size) : empty, num });
    return Buffer.from(num < each ? g.frameGrpcMessage(gzipSync(m), true) : g.frameGrpcMessage(m));
  }));
  const before = await used();
  const replies = Array.from({ length: streams }, () => new Promise<number>((done) => {
    const req = client.request({ ':method': 'POST', ':path': '/f.Flood/Up', 'content-type': 'application/grpc', te: 'trailers', 'grpc-encoding': 'gzip' });
    const chunks: Buffer[] = [];
    req.on('error', () => done(-1));
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => { const all = Buffer.concat(chunks); done(all.length > 5 ? Msg.decode(all.subarray(5)).num : -1); });
    const cut = Math.max(1, Math.min(c.cut, bytes.length));
    req.write(bytes.subarray(0, cut));
    req.end(bytes.subarray(cut));
  }));
  await sleep(200 + streams * 5);
  const kept = (await used()) - before;
  const limit = room + 3 * size + 3 * streams * bytes.length + 16 * MB;
  if (kept > limit) fail('grpc: packed messages take more memory than maxSessionMemory allows', `${Math.round(kept / MB)} MB with maxSessionMemory ${room}, after ${streams} streams of ${bytes.length} bytes`);
  open();
  const r = await settle(Promise.all(replies), 12_000);
  if (r.late) fail('grpc: packed messages that waited for room are never delivered', { streams, each, size, room });
  if (r.value!.some((n) => n !== total)) fail('grpc: packed messages that waited for room are lost', { got: r.value, total });
  return [kept > limit / 2 ? 'flood:much' : 'flood:little'];
};

// ---- answers of a strange server or a proxy

const runAnswer = async (c: Extract<Case, { kind: 'answer' }>, t: Target): Promise<string[]> => {
  const { g, Msg, connect } = await load(t);
  const svc = g.defineService('f.Answer', { unary: { request: Msg, response: Msg, handler: (r: any) => r }, stream: { kind: 'server-stream', request: Msg, response: Msg, async *handler() {} } });
  const http = Math.max(200, Math.min(Number.isInteger(c.http) ? c.http : 200, 599));
  const plain = (s: string) => s.replace(/[^\x20-\x7e]/g, '').trim();
  const status = plain(c.status);
  const parts = c.parts.slice(0, 6).map((p) => {
    const body = Buffer.from(p.body.map((b) => b & 255));
    const head = Buffer.alloc(5);
    head[0] = p.flag & 255;
    head.writeUInt32BE(Math.max(0, body.length + p.claim) >>> 0, 1);
    return Buffer.concat([head, body]);
  });
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (s) => { sessions.add(s); s.on('error', () => {}); });
  server.on('stream', (s) => {
    s.on('error', () => {});
    s.resume();
    const trailers = c.end === 'trailers';
    s.respond({ ...OK_HEADERS, ':status': http, 'content-type': plain(c.type) || 'application/grpc', ...(plain(c.encoding) ? { 'grpc-encoding': plain(c.encoding) } : {}) }, { waitForTrailers: trailers });
    if (trailers) s.on('wantTrailers', () => s.sendTrailers(status ? { 'grpc-status': status } : { 'x-none': '1' }));
    const all = Buffer.concat(parts);
    if (trailers || c.end === 'none') s.end(all);
    else { s.write(all.length ? all : Buffer.alloc(0)); if (c.end !== 'hang') setTimeout(() => (c.end === 'reset' ? s.close(c.code & 15) : s.session?.destroy()), 10); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.cleanup(() => { for (const s of sessions) s.destroy(); server.close(); });
  const client = connect((server.address() as any).port, svc);
  let n = 0;
  const msg = { data: empty, num: 1 };
  const options = c.end === 'hang' ? { timeoutMs: 300 } : {};
  const r = await settle<any>(c.call === 'unary' ? client.unary(msg, options) : (async () => { for await (const _ of client.stream(msg, options)) n++; })(), 2500);
  if (r.late) fail('grpc client: a broken answer leaves the call open', { end: c.end, http });
  if (r.error && !isGrpcError(g, r.error)) fail('grpc client: a broken answer gives an error that is no GrpcError', `${r.error?.name}: ${r.error?.message}`);
  const whole = parts.every((p) => p.readUInt32BE(1) === p.length - 5);
  const encoding = plain(c.encoding).toLowerCase();
  const known = http === 200 && ['', 'identity', 'gzip'].includes(encoding);
  // A grpc-status counts more than the HTTP status, so 400 with grpc-status 0 may be either
  const good = c.end === 'trailers' && Number(status) === 0 && status !== '' && (whole || http !== 200);
  if (!r.error && !good) fail('grpc client: a broken answer counts as a good one', { end: c.end, http, status, whole });
  if (!r.error && http === 200 && c.call === 'stream' && n !== parts.length) fail('grpc client: messages are missing without an error', { got: n, sent: parts.length });
  if (c.end === 'hang' && known && parts.length === 0 && r.error?.status !== g.GrpcStatus.DEADLINE_EXCEEDED) fail('grpc client: a call past its time does not say DEADLINE_EXCEEDED', String(r.error));
  if (c.end === 'trailers' && known && parts.length === 0 && /^(?:[1-9]|1[0-6])$/.test(status) && r.error?.status !== Number(status)) fail('grpc client: the status of the server is lost', { status, got: String(r.error?.status) });
  return [`answer:${c.end}:${r.error ? r.error.status : 'ok'}`];
};

// ---- one client over the life of a server

const runLife = async (c: Extract<Case, { kind: 'life' }>, t: Target): Promise<string[]> => {
  const { g, Msg, listen, connect } = await load(t);
  const svc = g.defineService('f.Life', { Ping: { request: Msg, response: Msg, handler: (r: any) => r }, Hang: { request: Msg, response: Msg, handler: () => new Promise(() => {}) } });
  let handle = await listen([svc]);
  const port = handle.port;
  const client = connect(port, svc);
  const hanging: Array<{ r: Promise<any>; cut: boolean }> = [];
  let num = 0;
  for (const s of c.steps.slice(0, 10)) {
    num++;
    if (s.does === 'call') {
      const r = await settle<any>(client.Ping({ data: empty, num }), 3000);
      if (r.value?.num !== num) fail('grpc client: a call after a new start of the server fails', String(r.error ?? 'no answer'));
    } else if (s.does === 'hang') hanging.push({ r: settle(client.Hang({ data: empty, num }), 9000), cut: false });
    else if (s.does === 'instant') {
      const r = await settle<any>(client.Hang({ data: empty, num }, { timeoutMs: 1e-6 }), 1500);
      if (r.error?.status !== g.GrpcStatus.DEADLINE_EXCEEDED) fail('grpc client: a call past its time does not say DEADLINE_EXCEEDED', r.late ? 'no end' : String(r.error));
    } else if (s.does === 'abort') {
      const stop = new AbortController();
      const r = settle<any>(client.Hang({ data: empty, num }, { signal: stop.signal }), 1500);
      stop.abort();
      if ((await r).error?.status !== g.GrpcStatus.CANCELLED) fail('grpc client: an aborted call does not say CANCELLED', String((await r).error));
    } else {
      await handle.stop(0);
      for (const h of hanging) h.cut = true;
      await sleep(30);
      handle = await listen([svc], {}, port);
    }
  }
  await sleep(20);
  const wait = Math.max(0, Math.min(c.close, 300));
  const at = performance.now();
  if ((await settle(client.close(wait), wait + 2000)).late) fail('grpc client: close() does not end while a call is open', { wait, open: hanging.length });
  if (performance.now() - at > wait + 1500) fail('grpc client: close() takes longer than its time', { wait });
  for (const h of hanging) {
    const r = await settle(h.r, 1000);
    const e = (r.value as any)?.error;
    if (r.late || !isGrpcError(g, e)) fail('grpc client: a call stays open after its server or client has gone', { cut: h.cut, error: String(e) });
  }
  if (!isGrpcError(g, (await settle<any>(client.Ping({ data: empty, num: 1 }), 1500)).error)) fail('grpc client: a closed client still calls', {});
  return [`life:${hanging.length > 0}:${c.steps.some((s) => s.does === 'restart')}`];
};

// ---- metadata

const runMeta = async (c: Extract<Case, { kind: 'meta' }>, t: Target): Promise<string[]> => {
  const { g, Msg, listen, connect } = await load(t);
  let seen: Record<string, any> = {};
  const svc = g.defineService('f.Meta', { Ping: { request: Msg, response: Msg, handler: (r: any, ctx: any) => { seen = { ...ctx.metadata }; return r; } } });
  const handle = await listen([svc]);
  const usual = connect(handle.port, svc);
  await usual.Ping({ data: empty, num: 1 });
  const normal = seen;
  seen = {};
  const metadata: Record<string, string> = Object.create(null);
  for (const m of c.metas.slice(0, 6)) metadata[m.name] = m.value;
  const client = connect(handle.port, svc, c.perCall ? {} : { metadata });
  const r = await settle<any>(client.Ping({ data: empty, num: 5 }, c.perCall ? { metadata } : {}), 3000);
  if (r.value?.num !== 5) fail('grpc client: metadata breaks the call', String(r.error ?? 'no answer'));
  const given = new Map<string, string[]>();
  for (const [k, v] of Object.entries(metadata)) given.set(k.toLowerCase(), [...(given.get(k.toLowerCase()) ?? []), v]);
  for (const [k, v] of Object.entries(seen)) {
    if (k in normal) { if (String(v) !== String(normal[k])) fail('grpc client: metadata changes a header of the protocol', { name: k, value: v, usual: normal[k] }); continue; }
    if (!given.get(k)?.some((x) => x.trim() === String(v).trim())) fail('grpc client: the server gets metadata that nobody sent', { name: k, value: v });
  }
  for (const [k, vs] of given) if (/^x-[a-c]$/.test(k) && vs.length === 1 && /^[\x21-\x7e]+$/.test(vs[0]!) && seen[k] !== vs[0]) fail('grpc client: metadata is lost', { name: k, value: vs[0], got: seen[k] });
  return [`meta:${Object.keys(seen).length - Object.keys(normal).length}`];
};

// ---- health checking, compared with a map

const SERVICES = ['', 'f.A', 'f.B', 'ລາວ'];
const runHealth = async (c: Extract<Case, { kind: 'health' }>, t: Target): Promise<string[]> => {
  const { g, listen, connect } = await load(t);
  const { SERVING, NOT_SERVING, SERVICE_UNKNOWN } = g.GrpcHealthStatus;
  const fix = (to: number) => Math.abs(Math.trunc(to) || 0) % 3;
  // Protobuf text cannot hold half of a surrogate pair
  for (const o of [...c.start, ...c.hops]) o.name = o.name.toWellFormed();
  const start = c.start.filter((s) => s.name !== '').slice(0, 5);
  const health = g.createGrpcHealth({ services: Object.fromEntries(start.map((s) => [s.name, fix(s.to)])) });
  const model = new Map<string, number>([['', SERVING], ...start.map((s): [string, number] => [s.name, fix(s.to)])]);
  let down = false;
  const server = g.createGrpcServer({ health });
  const open = async () => { const h = await server.listen(0, { host: '127.0.0.1' }); t.cleanup(() => h.stop(0)); return h; };
  let handle = await open();
  let client = connect(handle.port, health);
  const now = (name: string): number | undefined => (model.has(name) ? (down ? NOT_SERVING : model.get(name)) : undefined);
  // What a watcher sees last must be the status at the end
  const watched = [...new Set([...SERVICES.slice(0, 2), ...start.map((s) => s.name)])].slice(0, 4);
  const stop = new AbortController();
  t.cleanup(() => stop.abort());
  const last = new Map<string, number>();
  for (const name of watched) void (async () => { for await (const m of health.methods.Watch.handler({ service: name }, { signal: stop.signal })) { last.set(name, m.status); await sleep(1); } })().catch(() => {});
  const check = async (after: string) => {
    for (const name of new Set([...SERVICES, ...model.keys()])) {
      const r = await settle<any>(client.Check({ service: name }), 3000);
      const got = r.error ? (r.error.status === g.GrpcStatus.NOT_FOUND ? undefined : `error ${r.error}`) : r.late ? 'no answer' : r.value.status;
      if (got !== now(name)) fail(`grpc health: wrong status after ${after}`, { name, got: String(got), expected: String(now(name)) });
    }
    const r = await settle<any>(client.List({}), 3000);
    const list = Object.entries(r.value?.statuses ?? {}).map(([k, v]: any) => `${k}=${v.status}`).sort().join();
    const expected = [...model.keys()].map((k) => `${k}=${now(k)}`).sort().join();
    if (list !== expected) fail('grpc health: List does not agree with Check', { list, expected, error: String(r.error) });
  };
  await check('the start');
  for (const o of c.hops.slice(0, 8)) {
    if (o.op === 'set') { health.setStatus(o.name, fix(o.to)); if (!down) model.set(o.name, fix(o.to)); }
    else if (o.op === 'clear') { health.clearStatus(o.name); model.delete(o.name); }
    else if (o.op === 'shutdown') { health.shutdown(); down = true; }
    else if (o.op === 'resume') { health.resume(); down = false; }
    else if (o.op === 'restart') { await handle.stop(0); handle = await open(); client = connect(handle.port, health); down = false; }
    else { const other = await open(); await other.stop(0); }
    await check(o.op === 'second' ? 'the stop of one of two listeners' : o.op);
  }
  const right = () => watched.every((name) => last.get(name) === (now(name) ?? SERVICE_UNKNOWN));
  // A service that nobody set has no status of its own during a shutdown
  if (!down && !(await until(right, 1000))) fail('grpc health: Watch does not give the newest status', { got: [...last], expected: watched.map((n) => [n, now(n) ?? SERVICE_UNKNOWN]) });
  return [`health:${down}`, ...new Set(c.hops.map((o) => `health:${o.op}`))];
};

// ---- reflection

const runReflect = async (c: Extract<Case, { kind: 'reflect' }>, t: Target): Promise<string[]> => {
  const { g, Msg, listen, connect } = await load(t);
  const Api = g.defineService('f.Api', { Get: { request: Msg, response: Msg, handler: (r: any) => r } });
  const reflection = g.createGrpcReflection([Api], { version: c.alpha ? 'v1alpha' : 'v1' });
  const handle = await listen([Api, reflection]);
  const client = connect(handle.port, reflection);
  const field = { list: 'list_services', file: 'file_by_filename', symbol: 'file_containing_symbol', extension: 'all_extension_numbers_of_type' } as const;
  const asks = c.asks.slice(0, 8);
  const answers: any[] = [];
  const r = await settle((async () => { for await (const a of client.ServerReflectionInfo(asks.map((a) => (a.by === 'none' ? {} : { [field[a.by]]: a.name })))) answers.push(a); })(), 4000);
  if (r.error || r.late || answers.length !== asks.length) fail('grpc reflection: a question has no answer', { asks: asks.length, answers: answers.length, error: String(r.error) });
  asks.forEach((a, i) => {
    const got = answers[i];
    const files = got.file_descriptor_response?.file_descriptor_proto;
    if (a.by === 'list' && !got.list_services_response?.service?.some((s: any) => s.name === 'f.Api')) fail('grpc reflection: a service is not in the list', got);
    if (a.by === 'symbol') {
      const known = /^\.?f\.(?:Api(?:\.Get)?|Msg)$/.test(a.name);
      if (known !== (files?.length > 0)) fail('grpc reflection: a wrong answer for a symbol', { name: a.name, known, error: got.error_response });
      if (known && !Buffer.from(files[0]).includes('Api')) fail('grpc reflection: the descriptor does not have the service', { name: a.name });
    }
    if (a.by === 'none' && got.error_response?.error_code !== g.GrpcStatus.INVALID_ARGUMENT) fail('grpc reflection: an empty question is not refused', got);
  });
  return asks.map((a) => `reflect:${a.by}`);
};

const runTimeout = async (c: Extract<Case, { kind: 'timeout' }>, t: Target): Promise<string[]> => {
  const { g } = await load(t);
  const written = g.formatGrpcTimeout(c.ms);
  if (!/^\d{1,8}[HMSmun]$/.test(written)) fail('grpc: a time limit is written in a way that the protocol does not allow', { ms: c.ms, written });
  const back = g.parseGrpcTimeout(written);
  // Never shorter than asked, and at most one unit longer
  if (c.ms > 0 && c.ms < 3.5e14 && (back < Math.floor(c.ms) || back > Math.max(c.ms + 1, c.ms * 1.0001 + 3_600_000 * (c.ms > 5e12 ? 1 : 0)))) fail('grpc: a time limit changes on its way', { ms: c.ms, written, back });
  const read = g.parseGrpcTimeout(c.header);
  if ((read !== undefined) !== /^[0-9]{1,8}[HMSmun]$/.test(c.header)) fail('grpc: a time limit is read that is none', { header: c.header, read });
  return [`timeout:${written.at(-1)}:${read === undefined}`];
};

const NAMES = ['x-a', 'X-B', 'x-c', 'authorization', 'te', 'content-type', ':path', ':status', 'grpc-timeout', 'grpc-encoding', 'host', '__proto__', 'constructor', 'x-bin', 'cookie', 'x a', ''];
const RUNS: Record<string, (c: any, t: Target) => Promise<string[]>> = { down: runDown, up: runUp, flood: runFlood, answer: runAnswer, life: runLife, meta: runMeta, health: runHealth, reflect: runReflect, timeout: runTimeout };
const does = ['call', 'hang', 'instant', 'restart', 'abort'] as const;
const OPS = ['set', 'clear', 'shutdown', 'resume', 'restart', 'second'] as const;

const area: Area<Case> = {
  id: 24, name: 'grpc-client', title: 'gRPC client, gzip, health checking and reflection, with memory', engines: ['bun', 'http'],
  timeoutMs: 20_000,
  free: ['count', 'size', 'reads', 'streams', 'each', 'room', 'cut', 'body', 'claim', 'flag', 'http', 'type', 'encoding', 'status', 'code', 'close', 'name', 'value', 'to', 'ms', 'header'],
  seeds: [
    { kind: 'down', gzip: 'none', count: 2000, size: 32_768, reads: 2, leave: 'break', calls: 1 },
    { kind: 'down', gzip: 'none', count: 2000, size: 32_768, reads: 2, leave: 'pause', calls: 1 },
    { kind: 'down', gzip: 'gzip', count: 2000, size: 32_768, reads: 1, leave: 'pause', calls: 2 },
    { kind: 'up', gzip: 'none', count: 2000, size: 32_768, answer: 'late', input: 'ok' },
    { kind: 'flood', size: MB, streams: 50, each: 5, room: 2 * MB, cut: 1e9, tail: true },
    { kind: 'answer', call: 'stream', http: 200, type: 'application/grpc', encoding: '', parts: [{ flag: 0, body: [16, 1], claim: 4 }], status: '0', end: 'trailers', code: 0 },
    { kind: 'answer', call: 'stream', http: 200, type: 'application/grpc', encoding: '', parts: [], status: '', end: 'cut', code: 0 },
    { kind: 'life', steps: [{ does: 'call' }, { does: 'hang' }, { does: 'restart' }, { does: 'call' }, { does: 'hang' }, { does: 'instant' }, { does: 'abort' }], close: 100 },
    { kind: 'meta', metas: [{ name: 'x-a', value: '1' }, { name: 'te', value: 'x' }, { name: 'X-B', value: 'a\r\nb' }], perCall: true },
    { kind: 'health', start: [{ name: 'f.A', to: 1 }, { name: 'f.B', to: 2 }], hops: [{ op: 'shutdown', name: '', to: 0 }, { op: 'resume', name: '', to: 0 }, { op: 'restart', name: '', to: 0 }, { op: 'second', name: '', to: 0 }, { op: 'clear', name: 'f.A', to: 0 }] },
    { kind: 'reflect', asks: [{ by: 'list', name: '' }, { by: 'symbol', name: 'f.Api' }, { by: 'symbol', name: 'f.Api.Get' }, { by: 'symbol', name: '__proto__' }, { by: 'file', name: '../x' }, { by: 'none', name: '' }], alpha: false },
    { kind: 'timeout', ms: 1500, header: '5S' }
  ],
  gen(r: Rng): Case {
    const gzip = r.pick(['none', 'gzip'] as const);
    const size = r.pick([0, 1, 127, 128, 1000, 16_379, 16_384, 32_768, 65_536, 200_000, MB]);
    switch (r.int(0, 11)) {
      case 0: case 1: return { kind: 'down', gzip, count: r.pick([1, 2, 16, 17, 100, 2000, 20_000]), size, reads: r.pick([0, 1, 2, 8, 9, 15, 16, 17, 50]), leave: r.pick(['read', 'break', 'throw', 'abort', 'pause', 'pause'] as const), calls: r.pick([1, 1, 2, 4]) };
      case 2: return { kind: 'up', gzip, count: r.pick([1, 2, 17, 100, 2000]), size, answer: r.pick(['all', 'early', 'late', 'late', 'fail'] as const), input: r.pick(['ok', 'ok', 'throw'] as const) };
      case 3: return { kind: 'flood', size: r.pick([1000, 65_536, 300_000, MB, 2 * MB]), streams: r.pick([1, 2, 10, 50]), each: r.int(1, 12), room: r.pick([65_536, 262_144, MB, 4 * MB]), cut: r.pick([1, 5, 6, 1000, 1e9]), tail: r.bool() };
      case 4: case 5: return {
        kind: 'answer', call: r.pick(['unary', 'stream'] as const), http: r.pick([200, 200, 200, 204, 301, 400, 401, 404, 429, 500, 502, 503]), type: r.pick(['application/grpc', 'application/grpc', 'text/html', '']), encoding: r.pick(['', '', 'gzip', 'identity', 'br', text(r)]),
        parts: Array.from({ length: r.int(0, 3) }, () => ({ flag: r.pick([0, 0, 0, 1, 2]), body: r.pick([[], [16, 1], [10, 1, 65], [255], [10, 200, 1]]), claim: r.pick([0, 0, 0, 1, -1, 5, 5_000_000]) })),
        status: r.pick(['0', '0', '0', '', '3', '5', '14', '16', '17', '-1', 'x', text(r)]), end: r.pick(['trailers', 'trailers', 'trailers', 'none', 'reset', 'cut', 'hang'] as const), code: r.int(0, 13)
      };
      case 6: return { kind: 'life', steps: Array.from({ length: r.int(1, 8) }, () => ({ does: r.pick(does) })), close: r.pick([0, 1, 50, 200]) };
      case 7: return { kind: 'meta', metas: Array.from({ length: r.int(1, 5) }, () => ({ name: r.bool(0.8) ? r.pick(NAMES) : text(r), value: r.bool(0.3) ? r.pick(['1', 'YWJj', 'Bearer x', 'a, b']) : text(r) })), perCall: r.bool() };
      case 8: case 9: return { kind: 'health', start: Array.from({ length: r.int(0, 4) }, () => ({ name: r.bool(0.8) ? r.pick(SERVICES) : text(r).toWellFormed(), to: r.int(0, 2) })), hops: Array.from({ length: r.int(1, 7) }, () => ({ op: r.pick(OPS), name: r.pick(SERVICES), to: r.int(0, 2) })) };
      case 10: return { kind: 'reflect', asks: Array.from({ length: r.int(1, 6) }, () => ({ by: r.pick(['list', 'file', 'symbol', 'symbol', 'extension', 'none'] as const), name: r.pick(['f.Api', '.f.Api', 'f.Api.Get', 'f.Msg', 'f', '', '__proto__', 'constructor', 'grpc.reflection.v1.ServerReflection', text(r).toWellFormed()]) })), alpha: r.bool() };
      default: return { kind: 'timeout', ms: r.pick([0, -1, 0.001, 0.5, 1, r.int(1, 1e6), r.int(1, 2e9), 99_999_999, 99_999_999.5, 1e8, 1e11, 6e12, 1e15, Infinity, NaN]), header: r.bool(0.6) ? `${r.pick(['', '0', '5', '99999999', '123456789', '-1', '+1', '1.5', ' 1'])}${r.pick(['H', 'M', 'S', 'm', 'u', 'n', '', 's', 'ms'])}` : text(r) };
    }
  },
  run: (c, t) => RUNS[c.kind]!(c, t)
};
export default area;
