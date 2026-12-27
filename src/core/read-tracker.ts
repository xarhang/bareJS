/** What the code of a route looked at in a request, so that `cache()` never stores a reply that depends on more than its key. */
export interface ReadLog {
  /** Request headers that middleware ahead of `cache()` read. */
  before: Set<string>;
  /** Request headers that the handler read, and middleware after `cache()`. */
  names: Set<string>;
  ip: boolean;
  /** Values that earlier middleware put on `ctx` and that the handler read, for example `ctx.tenant`. */
  values: Set<string>;
  /** The keys in `ctx.store` that are watched. */
  stored?: Set<unknown>;
  /** All headers were read at once, for example with `forEach()`. */
  all: boolean;
  /** What `keyGenerator` read, so what is part of the key. */
  keyed: Set<string>;
  phase: 'before' | 'key' | 'after' | 'off';
  /** Code holds the headers object and has not called it yet: it may give the whole of it to `fetch()`. */
  handed: boolean;
  /** A second `cache()` ran inside the first one. */
  nested: boolean;
  /** The watching started after other middleware had run, so what that read is not known. */
  late?: boolean;
  /** `ctx.params` as the router set it. */
  params: Record<string, unknown>;
}

const versions = (globalThis as any).process?.versions;
const ON_BUN = versions?.bun !== undefined;
/** These check with `instanceof` what `fetch()` and `new Request()` get. Workers have native code for it, and do not. */
const CHECKS_INSTANCE = !ON_BUN && typeof versions?.node === 'string' &&
  (globalThis as any).navigator?.userAgent !== 'Cloudflare-Workers';

/** Read by built-in middleware for its own work. `cors()` puts `Origin` in `Vary` itself when the reply depends on it. */
const EXPECTED_BEFORE = new Set([
  'origin', 'accept-encoding', 'x-forwarded-for', 'x-real-ip', 'x-client-ip', 'true-client-ip', 'cf-connecting-ip', 'fly-client-ip', 'x-vercel-forwarded-for'
]);

const logs = new WeakMap<object, ReadLog>();
const watched = new WeakMap<object, object>();

/**
 * Gives `target` a prototype that reports reads. The methods are made once per class: a request that is answered from
 * the cache must not pay for closures of its own.
 */
const watch = (target: object, log: ReadLog, members: (proto: any) => PropertyDescriptorMap): void => {
  const proto = Object.getPrototypeOf(target);
  let own = watched.get(proto);
  if (!own) {
    own = Object.create(proto, members(proto)) as object;
    watched.set(proto, own);
  }
  logs.set(target, log);
  Object.setPrototypeOf(target, own);
};

const method = (proto: any, name: PropertyKey, note: (log: ReadLog, arg: unknown) => void): PropertyDescriptor => {
  const original = proto[name];
  return {
    configurable: true,
    writable: true,
    value(this: any, ...args: any[]) {
      const log = logs.get(this);
      if (log && log.phase !== 'off') note(log, args[0]);
      return original.apply(this, args);
    }
  };
};

const noteHeader = (log: ReadLog, header: unknown): void => {
  log.handed = false;
  const lower = String(header).toLowerCase();
  if (log.phase === 'after') log.names.add(lower);
  else if (log.phase === 'key') log.keyed.add(lower);
  else if (!EXPECTED_BEFORE.has(lower)) log.before.add(lower);
};

const noteAll = (log: ReadLog): void => {
  log.handed = false;
  if (log.phase === 'key') log.keyed.add('all');
  else log.all = true;
};

const headerMembers = (proto: any): PropertyDescriptorMap => {
  const members: any = { get: method(proto, 'get', noteHeader), has: method(proto, 'has', noteHeader) };
  for (const name of ['forEach', 'entries', 'keys', 'values', 'toJSON', Symbol.iterator]) {
    if (typeof proto[name] === 'function') members[name] = method(proto, name, noteAll);
  }
  return members;
};

/** `proto` and what it inherits from, without `Object.prototype`. */
const eachMember = (proto: any, visit: (name: PropertyKey, own: PropertyDescriptor) => void): void => {
  const seen = new Set<PropertyKey>(['constructor']);
  for (let p = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const name of Reflect.ownKeys(p)) {
      if (!seen.has(name)) visit(name, Object.getOwnPropertyDescriptor(p, name)!);
      seen.add(name);
    }
  }
};

const realHeaders = new WeakMap<object, Headers>();
const facades = new WeakMap<Headers, Headers>();
const facadeProtos = new WeakMap<object, object>();

/**
 * Native code of Bun reads a `Headers` object without a call that can be seen, as in `new Headers(ctx.req.headers)`.
 * It has to call the iterator of this one, because it only forwards to the real one.
 */
const facadeOf = (real: Headers): Headers => {
  let facade = facades.get(real);
  if (facade) return facade;
  const proto = Object.getPrototypeOf(real);
  let own = facadeProtos.get(proto);
  if (!own) {
    const members: any = {};
    eachMember(proto, (name, { value }) => {
      if (typeof value === 'function') {
        members[name] = { configurable: true, writable: true, value(this: any, ...args: any[]) { return (realHeaders.get(this) as any)[name](...args); } };
      } else if (name !== Symbol.toStringTag) {
        members[name] = { configurable: true, get(this: any) { return (realHeaders.get(this) as any)[name]; } };
      }
    });
    facadeProtos.set(proto, (own = Object.create(proto, members) as object));
  }
  facade = Object.create(own) as Headers;
  realHeaders.set(facade, real);
  facades.set(real, facade);
  return facade;
};

/** Runs `read` without recording what it does itself. */
const quietly = <T>(log: ReadLog | undefined, read: () => T): T => {
  if (!log || log.phase === 'off') return read();
  const phase = log.phase;
  log.phase = 'off';
  try { return read(); } finally { log.phase = phase; }
};

const requestMembers = (proto: any): PropertyDescriptorMap => {
  const members: any = {};
  members.headers = {
    configurable: true,
    get(this: any) {
      const log = logs.get(this);
      if (log?.phase === 'after') {
        if (log.handed) log.all = true;
        log.handed = true;
      }
      const headers = quietly(log, () => Reflect.get(proto, 'headers', this));
      return ON_BUN && log && log.phase !== 'off' ? facadeOf(headers) : headers;
    }
  };
  members.clone = {
    configurable: true,
    writable: true,
    value(this: any) {
      const log = logs.get(this);
      const copy = quietly(log, () => proto.clone.call(this));
      if (log) {
        watchRequest(copy, log);
        if (log.phase === 'after') watchCopies(copy, log);
      }
      return copy;
    }
  };
  // The country and more of the caller, on Cloudflare
  if ('cf' in proto) members.cf = {
    configurable: true,
    get(this: any) {
      const log = logs.get(this);
      if (log) noteValue(log, 'ctx.req.cf');
      return Reflect.get(proto, 'cf', this);
    }
  };
  return members;
};

const watchRequest = (req: any, log: ReadLog): void => {
  watch(req.headers, log, headerMembers);
  watch(req, log, requestMembers);
};

const quietProtos = new WeakMap<object, object>();
/** The instance checks in Node's own members must not look like the ones that `watchCopies()` waits for. */
const quietProtoOf = (proto: any): object => {
  let own = quietProtos.get(proto);
  if (own) return own;
  const members: any = {};
  eachMember(proto, (name, { value, get }) => {
    if (name === 'headers' || name === 'clone' || name === 'cf') return;
    if (get) {
      members[name] = { configurable: true, get(this: any) { return quietly(logs.get(this), () => Reflect.get(proto, name, this)); } };
    } else if (typeof value === 'function') {
      members[name] = { configurable: true, writable: true, value(this: any, ...args: any[]) { return quietly(logs.get(this), () => value.apply(this, args)); } };
    }
  });
  own = Object.create(proto, members) as object;
  quietProtos.set(proto, own);
  return own;
};

/**
 * Node and Deno copy a request in `fetch(ctx.req)` and `new Request(ctx.req)` without reading a property of it. They do
 * check that it is a `Request`, and that check walks the prototypes.
 */
export const watchCopies = (req: object, log: ReadLog): void => {
  if (!CHECKS_INSTANCE || logs.get(req) !== log) return;
  Object.setPrototypeOf(req, new Proxy(quietProtoOf(Object.getPrototypeOf(req)), {
    getPrototypeOf(target) {
      if (log.phase === 'after') log.all = true;
      return Reflect.getPrototypeOf(target);
    }
  }));
};

const contextMembers = (proto: any): PropertyDescriptorMap => {
  const getter = (name: string, note: (log: ReadLog) => void): PropertyDescriptor => ({
    configurable: true,
    get(this: any) {
      const log: ReadLog | undefined = this._readLog;
      if (!log || log.phase === 'off') return Reflect.get(proto, name, this);
      note(log);
      // The headers that it looks at itself are part of the same read
      const phase = log.phase;
      log.phase = 'off';
      try { return Reflect.get(proto, name, this); } finally { log.phase = phase; }
    }
  });
  const members: PropertyDescriptorMap = {
    ip: getter('ip', (log) => {
      if (log.phase === 'key') log.keyed.add('ip');
      else if (log.phase === 'after') log.ip = true;
    })
  };
  // The parsed cookies are kept, so a second read does not reach the header
  if ('cookies' in proto) members.cookies = getter('cookies', (log) => noteHeader(log, 'cookie'));
  return members;
};

/** Starts to record, or returns the log that was started earlier for this request. */
export const trackReads = (ctx: any): ReadLog => {
  const { req } = ctx;
  if (ctx._readLog) {
    // Middleware may put another request on `ctx`
    if (logs.get(req) !== ctx._readLog) watchRequest(req, ctx._readLog);
    return ctx._readLog;
  }
  const log: ReadLog = {
    before: new Set(), names: new Set(), ip: false, values: new Set(), all: false, keyed: new Set(), handed: false, phase: 'before',
    nested: false, params: { ...ctx.params }
  };
  ctx._readLog = log;
  watchRequest(req, log);
  watch(ctx, log, contextMembers);
  return log;
};

const storeName = (key: unknown): string => (key === 'user' ? 'ctx.user' : `ctx.get(${JSON.stringify(String(key))})`);

/** Fields that the framework itself keeps on a context. Anything else on it comes from the app. */
const OWN_FIELDS = new Set((
  'req res params env executionCtx body _acceptEnc _around _abortCleanup _abortController _aborted _compressRaw _compressResponse _cookies ' +
  '_defers _detached _headers _idemCallers _idemCommit _idemExpiresAt _idemExtToken _idemInFlight _idemRelease _idemReleasePromise _idemTags _idemToken _idempotencyKey _inPipeline _inSync ' +
  '_isStaticFallback _isTls _late _jsonCache _jsonParsed _keepRawJson _lazy _method _mountedHooks _onCloudflare _peerIp _peerIpVal _peerSource ' +
  '_poolDetached _query _queryStr _rFilter _rawBody _rawJson _readLog _req _reqHeadersObj _requestId _schemaFilter _setCookies _status _store _subError ' +
  '_trustProxy _url _uwsReq ip cookies jsonBodySyncOrAsync'
).split(' '));

/** A GET request has no body, so a value there comes from middleware. */
const isAppValue = (ctx: any, key: string): boolean => !OWN_FIELDS.has(key) || (key === 'body' && ctx.body !== undefined && ctx.body !== null);

/**
 * Names of the values that earlier middleware put on `ctx`, `ctx.store` or `ctx.req`. A login or a tenant is often kept
 * there, and nothing in the request itself has to show it.
 */
export const findValues = (ctx: any, ignored: ReadonlySet<string>): string[] => {
  const found: string[] = [];
  for (const key of Object.getOwnPropertyNames(ctx)) if (isAppValue(ctx, key) && !ignored.has(key)) found.push('ctx.' + key);
  for (const key of Object.getOwnPropertyNames(ctx.req)) if (isAppField(key) && !ignored.has(key)) found.push('ctx.req.' + key);
  if (ctx._store) {
    for (const key of ctx._store.keys()) {
      // No user is what an anonymous request has
      if (!ignored.has(String(key)) && !(key === 'user' && !ctx._store.get(key))) found.push(storeName(key));
    }
  }
  return found.length > 1 ? found.sort() : found;
};

/**
 * What middleware changed in `ctx.query`, `ctx.params` and `ctx.cookies`, as text for the cache key. A login can be put
 * there too. A schema that turns `'3'` into `3` changes nothing. `removed`: also list what is gone.
 */
export const findRewrites = (ctx: any, log: ReadLog, removed: boolean): string => {
  const found: unknown[] = [];
  const compare = (name: string, now: any, raw: any) => {
    if (now === raw || !now) return;
    for (const key of Object.keys(now)) {
      const value = now[key];
      if (value !== raw[key] && (value === null || typeof value === 'object' || String(value) !== raw[key])) found.push([name, key, value]);
    }
    if (removed) for (const key of Object.keys(raw)) if (!(key in now)) found.push([name, key]);
  };
  const parsed = (field: string, name: string) => {
    const now = ctx[field];
    if (!now) return;
    ctx[field] = undefined;
    try { compare(name, now, ctx[name]); } finally { ctx[field] = now; }
  };
  compare('params', ctx.params, log.params);
  parsed('_query', 'query');
  parsed('_cookies', 'cookies');
  if (found.length === 0) return '';
  try {
    return JSON.stringify(found, (_key, value) => (typeof value === 'bigint' ? `${value}n` : value));
  } catch {
    // It cannot be part of a key
    log.all = true;
    return '';
  }
};

/** The runtimes keep only `_` fields of their own on a request, and the request methods that they replace. */
const isAppField = (key: string): boolean => !key.startsWith('_') && !(key in Request.prototype);

const noteValue = (log: ReadLog, name: string): void => {
  if (log.phase === 'after') log.values.add(name);
  else if (log.phase === 'key') log.keyed.add(name);
};

const storeMembers = (proto: any): PropertyDescriptorMap => {
  const members: any = {};
  for (const name of ['get', 'has']) {
    members[name] = method(proto, name, (log, key) => { if (log.stored!.has(key)) noteValue(log, storeName(key)); });
  }
  for (const name of ['forEach', 'entries', 'keys', 'values', Symbol.iterator]) {
    members[name] = method(proto, name, (log) => { if (log.stored!.size > 0) noteValue(log, 'ctx.store'); });
  }
  return members;
};

/** Reports it when code reads a value that `findValues()` finds. `custom`: the app has a cache key of its own. */
export const trackValues = (ctx: any, log: ReadLog, ignored: ReadonlySet<string>, custom: boolean): void => {
  const fields = (target: any, prefix: string, isApp: (key: string) => boolean) => {
    for (const key of Object.getOwnPropertyNames(target)) {
      if (!isApp(key) || ignored.has(key)) continue;
      const own = Object.getOwnPropertyDescriptor(target, key)!;
      // A frozen value cannot be watched, so it counts as read
      if (!own.configurable) { log.values.add(prefix + key); continue; }
      let current = own.value;
      Object.defineProperty(target, key, {
        configurable: true,
        enumerable: own.enumerable,
        get() { noteValue(log, prefix + key); return own.get ? own.get.call(target) : current; },
        set(v) { if (own.set) own.set.call(target, v); else current = v; }
      });
    }
  };
  fields(ctx, 'ctx.', (key) => isAppValue(ctx, key));
  fields(ctx.req, 'ctx.req.', isAppField);

  const stored = new Set<unknown>();
  if (ctx._store) {
    for (const key of ctx._store.keys()) if (!ignored.has(String(key)) && !(key === 'user' && !ctx._store.get(key))) stored.add(key);
  }
  // With a key of the app's own, a request with a user can be cached. Reading that there is none counts too.
  if (custom && !ignored.has('user')) stored.add('user');
  if (stored.size > 0) {
    log.stored = stored;
    watch(ctx.store, log, storeMembers);
  }
};
