import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { lazyFileStream } from './file-stream';
import { createReadStream, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import * as zlib from 'node:zlib';
import type { RuntimeDriver, RuntimeFileHandle, RuntimePasswordConfig, ServeOptions, ServerHandle } from './types';
import { TRUSTED_FRAMING } from '../core/context';
import { isDevEnv } from '../core/env';
import { LazyReply, LazyRequest } from '../core/lazy-request';
import { isValidHostHeader } from '../core/proxy-ip';
import { LAZY_METHODS, originOf, PLAIN_TARGET_RE } from './plain-target';
import { readBodyStart } from './body-start';
import { readyOf } from './ready';
import { listenOn } from '../core/cluster-link';
import { serveUws, tryLoadUws } from './uws';
import { createWsRelay } from '../core/ws-relay';
import { attachNodeWebSocket, shouldUpgradeCallback, WS_CLOSE } from './node-ws';
import { readsForm } from '../utils/form-params';
import { readsWholeBody } from '../core/whole-body';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const MAX_SCRYPT_N = 131072; // 2^17
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 16;
const MAX_SCRYPT_MEM = 128 * 1024 * 1024; // 128MB cap

function scryptAsync(password: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { ...opts, maxmem: MAX_SCRYPT_MEM + 1024 * 1024 }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

async function hashScrypt(data: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(data, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `$scrypt$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

async function verifyScrypt(data: string, hash: string): Promise<boolean> {
  const parts = hash.split('$');
  if (parts.length !== 5 || parts[1] !== 'scrypt') return false;
  const params: Record<string, number> = Object.create(null);
  for (const kv of parts[2]!.split(',')) {
    const [k, v] = kv.split('=');
    if (k && v) params[k] = Number(v);
  }
  const N = params.N ?? SCRYPT_N;
  const r = params.r ?? SCRYPT_R;
  const p = params.p ?? SCRYPT_P;
  if (
    !Number.isInteger(N) || N < 1024 || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0 ||
    !Number.isInteger(r) || r < 1 || r > MAX_SCRYPT_R ||
    !Number.isInteger(p) || p < 1 || p > MAX_SCRYPT_P ||
    128 * N * r * p > MAX_SCRYPT_MEM
  ) {
    return false;
  }
  const salt = Buffer.from(parts[3]!, 'base64url');
  const expected = Buffer.from(parts[4]!, 'base64url');
  if (salt.length === 0 || salt.length > 128 || expected.length === 0 || expected.length > 256) return false;
  const derived = await scryptAsync(data, salt, expected.length, { N, r, p });
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** Request body bytes held for a handler that has not read them yet, before the client is slowed down. */
const BODY_BUFFER_BYTES = 256 * 1024;
/** Rough memory cost of one queued chunk besides its bytes, so tiny chunks count too. */
const BODY_CHUNK_OVERHEAD = 256;
/** Longest wait of a graceful `stop()` for open connections, the same as on Bun. */
const STOP_TIMEOUT_MS = 5000;
/** How long a client that still sends its too large body has to read the 413. */
const LINGER_MS = 2000;

const PEER_IP = Symbol('barejs.peerIp');

const SMALL_FILE_BYTES = 64 * 1024;

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.csv': 'text/csv; charset=utf-8',
};

/** The body of a request, as it arrives. It starts to read at once. */
function openBody(nodeStream: IncomingMessage, maxBodySize: number, res?: ServerResponse): ReadableStream<Uint8Array> {
  let total = 0;
  let closed = false;
  let responded = false;
  // The rest of the body must not keep the connection from its next request
  res?.once('finish', () => {
    responded = true;
    nodeStream.resume();
  });
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk: Buffer) => {
        if (closed) return;
        total += chunk.byteLength;
        if (total > maxBodySize) {
          closed = true;
          const err: any = new Error('Payload Too Large');
          err.status = 413;
          try { controller.error(err); } catch {}
          nodeStream.pause();
          return;
        }
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if (!responded) {
            if (controller.desiredSize! <= 0) nodeStream.pause();
          } else if (controller.desiredSize! < -maxBodySize) {
            // Already answered, and only tiny chunks can cost this much. Nobody reads them, so drop the rest.
            closed = true;
            controller.error(new Error('The request was answered before its body was read'));
          }
        } catch {
          closed = true;
          nodeStream.pause();
        }
      });
      nodeStream.on('end', () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch {}
      });
      nodeStream.on('error', (err) => {
        if (closed) return;
        closed = true;
        try { controller.error(err); } catch {}
      });
    },
    pull() {
      if (!closed) nodeStream.resume();
    },
    cancel() {
      closed = true;
      nodeStream.pause();
    }
  }, { highWaterMark: BODY_BUFFER_BYTES, size: (chunk) => chunk!.byteLength + BODY_CHUNK_OVERHEAD });
}

function toWebRequest(req: IncomingMessage, maxBodySize: number, signal?: AbortSignal, isTls = false, res?: ServerResponse): { request?: Request; errorStatus?: number } {
  const rawUrl = req.url || '/';
  const rawHost = req.headers.host;
  const hasHostHeader = rawHost !== undefined;
  if (hasHostHeader && (typeof rawHost !== 'string' || rawHost.trim() === '')) {
    return { errorStatus: 400 };
  }
  let host = hasHostHeader ? rawHost.trim() : 'localhost';
  if (!isValidHostHeader(host)) {
    return { errorStatus: 400 };
  }
  const method = req.method || 'GET';
  const scheme = isTls ? 'https' : 'http';
  let url: string;
  if (/^https?:\/\//i.test(rawUrl)) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { errorStatus: 400 };
    }
    if (parsed.protocol !== `${scheme}:` || parsed.username || parsed.password || !isValidHostHeader(parsed.host)) {
      return { errorStatus: 400 };
    }
    if (hasHostHeader) {
      let headerHostNormalized = host.toLowerCase();
      if (!isTls && headerHostNormalized.endsWith(':80')) {
        headerHostNormalized = headerHostNormalized.slice(0, -3);
      } else if (isTls && headerHostNormalized.endsWith(':443')) {
        headerHostNormalized = headerHostNormalized.slice(0, -4);
      }
      if (headerHostNormalized !== parsed.host.toLowerCase()) {
        return { errorStatus: 400 };
      }
    } else {
      host = parsed.host;
    }
    url = `${scheme}://${host}${parsed.pathname}${parsed.search}`;
  } else if (rawUrl === '*' && method.toUpperCase() === 'OPTIONS') {
    url = `${scheme}://${host}/`;
  } else if (rawUrl.startsWith('/')) {
    url = `${scheme}://${host}${rawUrl}`;
  } else {
    return { errorStatus: 400 };
  }

  const clRaw = req.headers['content-length'];
  if (clRaw !== undefined) {
    const cl = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw);
    if (Number.isFinite(cl) && cl > maxBodySize) {
      return { errorStatus: 413 };
    }
  }

  const headers = new Headers();
  const raw = req.rawHeaders;
  let hostCount = 0;
  if (raw && raw.length > 0) {
    for (let i = 0; i < raw.length; i += 2) {
      const hk = raw[i]!;
      if (hk.toLowerCase() === 'host') {
        hostCount++;
        if (hostCount > 1) return { errorStatus: 400 };
      }
      headers.append(hk, raw[i + 1]!);
    }
  } else {
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        if (k.toLowerCase() === 'host' && v.length > 1) return { errorStatus: 400 };
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }
  }

  const body = method !== 'GET' && method !== 'HEAD' ? openBody(req, maxBodySize, res) : null;
  try {
    return { request: makeRequest(url, method, headers, body, signal) };
  } catch {
    return { errorStatus: 400 };
  }
}

function makeRequest(url: string, method: string, headers: Headers, body: ReadableStream<Uint8Array> | null, signal?: AbortSignal): Request {
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (signal) init.signal = signal;
  if (body) {
    init.body = body;
    init.duplex = 'half';
  }
  const webReq = new Request(url, init);
  if (body) readsWholeBody(readsForm(webReq));
  (webReq as any)[TRUSTED_FRAMING] = true;
  return webReq;
}

const realRequest = (lazy: LazyRequest, body: ReadableStream<Uint8Array> | null): Request => {
  const headers = new Headers();
  const raw = lazy.incoming.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) headers.append(raw[i]!, raw[i + 1]!);
  return makeRequest(lazy.url, lazy.method, headers, body, lazy.signal);
};

/** A light request for the common case. `undefined`: anything unusual, which `toWebRequest()` checks and answers. */
function toLazyRequest(req: IncomingMessage, res: ServerResponse, maxBodySize: number, isTls: boolean): LazyRequest | undefined {
  const target = req.url!;
  const allowsBody = LAZY_METHODS[req.method!];
  if (allowsBody === undefined || !PLAIN_TARGET_RE.test(target)) return undefined;
  const { headers, rawHeaders } = req;
  const { host } = headers;
  if (host === undefined || headers.expect !== undefined) return undefined;
  let hosts = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.length === 4 && rawHeaders[i]!.toLowerCase() === 'host') hosts++;
  }
  if (hosts !== 1) return undefined;
  const origin = originOf(host);
  if (origin === undefined) return undefined;
  const length = headers['content-length'];
  if (length !== undefined && !(Number(length) <= maxBodySize)) return undefined;
  const expectsBody = allowsBody && (headers['transfer-encoding'] !== undefined || (length !== undefined && Number(length) > 0));
  return new LazyRequest(
    `${isTls ? 'https' : 'http'}${origin}${target}`, req.method!, req, allowsBody, expectsBody, maxBodySize, realRequest,
    (lazy) => openBody(lazy.incoming, maxBodySize, res)
  );
}

/** Sends a reply that nobody turned into a real `Response`, in one write. */
function writeLazyReply(out: unknown, res: ServerResponse): boolean {
  if (res.writableEnded || res.destroyed) return false;
  const reply = LazyReply.send(out);
  if (!reply) return false;
  const head: string[] = [];
  for (const name in reply.headers) head.push(name, reply.headers[name]!);
  head.push('content-length', String(Buffer.byteLength(reply.body)));
  res.writeHead(reply.status, head);
  res.end(reply.body);
  return true;
}

/**
 * Ends a reply that failed halfway together with its connection. A reply behind another one on the connection has no
 * socket yet, and Node.js 24 later sends what it holds and keeps the connection open, so that the client takes the next
 * reply for the rest of this one.
 */
function breakReply(res: ServerResponse): void {
  const queued = !res.socket;
  res.destroy();
  if (queued) res.once('socket', (socket) => socket.destroy());
}

/**
 * Call before a 413 that closes the connection. Node.js closes it at once, and with body bytes still unread the system
 * then sends a reset, which can make a client that is still sending lose the reply (on Windows always, on Linux under
 * load). So this ends only our side, and throws away what still comes until the client is done, for `LINGER_MS` at most.
 */
function lingerAfterReply(req: IncomingMessage, res: ServerResponse): void {
  if (req.complete) return;
  // Behind another reply on the connection there is no socket yet
  if (!res.socket) {
    res.once('socket', () => lingerAfterReply(req, res));
    return;
  }
  const socket = res.socket;
  const { destroySoon } = socket;
  // Node.js calls this once the last reply of a connection is written
  socket.destroySoon = () => {
    socket.destroySoon = destroySoon;
    if (req.complete || socket.destroyed) {
      socket.destroySoon();
      return;
    }
    // Node.js may have stopped to read this socket, and only its own 'resume' listener starts that again
    socket.pause();
    socket.once('resume', () => {
      // The HTTP parser gets nothing more, so that no further request on this connection can run
      const parsers = socket.listeners('data') as ((chunk: Buffer) => void)[];
      socket.on('data', () => {});
      for (const parser of parsers) socket.off('data', parser);
    });
    socket.resume();
    socket.end();
    const timer = setTimeout(() => socket.destroy(), LINGER_MS);
    socket.once('close', () => clearTimeout(timer));
  };
}

async function writeWebResponse(webRes: Response, res: ServerResponse): Promise<void> {
  if (res.writableEnded || res.destroyed) {
    // The client left before the handler replied: stop the source, or it would run forever
    await webRes.body?.cancel().catch(() => {});
    return;
  }

  const headersObj: Record<string, string | string[]> = {};
  let hasCookies = false;
  webRes.headers.forEach((value, key) => {
    if (key === 'set-cookie') hasCookies = true;
    else headersObj[key] = value;
  });
  if (hasCookies) headersObj['set-cookie'] = webRes.headers.getSetCookie();
  if (webRes.status === 413 && !headersObj['connection']) {
    headersObj['connection'] = 'close';
    if (res.req) lingerAfterReply(res.req, res);
  }

  const status = webRes.status;
  const isHead = res.req?.method === 'HEAD';
  // The real length replaces a declared one: more or fewer bytes on a kept connection would be read as part of
  // the next response. `fetch()` responses declare the compressed length of a body that is already decompressed.
  const setLength = (length: number) => {
    if (status === 204 || status === 304 || isHead) return;
    if (headersObj['transfer-encoding'] !== undefined) delete headersObj['transfer-encoding'];
    headersObj['content-length'] = String(length);
  };

  const writeHead = (flush = false) => {
    res.writeHead(status, headersObj);
    // Behind another request on the connection, Node keeps its `100 Continue` for later, and headers that are sent
    // together with the body would go out before it
    if (flush || res.req?.headers.expect !== undefined) res.flushHeaders();
  };

  if (!webRes.body) {
    setLength(0);
    writeHead();
    res.end();
    return;
  }

  const reader = webRes.body.getReader();
  const sock = res.socket;
  const onClientClose = () => {
    if (!res.writableFinished) {
      reader.cancel().catch(() => {});
    }
  };
  res.once('close', onClientClose);
  sock?.once('close', onClientClose);
  try {
    if (res.destroyed || res.writableEnded) {
      await reader.cancel().catch(() => {});
      return;
    }
    const start = await readBodyStart(reader);
    if (res.destroyed || res.writableEnded) {
      await reader.cancel().catch(() => {});
      return;
    }
    if (start.complete) {
      setLength(start.chunk?.byteLength ?? 0);
      writeHead();
      res.end(start.chunk);
      return;
    }
    let remaining = Infinity;
    if (!isHead) {
      if (headersObj['transfer-encoding'] !== undefined) delete headersObj['transfer-encoding'];
      const declared = headersObj['content-length'];
      // `fetch()` decompresses the body but keeps the compressed length and `content-encoding`
      if (typeof declared === 'string' && /^\d+$/.test(declared) && !headersObj['content-encoding'] && !webRes.url) remaining = Number(declared);
      else if (declared !== undefined) delete headersObj['content-length'];
    }
    // A first chunk goes out together with the headers
    writeHead(!(start.chunk && start.chunk.byteLength > 0));
    let buffered = start.chunk;
    while (true) {
      let value = buffered;
      if (value) {
        buffered = start.second;
        start.second = undefined;
      } else {
        const read = await (start.next ?? reader.read());
        start.next = undefined;
        if (read.done) {
          if (remaining !== Infinity && remaining > 0) throw new Error('Response body is shorter than its Content-Length');
          break;
        }
        value = read.value;
      }
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value && value.byteLength > 0) {
        remaining -= value.byteLength;
        if (remaining < 0) throw new Error('Response body is longer than its Content-Length');
        const ok = res.write(value);
        if (!ok) {
          await new Promise<void>((resolve) => {
            const onDrain = () => { res.off('close', onClose); resolve(); };
            const onClose = () => { res.off('drain', onDrain); resolve(); };
            res.once('drain', onDrain);
            res.once('close', onClose);
          });
        }
      }
    }
  } catch (err) {
    // A body that fails halfway must not look like a complete response
    if (res.headersSent) breakReply(res);
    throw err;
  } finally {
    res.off('close', onClientClose);
    sock?.off('close', onClientClose);
    try { reader.releaseLock(); } catch {}
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

/**
 * Replaces half surrogate pairs by U+FFFD, like Bun does. On such a password bcryptjs 2 never ends
 * and takes all memory.
 */
const wellFormed = (text: string): string => Buffer.from(text).toString();

/** BareJS exported `nodeDriver`. */
export const nodeDriver: RuntimeDriver = {
  name: 'node',

  serve(opts: ServeOptions): ServerHandle {
    if (opts.engine !== 'http') {
      const uwsMod = tryLoadUws(opts.engine === 'uws');
      if (uwsMod) {
        return serveUws(opts, uwsMod);
      }
      if (opts.engine === 'uws') {
        throw new Error("[BareJS] engine: 'uws' was requested, but 'uWebSockets.js' is not installed.");
      }
    }
    let inFlight = 0;
    let draining = false;
    const activeWsSockets = new Set<any>();
    const isTls = Boolean(opts.tls);
    const onDone = () => {
      inFlight--;
      if (draining && inFlight === 0 && typeof (server as any).closeIdleConnections === 'function') {
        // Later, because a reply can be sent before Node.js has seen the end of its request, and until then it is not idle
        setImmediate(() => (server as any).closeIdleConnections());
      }
    };
    const writeError = (err: any, res: ServerResponse) => {
      if (!res.headersSent) {
        const status = err?.status === 413 ? 413 : 500;
        if (status === 413 && res.req) lingerAfterReply(res.req, res);
        res.writeHead(status, { 'content-type': 'application/json', ...(status === 413 ? { connection: 'close' } : {}) });
        const msg = status === 413
          ? 'Payload Too Large'
          : (isDevEnv() ? (err?.message || 'Internal Server Error') : 'Internal Server Error');
        res.end(JSON.stringify({ status: 'error', message: msg }));
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };
    const peerOf = (req: IncomingMessage): string => req.socket?.remoteAddress ?? (req.socket as any)?.[PEER_IP] ?? '0.0.0.0';

    type LazyFetch = (req: LazyRequest, peerIp?: string) => any;
    /** The caller has already counted the request in `inFlight`. */
    const lazyHandler = (lazy: LazyRequest, fetch: LazyFetch, res: ServerResponse): void => {
      let out: any;
      try {
        out = fetch(lazy, peerOf(lazy.incoming));
        lazy.keepBody();
        if (writeLazyReply(out, res)) {
          onDone();
          return;
        }
      } catch (err) {
        writeError(err, res);
        onDone();
        return;
      }
      const onAbortClose = () => {
        if (!res.writableEnded && !res.writableFinished) lazy.abort();
      };
      res.once('close', onAbortClose);
      const finish = () => {
        res.off('close', onAbortClose);
        onDone();
      };
      const fail = (err: any) => {
        try { writeError(err, res); } finally { finish(); }
      };
      const send = (webRes: Response): void => {
        try {
          if (!writeLazyReply(webRes, res)) {
            writeWebResponse(LazyReply.real(webRes), res).then(finish, fail);
            return;
          }
        } catch (err) {
          fail(err);
          return;
        }
        finish();
      };
      if (typeof out?.then === 'function') out.then(send, fail);
      else send(out);
    };

    /**
     * Runs after Node.js has gone through all the bytes that came with the headers. A small body is mostly among them, and
     * then the handler can have it without waiting. If it is not complete, the handler starts now all the same.
     */
    const bodyHandler = (lazy: LazyRequest, fetch: LazyFetch, res: ServerResponse): void => {
      const { incoming } = lazy;
      // Not `incoming.complete`, which Node.js sets only after this. Chunked bodies have no length and are never taken here.
      if (!incoming.destroyed && incoming.readableLength === Number(incoming.headers['content-length'])) {
        const bytes: Buffer | null = incoming.read();
        if (bytes) lazy.hold(bytes);
      }
      lazyHandler(lazy, fetch, res);
    };

    const reqHandler = (req: IncomingMessage, res: ServerResponse): void => {
      const fetch = opts.lazyFetch?.();
      const lazy = fetch ? toLazyRequest(req, res, opts.maxRequestBodySize, isTls) : undefined;
      if (lazy) {
        inFlight++;
        if (lazy.expectsBody) process.nextTick(bodyHandler, lazy, fetch!, res);
        else lazyHandler(lazy, fetch!, res);
      } else void webHandler(req, res);
    };
    const webHandler = async (req: IncomingMessage, res: ServerResponse) => {
      inFlight++;
      const ac = new AbortController();
      const onAbortClose = () => {
        if (!res.writableEnded && !res.writableFinished) {
          ac.abort();
        }
      };
      res.once('close', onAbortClose);

      try {
        const parsed = toWebRequest(req, opts.maxRequestBodySize, ac.signal, isTls, res);
        if (parsed.errorStatus || !parsed.request) {
          const status = parsed.errorStatus === 400 ? 400 : 413;
          const msg = status === 400 ? 'Bad Request' : 'Payload Too Large';
          if (status === 413) lingerAfterReply(req, res);
          res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ status: 'error', message: msg }));
          req.resume();
          return;
        }

        const peerIp = peerOf(req);
        try {
          const webRes = await opts.fetch(parsed.request, peerIp);
          await writeWebResponse(webRes, res);
        } catch (err: any) {
          writeError(err, res);
        }
      } finally {
        res.off('close', onAbortClose);
        onDone();
      }
    };
    const toNodePem = (v?: string | Uint8Array): string | Buffer | undefined =>
      v === undefined
        ? undefined
        : typeof v === 'string'
          ? (v.includes('-----BEGIN') ? v : readFileSync(v))
          : Buffer.from(v);
    const upgradeOpts: object = opts.ws ? { shouldUpgradeCallback } : {};
    const server = opts.tls
      ? createHttpsServer(
          {
            key: toNodePem(opts.tls.keyFileName ?? opts.tls.key),
            cert: toNodePem(opts.tls.certFileName ?? opts.tls.cert),
            ...(opts.tls.passphrase ? { passphrase: opts.tls.passphrase } : {}),
            ...upgradeOpts,
            ...(opts.tls.ca ? { ca: toNodePem(opts.tls.ca) } : {})
          },
          reqHandler
        )
      : createServer(upgradeOpts, reqHandler);

    // A socket forgets its address when the client closes it, which can be before the request is handled
    const sockets = new Set<any>();
    server.on(opts.tls ? 'secureConnection' : 'connection', (socket: any) => {
      socket[PEER_IP] = socket.remoteAddress;
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const closeIdle: (() => void) | undefined = (server as any).closeIdleConnections?.bind(server);
    if (closeIdle) {
      // `server.close()` calls this too. For Node.js a connection is idle once its reply was handed to the socket, so
      // it would cut a reply that a slow client is still receiving.
      (server as any).closeIdleConnections = () => {
        for (const socket of sockets) {
          if (socket.writableLength > 0) {
            setTimeout(() => (server as any).closeIdleConnections(), 10).unref();
            return;
          }
        }
        closeIdle();
      };
    }

    if (opts.ws) {
      attachNodeWebSocket(server, opts.ws, activeWsSockets, false, (deliver) => createWsRelay(opts, deliver),
        opts.wsMaxPayloadLength != null ? Math.max(1, Number(opts.wsMaxPayloadLength)) : undefined);
    }

    const listenOpts: any = { port: opts.port, host: opts.hostname };
    if (opts.reusePort && process.platform === 'linux') {
      // Node >= 22.12 supports reusePort on Linux; macOS/Windows throw ENOTSUP
      const parts = process.versions?.node?.split('.').map(Number) || [];
      if ((parts[0] ?? 0) > 22 || ((parts[0] ?? 0) === 22 && (parts[1] ?? 0) >= 12)) {
        listenOpts.reusePort = true;
      }
    }
    listenOn(server, listenOpts);

    const ready = readyOf(server, (resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      const onErr = (err: any) => {
        if (err?.code === 'EADDRINUSE') {
          reject(new Error(`[BareJS] Port ${opts.port} is already in use on ${opts.hostname}. Choose a different port or stop the existing process.`));
        } else {
          reject(err);
        }
      };
      server.once('error', onErr);
      server.once('listening', () => {
        server.removeListener('error', onErr);
        resolve();
      });
      server.once('close', resolve); // Closed before it started
    });

    const stopFn = (closeActiveConnections = false) =>
      new Promise<void>((resolve) => {
        draining = true;
        if (closeActiveConnections) {
          for (const sock of activeWsSockets) {
            try { sock.destroy(); } catch {}
          }
          activeWsSockets.clear();
          if (typeof (server as any).closeAllConnections === 'function') {
            (server as any).closeAllConnections();
          }
        } else {
          for (const sock of activeWsSockets) {
            try { sock[WS_CLOSE]?.(1001, 'Server is shutting down'); } catch {}
          }
          if (typeof (server as any).closeIdleConnections === 'function') (server as any).closeIdleConnections();
        }
        const timer = setTimeout(() => {
          for (const sock of activeWsSockets) sock.destroy();
          resolve();
        }, STOP_TIMEOUT_MS);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });

    Object.defineProperty(server, 'port', {
      get() {
        const a = server.address();
        return typeof a === 'object' && a ? a.port : opts.port;
      },
      configurable: true
    });
    (server as any).stop = stopFn;
    (server as any).ready = ready;

    return {
      stop: stopFn,
      get port() {
        const a = server.address();
        return typeof a === 'object' && a ? a.port : opts.port;
      },
      raw: server
    };
  },

  gzip(data: Uint8Array, level: number): Uint8Array {
    return new Uint8Array(zlib.gzipSync(data, { level }));
  },

  zstd: typeof (zlib as any).zstdCompressSync === 'function'
    ? (data: Uint8Array): Uint8Array => new Uint8Array((zlib as any).zstdCompressSync(data))
    : undefined,

  openFile(path: string): RuntimeFileHandle {
    const ext = extname(path).toLowerCase();
    const mime = MIME_MAP[ext] || 'application/octet-stream';
    return {
      type: mime,
      full(size?: number) {
        // Opening a stream costs far more than reading a small file
        if (size !== undefined && size <= SMALL_FILE_BYTES) {
          const data = readFileSync(path);
          if (data.byteLength === size) return data;
        }
        return lazyFileStream(() => createReadStream(path));
      },
      slice(start: number, endExclusive: number) {
        if (endExclusive <= start) {
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            }
          });
        }
        const endInclusive = endExclusive - 1;
        return lazyFileStream(() => createReadStream(path, { start, end: endInclusive }));
      }
    };
  },

  password: {
    async hash(data: string, cfg: RuntimePasswordConfig): Promise<string> {
      if (cfg.algorithm === 'bcrypt') {
        // bcryptjs ignores everything after byte 72, so any password with the same start would match.
        if (Buffer.byteLength(data) > 72) {
          throw Object.assign(new Error('[BareJS] Password is longer than 72 bytes, the bcrypt limit'), { status: 400 });
        }
        let bcrypt: any;
        try {
          const pkg = 'bcryptjs';
          bcrypt = await import(pkg);
        } catch {
          throw new Error(
            '[BareJS] bcrypt hashing on Node.js requires optional peer dependency "bcryptjs". Install it with: npm install bcryptjs'
          );
        }
        const cost = Math.max(4, Math.min(31, cfg.timeCost));
        return (bcrypt.default ?? bcrypt).hash(wellFormed(data), cost);
      }
      let argon2: any;
      try {
        const pkg = '@node-rs/argon2';
        argon2 = await import(pkg);
      } catch {
        return hashScrypt(data);
      }
      const fn = argon2.hash ?? argon2.default?.hash;
      return fn(data, {
        algorithm: argon2.Algorithm?.Argon2id ?? 2,
        memoryCost: cfg.memoryCost,
        timeCost: cfg.timeCost
      });
    },

    async verify(data: string, hash: string): Promise<boolean> {
      if (!hash || typeof hash !== 'string') return false;
      if (hash.startsWith('$scrypt$')) {
        return verifyScrypt(data, hash);
      }
      if (/^\$2[aby]\$/.test(hash)) {
        let bcrypt: any;
        try {
          const pkg = 'bcryptjs';
          bcrypt = await import(pkg);
        } catch {
          throw new Error(
            '[BareJS] bcrypt verification on Node.js requires optional peer dependency "bcryptjs". Install it with: npm install bcryptjs'
          );
        }
        try {
          return Boolean(await (bcrypt.default ?? bcrypt).compare(wellFormed(data), hash));
        } catch {
          return false;
        }
      }
      if (!hash.startsWith('$argon2')) {
        return false;
      }
      let argon2: any;
      try {
        const pkg = '@node-rs/argon2';
        argon2 = await import(pkg);
      } catch {
        throw new Error(
          '[BareJS] Argon2id verification on Node.js requires optional peer dependency "@node-rs/argon2". Install it with: npm install @node-rs/argon2'
        );
      }
      const fn = argon2.verify ?? argon2.default?.verify;
      try {
        return Boolean(await fn(hash, data));
      } catch {
        return false;
      }
    }
  }
};
