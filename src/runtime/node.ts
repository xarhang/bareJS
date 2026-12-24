import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createReadStream, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import type { RuntimeDriver, RuntimeFileHandle, RuntimePasswordConfig, ServeOptions, ServerHandle } from './types';
import { TRUSTED_FRAMING } from '../core/context';
import { isDevEnv } from '../core/env';
import { isValidHostHeader } from '../core/proxy-ip';
import { readBodyStart } from './body-start';
import { serveUws, tryLoadUws } from './uws';
import { attachNodeWebSocket } from './node-ws';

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

function toWebRequest(req: IncomingMessage, maxBodySize: number, signal?: AbortSignal, isTls = false): { request?: Request; errorStatus?: number } {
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

  const hasBody = method !== 'GET' && method !== 'HEAD';
  let body: ReadableStream<Uint8Array> | undefined;
  if (hasBody) {
    let total = 0;
    let closed = false;
    const nodeStream = req;
    body = new ReadableStream<Uint8Array>({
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
      cancel() {
        closed = true;
        nodeStream.pause();
      }
    });
  }

  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (signal) init.signal = signal;
  if (body) {
    init.body = body;
    init.duplex = 'half';
  }
  try {
    const webReq = new Request(url, init);
    (webReq as any)[TRUSTED_FRAMING] = true;
    return { request: webReq };
  } catch {
    return { errorStatus: 400 };
  }
}

async function writeWebResponse(webRes: Response, res: ServerResponse): Promise<void> {
  if (res.writableEnded || res.destroyed) return;

  const headersObj: Record<string, string | string[]> = {};
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    headersObj[key] = value;
  });
  const cookies = typeof (webRes.headers as any).getSetCookie === 'function'
    ? (webRes.headers as any).getSetCookie()
    : [];
  if (cookies.length > 0) {
    headersObj['set-cookie'] = cookies;
  }
  if (webRes.status === 413 && !headersObj['connection']) {
    headersObj['connection'] = 'close';
  }

  const status = webRes.status;
  const setLength = (length: number) => {
    if (status !== 204 && status !== 304 && headersObj['content-length'] === undefined && headersObj['transfer-encoding'] === undefined) {
      headersObj['content-length'] = String(length);
    }
  };

  if (!webRes.body) {
    if (res.req?.method !== 'HEAD') setLength(0);
    res.writeHead(status, headersObj);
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
      res.writeHead(status, headersObj);
      res.end(start.chunk);
      return;
    }
    res.writeHead(status, headersObj);
    res.flushHeaders();
    let buffered = start.chunk;
    while (true) {
      let value = buffered;
      if (value) {
        buffered = undefined;
      } else {
        const read = await (start.next ?? reader.read());
        start.next = undefined;
        if (read.done) break;
        value = read.value;
      }
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value && value.byteLength > 0) {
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
    if (res.headersSent) res.destroy();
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

/** BareJS exported `nodeDriver`. */
export const nodeDriver: RuntimeDriver = {
  name: 'node',

  serve(opts: ServeOptions): ServerHandle {
    if (opts.engine !== 'http') {
      const uwsMod = tryLoadUws();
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
    const reqHandler = async (req: IncomingMessage, res: ServerResponse) => {
      inFlight++;
      const ac = new AbortController();
      const onAbortClose = () => {
        if (!res.writableEnded && !res.writableFinished) {
          ac.abort();
        }
      };
      res.once('close', onAbortClose);

      try {
        const parsed = toWebRequest(req, opts.maxRequestBodySize, ac.signal, Boolean(opts.tls));
        if (parsed.errorStatus || !parsed.request) {
          const status = parsed.errorStatus === 400 ? 400 : 413;
          const msg = status === 400 ? 'Bad Request' : 'Payload Too Large';
          res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ status: 'error', message: msg }));
          req.resume();
          return;
        }

        const peerIp = req.socket?.remoteAddress;
        try {
          const webRes = await opts.fetch(parsed.request, peerIp);
          await writeWebResponse(webRes, res);
        } catch (err: any) {
          if (!res.headersSent) {
            const status = err?.status === 413 ? 413 : 500;
            res.writeHead(status, { 'content-type': 'application/json', ...(status === 413 ? { connection: 'close' } : {}) });
            const msg = status === 413
              ? 'Payload Too Large'
              : (isDevEnv() ? (err?.message || 'Internal Server Error') : 'Internal Server Error');
            res.end(JSON.stringify({ status: 'error', message: msg }));
          } else if (!res.writableEnded) {
            res.end();
          }
        }
      } finally {
        res.off('close', onAbortClose);
        inFlight--;
        if (draining && inFlight === 0 && typeof (server as any).closeIdleConnections === 'function') {
          queueMicrotask(() => (server as any).closeIdleConnections());
        }
      }
    };
    const toNodePem = (v?: string | Uint8Array): string | Buffer | undefined =>
      v === undefined
        ? undefined
        : typeof v === 'string'
          ? (v.includes('-----BEGIN') ? v : readFileSync(v))
          : Buffer.from(v);
    const server = opts.tls
      ? createHttpsServer(
          {
            key: toNodePem(opts.tls.keyFileName ?? opts.tls.key),
            cert: toNodePem(opts.tls.certFileName ?? opts.tls.cert),
            ...(opts.tls.passphrase ? { passphrase: opts.tls.passphrase } : {}),
            ...(opts.tls.ca ? { ca: toNodePem(opts.tls.ca) } : {})
          },
          reqHandler
        )
      : createServer(reqHandler);

    if (opts.ws) {
      attachNodeWebSocket(server, opts.ws, activeWsSockets);
    }

    const listenOpts: any = { port: opts.port, host: opts.hostname };
    if (opts.reusePort && process.platform === 'linux') {
      // Node >= 22.12 supports reusePort on Linux; macOS/Windows throw ENOTSUP
      const parts = process.versions?.node?.split('.').map(Number) || [];
      if ((parts[0] ?? 0) > 22 || ((parts[0] ?? 0) === 22 && (parts[1] ?? 0) >= 12)) {
        listenOpts.reusePort = true;
      }
    }
    server.listen(listenOpts);

    const ready = new Promise<void>((resolve, reject) => {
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
        } else if (typeof (server as any).closeIdleConnections === 'function') {
          (server as any).closeIdleConnections();
        }
        server.close(() => resolve());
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
        return Readable.toWeb(createReadStream(path));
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
        return Readable.toWeb(createReadStream(path, { start, end: endInclusive }));
      }
    };
  },

  password: {
    async hash(data: string, cfg: RuntimePasswordConfig): Promise<string> {
      if (cfg.algorithm === 'bcrypt') {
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
        return bcrypt.default ? bcrypt.default.hash(data, cost) : bcrypt.hash(data, cost);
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
            '[BareJS] bcrypt verification on Node.js requires optional peer dependency "bcryptjs".'
          );
        }
        try {
          return Boolean(await (bcrypt.default ? bcrypt.default.compare(data, hash) : bcrypt.compare(data, hash)));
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
          '[BareJS] Argon2id verification on Node.js requires optional peer dependency "@node-rs/argon2".'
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
