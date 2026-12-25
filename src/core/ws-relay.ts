import { clusterLink } from './cluster-link';

/** Published messages that may wait for one process, in characters. */
export const MAX_UNREAD = 64 * 1024 * 1024;

/** What a published message counts while it waits. */
export const publishSize = (topic: unknown, data: string): number => String(topic).length + data.length + 200;

let lastWarning = 0;
/** At most once a second, because a client can cause it. */
export const warnDropped = (reader: string): void => {
  const now = Date.now();
  if (now - lastWarning < 1000) return;
  lastWarning = now;
  console.error(`[BareJS] ${reader} is too slow for the published WebSocket messages. Subscribers in other workers miss some of them.`);
};

/** Collects the sizes of messages that were read, and reports them once per turn of the event loop. */
export const createReadReport = (report: (size: number) => void): ((size: number) => void) => {
  let sum = 0;
  return (size) => {
    if (sum === 0) {
      setImmediate(() => {
        const read = sum;
        sum = 0;
        report(read);
      });
    }
    sum += size;
  };
};

/** Sends a message to the subscribers of `topic` in the other workers. `isBinary` is by default whether `data` is not a string. */
export type WsRelay = (topic: string, data: unknown, isBinary?: boolean) => void;

const toBuffer = (data: unknown): Buffer | undefined => {
  if (typeof data === 'string') return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)) return Buffer.from(data as ArrayBuffer);
  return undefined;
};

/** The servers of this worker that have WebSocket routes. */
const servers = new Map<string, (topic: string, data: string | Buffer) => void>();
let relay: ((server: string, topic: string, data: unknown, isBinary?: boolean) => void) | undefined;

/**
 * Connects the pub/sub of one server with that of the same server in the other workers of `app.listenCluster()`.
 * `deliver` sends to all subscribers in this worker. Returns `undefined` outside a cluster worker.
 */
export const createWsRelay = (
  server: { hostname?: string; port: number },
  deliver: (topic: string, data: string | Buffer) => void
): WsRelay | undefined => {
  const link = clusterLink();
  if (!link || link.main) return undefined;
  if (!relay) {
    /** Size of the messages that the main process has not read yet. */
    let unread = 0;
    const read = createReadReport((size) => link.cast('publishRead', [size]));
    link.on('publishRead', (size: number) => { unread -= size; });
    link.on('publish', (id: string, topic: string, data: string, isBinary: number) => {
      read(publishSize(topic, data));
      servers.get(id)?.(topic, isBinary ? Buffer.from(data, 'base64') : data);
    });
    relay = (id, topic, data, isBinary = typeof data !== 'string') => {
      // Only text and numbers are the same topic in another process
      if (typeof topic !== 'string' && typeof topic !== 'number') return;
      const text = typeof data === 'string' && !isBinary ? data : toBuffer(data)?.toString(isBinary ? 'base64' : 'utf8');
      if (text === undefined) return;
      const size = publishSize(topic, text);
      if (unread + size > MAX_UNREAD) return warnDropped('The main process of the cluster');
      unread += size;
      link.cast('publish', [id, topic, text, isBinary ? 1 : 0]);
    };
  }
  const id = `${server.hostname ?? ''}:${server.port}`;
  servers.set(id, deliver);
  const send = relay;
  return (topic, data, isBinary) => send(id, topic, data, isBinary);
};
