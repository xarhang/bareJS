import { Buffer } from 'node:buffer';
import { lookup } from 'node:dns/promises';
import net, { type AddressInfo, type Socket } from 'node:net';
import tls from 'node:tls';
import { listenOn } from '../core/cluster-link';
import { H2Connection, type H2Handler, type H2Options, type H2Socket } from './h2';

/** How long a client has to close its side, before the socket is cut. */
const LINGER_MS = 1000;

export interface TransportTls {
  key: string | Uint8Array;
  cert: string | Uint8Array;
  passphrase?: string;
  ca?: string | Uint8Array | Array<string | Uint8Array>;
}

/** What happens on a connection. */
export interface ConnectionOptions {
  connection: H2Options;
  handler: H2Handler;
  onOpen(connection: H2Connection): void;
  onClose(connection: H2Connection): void;
}

export interface TransportOptions extends ConnectionOptions {
  port: number;
  host: string;
  reusePort: boolean;
  tls: TransportTls | undefined;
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

  public write(bytes: Buffer, length: number): boolean {
    // The socket may keep it until the network takes it. A copy of a small piece costs less than a new buffer
    const keep = length > 32_768;
    this.socket.write(keep ? bytes.subarray(0, length) : Buffer.from(bytes.subarray(0, length)));
    return keep;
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

/** What we use of a socket of `Bun.listen()`. */
export interface BunTcpSocket<Data> {
  data: Data;
  readonly remoteAddress: string;
  readonly localPort: number;
  /** Returns how many bytes it has taken, or -1 when it is closed. */
  write(bytes: Uint8Array, offset: number, length: number): number;
  setNoDelay(on: boolean): boolean;
  /** Seconds without traffic. */
  timeout(seconds: number): void;
  pause(): void;
  resume(): void;
  /** Closes both directions, once everything is sent. */
  end(): void;
  /** Closes only ours. The other side can go on. */
  shutdown(): void;
  terminate(): void;
}

export interface BunTcpListener {
  readonly port: number;
  readonly hostname: string;
  stop(closeActive: boolean): void;
}

/** A socket of Bun without node:net around it, which saves about a seventh of the time of a small call. */
export class BunSocket implements H2Socket {
  private readonly connection: H2Connection;
  private readonly options: ConnectionOptions;
  private readonly socket: BunTcpSocket<any>;
  private ended = false;
  /** What the network has not taken. */
  private rest: Buffer[] = [];
  private restBytes = 0;
  private closing: (() => void) | undefined = undefined;

  public constructor(socket: BunTcpSocket<any>, options: ConnectionOptions) {
    this.socket = socket;
    this.options = options;
    socket.data = this;
    this.connection = new H2Connection(this, options.handler, options.connection, socket.remoteAddress ?? '0.0.0.0');
    options.onOpen(this.connection);
  }

  public receive(chunk: Buffer): void {
    this.connection.receive(chunk);
  }

  /** The client closes the connection, with all its calls. */
  public onEnd(): void {
    this.destroy();
  }

  public close(): void {
    this.ended = true;
    this.connection.abort();
    this.options.onClose(this.connection);
  }

  public write(bytes: Buffer, length: number): boolean {
    if (this.ended) return false;
    const taken = this.restBytes > 0 ? 0 : this.send(bytes, 0, length);
    if (taken === length) return false;
    this.rest.push(Buffer.from(bytes.subarray(taken, length)));
    this.restBytes += length - taken;
    return false;
  }

  public pending(): number {
    return this.restBytes;
  }

  private send(bytes: Buffer, offset: number, length: number): number {
    const taken = this.socket.write(bytes, offset, length);
    if (taken >= 0) return taken;
    // The client has gone. Bun does not say so while the socket is paused, so nothing would ever end the calls
    queueMicrotask(() => {
      this.connection.abort();
      this.destroy();
    });
    return 0;
  }

  public drain(): void {
    while (this.rest.length > 0) {
      const first = this.rest[0]!;
      const taken = this.send(first, 0, first.length);
      this.restBytes -= taken;
      if (taken < first.length) {
        this.rest[0] = first.subarray(taken);
        return;
      }
      this.rest.shift();
    }
    this.closing?.();
    this.connection.onDrain();
  }

  public pause(): void {
    this.socket.pause();
  }

  public resume(): void {
    this.socket.resume();
  }

  public end(hurry: boolean): void {
    const cut = (): void => {
      setTimeout(() => this.destroy(), LINGER_MS).unref?.();
    };
    if (hurry) cut();
    this.closing = () => {
      this.closing = undefined;
      if (!hurry) cut();
      this.socket.end();
    };
    if (this.restBytes === 0) this.closing();
  }

  public destroy(): void {
    if (this.ended) return;
    this.ended = true;
    this.rest = [];
    this.restBytes = 0;
    this.socket.terminate();
  }
}

export const listenTcp = (config: { port: number; [option: string]: unknown }): BunTcpListener => {
  try {
    return (globalThis as any).Bun.listen(config);
  } catch (err) {
    // Bun leaves out the reason, except in `code`
    const { code, message } = err as { code?: string; message: string };
    if (code !== undefined) (err as Error).message = `listen ${code}: ${message}:${config.port}`;
    throw err;
  }
};

async function listenBun(options: TransportOptions): Promise<Transport> {
  // As node:net does it, so that `host` says the same on every runtime
  const hostname = net.isIP(options.host) ? options.host : (await lookup(options.host)).address;
  let open = 0;
  let onLast: (() => void) | undefined;
  const listener = listenTcp({
    hostname,
    port: options.port,
    reusePort: options.reusePort,
    socket: {
      open(socket: BunTcpSocket<BunSocket>): void {
        socket.setNoDelay(true);
        open++;
        new BunSocket(socket, options);
      },
      data: (socket: BunTcpSocket<BunSocket>, chunk: Buffer): void => socket.data.receive(chunk),
      drain: (socket: BunTcpSocket<BunSocket>): void => socket.data.drain(),
      close(socket: BunTcpSocket<BunSocket>): void {
        socket.data.close();
        if (--open === 0) onLast?.();
      },
      error(): void {}
    }
  });
  return {
    port: listener.port,
    host: listener.hostname,
    close: () =>
      new Promise<void>((resolve) => {
        onLast = resolve;
        listener.stop(false);
        if (open === 0) resolve();
      })
  };
}

const toPem = (v: string | Uint8Array): string | Buffer =>
  typeof v === 'string' ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);

/** Takes over a socket of node:net or node:tls. */
export const acceptHttp2 = (socket: Socket, options: ConnectionOptions, peerIp = socket.remoteAddress ?? '0.0.0.0'): void => {
  socket.on('error', () => {});
  socket.setNoDelay(true);
  const connection = new H2Connection(new NodeSocket(socket), options.handler, options.connection, peerIp);
  options.onOpen(connection);
  socket.on('data', (chunk: Buffer) => connection.receive(chunk));
  socket.on('drain', () => connection.onDrain());
  socket.once('close', () => {
    connection.abort();
    options.onClose(connection);
  });
};

/** Gives `accept` the clients that have agreed on `h2` through ALPN, and closes the others. */
export const createTlsServer = ({ key, cert, passphrase, ca }: TransportTls, accept: (socket: Socket) => void): net.Server => {
  const server = tls.createServer(
    {
      key: toPem(key),
      cert: toPem(cert),
      ...(passphrase !== undefined ? { passphrase } : {}),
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
  return server;
};

/** Accepts HTTP/2 connections: over TLS with the ALPN name `h2`, or without TLS from clients that know it is HTTP/2. */
export async function listenHttp2(options: TransportOptions): Promise<Transport> {
  if (typeof process.versions.bun === 'string' && options.tls === undefined) return listenBun(options);

  const accept = (socket: Socket): void => acceptHttp2(socket, options);
  const server = options.tls !== undefined ? createTlsServer(options.tls, accept) : net.createServer(accept);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    const where: { port: number; host: string; reusePort?: boolean } = { port: options.port, host: options.host };
    // Node.js has it on Linux only and throws elsewhere. app.listen() asks for it by default, and leaves it out there too.
    if (options.reusePort && (process.versions.bun || process.platform === 'linux')) where.reusePort = true;
    listenOn(server, where, () => {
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
