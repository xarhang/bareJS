/**
 * Checks shared by the Node and Edge `idempotency()` middlewares. Zero `node:*` imports.
 */
import type { CachedIdempotentEntry } from './store';
import { checkLimits } from '../core/check-limit';
import { trimSpace } from '../core/cookie-text';
import { discardReply } from '../core/discard-reply';
import { isFetched, isStillEncoded, toWeakTag } from '../core/fetched';
import { callerHeaders } from '../core/known-headers';
import { ipKey } from '../core/proxy-ip';
import { readBody, readLimited } from '../core/read-body';
import { hashText } from '../core/text-hash';
import { readsForm } from '../utils/form-params';

/** The servers stop at their own limit, which is lower unless the app raised it. */
const MAX_CHUNKED_BODY = 100 * 1024 * 1024;

/** What a stored response was produced for; compared before it is replayed. */
export interface IdempotencyTags {
  /** Hash of the cookies and other headers that may identify the caller, when they are not part of the key scope (`''` when there are none). */
  cookieTag?: string;
  /** Hash of the request body and query string (of the query string alone when the body cannot be compared). */
  bodyHash?: string;
}

/** Response headers kept for a replay. `content-encoding` belongs to the stored bytes; the others tell how to treat them. */
export const REPLAY_HEADERS = [
  'location', 'content-location', 'etag', 'content-encoding', 'content-disposition', 'content-language',
  'cache-control', 'vary', 'content-security-policy', 'x-content-type-options'
];

/** GET, HEAD and OPTIONS are safe to repeat. Storing them would let any client fill the store with whole pages. */
export const isSafeMethod = (method: string): boolean => method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

/** The query string of a raw URL, without the fragment. */
export const rawQuery = (url: string): string => {
  const h = url.indexOf('#');
  const end = h === -1 ? url.length : h;
  const q = url.indexOf('?');
  return q === -1 || q >= end ? '' : url.slice(q + 1, end);
};

/** Cookies and other headers that may identify the caller. A replay to someone else must not depend on knowing the name of the login header. */
export const callerTag = (req: Request, headerName: string, ignored: ReadonlySet<string>): string => {
  const cookie = req.headers.get('cookie') ?? '';
  const others = callerHeaders(req.headers, (h) => h === headerName || h === 'cookie' || h === 'authorization' || h === 'x-api-key' || ignored.has(h));
  return others ? `${cookie}\0${others}` : cookie;
};

/**
 * Reads a body of unknown length and gives `ctx` a request that holds it. A copy through `clone()` would keep an object
 * per chunk for the handler, and a client can send millions of tiny ones. Other bodies arrive in larger parts.
 */
export const takeChunkedBody = async (ctx: any): Promise<Uint8Array | undefined> => {
  const req: Request = ctx.req;
  if (!req.body || req.headers.get('content-length') !== null) return undefined;
  const bytes = await readLimited(req.body, MAX_CHUNKED_BODY);
  void ctx._peerIp; // Bun only knows the address of the request that it created
  ctx.req = readsForm(new Request(req.url, { method: req.method, headers: req.headers, body: bytes as any, signal: req.signal }));
  return bytes;
};

/** Picks the named cookies out of a raw `Cookie` header, in a stable order. */
export const pickScopeCookies = (header: string, names: string[]): string => {
  const found = new Map<string, string>();
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = trimSpace(part.slice(0, eq));
    // The last one counts, as in `ctx.cookies`: with another choice, two users could share one scope
    if (names.includes(name)) found.set(name, trimSpace(part.slice(eq + 1)));
  }
  return names.filter((n) => found.has(n)).map((n) => `${n}=${found.get(n)}`).join(';');
};

/** Multipart retries use a fresh random boundary, so their bytes never match. */
export const hasComparableBody = (req: Request): boolean =>
  !(req.headers.get('content-type') || '').toLowerCase().startsWith('multipart/');

/**
 * Refuses to replay a stored response to a different request.
 * Never falls through to a second execution, because the first one already ran.
 */
export const idempotencyMismatch = (existing: CachedIdempotentEntry, tags: IdempotencyTags): Response | undefined => {
  // What the first request looked like is not known any more
  if (existing.status === 0) return undefined;
  if ((existing.cookieTag ?? '') !== (tags.cookieTag ?? '')) {
    return Response.json(
      {
        status: 'error',
        code: 'IDEMPOTENCY_SCOPE_MISMATCH',
        message: 'This Idempotency-Key was already used with different cookies or login headers. Set scopeCookies or keyScope to identify the caller, or name a header that changes between retries in ignoreHeaders.'
      },
      { status: 409 }
    );
  }
  if (existing.bodyHash !== undefined && tags.bodyHash !== undefined && existing.bodyHash !== tags.bodyHash) {
    return Response.json(
      { status: 'error', code: 'IDEMPOTENCY_KEY_REUSED', message: 'This Idempotency-Key was already used with a different request body or query' },
      { status: 422 }
    );
  }
  return undefined;
};

/** A result is still read to its end this long after its client left, because the retry needs it. */
const ABORT_GRACE_MS = 30_000;

/** Reads a copy of a response for a replay. `undefined`: too large, or it did not end after the client left. */
export const readForReplay = async (res: Response, maxSize: number, ctx: any): Promise<Uint8Array | undefined> => {
  if (!res.body) return new Uint8Array(0);
  // `timeout()` has answered the client, which can still be connected
  let deadline: number | undefined;
  const read = await readBody(res.body, maxSize, {
    signal: ctx.req.signal,
    isDetached: () => ctx._detached === true && Date.now() > (deadline ??= Date.now() + ABORT_GRACE_MS),
    graceMs: ABORT_GRACE_MS
  });
  if ('reader' in read) read.reader.cancel().catch(() => {});
  return 'bytes' in read ? read.bytes : undefined;
};

/** Ends the source of a reply that came after the 408 of `timeout()`: nobody reads it. */
export const discardLate = (res: any, ctx: any): void => {
  if (ctx._detached) discardReply(res);
};

/** Drops `content-encoding` and weakens the `ETag` when `fetch()` has decompressed the stored bytes, as for the first reply. */
export const fitReplayHeaders = (
  res: Response, bytes: Uint8Array, headers: Record<string, string> | undefined
): Record<string, string> | undefined => {
  const encoding = headers?.['content-encoding'];
  if (encoding === undefined || !isFetched(res) || isStillEncoded(encoding, bytes)) return headers;
  const { 'content-encoding': _, ...rest } = headers!;
  if (rest.etag) rest.etag = toWeakTag(rest.etag);
  return rest;
};

/** A copy, because the app may use the buffer again, or the bytes may be a small part of a large one. */
export const ownBuffer = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer as ArrayBuffer;

/** Answer to a retry whose first request ran, but whose response is not in memory. */
export const resultNotKept = (): Response => Response.json(
  {
    status: 'error',
    code: 'IDEMPOTENT_RESULT_NOT_KEPT',
    message: 'This request was already processed, but its response is no longer available'
  },
  { status: 409 }
);

/** Answer to a new key while the unexpired ones take all the room. Forgetting one of them could run a payment twice. */
export const tooManyKeys = (retryAfterSec: number): Response => Response.json(
  { status: 'error', code: 'IDEMPOTENCY_STORE_FULL', message: 'Too many recent Idempotency-Keys. This request was not processed, so try again later' },
  { status: 503, headers: { 'retry-after': String(retryAfterSec) } }
);

/**
 * Who a key belongs to: its scope, and always its address too. The scope can be a header that nobody has checked, so a
 * client could have a new one for each request.
 */
export const callersOf = (scope: string, ctx: { ip: string }): string[] => {
  const address = `ip:${ipKey(ctx.ip)}`;
  return scope ? [address, `scope:${scope}`] : [address];
};

/** Rough size of a `Map` entry without its strings and body. */
const ENTRY_BYTES = 256;
const WARN_INTERVAL_MS = 60_000;

/** How much one `idempotency()` keeps in memory. */
export interface IdempotencyLimits {
  /** Replies. */
  maxKeys: number;
  /** Bytes of all replies. */
  maxBytes: number;
  /** Keys that are known until they expire, with or without a reply. */
  maxKnownKeys: number;
}

/** Fills in the defaults. `Infinity` does not survive the way to the main process of `listenCluster()`. */
export const idempotencyLimits = (o: Partial<IdempotencyLimits>): IdempotencyLimits => {
  const { maxKeys = 10_000, maxBytes = 64 * 1024 * 1024, maxKnownKeys = 1_000_000 } = o;
  checkLimits('idempotency()', { maxKeys, maxBytes, maxKnownKeys });
  const finite = (n: number) => Math.min(n, Number.MAX_SAFE_INTEGER);
  return { maxKeys: finite(maxKeys), maxBytes: finite(maxBytes), maxKnownKeys: finite(maxKnownKeys) };
};

/** All that is left of a request whose reply was dropped. */
const FORGOTTEN: CachedIdempotentEntry = { status: 0, expiresAt: Infinity, notKept: true };

interface Caller {
  id: number;
  /** How many of the known keys are its own. */
  held: number;
}

interface KnownKey {
  hash: number;
  expiresAt: number;
  callers: Caller[];
}

/** How many expired keys one new key clears away, unless the room is needed. */
const FORGET_AT_ONCE = 100;

/** First in, first out. A `Map` slows down when its oldest entries are deleted one by one, and a `shift()` moves all others. */
class Fifo<T> {
  private items: T[] = [];
  private start = 0;

  get first(): T | undefined {
    return this.items[this.start];
  }

  push(item: T): void {
    this.items.push(item);
  }

  shift(): T | undefined {
    const item = this.items[this.start++];
    if (this.start >= 1024 && this.start * 2 >= this.items.length) {
      this.items = this.items.slice(this.start);
      this.start = 0;
    }
    return item;
  }
}

/**
 * The in-memory store. When replies take too much room, the oldest lose their body, and then everything but a hash of
 * their key. A key is known until it expires, so a retry gets `409` instead of running the handler (and charging the
 * customer) a second time. When there is no room for more keys, new ones are refused.
 */
export class IdempotencyMemory {
  private readonly entries = new Map<string, CachedIdempotentEntry>();
  /** Entries that still have a response, oldest first, with their size. */
  private readonly sizes = new Map<string, number>();
  private total = 0;
  /** By the hash of the key. */
  private readonly known = new Map<number, KnownKey>();
  /** The known keys in the order in which they expire, for each range of lifetimes. */
  private readonly expiring = new Map<number, Fifo<KnownKey>>();
  private readonly callers = new Map<number, Caller>();
  private readonly seed = Math.floor(Math.random() * 2 ** 32);
  private warnedAt = 0;

  constructor(private readonly limits: IdempotencyLimits) {}

  get(key: string): CachedIdempotentEntry | undefined {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (!entry) return now < (this.known.get(hashText(key, this.seed))?.expiresAt ?? 0) ? FORGOTTEN : undefined;
    if (now >= entry.expiresAt) {
      this.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    const size = this.sizes.get(key);
    if (size !== undefined) {
      this.sizes.delete(key);
      this.sizes.set(key, size);
    }
    return entry;
  }

  /**
   * `0` when `callers` may use a new key, else the seconds until they should try again. Each caller only gets as many
   * keys as it leaves free, so it can take half of the room, but not all of it.
   */
  waitFor(callers: string[]): number {
    const now = Date.now();
    this.forgetExpired(now, FORGET_AT_ONCE);
    if (this.hasRoomFor(callers)) return 0;
    this.forgetExpired(now, Infinity);
    if (this.hasRoomFor(callers)) return 0;
    if (now - this.warnedAt >= WARN_INTERVAL_MS) {
      this.warnedAt = now;
      const isFull = this.known.size >= this.limits.maxKnownKeys;
      console.warn(`[BareJS] idempotency() refuses new keys: ${isFull ? 'the callers' : 'one caller or address'} used too many of the ${this.limits.maxKnownKeys} keys that it can remember. Raise maxKnownKeys, lower ttlMs, set trustProxy if all clients come through a proxy, or pass a store.`);
    }
    let next = Infinity;
    for (const keys of this.expiring.values()) next = Math.min(next, keys.first?.expiresAt ?? Infinity);
    return next === Infinity ? 1 : Math.min(3600, Math.max(1, Math.ceil((next - now) / 1000)));
  }

  private hasRoomFor(callers: string[]): boolean {
    const free = this.limits.maxKnownKeys - this.known.size;
    return free > 0 && callers.every((c) => (this.callers.get(hashText(c, this.seed))?.held ?? 0) < free);
  }

  /** The handler has run, so this always succeeds. Room was checked before with `waitFor()`. */
  set(key: string, entry: CachedIdempotentEntry, callers: string[]): void {
    this.delete(key);
    this.remember(hashText(key, this.seed), entry.expiresAt, callers);
    if (this.entries.size >= this.limits.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.delete(oldest);
    }
    this.entries.set(key, entry);
    if (entry.notKept) return;
    let size = ENTRY_BYTES + key.length + (entry.rawBody?.byteLength ?? 0);
    for (const name in entry.headers) size += name.length + entry.headers[name]!.length;
    this.sizes.set(key, size);
    this.total += size;
    while (this.total > this.limits.maxBytes) {
      const oldest = this.sizes.keys().next().value;
      if (oldest === undefined) break;
      const { cookieTag, bodyHash, status, expiresAt } = this.entries.get(oldest)!;
      this.dropSize(oldest);
      this.entries.set(oldest, { cookieTag, bodyHash, status, expiresAt, notKept: true });
    }
  }

  private remember(hash: number, expiresAt: number, names: string[]): void {
    const old = this.known.get(hash);
    if (old) this.forget(old);
    const callers = names.map((name) => {
      const id = hashText(name, this.seed);
      let caller = this.callers.get(id);
      if (!caller) this.callers.set(id, (caller = { id, held: 0 }));
      caller.held++;
      return caller;
    });
    const key = { hash, expiresAt, callers };
    this.known.set(hash, key);
    // Keys of one `idempotency()` have the same lifetime. A store can have several, and a long one must not hold up the rest.
    const range = Math.ceil(Math.log2(Math.max(1, expiresAt - Date.now())));
    let keys = this.expiring.get(range);
    if (!keys) this.expiring.set(range, (keys = new Fifo()));
    keys.push(key);
  }

  /** Not all at once by default: there can be a million of them. */
  private forgetExpired(now: number, max: number): void {
    for (const keys of this.expiring.values()) {
      for (let i = 0; i < max && keys.first && now >= keys.first.expiresAt; i++) this.forget(keys.shift()!);
    }
  }

  private forget(key: KnownKey): void {
    // It may have been used again after it expired
    if (this.known.get(key.hash) !== key) return;
    this.known.delete(key.hash);
    for (const caller of key.callers) if (--caller.held === 0) this.callers.delete(caller.id);
  }

  /** Drops the reply. The key stays known until it expires. */
  private delete(key: string): void {
    this.dropSize(key);
    this.entries.delete(key);
  }

  private dropSize(key: string): void {
    this.total -= this.sizes.get(key) ?? 0;
    this.sizes.delete(key);
  }
}
