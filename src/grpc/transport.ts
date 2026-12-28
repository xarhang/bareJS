import { Buffer } from 'node:buffer';
import net, { type AddressInfo, type Socket } from 'node:net';
import tls from 'node:tls';
import { H2Connection, type H2Handler, type H2Options, type H2Socket } from './h2';

/** How long a client has to close its side, before the socket is cut. */
const LINGER_MS = 1000;

export interface TransportTls {
  key: string | Uint8Array;
  cert: string | Uint8Array;
  ca?: string | Uint8Array | Array<string | Uint8Array>;
}

export interface TransportOptions {
  port: number;
  host: string;
  reusePort: boolean;
  tls: TransportTls | undefined;
  connection: H2Options;
  handler: H2Handler;
  onOpen(connection: H2Connection): void;
  onClose(connection: H2Connection): void;
}

export interface Transport {
  readonly port: number;
  readonly host: string;
  /** Takes no new connections. Resolves when the last one is gone. */
  close(): Promise<void>;
}

/** A socket of node:net or node:tls. */
class NodeSocket implements H2Socket {
  private readonly socket: Socket;

  public constructor(socket: Socket) {
    this.socket = socket;
  }

  public write(bytes: Buffer, length: number): void {
    // A copy: the socket may keep it until the network takes it
    this.socket.write(Buffer.from(bytes.subarray(0, length)));
  }

  public pending(): number {
    return this.socket.writableLength;
  }

  public pause(): void {
    this.socket.pause();
  }

  public resume(): void {
    this.socket.resume();
  }

  public end(hurry: boolean): void {
    const socket = this.socket;
    const cut = (): void => {
      setTimeout(() => socket.destroy(), LINGER_MS).unref?.();
    };
    if (hurry) cut();
    else socket.once('finish', cut);
    socket.resume();
    socket.end();
  }

  public destroy(): void {
    this.socket.destroy();
  }
}

const toPem = (v: string | Uint8Array): string | Buffer =>
  typeof v === 'string' ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);

/** Accepts HTTP/2 connections: over TLS with the ALPN name `h2`, or without TLS from clients that know it is HTTP/2. */
export async function listenHttp2(options: TransportOptions): Promise<Transport> {
  const accept = (socket: Socket): void => {
    socket.on('error', () => {});
    socket.setNoDelay(true);
    const connection = new H2Connection(
      new NodeSocket(socket),
      options.handler,
      options.connection,
      socket.remoteAddress ?? '0.0.0.0'
    );
    options.onOpen(connection);
    socket.on('data', (chunk: Buffer) => connection.receive(chunk));
    socket.on('drain', () => connection.onDrain());
    socket.once('close', () => {
      connection.abort();
      options.onClose(connection);
    });
  };

  let server: net.Server;
  if (options.tls !== undefined) {
    const { key, cert, ca } = options.tls;
    server = tls.createServer(
      {
        key: toPem(key),
        cert: toPem(cert),
        ...(ca !== undefined ? { ca: Array.isArray(ca) ? ca.map(toPem) : toPem(ca) } : {}),
        minVersion: 'TLSv1.2',
        ALPNProtocols: ['h2']
      },
      (socket) => {
        if (socket.alpnProtocol === 'h2') {
          accept(socket);
          return;
        }
        socket.on('error', () => {});
        socket.destroy();
      }
    );
    server.on('tlsClientError', () => {});
  } else {
    server = net.createServer(accept);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    const where: { port: number; host: string; reusePort?: boolean } = { port: options.port, host: options.host };
    // Node.js has it on Linux only and throws elsewhere. app.listen() asks for it by default, and leaves it out there too.
    if (options.reusePort && (process.versions.bun || process.platform === 'linux')) where.reusePort = true;
    server.listen(where, () => {
      server.removeListener('error', reject);
      server.on('error', () => {});
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    host: address.address,
    close: () => new Promise<void>((resolve) => void server.close(() => resolve()))
  };
}
