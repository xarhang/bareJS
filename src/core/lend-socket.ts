/**
 * How the workers of `listenCluster()` on Node.js leave out one that is busy. Each worker has its own socket on the port,
 * and Linux divides the new connections between them, whether a worker takes them or not. The main process holds these
 * sockets too. While a worker is busy, or has ended, another one also accepts from its socket.
 */
import { isIP, type Server } from 'node:net';
import * as net from 'node:net';
import { lookup } from 'node:dns/promises';
import { setClusterListen } from './cluster-link';
import { answerMain, watchWorkers, WATCH_MESSAGE as type, type Watched } from './cluster-watch';

/** `UV_TCP_REUSEPORT` */
const REUSE_PORT = 2;
const BACKLOG = 511;

/** The TCP handle of Node.js. `node:cluster` uses it in the same way. */
interface RawSocket {
  close(): void;
  listen(backlog: number): number;
  getsockname(out: { port?: number }): number;
  onconnection?: (err: number, connection: RawSocket) => void;
}

interface Where {
  port: number;
  host?: string;
}

/** Since 22.12, Node.js can share a port on Linux. Before, `node:cluster` hands out all connections itself. */
export const canLend = (): boolean => {
  const { node = '0', bun, deno } = process.versions as Record<string, string | undefined>;
  const [major = 0, minor = 0] = node.split('.').map(Number);
  return process.platform === 'linux' && !bun && !deno && (major > 22 || (major === 22 && minor >= 12)) &&
    typeof (net as any)._createServerHandle === 'function';
};

const bind = (host: string, port: number): RawSocket | undefined => {
  const socket: RawSocket | number = (net as any)._createServerHandle(host, port, isIP(host), undefined, REUSE_PORT);
  if (typeof socket === 'number') return undefined;
  // libuv reports a port in use only to the process that made the socket, and only when it listens. In a worker, the
  // socket would then listen on a random port.
  const address: { port?: number } = {};
  if (socket.getsockname(address) === 0 && address.port) return socket;
  socket.close();
  return undefined;
};

interface Slot {
  /** The worker whose socket this is. A new worker gets the sockets of the one that it replaces. */
  owner?: Watched;
  sockets: Map<string, RawSocket>;
  helper?: Watched;
}

/** The part of the main process. */
export const lendHub = () => {
  const slots = new Map<number, Slot>();
  /** Asked for port 0, the workers all get the one that the first of them got. */
  const chosen = new Map<string, number>();
  let isClosed = false;

  const lend = () => {
    if (isClosed) return;
    const free = [...slots.values()].flatMap(({ owner, sockets }) => (owner && !owner.isBusy && sockets.size > 0 ? [owner] : []));
    const helping = new Map(free.map((w) => [w, 0]));
    const wanting: Array<[number, Slot]> = [];
    for (const [id, slot] of slots) {
      const isNeeded = !slot.owner || slot.owner.isBusy;
      if (slot.helper && isNeeded && helping.has(slot.helper)) helping.set(slot.helper, helping.get(slot.helper)! + 1);
      else {
        slot.helper?.post({ type, back: id });
        slot.helper = undefined;
        if (isNeeded && slot.sockets.size > 0) wanting.push([id, slot]);
      }
    }
    for (const [id, slot] of wanting) {
      let helper: Watched | undefined;
      for (const w of free) if (!helper || helping.get(w)! < helping.get(helper)!) helper = w;
      if (!helper) return;
      helping.set(helper, helping.get(helper)! + 1);
      slot.helper = helper;
      for (const [key, socket] of slot.sockets) helper.post({ type, lend: id, key }, socket);
    }
  };
  const watch = watchWorkers(lend);

  return {
    join(id: number, post: Watched['post']): { receive(message: any): void; leave(): void } {
      const me: Watched = { post };
      const slot: Slot = slots.get(id) ?? { sockets: new Map() };
      slots.set(id, slot);
      return {
        receive(message) {
          if (message?.type !== type || watch.answered(me, message)) return;
          if (message.closed !== undefined) {
            // The app has stopped this server itself
            slot.sockets.get(message.closed)?.close();
            slot.sockets.delete(message.closed);
            return;
          }
          const { host, port } = message.listen;
          const key = `${host} ${port}`;
          const socket = isClosed ? undefined : slot.sockets.get(key) ?? bind(host, port || chosen.get(key) || 0);
          if (socket) {
            if (port === 0) {
              const address: { port?: number } = {};
              socket.getsockname(address);
              chosen.set(key, address.port!);
            }
            slot.sockets.set(key, socket);
            slot.owner = me;
            watch.add(me);
          }
          post({ type, bound: key }, socket);
          lend();
        },
        leave() {
          watch.remove(me);
          if (slot.owner === me) slot.owner = undefined;
          for (const other of slots.values()) if (other.helper === me) other.helper = undefined;
          lend();
        }
      };
    },
    /** Before the workers stop: a socket that is still open here would take connections that nobody accepts. */
    close() {
      isClosed = true;
      watch.stop();
      for (const [id, { sockets, helper }] of slots) {
        helper?.post({ type, back: id });
        for (const socket of sockets.values()) socket.close();
        sockets.clear();
      }
    }
  };
};

/** The part of a worker: from now on, servers that BareJS starts here get their socket from the main process. */
export const borrowSockets = (): void => {
  const servers = new Map<string, Server>();
  const binding = new Map<string, (socket?: RawSocket) => void>();
  const borrowed = new Map<number, RawSocket[]>();

  const giveBack = (id: number) => {
    for (const socket of borrowed.get(id) ?? []) socket.close();
    borrowed.delete(id);
  };
  const send = answerMain((message, socket?: RawSocket) => {
    if (message.back !== undefined) return giveBack(message.back);
    if (message.bound !== undefined) {
      binding.get(message.bound)?.(socket);
      return;
    }
    if (message.lend === undefined || !socket) return;
    const server: any = servers.get(message.key);
    if (!server?._handle) return socket.close();
    // As if it had come through the server's own socket
    socket.onconnection = (err, connection) => {
      const own = server._handle;
      if (own) own.onconnection(err, connection);
      else connection?.close();
    };
    if (socket.listen(BACKLOG) !== 0) return socket.close();
    borrowed.set(message.lend, [...(borrowed.get(message.lend) ?? []), socket]);
  });

  const getSocket = async ({ host, port }: Where) => {
    const address = isIP(host!) ? host! : (await lookup(host!)).address;
    const key = `${address} ${port}`;
    // A second server on a port is a mistake of the app, which `listen()` reports
    if (servers.has(key) || binding.has(key) || !process.connected) return undefined;
    const socket = await new Promise<RawSocket | undefined>((resolve) => {
      binding.set(key, resolve);
      send({ listen: { host: address, port } });
    });
    binding.delete(key);
    return socket && { key, socket };
  };

  setClusterListen((server: Server, where: Where) => {
    getSocket(where).catch(() => undefined).then((got) => {
      if (!got) return server.listen(where);
      servers.set(got.key, server);
      server.once('close', () => {
        servers.delete(got.key);
        send({ closed: got.key });
        if (servers.size === 0) for (const id of [...borrowed.keys()]) giveBack(id);
      });
      server.listen(got.socket as any);
    });
  });
};
