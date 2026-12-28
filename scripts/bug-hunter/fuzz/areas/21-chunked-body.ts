/**
 * Area 21 — Chunked / fragmented bodies across every body-reading endpoint.
 *
 * Sends identical payloads over raw `node:net` split into 16 KB, 64 B and 1 B chunks so normal HTTP clients
 * cannot coalesce small writes. Verifies:
 *   1. Parity: response status, content-type and body match across 16 KB, 64 B and 1 B chunks.
 *   2. Scaling: CPU and in-flight memory grow linearly with body size (n vs 2n vs 4n) compared against a
 *      minimal bare runtime server without BareJS (no hardcoded millisecond thresholds).
 *
 * Note: BareJS has no HTTP reverse-proxy feature (see SECURITY-COVERAGE.md), so there is no `proxy` target.
 * `grpc` is skipped automatically when `dist/grpc.js` is not present in the tested build (or on uWS/Deno).
 */
import type { Rng } from '../../prng.ts';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fail, sleep, type Area, type Engine, type Target } from '../core.ts';
import { header, parseResponses, wsFrame, wsHandshake, wsParse, type RawResponse } from '../net.ts';
import { libWithoutWs } from './13-slow-input.ts';

type Kind =
  | 'json'
  | 'text'
  | 'form'
  | 'upload'
  | 'multipart'
  | 'websocket'
  | 'webhooks'
  | 'mcp'
  | 'idempotency'
  | 'compress'
  | 'grpc';

type Framing = 'chunked' | 'content-length';
type Mode = 'parity' | 'scaling';

interface Case {
  kind: Kind;
  mode: Mode;
  framing: Framing;
  /** Chunk size used in scaling mode (parity mode always tests 16384, 64 and 1). */
  chunk: number;
  size: number;
  salt: number;
  variant?: 'default' | 'schema' | 'ownWs' | 'frag';
}

const ALL_KINDS: Kind[] = [
  'json', 'text', 'form', 'upload', 'multipart',
  'websocket', 'webhooks', 'mcp', 'idempotency', 'compress', 'grpc'
];
const PARITY_CHUNKS = [16384, 64, 1] as const;
const BOUNDARY = 'BARECHUNK';
const WEBHOOK_SECRET = 'whsec_chunk_area21_secret_0123456789';
const MAX_BODY = 10 * 1024 * 1024;
const isBun = typeof (globalThis as any).Bun?.version === 'string';

const sha256 = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex');

const cpuMs = (): number => {
  // On Deno, threadCpuUsage() goes in steps of 10 ms, so a small body takes either nothing or 10 ms
  const u = ((process.versions as any).deno ? process.cpuUsage : (process as any).threadCpuUsage ?? process.cpuUsage).call(process);
  return (u.user + u.system) / 1000;
};

const gcNow = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    if (isBun) (globalThis as any).Bun.gc(true);
    else (globalThis as any).gc?.();
    await sleep(4);
  }
};

const liveMem = (): number => {
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
};

const median = (nums: number[]): number => {
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

/** Linear growing byte buffer used by bare runtime baseline servers so they are O(n) CPU and O(n) memory. */
class LinearBuf {
  private buf: Uint8Array = new Uint8Array(0);
  public len = 0;
  add(chunk: Uint8Array): void {
    const n = chunk.byteLength;
    if (n === 0) return;
    const need = this.len + n;
    if (need > this.buf.byteLength) {
      const cap = Math.max(need, this.buf.byteLength ? this.buf.byteLength * 2 : 256);
      const next = new Uint8Array(cap);
      if (this.len > 0) next.set(this.buf.subarray(0, this.len), 0);
      this.buf = next;
    }
    this.buf.set(chunk, this.len);
    this.len = need;
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

const writeSock = (sock: net.Socket, data: Buffer): Promise<void> => {
  if (sock.destroyed) return Promise.resolve();
  if (sock.write(data)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      sock.removeListener('close', done);
      sock.removeListener('error', done);
      resolve();
    };
    sock.once('drain', done);
    sock.once('close', done);
    sock.once('error', done);
  });
};

const yieldTick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Encodes a raw HTTP/1.1 request split into exact `chunkSize`-byte chunks or TCP writes. */
async function sendRawHttp(
  port: number,
  method: string,
  path: string,
  headers: Array<[string, string]>,
  body: Buffer,
  framing: Framing,
  chunkSize: number,
  opts: { holdBeforeEnd?: () => Promise<void>; timeoutMs?: number } = {}
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let settled = false;
    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.setNoDelay(true);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) {
        reject(err);
        return;
      }
      const parsed = parseResponses(data, [method], true);
      if (!parsed.list[0]) {
        reject(new Error(`no HTTP response (received ${data.length} bytes)`));
        return;
      }
      resolve(parsed.list[0]);
    };
    const timer = setTimeout(() => finish(new Error(`HTTP timeout after ${opts.timeoutMs ?? 15_000}ms`)), opts.timeoutMs ?? 15_000);
    sock.on('error', () => {
      // Wait for close so any buffered response is parsed cleanly.
    });
    sock.on('close', () => finish());
    sock.on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      const parsed = parseResponses(data, [method], false);
      if (parsed.list.length >= 1 && parsed.list[0]!.complete) finish();
    });
    sock.on('connect', async () => {
      try {
        const hdrLines = [`${method} ${path} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close', ...headers.map(([k, v]) => `${k}: ${v}`)];
        if (framing === 'chunked') {
          hdrLines.push('Transfer-Encoding: chunked');
          await writeSock(sock, Buffer.from(hdrLines.join('\r\n') + '\r\n\r\n'));
          const step = Math.max(1, chunkSize);
          const totalChunks = Math.ceil(body.length / step);
          const flushEvery = step === 1 ? 64 : step <= 64 ? 16 : 1;
          let batch: Buffer[] = [];
          let batchBytes = 0;
          const lastIdx = Math.max(0, totalChunks - 1);
          for (let i = 0; i < totalChunks; i++) {
            if (settled || sock.destroyed) return;
            const part = body.subarray(i * step, (i + 1) * step);
            const framed = Buffer.concat([Buffer.from(part.length.toString(16) + '\r\n'), part, Buffer.from('\r\n')]);
            if (opts.holdBeforeEnd && i === lastIdx) {
              if (batch.length > 0) {
                await writeSock(sock, Buffer.concat(batch, batchBytes));
                batch = [];
                batchBytes = 0;
              }
              await opts.holdBeforeEnd();
              await writeSock(sock, framed);
              break;
            }
            batch.push(framed);
            batchBytes += framed.length;
            if (batch.length >= flushEvery) {
              await writeSock(sock, Buffer.concat(batch, batchBytes));
              batch = [];
              batchBytes = 0;
              await yieldTick();
            }
          }
          if (batch.length > 0) await writeSock(sock, Buffer.concat(batch, batchBytes));
          if (!opts.holdBeforeEnd && totalChunks === 0) {
            // Nothing queued before terminator.
          } else if (opts.holdBeforeEnd && totalChunks === 0) {
            await opts.holdBeforeEnd();
          }
          await writeSock(sock, Buffer.from('0\r\n\r\n'));
        } else {
          hdrLines.push(`Content-Length: ${body.length}`);
          await writeSock(sock, Buffer.from(hdrLines.join('\r\n') + '\r\n\r\n'));
          await yieldTick();
          const step = Math.max(1, chunkSize);
          const flushEvery = step === 1 ? 8 : 1;
          const holdAt = opts.holdBeforeEnd ? Math.max(0, body.length - step) : body.length;
          let sent = 0;
          for (let pos = 0; pos < holdAt; pos += step) {
            if (settled || sock.destroyed) return;
            const slice = body.subarray(pos, Math.min(holdAt, pos + step));
            await writeSock(sock, slice);
            sent++;
            if (sent % flushEvery === 0) await yieldTick();
          }
          if (opts.holdBeforeEnd) {
            await opts.holdBeforeEnd();
            for (let pos = holdAt; pos < body.length; pos += step) {
              if (settled || sock.destroyed) return;
              await writeSock(sock, body.subarray(pos, Math.min(body.length, pos + step)));
            }
          }
        }
      } catch (err: any) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/** Sends a masked WebSocket message split into `chunkSize`-byte TCP writes or continuation frames. */
async function sendRawWs(
  port: number,
  payload: Buffer,
  chunkSize: number,
  fragmented: boolean,
  opts: { holdBeforeEnd?: () => Promise<void>; timeoutMs?: number } = {}
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let raw = Buffer.alloc(0);
    let upgraded = false;
    let settled = false;
    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.setNoDelay(true);
    const finish = (err?: Error, body?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(body ?? Buffer.alloc(0));
    };
    const timer = setTimeout(() => finish(new Error(`WS timeout after ${opts.timeoutMs ?? 15_000}ms`)), opts.timeoutMs ?? 15_000);
    sock.on('error', () => {});
    sock.on('close', () => {
      if (!settled) finish(new Error('WS closed before echo'));
    });
    const sendPayload = async () => {
      let bytes: Buffer;
      if (fragmented) {
        // Stay within MAX_WS_FRAGMENTS (4096) while still fragmenting aggressively.
        const fragSize = Math.max(chunkSize, Math.ceil(payload.length / 2000));
        const frames: Buffer[] = [];
        for (let i = 0; i < payload.length; i += fragSize) {
          const isFirst = i === 0;
          const isLast = i + fragSize >= payload.length;
          frames.push(wsFrame(isFirst ? 2 : 0, payload.subarray(i, i + fragSize), { fin: isLast }));
        }
        if (frames.length === 0) frames.push(wsFrame(2, Buffer.alloc(0), { fin: true }));
        bytes = Buffer.concat(frames);
      } else {
        bytes = wsFrame(2, payload, { fin: true });
      }
      const step = Math.max(1, chunkSize);
      const flushEvery = step === 1 ? 8 : 1;
      const holdAt = opts.holdBeforeEnd ? Math.max(0, bytes.length - step) : bytes.length;
      let count = 0;
      for (let pos = 0; pos < holdAt; pos += step) {
        if (settled || sock.destroyed) return;
        await writeSock(sock, bytes.subarray(pos, Math.min(holdAt, pos + step)));
        count++;
        if (count % flushEvery === 0) await yieldTick();
      }
      if (opts.holdBeforeEnd) {
        await opts.holdBeforeEnd();
        for (let pos = holdAt; pos < bytes.length; pos += step) {
          if (settled || sock.destroyed) return;
          await writeSock(sock, bytes.subarray(pos, Math.min(bytes.length, pos + step)));
        }
      }
    };
    sock.on('data', (chunk: Buffer) => {
      raw = Buffer.concat([raw, chunk]);
      if (!upgraded) {
        const end = raw.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = raw.subarray(0, end).toString('latin1');
        if (!/^HTTP\/1\.[01] 101\b/.test(head)) {
          finish(new Error(`WS upgrade failed: ${head.split('\r\n')[0]}`));
          return;
        }
        upgraded = true;
        raw = raw.subarray(end + 4);
        void sendPayload().catch((e) => finish(e));
      }
      if (upgraded && raw.length > 0) {
        const frames = wsParse(raw);
        for (const f of frames) {
          if (f.op === 1 || f.op === 2) {
            finish(undefined, f.data);
            return;
          }
          if (f.op === 8) {
            finish(new Error(`WS closed by server (code=${f.data.length >= 2 ? f.data.readUInt16BE(0) : 0})`));
            return;
          }
        }
      }
    });
    sock.on('connect', () => {
      void writeSock(sock, wsHandshake('/ws')).catch((e) => finish(e));
    });
  });
}

// ---- Minimal raw HTTP/2 client for gRPC chunked DATA frames ----
const h2Frame = (type: number, flags: number, streamId: number, payload: Buffer): Buffer => {
  const h = Buffer.allocUnsafe(9);
  h.writeUIntBE(payload.length, 0, 3);
  h[3] = type;
  h[4] = flags;
  h.writeUInt32BE(streamId >>> 0, 5);
  return payload.length ? Buffer.concat([h, payload]) : h;
};
const h2Lit = (name: string, value: string): Buffer => {
  const nb = Buffer.from(name, 'latin1');
  const vb = Buffer.from(value, 'latin1');
  return Buffer.concat([Buffer.from([0, nb.length]), nb, Buffer.from([vb.length]), vb]);
};

async function sendRawH2Grpc(
  port: number,
  path: string,
  grpcBody: Buffer,
  chunkSize: number,
  opts: { holdBeforeEnd?: () => Promise<void>; timeoutMs?: number } = {}
): Promise<{ status: string; message: Buffer }> {
  return new Promise((resolve, reject) => {
    let raw = Buffer.alloc(0);
    let settled = false;
    let grpcStatus = '';
    const dataParts: Buffer[] = [];
    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.setNoDelay(true);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve({ status: grpcStatus, message: Buffer.concat(dataParts) });
    };
    const timer = setTimeout(() => finish(new Error(`gRPC H2 timeout after ${opts.timeoutMs ?? 15_000}ms`)), opts.timeoutMs ?? 15_000);
    const parseFrames = () => {
      let off = 0;
      while (raw.length - off >= 9) {
        const len = raw.readUIntBE(off, 3);
        if (raw.length - off < 9 + len) break;
        const type = raw[off + 3]!;
        const flags = raw[off + 4]!;
        const sid = raw.readUInt32BE(off + 5) & 0x7fffffff;
        const payload = raw.subarray(off + 9, off + 9 + len);
        off += 9 + len;
        if (type === 4 && (flags & 1) === 0) {
          void writeSock(sock, h2Frame(4, 1, 0, Buffer.alloc(0)));
        } else if (type === 6 && (flags & 1) === 0) {
          void writeSock(sock, h2Frame(6, 1, 0, payload));
        } else if (sid === 1 && type === 0) {
          dataParts.push(Buffer.from(payload));
          if ((flags & 1) !== 0) finish();
        } else if (sid === 1 && type === 1) {
          // Parse literal ASCII or Bun/nghttp2 Huffman-encoded `grpc-status` header.
          const txt = payload.toString('latin1');
          const m = txt.match(/grpc-status[^\d]*(\d+)/);
          if (m) grpcStatus = m[1]!;
          else {
            const huff = Buffer.from('9acac8b21234da8f', 'hex');
            const idx = payload.indexOf(huff);
            if (idx !== -1 && idx + huff.length + 1 < payload.length) {
              const vlen = payload[idx + huff.length]!;
              if ((vlen & 0x80) !== 0 && (vlen & 0x7f) === 1 && payload[idx + huff.length + 1] === 0x07) {
                grpcStatus = '0';
              } else if ((vlen & 0x80) === 0 && vlen > 0) {
                grpcStatus = payload.subarray(idx + huff.length + 1, idx + huff.length + 1 + vlen).toString('ascii');
              } else {
                grpcStatus = 'non-zero';
              }
            } else if (txt.includes('\x07') && grpcStatus === '') {
              // Follow-up trailer block referencing dynamic-table index for `grpc-status` is unexpected here.
            }
          }
          if ((flags & 1) !== 0) finish();
        } else if (sid === 1 && type === 3) {
          finish(new Error(`gRPC stream reset (code=${payload.length >= 4 ? payload.readUInt32BE(0) : -1})`));
        }
      }
      if (off > 0) raw = raw.subarray(off);
    };
    sock.on('error', () => {});
    sock.on('close', () => {
      if (!settled) finish(new Error('gRPC H2 closed early'));
    });
    sock.on('data', (chunk: Buffer) => {
      raw = Buffer.concat([raw, chunk]);
      parseFrames();
    });
    sock.on('connect', async () => {
      try {
        const hdr = Buffer.concat([
          h2Lit(':method', 'POST'),
          h2Lit(':scheme', 'http'),
          h2Lit(':path', path),
          h2Lit(':authority', '127.0.0.1'),
          h2Lit('content-type', 'application/grpc'),
          h2Lit('te', 'trailers')
        ]);
        const winUp = Buffer.allocUnsafe(4);
        winUp.writeUInt32BE(4 * 1024 * 1024, 0);
        await writeSock(sock, Buffer.concat([
          Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'),
          h2Frame(4, 0, 0, Buffer.alloc(0)),
          h2Frame(8, 0, 0, winUp),
          h2Frame(1, 4, 1, hdr),
          h2Frame(8, 0, 1, winUp)
        ]));
        const step = Math.max(1, Math.min(16384, chunkSize));
        const total = Math.ceil(grpcBody.length / step);
        const flushEvery = step === 1 ? 64 : step <= 64 ? 16 : 1;
        let batch: Buffer[] = [];
        let batchBytes = 0;
        const lastIdx = Math.max(0, total - 1);
        for (let i = 0; i < total; i++) {
          if (settled || sock.destroyed) return;
          const part = grpcBody.subarray(i * step, (i + 1) * step);
          const isLast = i === lastIdx;
          const frame = h2Frame(0, isLast ? 1 : 0, 1, part);
          if (opts.holdBeforeEnd && isLast) {
            if (batch.length > 0) {
              await writeSock(sock, Buffer.concat(batch, batchBytes));
              batch = [];
              batchBytes = 0;
            }
            await opts.holdBeforeEnd();
            await writeSock(sock, frame);
            break;
          }
          batch.push(frame);
          batchBytes += frame.length;
          if (batch.length >= flushEvery) {
            await writeSock(sock, Buffer.concat(batch, batchBytes));
            batch = [];
            batchBytes = 0;
            await yieldTick();
          }
        }
        if (batch.length > 0) await writeSock(sock, Buffer.concat(batch, batchBytes));
        if (total === 0) {
          if (opts.holdBeforeEnd) await opts.holdBeforeEnd();
          await writeSock(sock, h2Frame(0, 1, 1, Buffer.alloc(0)));
        }
      } catch (err: any) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/** Builds a deterministic payload containing UTF-8 multibyte text, escapes, CRLF and boundary near-misses. */
const makeText = (size: number, salt: number): string => {
  const unit = `ລາວ😀\\"r\n--BARECHUN&k=${salt & 0xff}&`;
  const repeats = Math.max(1, Math.ceil(size / unit.length));
  let s = unit.repeat(repeats);
  if (s.length > size) s = s.slice(0, size);
  // Avoid cutting a UTF-16 surrogate pair in half.
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1) + 'a';
  return s;
};

interface PreparedPayload {
  method: string;
  path: string;
  headers: Array<[string, string]>;
  body: Buffer;
}

const buildPayload = async (c: Case, size: number, t: Target, extraKey?: string): Promise<PreparedPayload> => {
  const txt = makeText(size, c.salt);
  switch (c.kind) {
    case 'json': {
      const body = Buffer.from(JSON.stringify({ d: txt, n: c.salt }));
      return { method: 'POST', path: '/json', headers: [['Content-Type', 'application/json']], body };
    }
    case 'text':
      return { method: 'POST', path: '/text', headers: [['Content-Type', 'text/plain; charset=utf-8']], body: Buffer.from(txt, 'utf8') };
    case 'form': {
      const pairs: string[] = [];
      let total = 0;
      let i = 0;
      while (total < size) {
        const p = `f${i}=${encodeURIComponent(`ລາວ_${i}_${c.salt}`)}`;
        pairs.push(p);
        total += p.length + 1;
        i++;
      }
      return { method: 'POST', path: '/form', headers: [['Content-Type', 'application/x-www-form-urlencoded']], body: Buffer.from(pairs.join('&'), 'utf8') };
    }
    case 'upload':
    case 'multipart': {
      const fileData = Buffer.from(txt, 'utf8');
      const body = Buffer.concat([
        Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="meta"\r\n\r\nval-${c.salt}\r\n`),
        Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="f.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        fileData,
        Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
      ]);
      return {
        method: 'POST',
        path: c.kind === 'upload' ? '/upload' : '/stream',
        headers: [['Content-Type', `multipart/form-data; boundary=${BOUNDARY}`]],
        body
      };
    }
    case 'webhooks': {
      const { signWebhookPayload } = await t.lib('webhooks');
      const raw = JSON.stringify({ d: txt, s: c.salt });
      const signed = await signWebhookPayload(raw, WEBHOOK_SECRET);
      return {
        method: 'POST',
        path: '/webhook',
        headers: [['Content-Type', 'application/json'], ['x-bare-signature', signed.header]],
        body: Buffer.from(raw, 'utf8')
      };
    }
    case 'mcp': {
      const body = Buffer.from(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'post_echo', arguments: { d: txt, s: c.salt } }
      }));
      return {
        method: 'POST',
        path: '/mcp',
        headers: [['Content-Type', 'application/json'], ['Accept', 'application/json, text/event-stream']],
        body
      };
    }
    case 'idempotency': {
      const body = Buffer.from(txt, 'utf8');
      return {
        method: 'POST',
        path: '/idem',
        headers: [['Content-Type', 'text/plain; charset=utf-8'], ['Idempotency-Key', extraKey ?? `k-${c.salt}-${size}`]],
        body
      };
    }
    case 'compress':
      return {
        method: 'POST',
        path: '/compress',
        headers: [['Content-Type', 'text/plain; charset=utf-8'], ['Accept-Encoding', 'gzip']],
        body: Buffer.from(txt, 'utf8')
      };
    case 'websocket':
      return { method: 'GET', path: '/ws', headers: [], body: Buffer.from(txt, 'utf8') };
    case 'grpc':
      return { method: 'POST', path: '/chunk.Echo/Send', headers: [], body: Buffer.from(txt, 'utf8') };
  }
};

/** Starts a BareJS server configured for the given target kind. */
async function startBareServer(c: Case, t: Target, activeChunk: { size: number }): Promise<number> {
  if (c.kind === 'grpc') {
    const g = await t.lib('grpc');
    const Msg = g.proto.message({ d: g.proto.string(1) }, 'EchoMsg');
    const srv = g.createGrpcServer({ maxMessageBytes: MAX_BODY }).service('chunk.Echo', {
      Send: { request: Msg, response: Msg, handler: (r: any) => ({ d: r.d }) }
    });
    const addr = await srv.listen(0, { host: '127.0.0.1' });
    t.cleanup(() => srv.stop(200));
    return addr.port;
  }
  const M = c.kind === 'websocket' && c.variant === 'ownWs' && t.engine === 'http'
    ? await libWithoutWs(t)
    : await t.lib();
  const app = new M.BareJS();
  let runCounter = 0;

  switch (c.kind) {
    case 'json': {
      const routeOpts = c.variant === 'schema'
        ? { body: { type: 'object', properties: { d: { type: 'string' }, n: { type: 'number' } }, required: ['d', 'n'] }, maxBodySize: MAX_BODY }
        : undefined;
      if (routeOpts) {
        app.post('/json', routeOpts, (ctx: any) => ctx.json({ len: ctx.body.d.length, sha256: sha256(ctx.body.d), n: ctx.body.n }));
      } else {
        app.post('/json', async (ctx: any) => {
          const b = await ctx.jsonBody(MAX_BODY);
          return ctx.json({ len: b.d.length, sha256: sha256(b.d), n: b.n });
        });
      }
      break;
    }
    case 'text':
      app.post('/text', async (ctx: any) => {
        const bytes: Uint8Array = await ctx.rawBytes(MAX_BODY);
        const text: string = await ctx.rawText(MAX_BODY);
        const decoded = Buffer.from(bytes).toString('utf8');
        if (text !== decoded) return ctx.status(500).json({ error: 'rawText != rawBytes' });
        return ctx.json({ textLen: text.length, byteLen: bytes.byteLength, sha256: sha256(bytes) });
      });
      break;
    case 'form':
      app.post('/form', async (ctx: any) => {
        const fd = await ctx.req.formData();
        const entries: Array<[string, string]> = [];
        for (const [k, v] of fd.entries()) entries.push([String(k), String(v)]);
        entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
        return ctx.json({ count: entries.length, sha256: sha256(JSON.stringify(entries)) });
      });
      break;
    case 'upload':
      app.post('/upload', async (ctx: any) => {
        const u = await ctx.upload({ maxFileSize: MAX_BODY, maxFiles: 20 });
        const files = await Promise.all(u.files.map(async (f: any) => {
          const buf = new Uint8Array(await f.file.arrayBuffer());
          return [f.fieldName, f.filename, buf.byteLength, sha256(buf)];
        }));
        return ctx.json({ fields: u.fields, files });
      });
      break;
    case 'multipart':
      app.post('/stream', async (ctx: any) => {
        const fields: Array<[string, string]> = [];
        const files: Array<[string, string, number, string]> = [];
        for await (const p of ctx.uploadStream({ maxFileSize: MAX_BODY, maxFiles: 20 })) {
          if (p.type === 'field') fields.push([p.fieldName, p.value]);
          else {
            const buf = new Uint8Array(await new Response(p.stream).arrayBuffer());
            files.push([p.fieldName, p.filename, buf.byteLength, sha256(buf)]);
          }
        }
        return ctx.json({ fields, files });
      });
      break;
    case 'websocket':
      app.ws('/ws', {
        maxPayloadLength: MAX_BODY,
        message(ws: any, msg: any) {
          const buf = typeof msg === 'string' ? Buffer.from(msg, 'utf8') : Buffer.from(msg);
          ws.send(JSON.stringify({ len: buf.byteLength, sha256: sha256(buf) }));
        }
      });
      break;
    case 'webhooks': {
      const { verifyWebhook } = await t.lib('webhooks');
      app.post('/webhook', verifyWebhook({ secret: WEBHOOK_SECRET, toleranceSec: 0, maxBytes: MAX_BODY, parseJson: false }), (ctx: any) => {
        const raw = String(ctx.get('rawBody') ?? '');
        return ctx.json({ ok: true, len: raw.length, sha256: sha256(raw) });
      });
      break;
    }
    case 'mcp': {
      const { mcp } = await t.lib('mcp');
      app.post('/echo', {
        body: { type: 'object', properties: { d: { type: 'string' }, s: { type: 'number' } }, required: ['d', 's'] },
        maxBodySize: MAX_BODY
      }, (ctx: any) => ctx.json({ len: ctx.body.d.length, sha256: sha256(ctx.body.d), s: ctx.body.s }));
      app.use(mcp());
      break;
    }
    case 'idempotency':
      app.use(M.idempotency({ maxBytes: MAX_BODY, maxKeys: 1000 }));
      app.post('/idem', async (ctx: any) => {
        const bytes: Uint8Array = await ctx.rawBytes(MAX_BODY);
        return ctx.json({ len: bytes.byteLength, sha256: sha256(bytes), run: ++runCounter });
      });
      break;
    case 'compress':
      app.use(M.compress({ minSize: 64, maxSize: MAX_BODY, encodings: ['gzip'] }));
      app.post('/compress', async (ctx: any) => {
        const bytes: Uint8Array = await ctx.rawBytes(MAX_BODY);
        const step = Math.max(1, activeChunk.size);
        let at = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (at >= bytes.byteLength) { ctrl.close(); return; }
            const end = Math.min(bytes.byteLength, at + step);
            ctrl.enqueue(bytes.subarray(at, end));
            at = end;
          }
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      });
      break;
  }
  return t.serve(app);
}

/** Starts a minimal bare runtime baseline server (NO BareJS) for scaling comparisons. */
async function startPlainServer(c: Case, t: Target): Promise<number> {
  if (c.kind === 'grpc') {
    const srv = http2.createServer();
    srv.on('session', (s) => s.on('error', () => {}));
    srv.on('stream', (stream) => {
      stream.on('error', () => {});
      const buf = new LinearBuf();
      stream.on('data', (d: Buffer) => buf.add(d));
      stream.on('end', () => {
        try {
          stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
          stream.end(buf.bytes().subarray(0, 5), () => {});
        } catch {}
      });
    });
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    t.cleanup(() => new Promise<void>((res) => { srv.close(() => res()); (srv as any).closeAllConnections?.(); }));
    return (srv.address() as net.AddressInfo).port;
  }
  if (c.kind === 'websocket') {
    if (t.engine === 'bun') {
      const server = (globalThis as any).Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req: Request, srv: any) {
          if (srv.upgrade(req)) return;
          return new Response('ok');
        },
        websocket: {
          maxPayloadLength: MAX_BODY,
          message(ws: any, msg: any) {
            const b = typeof msg === 'string' ? Buffer.from(msg, 'utf8') : Buffer.from(msg);
            ws.send(JSON.stringify({ len: b.byteLength, sha256: sha256(b) }));
          }
        }
      });
      t.cleanup(() => server.stop(true));
      return server.port;
    }
    const srv = http.createServer((_req, res) => { res.statusCode = 426; res.end(); });
    srv.on('upgrade', (req, sock) => {
      sock.on('error', () => {});
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      const acc = new LinearBuf();
      const frags: Buffer[] = [];
      sock.on('data', (chunk: Buffer) => {
        acc.add(chunk);
        const raw = acc.bytes();
        let off = 0;
        while (raw.length - off >= 2) {
          const fin = (raw[off]! & 0x80) !== 0;
          let len = raw[off + 1]! & 0x7f;
          let hdrLen = 2;
          if (len === 126) { if (raw.length - off < 4) break; len = Buffer.from(raw.buffer, raw.byteOffset + off, raw.byteLength - off).readUInt16BE(2); hdrLen = 4; }
          else if (len === 127) { if (raw.length - off < 10) break; len = Number(Buffer.from(raw.buffer, raw.byteOffset + off, raw.byteLength - off).readBigUInt64BE(2)); hdrLen = 10; }
          if (raw.length - off < hdrLen + 4 + len) break;
          const out = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) out[i] = raw[off + hdrLen + 4 + i]! ^ raw[off + hdrLen + (i & 3)]!;
          off += hdrLen + 4 + len;
          frags.push(out);
          if (fin) {
            const full = Buffer.concat(frags);
            frags.length = 0;
            const reply = Buffer.from(JSON.stringify({ len: full.byteLength, sha256: sha256(full) }));
            sock.write(wsFrame(1, reply, { mask: false }));
          }
        }
        if (off > 0) {
          const rem = Buffer.from(raw.subarray(off));
          acc.len = 0;
          acc.add(rem);
        }
      });
    });
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    t.cleanup(() => new Promise<void>((res) => { srv.close(() => res()); (srv as any).closeAllConnections?.(); }));
    return (srv.address() as net.AddressInfo).port;
  }

  // HTTP baseline
  if (t.engine === 'bun') {
    const server = (globalThis as any).Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req: Request) {
        const buf = new LinearBuf();
        if (req.body) {
          const reader = req.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) buf.add(value);
          }
        }
        const bytes = buf.bytes();
        return Response.json({ len: bytes.byteLength, sha256: sha256(bytes) });
      }
    });
    t.cleanup(() => server.stop(true));
    return server.port;
  }
  const srv = http.createServer((req, res) => {
    const buf = new LinearBuf();
    req.on('data', (chunk: Buffer) => buf.add(chunk));
    req.on('end', () => {
      const bytes = buf.bytes();
      const body = JSON.stringify({ len: bytes.byteLength, sha256: sha256(bytes) });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  t.cleanup(() => new Promise<void>((res) => { srv.close(() => res()); (srv as any).closeAllConnections?.(); }));
  return (srv.address() as net.AddressInfo).port;
}

const sendOne = async (
  c: Case,
  port: number,
  size: number,
  chunkSize: number,
  t: Target,
  opts: { key?: string; holdBeforeEnd?: () => Promise<void> } = {}
): Promise<{ status: number; contentType: string; body: Buffer }> => {
  if (c.kind === 'websocket') {
    const body = await sendRawWs(port, Buffer.from(makeText(size, c.salt), 'utf8'), chunkSize, c.variant === 'frag', { holdBeforeEnd: opts.holdBeforeEnd });
    return { status: 200, contentType: 'application/json', body };
  }
  if (c.kind === 'grpc') {
    const g = await t.lib('grpc');
    const Msg = g.proto.message({ d: g.proto.string(1) }, 'EchoMsg');
    const framed = Buffer.from(g.frameGrpcMessage(Msg.encode({ d: makeText(size, c.salt) })));
    const r = await sendRawH2Grpc(port, '/chunk.Echo/Send', framed, chunkSize, { holdBeforeEnd: opts.holdBeforeEnd });
    const decoded = r.message.length >= 5 ? g.decodeGrpcMessage(Msg, r.message.subarray(5, 5 + r.message.readUInt32BE(1))) : null;
    const out = Buffer.from(JSON.stringify({ status: r.status, len: decoded?.d?.length ?? 0, sha256: decoded?.d ? sha256(decoded.d) : '' }));
    return { status: r.status === '0' ? 200 : 500, contentType: 'application/grpc', body: out };
  }
  const p = await buildPayload(c, size, t, opts.key);
  const res = await sendRawHttp(port, p.method, p.path, p.headers, p.body, c.framing, chunkSize, { holdBeforeEnd: opts.holdBeforeEnd });
  let body = res.body;
  const enc = (header(res, 'content-encoding') ?? '').toLowerCase();
  if (c.kind === 'compress' && enc === 'gzip') body = gunzipSync(body);
  return { status: res.status, contentType: header(res, 'content-type') ?? '', body };
};

const runParity = async (c: Case, t: Target): Promise<string[]> => {
  const activeChunk = { size: 16384 };
  const port = await startBareServer(c, t, activeChunk);
  const size = Math.max(128, Math.min(20_000, Math.floor(c.size) || 2048));
  const results: Array<{ chunk: number; status: number; contentType: string; body: string }> = [];

  for (const chunk of PARITY_CHUNKS) {
    activeChunk.size = chunk;
    const key = c.kind === 'idempotency' ? `parity-${c.salt}-${chunk}` : undefined;
    const r = await sendOne(c, port, size, chunk, t, { key });
    if (r.status !== 200) {
      fail(`chunked-body: ${c.kind} failed with status ${r.status} at ${chunk}-byte chunks`, {
        kind: c.kind, chunk, framing: c.framing, status: r.status, body: r.body.toString('utf8').slice(0, 300)
      });
    }
    let normalizedBody = r.body.toString('utf8');
    if (c.kind === 'idempotency') {
      const obj = JSON.parse(normalizedBody);
      normalizedBody = JSON.stringify({ len: obj.len, sha256: obj.sha256 });
    }
    results.push({ chunk, status: r.status, contentType: r.contentType.split(';')[0]!.trim().toLowerCase(), body: normalizedBody });
  }

  const ref = results[0]!;
  for (const r of results.slice(1)) {
    if (r.status !== ref.status || r.contentType !== ref.contentType || r.body !== ref.body) {
      fail(`chunked-body: response differs across chunk sizes on ${c.kind}`, {
        kind: c.kind, framing: c.framing, variant: c.variant ?? 'default',
        refChunk: ref.chunk, gotChunk: r.chunk,
        refStatus: ref.status, gotStatus: r.status,
        refCt: ref.contentType, gotCt: r.contentType,
        refBody: ref.body.slice(0, 200), gotBody: r.body.slice(0, 200)
      });
    }
  }

  // Extra idempotency invariant: same key + same body sent in 16KB then 1B chunks must replay cached `run`.
  if (c.kind === 'idempotency') {
    const sharedKey = `replay-${c.salt}`;
    const first = await sendOne(c, port, size, 16384, t, { key: sharedKey });
    const replay = await sendOne(c, port, size, 1, t, { key: sharedKey });
    const fObj = JSON.parse(first.body.toString('utf8'));
    const rObj = JSON.parse(replay.body.toString('utf8'));
    if (fObj.run !== rObj.run || fObj.sha256 !== rObj.sha256) {
      fail('chunked-body: idempotency key replay differed between 16KB and 1B chunks', {
        first: fObj, replay: rObj, framing: c.framing
      });
    }
  }
  return [`parity:${c.kind}:${c.framing}:${c.variant ?? 'default'}`];
};

const baseScalingSize = (kind: Kind, chunk: number): number => {
  if (chunk <= 1) return ['upload', 'multipart', 'websocket', 'mcp', 'compress'].includes(kind) ? 4096 : 8192;
  if (chunk <= 64) return 32_768;
  return 65_536;
};

const measureCpu = async (c: Case, port: number, size: number, chunk: number, t: Target, seq: { n: number }): Promise<number> => {
  const key = c.kind === 'idempotency' ? `scale-${c.salt}-${++seq.n}` : undefined;
  const from = cpuMs();
  await sendOne(c, port, size, chunk, t, { key });
  return Math.max(0.01, cpuMs() - from);
};

const measureInFlightMem = async (c: Case, port: number, size: number, chunk: number, t: Target, seq: { n: number }): Promise<number> => {
  const key = c.kind === 'idempotency' ? `mem-${c.salt}-${++seq.n}` : undefined;
  await gcNow();
  const before = liveMem();
  let peakDelta = 0;
  await sendOne(c, port, size, chunk, t, {
    key,
    holdBeforeEnd: async () => {
      await sleep(10);
      await gcNow();
      peakDelta = Math.max(0, liveMem() - before);
    }
  });
  return peakDelta;
};

const runScaling = async (c: Case, t: Target): Promise<string[]> => {
  const chunk = PARITY_CHUNKS.includes(c.chunk as any) ? c.chunk : 1;
  const n = baseScalingSize(c.kind, chunk);
  const activeChunk = { size: chunk };
  const barePort = await startBareServer(c, t, activeChunk);
  const plainPort = await startPlainServer(c, t);
  const seq = { n: 0 };

  // Warm up both servers before taking measurements.
  await sendOne(c, barePort, Math.min(256, n), chunk, t, { key: `warm-b-${c.salt}` });
  await sendOne(c, plainPort, Math.min(256, n), chunk, t, { key: `warm-p-${c.salt}` });

  // Note: for plain server, send raw text/bytes using same framing/chunk size (for grpc, send framed bytes).
  const plainMeasureCpu = async (sz: number): Promise<number> => {
    const body = c.kind === 'grpc'
      ? Buffer.alloc(sz + 5, 0x61)
      : Buffer.from(makeText(sz, c.salt), 'utf8');
    if (c.kind === 'grpc') { body[0] = 0; body.writeUInt32BE(sz, 1); }
    const from = cpuMs();
    if (c.kind === 'websocket') await sendRawWs(plainPort, body, chunk, c.variant === 'frag');
    else if (c.kind === 'grpc') await sendRawH2Grpc(plainPort, '/chunk.Echo/Send', body, chunk);
    else await sendRawHttp(plainPort, 'POST', '/', [['Content-Type', 'application/octet-stream']], body, c.framing, chunk);
    return Math.max(0.01, cpuMs() - from);
  };
  const plainMeasureMem = async (sz: number): Promise<number> => {
    const body = c.kind === 'grpc'
      ? Buffer.alloc(sz + 5, 0x61)
      : Buffer.from(makeText(sz, c.salt), 'utf8');
    if (c.kind === 'grpc') { body[0] = 0; body.writeUInt32BE(sz, 1); }
    await gcNow();
    const before = liveMem();
    let delta = 0;
    const holdBeforeEnd = async () => { await sleep(10); await gcNow(); delta = Math.max(0, liveMem() - before); };
    if (c.kind === 'websocket') await sendRawWs(plainPort, body, chunk, c.variant === 'frag', { holdBeforeEnd });
    else if (c.kind === 'grpc') await sendRawH2Grpc(plainPort, '/chunk.Echo/Send', body, chunk, { holdBeforeEnd });
    else await sendRawHttp(plainPort, 'POST', '/', [['Content-Type', 'application/octet-stream']], body, c.framing, chunk, { holdBeforeEnd });
    return delta;
  };

  // --- CPU scaling check (dimensionless ratios vs bare runtime server) ---
  const tBare2nFirst = await measureCpu(c, barePort, n * 2, chunk, t, seq);
  const tPlain2nFirst = await plainMeasureCpu(n * 2);
  // The clock goes in steps of 1 to 10 ms. What looks bad there is measured again with many requests for each sample.
  let times = 1;
  while (tBare2nFirst > 2.2 * Math.max(tPlain2nFirst, 0.1)) {
    const mean = async (one: () => Promise<number>): Promise<number> => {
      let sum = 0;
      for (let i = 0; i < times; i++) sum += await one();
      return sum / times;
    };
    const sizes = [n, n * 2, n * 4];
    const tBare: number[] = [];
    const tPlain: number[] = [];
    for (const sz of sizes) {
      const bSamples: number[] = [];
      const pSamples: number[] = [];
      for (let i = 0; i < 3; i++) {
        bSamples.push(await mean(() => measureCpu(c, barePort, sz, chunk, t, seq)));
        pSamples.push(await mean(() => plainMeasureCpu(sz)));
      }
      tBare.push(Math.min(...bSamples));
      tPlain.push(median(pSamples));
    }
    const E = (i: number) => Math.max(0, tBare[i]! - tPlain[i]!);
    const fl = (i: number) => Math.max(tPlain[i]! * 0.25, 0.05);
    const r1 = E(1) / Math.max(E(0), fl(0));
    const r2 = E(2) / Math.max(E(1), fl(1));
    const r4 = E(2) / Math.max(E(0), fl(0));
    const plainGrowth = tPlain[2]! / Math.max(tPlain[0]!, 0.1);
    const isSuperlinear = ((r1 > 3.0 && r2 > 3.0) || r4 > 9.5) && plainGrowth < 6.0 && tBare[2]! > 2.5 * tPlain[2]!;
    const isExcessive = tBare[2]! > 20 * Math.max(tPlain[2]!, 0.1);
    if (!isSuperlinear && !isExcessive) break;
    if (times === 1 && tBare[2]! < 60) {
      times = Math.min(32, Math.ceil(60 / tBare[2]!));
      continue;
    }
    fail(`chunked-body: ${isSuperlinear ? 'superlinear CPU' : 'excessive CPU vs bare server'} on ${c.kind}`, {
      kind: c.kind, chunk, framing: c.framing, sizes, times,
      bareMs: tBare.map((x) => Number(x.toFixed(2))),
      plainMs: tPlain.map((x) => Number(x.toFixed(2))),
      r1: Number(r1.toFixed(2)), r2: Number(r2.toFixed(2)), r4: Number(r4.toFixed(2)),
      plainGrowth: Number(plainGrowth.toFixed(2))
    });
  }

  // --- In-flight memory scaling check (hold before final byte/chunk) ---
  const mBare2nFirst = await measureInFlightMem(c, barePort, n * 2, chunk, t, seq);
  const mPlain2nFirst = await plainMeasureMem(n * 2);
  if (mBare2nFirst > Math.max(32 * (n * 2), 4 * mPlain2nFirst, 256 * 1024)) {
    const sizes = [n, n * 2, n * 4];
    const mBare: number[] = [];
    const mPlain: number[] = [];
    for (const sz of sizes) {
      const bSamples: number[] = [];
      const pSamples: number[] = [];
      for (let i = 0; i < 3; i++) {
        bSamples.push(await measureInFlightMem(c, barePort, sz, chunk, t, seq));
        pSamples.push(await plainMeasureMem(sz));
      }
      mBare.push(Math.min(...bSamples));
      mPlain.push(median(pSamples));
    }
    const em0 = Math.max(0, mBare[0]! - mPlain[0]!);
    const em2 = Math.max(0, mBare[2]! - mPlain[2]!);
    const detail = {
      kind: c.kind, chunk, framing: c.framing, sizes,
      bareBytes: mBare, plainBytes: mPlain,
      excessPerByte: Number((em2 / sizes[2]!).toFixed(1))
    };
    if (em2 > Math.max(32 * sizes[2]!, 4 * Math.max(mPlain[2]!, sizes[2]!)) && mBare[2]! > 4 * Math.max(mPlain[2]!, 32 * sizes[2]!)) {
      fail(`chunked-body: excessive memory for chunked body on ${c.kind}`, detail);
    }
    if (em2 / Math.max(em0, 4 * sizes[0]!) > 9.5 && mPlain[2]! / Math.max(mPlain[0]!, 4 * sizes[0]!) < 6.0) {
      fail(`chunked-body: superlinear memory on ${c.kind}`, detail);
    }
  }
  return [`scaling:${c.kind}:${chunk}:${c.framing}:${c.variant ?? 'default'}`];
};

const skipReason = (c: Case, t: Target): string | undefined => {
  if (c.kind === 'grpc') {
    if (t.engine === 'uws' || t.engine === 'deno') return 'skip:grpc:engine';
    if (!existsSync(join(t.root, 'dist/grpc.js'))) return 'skip:grpc:not-built';
  }
  // uWS WebSocket is handled inside C++ uWebSockets.js; skip ownWs variant outside node:http.
  if (c.kind === 'websocket' && c.variant === 'ownWs' && t.engine !== 'http') return 'skip:ownWs:engine';
  return undefined;
};

const seed = (kind: Kind, mode: Mode, framing: Framing = 'chunked', chunk = 1, variant?: Case['variant'], size = 4096): Case =>
  ({ kind, mode, framing, chunk, size, salt: 1, ...(variant ? { variant } : {}) });

const area: Area<Case> = {
  id: 21,
  name: 'chunked-body',
  title: 'Chunked body parity and linear CPU/memory across chunk sizes',
  engines: ['bun', 'http', 'uws'] as Engine[],
  noisy: true,
  timeoutMs: 35_000,
  free: ['size', 'salt'],
  seeds: [
    ...ALL_KINDS.map((k) => seed(k, 'parity', 'chunked', 1, undefined, 2048)),
    seed('text', 'parity', 'content-length', 1, undefined, 2048),
    seed('json', 'parity', 'chunked', 1, 'schema', 2048),
    seed('websocket', 'parity', 'chunked', 1, 'ownWs', 2048),
    seed('websocket', 'parity', 'chunked', 1, 'frag', 2048),
    seed('text', 'scaling', 'chunked', 1),
    seed('json', 'scaling', 'chunked', 1),
    seed('form', 'scaling', 'chunked', 1),
    seed('upload', 'scaling', 'chunked', 1),
    seed('multipart', 'scaling', 'chunked', 1),
    seed('websocket', 'scaling', 'chunked', 1, 'ownWs'),
    seed('webhooks', 'scaling', 'chunked', 1),
    seed('mcp', 'scaling', 'chunked', 1),
    seed('idempotency', 'scaling', 'chunked', 1),
    seed('compress', 'scaling', 'chunked', 1),
    seed('grpc', 'scaling', 'chunked', 1)
  ],
  gen(r: Rng): Case {
    const kind = r.pick(ALL_KINDS);
    const mode: Mode = r.bool(0.55) ? 'parity' : 'scaling';
    const framing: Framing = r.bool(0.75) ? 'chunked' : 'content-length';
    const chunk = r.pick([...PARITY_CHUNKS]);
    const size = r.pick([256, 1024, 2048, 4096, 8192]);
    const salt = r.int(1, 10_000);
    let variant: Case['variant'] = 'default';
    if (kind === 'json' && r.bool(0.4)) variant = 'schema';
    else if (kind === 'websocket') variant = r.pick(['default', 'ownWs', 'frag'] as const);
    return { kind, mode, framing, chunk, size, salt, variant };
  },
  async run(c: Case, t: Target): Promise<string[]> {
    const skip = skipReason(c, t);
    if (skip) return [skip];
    return c.mode === 'parity' ? runParity(c, t) : runScaling(c, t);
  }
};

export default area;
