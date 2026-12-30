/**
 * How the workers of `listenCluster()` on Bun leave out one that is busy. Each worker has its own socket on the port, and
 * Linux divides the new connections between them, whether a worker takes them or not. While one is busy, a socket filter
 * sends new connections to the others. `Bun.serve()` cannot accept from the socket of another process, as in
 * lend-socket.ts. Where the filter cannot be used, Linux divides as before.
 */
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { answerMain, watchWorkers, WATCH_MESSAGE as type, type Watched } from './cluster-watch';

/** After this worker was busy itself, its messages come later than its timers. */
const AFTER_MESSAGES_MS = 10;
/** The filter goes when the main process does not confirm it for so long. */
const FILTER_MS = 1000;
const CONFIRM_MS = 300;
/** A worker that does not start to listen for so long does not hold up the others any longer. */
const TURN_MS = 3000;

const SOL_SOCKET = 1;
const SO_REUSEPORT = 15;
const SO_ACCEPTCONN = 30;
const SO_ATTACH_REUSEPORT_CBPF = 51;
const SO_DETACH_REUSEPORT_BPF = 68;

interface Member extends Watched {
  /** Ports that it listens on, once it does. */
  ports?: number[];
}

/** Every TCP socket of the system that listens. */
const listeners = (): Array<{ port: number; inode: string }> => {
  const found: Array<{ port: number; inode: string }> = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue; // A system without IPv6 has only the first one
    }
    for (const line of text.split('\n')) {
      // `sl local_address rem_address st`, where the state 0A is LISTEN. A server can have very many other lines.
      if (!line.includes(' 0A ')) continue;
      const parts = line.trim().split(/\s+/);
      if (parts[3] === '0A') found.push({ port: parseInt(parts[1]!.split(':')[1]!, 16), inode: parts[9]! });
    }
  }
  return found;
};

/** The part of the main process. */
export const steerHub = () => {
  /** In the order in which Linux keeps their sockets: as they came, and the last one moves to the place of one that goes. */
  const order: Member[] = [];
  let turns: Member[] = [];
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let isOff = false;
  /** The worker that has set the filter, while there is one. */
  let steering: Member | undefined;
  /** All that were asked to set one since it was last removed. A slow worker can do so after the others have removed theirs. */
  const setters = new Set<Member>();
  /** Whether a filter can be there. */
  let isDirty = false;
  let triedAt = 0;

  const off = () => {
    isOff = true;
    watch.stop();
    steer();
  };
  /** Whether all sockets on our ports are ours. With an app of its own there, we would not know the places. */
  const isAlone = () => {
    // The list can miss a socket while others come and go
    for (let i = 0; i < 3; i++) {
      const all = listeners();
      if (order[0]!.ports!.every((port) => all.filter((l) => l.port === port).length === order.length)) return true;
    }
    return false;
  };
  const steer = () => {
    const free = order.filter((m) => !m.isBusy);
    if (free.length === 0) return;
    const isNeeded = !isOff && free.length < order.length && isAlone();
    triedAt = performance.now();
    const by = free[0]!;
    if (!isNeeded) {
      if (!isDirty) return;
      // A worker takes its messages in order, so each removes also a filter that it has not set yet
      for (const m of new Set([by, ...setters])) m.post({ type, to: [] });
      setters.clear();
      steering = undefined;
      isDirty = false;
      return;
    }
    // Or the worker before would remove the new filter, when it hears no more of its own
    if (steering && steering !== by) steering.post({ type, forget: true });
    by.post({ type, to: free.map((m) => order.indexOf(m)) });
    steering = by;
    setters.add(by);
    isDirty = true;
  };
  const watch = watchWorkers<Member>(steer, () => {
    if (performance.now() - triedAt > CONFIRM_MS && order.some((m) => m.isBusy)) steer();
  });
  const nextTurn = () => {
    clearTimeout(turnTimer);
    const next = turns[0];
    if (!next) return;
    turnTimer = setTimeout(() => {
      off();
      turns.shift();
      nextTurn();
    }, TURN_MS);
    next.post({ type, turn: true });
  };

  return {
    join(post: (message: object) => void): { receive(message: any): void; leave(): void } {
      const me: Member = { post };
      return {
        receive(message) {
          if (message?.type !== type || watch.answered(me, message)) return;
          if (message.turn) {
            if (turns.push(me) === 1) nextTurn();
          } else if (message.listens) {
            if (message.listens.length > 0) {
              me.ports = message.listens;
              order.push(me);
            } else off();
            if (turns[0] === me) {
              turns.shift();
              nextTurn();
            }
            if (!isOff) watch.add(me);
          }
        },
        leave() {
          const isNext = turns[0] === me;
          turns = turns.filter((m) => m !== me);
          if (isNext) nextTurn();
          watch.remove(me);
          const place = order.indexOf(me);
          if (place === -1) return;
          const last = order.pop()!;
          if (last !== me) order[place] = last;
          // The filter outlives the worker that has set it
          setters.delete(me);
          if (steering === me) steering = undefined;
          isDirty = true;
          steer();
        }
      };
    },
    close() {
      clearTimeout(turnTimer);
      off();
    }
  };
};

const openLibc = async (): Promise<any> => {
  // setFilter() writes a 16-byte 64-bit little-endian struct sock_fprog (pointer at offset 8)
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw new Error('unsupported arch');
  // Not `import()`: a bundler for Node.js would look for it, and our own build puts the name back even from a variable
  const ffi = (process as any).getBuiltinModule?.('bun:ffi');
  if (!ffi) throw new Error('no bun:ffi');
  const { dlopen, ptr } = ffi;
  const call = { args: ['int', 'int', 'int', 'ptr', 'ptr'], returns: 'int' };
  for (const file of ['libc.so.6', `libc.musl-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`]) {
    try {
      const { symbols } = dlopen(file, { getsockopt: call, setsockopt: { ...call, args: ['int', 'int', 'int', 'ptr', 'int'] } });
      return { ...symbols, ptr };
    } catch {}
  }
  throw new Error('no libc');
};

/** The filter: one of the places in `to`, by chance. Classic BPF, which needs no rights. */
const program = (to: number[]): Uint8Array => {
  const code: Array<[op: number, whenTrue: number, whenFalse: number, value: number]> = [
    [0x20, 0, 0, 0xfffff000 + 56], // A = a random number
    [0x94, 0, 0, to.length] // A %= to.length
  ];
  to.forEach((place, i) => code.push([0x15, 0, 1, i], [0x06, 0, 0, place])); // if (A === i) return place
  code.push([0x06, 0, 0, to[0]!]);
  const bytes = new DataView(new ArrayBuffer(code.length * 8));
  code.forEach(([op, whenTrue, whenFalse, value], i) => {
    bytes.setUint16(i * 8, op, true);
    bytes.setUint8(i * 8 + 2, whenTrue);
    bytes.setUint8(i * 8 + 3, whenFalse);
    bytes.setUint32(i * 8 + 4, value, true);
  });
  return new Uint8Array(bytes.buffer);
};

const setFilter = (libc: any, sockets: number[], to: number[]): boolean => {
  if (to.length === 0) {
    const none = new Uint8Array(4);
    // On all ports, also when another worker has already removed the one of the first
    return sockets.filter((fd) => libc.setsockopt(fd, SOL_SOCKET, SO_DETACH_REUSEPORT_BPF, libc.ptr(none), 4) !== 0).length === 0;
  }
  const code = program(to);
  // struct sock_fprog: the number of steps, and where they are
  const filter = new DataView(new ArrayBuffer(16));
  filter.setUint16(0, code.length / 8, true);
  filter.setBigUint64(8, BigInt(libc.ptr(code)), true);
  const bytes = new Uint8Array(filter.buffer);
  return sockets.every((fd) => libc.setsockopt(fd, SOL_SOCKET, SO_ATTACH_REUSEPORT_CBPF, libc.ptr(bytes), 16) === 0);
};

const openSockets = (): number[] =>
  readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).startsWith('socket:');
    } catch {
      return false;
    }
  }).map(Number);

/** The sockets of `candidates` that share a port, and which port. */
const sharedPorts = (libc: any, candidates: number[]): Array<[fd: number, port: number]> => {
  const value = new Int32Array(1);
  const size = new Int32Array(1);
  const option = (fd: number, name: number) => {
    size[0] = 4;
    return libc.getsockopt(fd, SOL_SOCKET, name, libc.ptr(value), libc.ptr(size)) === 0 && value[0] === 1;
  };
  const inodes = new Map<string, number>();
  for (const fd of candidates) {
    if (!option(fd, SO_ACCEPTCONN) || !option(fd, SO_REUSEPORT)) continue;
    inodes.set(readlinkSync(`/proc/self/fd/${fd}`).slice(8, -1), fd);
  }
  return listeners().flatMap(({ port, inode }) => {
    const fd = inodes.get(inode);
    return fd === undefined ? [] : [[fd, port] as [number, number]];
  });
};

/**
 * The part of a worker. `listen` starts all its servers. The workers do that one after the other, so that the main process
 * knows the order of their sockets.
 */
export const listenInTurn = async (listen: () => Promise<void>): Promise<void> => {
  let libc: any;
  try {
    libc = await openLibc();
  } catch {}
  let sockets: number[] = [];
  let remove: ReturnType<typeof setTimeout> | undefined;
  let onTurn!: () => void;
  const turn = new Promise<void>((resolve) => { onTurn = resolve; });
  const send = answerMain((message) => {
    if (message.turn) return onTurn();
    if (message.forget) return clearTimeout(remove);
    if (message.to) {
      clearTimeout(remove);
      setFilter(libc, sockets, message.to);
      const later = () => { remove = setTimeout(() => setFilter(libc, sockets, []), AFTER_MESSAGES_MS); };
      if (message.to.length > 0) remove = setTimeout(later, FILTER_MS);
    }
  });
  if (!libc) {
    send({ listens: [] });
    return listen();
  }
  send({ turn: true });
  await turn;
  const before = new Set(openSockets());
  await listen();
  let ports: number[] = [];
  try {
    const shared = sharedPorts(libc, openSockets().filter((fd) => !before.has(fd)));
    sockets = shared.map(([fd]) => fd);
    // Both must work: a filter that stays would keep connections from an app that comes later
    if (setFilter(libc, sockets, [0]) && setFilter(libc, sockets, [])) ports = shared.map(([, port]) => port);
  } catch {}
  send({ listens: ports });
};
