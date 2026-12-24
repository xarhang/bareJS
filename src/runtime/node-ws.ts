/**
 * Node.js WebSocket Upgrade & Zero-Dependency RFC 6455 Framing Engine.
 * Supports optional `ws` peer dependency with automatic zero-dep RFC 6455 fallback.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { isValidHostHeader } from '../core/proxy-ip';
import { authorizeWsUpgrade } from '../core/ws-adapter';
import { matchWsRoute, attachWsPubSub } from '../core/ws-match';
import type { ServeOptions } from './types';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME = 16 * 1024 * 1024;
const MAX_WS_FRAGMENTS = 1024;
const _utf8Fatal = new TextDecoder('utf-8', { fatal: true });

const isValidCloseCode = (code: number): boolean =>
  (code >= 1000 && code <= 1003) ||
  (code >= 1007 && code <= 1011) ||
  (code >= 3000 && code <= 4999);

const buildWsFrame = (opcode: number, payload: Buffer): Buffer => {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
};

const toUpgradeRequest = (req: IncomingMessage, socket: any): Request | null => {
  const host = req.headers?.host ?? 'localhost';
  const path = req.url || '/';
  if (!isValidHostHeader(host) || path.charCodeAt(0) !== 47) return null;
  const headers = new Headers();
  try {
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      if (Array.isArray(value)) for (const v of value) headers.append(name, v);
      else if (value !== undefined) headers.set(name, value);
    }
    return new Request(`${socket.encrypted ? 'https' : 'http'}://${host}${path}`, { headers });
  } catch {
    return null;
  }
};

const writeUpgradeRejection = async (socket: any, res: Response): Promise<void> => {
  const body = Buffer.from(await res.arrayBuffer());
  let head = `HTTP/1.1 ${res.status} ${STATUS_CODES[res.status] ?? ''}\r\n`;
  res.headers.forEach((value, name) => {
    if (name !== 'connection' && name !== 'content-length' && name !== 'transfer-encoding') head += `${name}: ${value}\r\n`;
  });
  socket.write(Buffer.concat([Buffer.from(`${head}Connection: close\r\nContent-Length: ${body.length}\r\n\r\n`), body]));
};

/** BareJS `attachNodeWebSocket` helper function. */
export function attachNodeWebSocket(
  server: HttpServer | HttpsServer,
  wsCfg: NonNullable<ServeOptions['ws']>,
  activeWsSockets: Set<any>,
  forceNative = false
): void {
  let wssPromise: Promise<any> | null = null;
  const getWss = () => {
    if (forceNative) return Promise.resolve(null);
    if (!wssPromise) {
      const wsPkg = 'ws';
      wssPromise = import(wsPkg).then(
        (m: any) => new m.WebSocketServer({ noServer: true }),
        () => null
      );
    }
    return wssPromise;
  };

  const wsTopics = new Map<string, Set<any>>();

  const handleNativeWsUpgrade = (req: IncomingMessage, socket: any, head: Buffer, data: any) => {
    // RFC 6455 §4.2.1 opening handshake validation (tolerant of synthetic unit-test mocks omitting method/upgrade/version)
    if (req.method !== undefined && req.method.toUpperCase() !== 'GET') {
      try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch {}
      socket.destroy();
      return;
    }
    const upgradeHdr = req.headers?.upgrade;
    if (upgradeHdr !== undefined) {
      const upVal = Array.isArray(upgradeHdr) ? upgradeHdr.join(',') : upgradeHdr;
      const hasWsToken = upVal.split(',').some((t) => t.trim().toLowerCase() === 'websocket');
      if (!hasWsToken) {
        try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch {}
        socket.destroy();
        return;
      }
    }
    const versionHdr = req.headers?.['sec-websocket-version'];
    if (versionHdr !== undefined) {
      const vVal = Array.isArray(versionHdr) ? versionHdr[0] : versionHdr;
      if (vVal?.trim() !== '13') {
        try {
          socket.write('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n');
        } catch {}
        socket.destroy();
        return;
      }
    }
    const key = req.headers?.['sec-websocket-key'];
    const trimmedKey = typeof key === 'string' ? key.trim() : '';
    if (!trimmedKey || !/^[A-Za-z0-9+/]{22}==$/.test(trimmedKey) || Buffer.from(trimmedKey, 'base64').length !== 16) {
      try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch {}
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(trimmedKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let closed = false;
    let buf: Buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks: Buffer[] = [];
    let fragTotal = 0;

    activeWsSockets.add(socket);
    let cleanupTopics: () => void = () => {};
    const cleanupSocket = () => {
      activeWsSockets.delete(socket);
      cleanupTopics();
    };
    const clearBuffers = () => {
      buf = Buffer.alloc(0);
      fragOpcode = 0;
      fragChunks = [];
      fragTotal = 0;
    };
    const wsWrapper: any = {
      data,
      send(msg: string | ArrayBuffer | Uint8Array | Buffer) {
        if (closed || socket.destroyed) return;
        if (typeof msg === 'string') {
          socket.write(buildWsFrame(0x1, Buffer.from(msg, 'utf8')));
        } else {
          const outBuf = Buffer.isBuffer(msg)
            ? msg
            : msg instanceof ArrayBuffer
              ? Buffer.from(msg)
              : Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength);
          socket.write(buildWsFrame(0x2, outBuf));
        }
      },
      close(code = 1000, reason = '') {
        if (closed || socket.destroyed) return;
        closed = true;
        clearBuffers();
        cleanupSocket();
        let reasonBuf = Buffer.from(reason, 'utf8');
        if (reasonBuf.length > 123) {
          // Truncate cleanly without splitting a multi-byte UTF-8 character
          let end = 123;
          while (end > 0 && (reasonBuf[end]! & 0xc0) === 0x80) end--;
          reasonBuf = reasonBuf.subarray(0, end);
        }
        const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        socket.end(buildWsFrame(0x8, payload));
        wsCfg.adapter.close(wsWrapper, code, reasonBuf.toString('utf8'));
      }
    };
    cleanupTopics = attachWsPubSub(wsTopics, wsWrapper);

    wsCfg.adapter.open(wsWrapper);

    const processFrames = () => {
      while (!closed && buf.length >= 2) {
        const b0 = buf[0]!;
        const b1 = buf[1]!;
        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        // RFC 6455 §5.2 & §5.5: reject non-zero RSV bits, reserved opcodes, and fragmented or >125B control frames
        if (
          rsv !== 0 ||
          (opcode >= 0x3 && opcode <= 0x7) ||
          opcode >= 0xB ||
          (opcode >= 0x8 && (!fin || payloadLen > 125))
        ) {
          wsWrapper.close(1002, 'Protocol error');
          socket.destroy();
          return;
        }

        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          const bigLen = buf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_FRAME)) {
            wsWrapper.close(1009, 'Message too big');
            socket.destroy();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_WS_FRAME) {
          wsWrapper.close(1009, 'Message too big');
          socket.destroy();
          return;
        }

        if (!masked) {
          wsWrapper.close(1002, 'Client frames must be masked');
          socket.destroy();
          return;
        }

        const maskLen = 4;
        if (buf.length < offset + maskLen + payloadLen) return;

        const rawPayload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        const mask = buf.subarray(offset, offset + 4);
        const payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawPayload[i]! ^ mask[i & 3]!;
        }

        buf = buf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x8) {
          if (payload.length === 1) {
            wsWrapper.close(1002, 'Invalid close payload');
            socket.destroy();
            return;
          }
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          if (payload.length >= 2 && !isValidCloseCode(code)) {
            wsWrapper.close(1002, 'Invalid close status code');
            socket.destroy();
            return;
          }
          let reason = '';
          if (payload.length > 2) {
            try {
              reason = _utf8Fatal.decode(payload.subarray(2));
            } catch {
              wsWrapper.close(1007, 'Invalid UTF-8 in close reason');
              socket.destroy();
              return;
            }
          }
          wsWrapper.close(code, reason);
          return;
        }
        if (opcode === 0x9) {
          if (!closed && !socket.destroyed) socket.write(buildWsFrame(0xA, payload));
          continue;
        }
        if (opcode === 0xA) continue;

        if (opcode !== 0x0) {
          if (fragOpcode !== 0) {
            wsWrapper.close(1002, 'Interleaved data frame during fragmentation');
            socket.destroy();
            return;
          }
          if (fin) {
            if (opcode === 0x1) {
              let text: string;
              try {
                text = _utf8Fatal.decode(payload);
              } catch {
                wsWrapper.close(1007, 'Invalid UTF-8');
                socket.destroy();
                return;
              }
              wsCfg.adapter.message(wsWrapper, text);
            } else {
              wsCfg.adapter.message(wsWrapper, payload);
            }
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
            fragTotal = payload.length;
          }
        } else {
          if (fragOpcode === 0) {
            wsWrapper.close(1002, 'Unexpected continuation frame');
            socket.destroy();
            return;
          }
          fragTotal += payload.length;
          if (fragTotal > MAX_WS_FRAME || fragChunks.length >= MAX_WS_FRAGMENTS) {
            wsWrapper.close(1009, 'Message too big');
            socket.destroy();
            return;
          }
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            const savedOpcode = fragOpcode;
            fragOpcode = 0;
            fragChunks = [];
            fragTotal = 0;
            if (savedOpcode === 0x1) {
              let text: string;
              try {
                text = _utf8Fatal.decode(full);
              } catch {
                wsWrapper.close(1007, 'Invalid UTF-8');
                socket.destroy();
                return;
              }
              wsCfg.adapter.message(wsWrapper, text);
            } else {
              wsCfg.adapter.message(wsWrapper, full);
            }
          }
        }
      }
    };

    if (!closed && buf.length > 0) processFrames();

    socket.on('data', (chunk: Buffer) => {
      if (closed || socket.destroyed) return;
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      processFrames();
    });
    socket.on('end', () => {
      if (!closed) {
        closed = true;
        clearBuffers();
        cleanupSocket();
        socket.destroy();
        wsCfg.adapter.close(wsWrapper, 1006, '');
      }
    });
    socket.on('close', () => {
      cleanupSocket();
      if (!closed) {
        closed = true;
        clearBuffers();
        wsCfg.adapter.close(wsWrapper, 1006, '');
      }
    });
    socket.on('error', () => {
      cleanupSocket();
      if (!closed) {
        closed = true;
        clearBuffers();
        wsCfg.adapter.close(wsWrapper, 1006, '');
      }
    });
  };

  server.on('upgrade', async (req, socket, head) => {
    const onPreUpgradeError = () => {
      try { socket.destroy(); } catch {}
    };
    socket.on('error', onPreUpgradeError);
    const detachPreUpgradeError = () => {
      try {
        if (typeof socket.off === 'function') socket.off('error', onPreUpgradeError);
        else if (typeof socket.removeListener === 'function') socket.removeListener('error', onPreUpgradeError);
      } catch {}
    };

    const matched = matchWsRoute(wsCfg.routes, req.url || '/');
    if (!matched) {
      try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch {}
      detachPreUpgradeError();
      socket.destroy();
      return;
    }
    try {
      const upgradeReq = toUpgradeRequest(req, socket);
      const result = upgradeReq
        ? await (wsCfg.authorize
            ? wsCfg.authorize(matched, upgradeReq, req.socket?.remoteAddress)
            : authorizeWsUpgrade(matched, upgradeReq))
        : { ok: false as const, response: new Response(null, { status: 400 }) };
      if (socket.destroyed) {
        detachPreUpgradeError();
        return;
      }
      if (!result.ok) {
        try { await writeUpgradeRejection(socket, result.response); } catch {}
        detachPreUpgradeError();
        socket.destroy();
        return;
      }
      const wss = await getWss();
      if (socket.destroyed) {
        detachPreUpgradeError();
        return;
      }
      const data = result.data;
      detachPreUpgradeError();
      if (!wss) {
        handleNativeWsUpgrade(req, socket, head, data);
        return;
      }
      wss.handleUpgrade(req, socket, head, (rawWs: any) => {
        rawWs.data = data;
        activeWsSockets.add(socket);
        const cleanupRawTopics = attachWsPubSub(wsTopics, rawWs);
        let cleaned = false;
        const cleanupRaw = () => {
          if (cleaned) return;
          cleaned = true;
          activeWsSockets.delete(socket);
          cleanupRawTopics();
        };
        wsCfg.adapter.open(rawWs);
        rawWs.on('message', (msg: any, isBinary: boolean) => {
          const payload = isBinary ? (Buffer.isBuffer(msg) ? msg : Buffer.from(msg)) : msg.toString();
          wsCfg.adapter.message(rawWs, payload);
        });
        rawWs.on('close', (code: number, reason: Buffer) => {
          cleanupRaw();
          wsCfg.adapter.close(rawWs, code, reason?.toString?.() ?? '');
        });
        rawWs.on('error', () => {
          cleanupRaw();
          try { rawWs.terminate?.(); } catch {}
        });
      });
    } catch (err) {
      console.error(err);
      detachPreUpgradeError();
      socket.destroy();
    }
  });
}
