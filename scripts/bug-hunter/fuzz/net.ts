/** Raw TCP helpers: the fuzzer must be able to send what a normal HTTP client refuses to send. */
import net from 'node:net';

export interface RawResponse {
  status: number;
  headers: Array<[string, string]>;
  body: Buffer;
  /** The body had the length that the head promised, or the connection closed after a body without a length. */
  complete: boolean;
}

export const header = (r: RawResponse, name: string): string | undefined => r.headers.find(([k]) => k.toLowerCase() === name)?.[1];

/** Parses consecutive HTTP/1.1 responses strictly. `rest` holds bytes that are not a response. */
export const parseResponses = (data: Buffer, methods: string[], closed: boolean): { list: RawResponse[]; rest: Buffer } => {
  const list: RawResponse[] = [];
  let pos = 0;
  while (pos < data.length) {
    const end = data.indexOf('\r\n\r\n', pos);
    if (end === -1) break;
    const lines = data.toString('latin1', pos, end).split('\r\n');
    const start = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(lines[0]!);
    if (!start) break;
    const status = Number(start[1]);
    const headers = lines.slice(1).map((l): [string, string] => {
      const i = l.indexOf(':');
      return [l.slice(0, i), l.slice(i + 1).trim()];
    });
    let at = end + 4;
    if (status >= 100 && status < 200) { pos = at; continue; }
    const r: RawResponse = { status, headers, body: Buffer.alloc(0), complete: true };
    const noBody = methods[list.length] === 'HEAD' || status === 204 || status === 304;
    const length = header(r, 'content-length');
    if (noBody) { /* nothing follows */ }
    else if (/chunked/i.test(header(r, 'transfer-encoding') ?? '')) {
      const parts: Buffer[] = [];
      r.complete = false;
      while (true) {
        const nl = data.indexOf('\r\n', at);
        if (nl === -1) { at = data.length; break; }
        const size = parseInt(data.toString('latin1', at, nl), 16);
        if (!Number.isFinite(size) || nl + 2 + size + 2 > data.length) { at = data.length; break; }
        parts.push(data.subarray(nl + 2, nl + 2 + size));
        at = nl + 2 + size + 2;
        if (size === 0) { r.complete = true; break; }
      }
      r.body = Buffer.concat(parts);
    } else if (length !== undefined) {
      r.body = data.subarray(at, at + Number(length));
      r.complete = r.body.length === Number(length);
      at += Number(length);
    } else {
      r.body = data.subarray(at);
      r.complete = closed;
      at = data.length;
    }
    list.push(r);
    pos = Math.min(at, data.length);
  }
  return { list, rest: data.subarray(pos) };
};

export interface Exchange { data: Buffer; closed: boolean; list: RawResponse[]; rest: Buffer }

/** Sends `chunks` on one connection and reads until `methods.length` responses arrived, the server closed, or `ms`. */
export const exchange = (
  port: number, chunks: Array<string | Buffer>, methods: string[],
  { ms = 1500, gap = 0, settle = 0, localAddress }: { ms?: number; gap?: number; settle?: number; localAddress?: string } = {}
): Promise<Exchange> =>
  new Promise((resolve) => {
    let data = Buffer.alloc(0);
    let done = false;
    let timer: any;
    const socket = net.connect({ port, host: '127.0.0.1', localAddress });
    socket.setNoDelay(true);
    const finish = (closed: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ data, closed, ...parseResponses(data, methods, closed) });
    };
    timer = setTimeout(() => finish(false), ms);
    let settling = false;
    socket.on('data', (d) => {
      data = Buffer.concat([data, d as Buffer]);
      if (settling || methods.length === 0) return;
      const { list } = parseResponses(data, methods, false);
      if (list.length >= methods.length && list.every((r) => r.complete)) {
        settling = true;
        if (settle > 0) setTimeout(() => finish(false), settle);
        else finish(false);
      }
    });
    socket.on('error', () => finish(true));
    socket.on('close', () => finish(true));
    socket.on('connect', async () => {
      for (const c of chunks) {
        if (done || socket.destroyed) return;
        socket.write(typeof c === 'string' ? Buffer.from(c, 'latin1') : c);
        if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      }
    });
  });

/** One request as raw bytes. Text is sent as UTF-8 bytes. */
export const rawRequest = (method: string, path: string, headers: Array<[string, string]> = [], body?: string | Buffer, close = false): Buffer => {
  const b = body === undefined ? undefined : Buffer.from(body as any);
  const lines = [`${method} ${path} HTTP/1.1`, 'Host: localhost', ...headers.map(([k, v]) => `${k}: ${v}`)];
  if (b && !headers.some(([k]) => /^(content-length|transfer-encoding)$/i.test(k))) lines.push(`Content-Length: ${b.length}`);
  if (close) lines.push('Connection: close');
  return Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), b ?? Buffer.alloc(0)]);
};

/** A request target or header value that can be sent on one line. */
export const oneLine = (s: string): string => s.replace(/[\0-\x20\x7f]/g, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'));
export const headerSafe = (s: string): string => s.replace(/[\0-\x08\x0a-\x1f\x7f]/g, '').trim();

export const wsFrame = (opcode: number, payload: Buffer | string, { fin = true, mask = true, rsv = 0 } = {}): Buffer => {
  const p = Buffer.from(payload as any);
  const len = p.length < 126 ? 0 : p.length < 65536 ? 2 : 8;
  const head = Buffer.alloc(2 + len + (mask ? 4 : 0));
  head[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
  head[1] = (mask ? 0x80 : 0) | (len === 0 ? p.length : len === 2 ? 126 : 127);
  if (len === 2) head.writeUInt16BE(p.length, 2);
  if (len === 8) head.writeBigUInt64BE(BigInt(p.length), 2);
  if (!mask) return Buffer.concat([head, p]);
  const key = Buffer.from([0x11, 0xa2, 0x33, 0xc4]);
  key.copy(head, 2 + len);
  const out = Buffer.from(p);
  for (let i = 0; i < out.length; i++) out[i]! ^= key[i & 3]!;
  return Buffer.concat([head, out]);
};

export const wsHandshake = (path: string, headers: Array<[string, string]> = []): Buffer => rawRequest('GET', path, [
  ['Upgrade', 'websocket'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Version', '13'], ['Sec-WebSocket-Key', 'dGhlIHNhbXBsZSBub25jZQ=='], ...headers
]);

/** Splits server frames. */
export const wsParse = (data: Buffer): Array<{ op: number; fin: boolean; data: Buffer }> => {
  const out: Array<{ op: number; fin: boolean; data: Buffer }> = [];
  let i = 0;
  while (i + 2 <= data.length) {
    let len = data[i + 1]! & 0x7f;
    let at = i + 2;
    if (len === 126) { if (at + 2 > data.length) break; len = data.readUInt16BE(at); at += 2; }
    else if (len === 127) { if (at + 8 > data.length) break; len = Number(data.readBigUInt64BE(at)); at += 8; }
    if (at + len > data.length) break;
    out.push({ op: data[i]! & 15, fin: (data[i]! & 0x80) !== 0, data: data.subarray(at, at + len) });
    i = at + len;
  }
  return out;
};
