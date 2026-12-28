import type http from 'node:http';
import type net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import {
  BunSocket,
  acceptHttp2,
  createTlsServer,
  listenTcp,
  type BunTcpListener,
  type BunTcpSocket,
  type ConnectionOptions,
  type Transport,
  type TransportTls
} from './transport';

/** One port for the app and gRPC. The first bytes of a connection say which of the two it is for. */

/** The server of `app.listen()`. */
export interface SharedHost {
  /** `http.Server` or `https.Server` of Node.js, or the server of `Bun.serve()`, which then listens inside only. */
  readonly server: any;
  readonly port: number;
  readonly hostname: string;
  readonly reusePort: boolean;
  readonly tls: TransportTls | undefined;
  /** In seconds, as the app has set it. */
  readonly idleTimeout: number | undefined;
}

/** A ClientHello is far smaller. Whatever is not decided by then goes to the server of the app. */
const MAX_HELLO_BYTES = 16_384;
/** For a connection that sends nothing. As long as `Bun.serve()` waits by default. */
const BUN_IDLE_SECONDS = 10;
const NODE_FIRST_BYTES_MS = 60_000;
/** How much one side of a forwarded connection can be behind before the other side has to wait. */
const MAX_BEHIND_BYTES = 262_144;
const LINGER_MS = 1000;
const LOOPBACK = '127.0.0.1';

/** A number says how many bytes it takes at least to know. */
type Kind = 'grpc' | 'app' | number;

/** `PRI ` starts every HTTP/2 connection without TLS, and no request of HTTP/1.1. */
export const kindOfPlain = (bytes: Uint8Array): Kind => {
  const start = [0x50, 0x52, 0x49, 0x20];
  for (let i = 0; i < 4; i++) {
    if (i === bytes.length) return i + 1;
    if (bytes[i] !== start[i]) return 'app';
  }
  return 'grpc';
};

/**
 * Reads the ALPN names that a TLS client offers. A gRPC client offers `h2` and never `http/1.1`. A browser, and every
 * other client that can speak both, offers both.
 */
export const kindOfTls = (bytes: Uint8Array): Kind => {
  // The ClientHello can be spread over several records
  const hello: number[] = [];
  let need = 4;
  for (let at = 0; hello.length < need; ) {
    if (at < bytes.length && bytes[at] !== 22) return 'app';
    if (at + 5 > bytes.length) return at + 5;
    const end = at + 5 + ((bytes[at + 3]! << 8) | bytes[at + 4]!);
    if (end === at + 5) return 'app';
    for (let i = at + 5; i < end && i < bytes.length; i++) hello.push(bytes[i]!);
    if (hello.length > 0 && hello[0] !== 1) return 'app';
    if (hello.length >= 4) need = 4 + ((hello[1]! << 16) | (hello[2]! << 8) | hello[3]!);
    if (need > MAX_HELLO_BYTES) return 'app';
    if (hello.length < need && end > bytes.length) return end;
    at = end;
  }
  const u16 = (at: number): number => ((hello[at] ?? 0) << 8) | (hello[at + 1] ?? 0);
  // Type and length, version, random
  let at = 4 + 2 + 32;
  at += 1 + (hello[at] ?? 0); // Session
  at += 2 + u16(at); // Ciphers
  at += 1 + (hello[at] ?? 0); // Compression
  at += 2;
  let isGrpc = false;
  for (; at + 4 <= need; at += 4 + u16(at + 2)) {
    if (u16(at) !== 16) continue;
    const end = Math.min(at + 4 + u16(at + 2), need);
    for (let i = at + 6; i < end; i += 1 + hello[i]!) {
      const name = String.fromCharCode(...hello.slice(i + 1, Math.min(i + 1 + hello[i]!, end)));
      if (name === 'http/1.1') return 'app';
      if (name === 'h2') isGrpc = true;
    }
  }
  return isGrpc ? 'grpc' : 'app';
};

/** The server of the app goes on listening. Its connections reach it once it is clear that they are not gRPC. */
function shareNode(host: SharedHost, options: ConnectionOptions): Transport {
  const server = host.server as http.Server;
  const kindOf = host.tls ? kindOfTls : kindOfPlain;
  const tlsServer = host.tls ? createTlsServer(host.tls, (socket) => acceptHttp2(socket, options)) : undefined;
  const toApp = server.listeners('connection') as Array<(socket: Socket) => void>;
  const undecided = new Set<Socket>();
  let closed = false;

  server.removeAllListeners('connection');
  server.on('connection', (socket: Socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    let first: Buffer | undefined;
    let need = 1;
    const cut = (): void => void socket.destroy();
    const timer = setTimeout(cut, server.headersTimeout || NODE_FIRST_BYTES_MS);
    timer.unref();
    const forget = (): void => {
      clearTimeout(timer);
      undecided.delete(socket);
    };
    const look = (): void => {
      const chunk = socket.read() as Buffer | null;
      if (chunk === null) return;
      first = first === undefined ? chunk : Buffer.concat([first, chunk]);
      if (first.length < need) return;
      const kind = kindOf(first);
      if (typeof kind === 'number') {
        need = kind;
        return;
      }
      forget();
      socket.off('readable', look);
      socket.off('end', cut);
      socket.off('error', cut);
      socket.off('close', forget);
      socket.unshift(first);
      if (kind === 'app') for (const listener of toApp) listener.call(server, socket);
      else if (tlsServer) tlsServer.emit('connection', socket);
      else {
        // An HTTP server keeps a socket whose client has closed its side
        socket.allowHalfOpen = false;
        acceptHttp2(socket, options);
      }
    };
    undecided.add(socket);
    socket.on('error', cut);
    socket.on('end', cut);
    socket.on('close', forget);
    socket.on('readable', look);
  });

  return {
    // With port 0 it is known only once the server listens
    get port(): number {
      return (server as any).port;
    },
    host: host.hostname,
    async close(): Promise<void> {
      closed = true;
      for (const socket of undecided) socket.destroy();
    }
  };
}

/** What a connection of the shared port is at the moment. */
interface Peer {
  receive(chunk: Buffer): void;
  drain(): void;
  /** The other side sends nothing more. */
  onEnd(): void;
  close(): void;
  /** After too long without traffic. */
  cut?(): void;
}

type PeerSocket = BunTcpSocket<Peer>;

const peerHandlers = {
  data: (socket: PeerSocket, chunk: Buffer): void => socket.data.receive(chunk),
  drain: (socket: PeerSocket): void => socket.data.drain(),
  end: (socket: PeerSocket): void => socket.data.onEnd(),
  close: (socket: PeerSocket): void => socket.data.close(),
  timeout: (socket: PeerSocket): void => socket.data.cut?.(),
  error(): void {}
};

/** One of the two sockets of a forwarded connection. */
class Side implements Peer {
  public other!: Side;
  public closed = false;
  private socket: PeerSocket | undefined;
  private readonly onClose: () => void;
  /** What the network has not taken, or what came before there was a connection. */
  private rest: Buffer[] = [];
  private restBytes = 0;
  private ending = false;
  private paused = false;

  public constructor(socket: PeerSocket | undefined, onClose: () => void) {
    this.socket = socket;
    this.onClose = onClose;
  }

  public open(socket: PeerSocket): void {
    this.socket = socket;
    if (this.closed) socket.terminate();
    else this.drain();
  }

  public receive(chunk: Buffer): void {
    this.other.write(chunk);
  }

  private write(chunk: Buffer): void {
    if (this.closed) return;
    let taken = 0;
    if (this.restBytes === 0 && this.socket !== undefined) {
      taken = this.send(chunk);
      if (taken === chunk.length) return;
    }
    this.rest.push(Buffer.from(chunk.subarray(taken)));
    this.restBytes += chunk.length - taken;
    if (this.restBytes > MAX_BEHIND_BYTES) this.other.pause();
  }

  private send(bytes: Buffer): number {
    const taken = this.socket!.write(bytes, 0, bytes.length);
    if (taken >= 0) return taken;
    // The socket is gone. Bun does not say so by itself while it is paused
    queueMicrotask(() => this.cut());
    return 0;
  }

  public drain(): void {
    while (this.rest.length > 0) {
      const first = this.rest[0]!;
      const taken = this.send(first);
      this.restBytes -= taken;
      if (taken < first.length) {
        this.rest[0] = first.subarray(taken);
        return;
      }
      this.rest.shift();
    }
    this.other.resume();
    if (this.ending) this.finish();
  }

  private pause(): void {
    if (this.paused || this.closed) return;
    this.paused = true;
    this.socket?.pause();
  }

  private resume(): void {
    if (!this.paused || this.closed) return;
    this.paused = false;
    this.socket?.resume();
  }

  public onEnd(): void {
    this.other.finish();
  }

  /** Says that nothing more comes, once everything before it is sent. */
  private finish(): void {
    if (this.closed) return;
    this.ending = true;
    if (this.restBytes > 0 || this.socket === undefined) return;
    this.socket.shutdown();
    // Nothing can come back, so the client only gets a moment to close its side
    if (this.other.closed) setTimeout(() => this.cut(), LINGER_MS).unref?.();
  }

  /** The app has closed its side. Its last reply can still be on its way to a slow client. */
  public settle(seconds: number): void {
    if (this.closed) return;
    this.resume();
    this.socket!.timeout(seconds);
    this.finish();
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rest = [];
    this.restBytes = 0;
    this.onClose();
  }

  public cut(): void {
    if (this.closed) return;
    this.close();
    this.socket?.terminate();
  }
}

/**
 * `Bun.serve()` cannot send the trailers of gRPC, and takes no connection from anyone else. So it listens inside only, and
 * a listener on the port of the app answers gRPC itself and forwards the rest, byte for byte.
 */
function shareBun(host: SharedHost, options: ConnectionOptions): Transport {
  const { Bun } = globalThis as any;
  const { server, hostname } = host;
  const appPort: number = server.port;
  const kindOf = host.tls ? kindOfTls : kindOfPlain;
  const idleSeconds = host.idleTimeout ?? BUN_IDLE_SECONDS;
  /** The clients behind the connections that we make inside, by our port of the connection. */
  const clients = new Map<number, string>();
  const undecided = new Set<Undecided>();
  const outside = new Set<Side>();
  let onLast: (() => void) | undefined;

  const forward = (socket: PeerSocket, port: number, first: Buffer): void => {
    const client = socket.remoteAddress;
    let ourPort: number | undefined;
    const out = new Side(socket, () => {
      outside.delete(out);
      inner.cut();
      if (outside.size === 0) onLast?.();
    });
    const inner = new Side(undefined, () => {
      if (ourPort !== undefined) clients.delete(ourPort);
      out.settle(idleSeconds);
    });
    out.other = inner;
    inner.other = out;
    outside.add(out);
    socket.data = out;
    socket.timeout(0);
    out.receive(first);
    Bun.connect({
      hostname: LOOPBACK,
      port,
      data: inner,
      allowHalfOpen: true,
      socket: {
        ...peerHandlers,
        open(socket: PeerSocket): void {
          // Before the first byte, so that the app has it with the first request
          if (!inner.closed) clients.set((ourPort = socket.localPort), client);
          socket.setNoDelay(true);
          inner.open(socket);
        },
        connectError: () => out.cut()
      }
    }).catch(() => out.cut());
  };

  let tlsServer: net.Server | undefined;
  let grpcPort: Promise<number> | undefined;
  if (host.tls) {
    const started = createTlsServer(host.tls, (socket) => acceptHttp2(socket, options, clients.get(socket.remotePort!)));
    tlsServer = started;
    grpcPort = new Promise((resolve, reject) => {
      started.once('error', reject);
      started.listen(0, LOOPBACK, () => resolve((started.address() as AddressInfo).port));
    });
    grpcPort.catch(() => {});
  }

  class Undecided implements Peer {
    private readonly socket: PeerSocket;
    private first: Buffer | undefined;
    private need = 1;

    public constructor(socket: PeerSocket) {
      this.socket = socket;
      undecided.add(this);
    }

    public receive(chunk: Buffer): void {
      const first = this.first === undefined ? chunk : Buffer.concat([this.first, chunk]);
      if (first.length >= this.need) {
        const kind = kindOf(first);
        if (typeof kind !== 'number') {
          this.decide(kind, first);
          return;
        }
        this.need = kind;
      }
      this.first = first === chunk ? Buffer.from(chunk) : first;
    }

    private decide(kind: 'grpc' | 'app', first: Buffer): void {
      const { socket } = this;
      undecided.delete(this);
      if (kind === 'app') {
        forward(socket, appPort, first);
      } else if (grpcPort === undefined) {
        socket.timeout(0);
        new BunSocket(socket, options).receive(first);
      } else {
        this.first = first;
        this.need = Infinity;
        grpcPort.then(
          (port) => {
            if (socket.data === this) forward(socket, port, this.first!);
          },
          () => this.cut()
        );
      }
    }

    public drain(): void {}

    public onEnd(): void {
      this.cut();
    }

    public close(): void {
      undecided.delete(this);
    }

    public cut(): void {
      this.socket.terminate();
    }
  }

  const listen = (config: Parameters<typeof listenTcp>[0]): BunTcpListener => {
    try {
      return listenTcp(config);
    } catch (err) {
      if ((err as { code?: string }).code !== 'EADDRINUSE') throw err;
      throw new Error(`[BareJS] Port ${host.port} is already in use on ${hostname}. Choose a different port or stop the existing process.`);
    }
  };
  const front = listen({
    hostname,
    port: host.port,
    reusePort: host.reusePort,
    allowHalfOpen: true,
    socket: {
      ...peerHandlers,
      open(socket: PeerSocket): void {
        socket.data = new Undecided(socket);
        socket.setNoDelay(true);
        socket.timeout(BUN_IDLE_SECONDS);
      }
    }
  });

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    front.stop(false);
    tlsServer?.close();
    for (const peer of undecided) peer.cut();
  };

  // To the app, its server is the one on the shared port
  const stopInner = server.stop.bind(server);
  const requestIP = server.requestIP.bind(server);
  const url = new URL(server.url);
  url.port = String(front.port);
  url.hostname = hostname.includes(':') ? `[${hostname}]` : hostname;
  Object.defineProperties(server, {
    port: { value: front.port, configurable: true },
    hostname: { value: hostname, configurable: true },
    url: { value: url, configurable: true },
    requestIP: {
      configurable: true,
      value(req: Request) {
        const inside = requestIP(req);
        const address = inside === null ? undefined : clients.get(inside.port);
        // Nobody else has a reason to connect to the inner port, so it is not taken for the address of a client
        return address === undefined ? null : { address, family: address.includes(':') ? 'IPv6' : 'IPv4', port: inside.port };
      }
    },
    stop: {
      configurable: true,
      value(closeActive = false): Promise<void> {
        close();
        const inner = Promise.resolve(stopInner(closeActive));
        if (closeActive) for (const side of [...outside]) side.cut();
        const last = outside.size === 0 ? undefined : new Promise<void>((resolve) => (onLast = resolve));
        return Promise.all([inner, last]).then(() => {});
      }
    }
  });

  return {
    port: front.port,
    host: hostname,
    async close(): Promise<void> {
      close();
    }
  };
}

/** Answers gRPC on the port of the app. Everything else on it goes on as before. */
export const sharePort = (host: SharedHost, options: ConnectionOptions): Transport =>
  typeof process.versions.bun === 'string' ? shareBun(host, options) : shareNode(host, options);
