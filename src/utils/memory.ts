/**
 * Driver-agnostic, tenant/user-isolated agent memory: CRUD, links, BM25 lexical search with optional
 * vector + Reciprocal Rank Fusion, and 1-line bridges to `barejs/mcp` tools and `barejs/agent` tools.
 * Zero dependencies, Edge-safe.
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import type { Context } from '../core/context';
import type { McpCustomTool } from './mcp';
import type { BareStore } from './store';
import { recordTable, scopeKey } from './memory-driver';
import { clusterLink, sharedId } from '../core/cluster-link';
import { createStoreLock, requireAtomicStore } from './store-lock';

/** Isolation boundary. Every operation is confined to exactly one scope. */
export interface MemoryScope {
  tenantId: string;
  userId: string;
  /** Logical bucket inside a user (default: `'default'`). */
  namespace?: string;
}

/** A persisted memory. */
export interface MemoryRecord {
  id: string;
  tenantId: string;
  userId: string;
  namespace: string;
  content: string;
  tags: string[];
  metadata?: Record<string, unknown>;
  embedding?: number[];
  links: string[];
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
}

/** A ranked search hit. */
export interface MemorySearchResult {
  record: MemoryRecord;
  score: number;
  lexicalScore?: number;
  vectorScore?: number;
}

/** Storage contract. Drivers MUST only ever return records of the scope they were asked for. */
export interface MemoryDriver {
  put(record: MemoryRecord): Promise<void>;
  get(scope: Required<MemoryScope>, id: string): Promise<MemoryRecord | undefined>;
  delete(scope: Required<MemoryScope>, id: string): Promise<boolean>;
  list(scope: Required<MemoryScope>): Promise<MemoryRecord[]>;
  /**
   * Runs `fn` while no other process can run one for the same scope, so that a read and the write that
   * depends on it are not split. Without it, writes are only ordered inside one process.
   */
  exclusive?<T>(scope: Required<MemoryScope>, fn: () => Promise<T>): Promise<T>;
}

/** Options for `createMemory`. */
export interface MemoryOptions {
  driver?: MemoryDriver;
  /** Optional embedding function; enables vector + RRF hybrid search. */
  embed?: (text: string) => Promise<number[]> | number[];
  /** Maximum `content` length in characters (default: `16_000`). */
  maxContentLength?: number;
  /** Default TTL in ms applied to new records without an explicit `ttlMs`. */
  defaultTtlMs?: number;
}

/** Input for `save`. */
export interface MemorySaveInput {
  id?: string;
  content: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  ttlMs?: number;
}

/** Search options. */
export interface MemorySearchOptions {
  limit?: number;
  tags?: string[];
  minScore?: number;
  /** Also return records directly linked to the top hits (score halved). */
  includeLinked?: boolean;
}

/** Memory engine returned by `createMemory`. */
export interface BareMemory {
  save(scope: MemoryScope, input: MemorySaveInput): Promise<MemoryRecord>;
  get(scope: MemoryScope, id: string): Promise<MemoryRecord | undefined>;
  update(
    scope: MemoryScope,
    id: string,
    patch: Partial<Pick<MemorySaveInput, 'content' | 'tags' | 'metadata' | 'ttlMs'>>
  ): Promise<MemoryRecord | undefined>;
  delete(scope: MemoryScope, id: string): Promise<boolean>;
  /** Links two memories (bidirectional). Both must exist in the SAME scope. */
  link(scope: MemoryScope, fromId: string, toId: string): Promise<boolean>;
  list(scope: MemoryScope, options?: { tag?: string; limit?: number }): Promise<MemoryRecord[]>;
  search(scope: MemoryScope, query: string, options?: MemorySearchOptions): Promise<MemorySearchResult[]>;
}

/** Generic tool definition (structurally compatible with `barejs/agent` `AgentTool`). */
export interface MemoryToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  execute: (args: Record<string, any>, ctx?: any) => Promise<unknown>;
}

const MAX_FIELD = 128;

const normScope = (s: MemoryScope): Required<MemoryScope> => {
  const ok = (v: unknown): v is string =>
    typeof v === 'string' && v.length > 0 && v.length <= MAX_FIELD && !/[\u0000-\u001f]/.test(v);
  const namespace = s?.namespace ?? 'default';
  if (!s || !ok(s.tenantId) || !ok(s.userId) || !ok(namespace)) {
    throw new Error('[barejs/memory] Invalid scope: tenantId, userId and namespace must be non-empty strings (<=128 chars, no control chars)');
  }
  return { tenantId: s.tenantId, userId: s.userId, namespace };
};

const checkId = (id: unknown): string => {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_FIELD || /[\u0000-\u001f]/.test(id)) {
    throw new Error('[barejs/memory] Invalid memory id');
  }
  return id;
};

const sameScope = (r: MemoryRecord, s: Required<MemoryScope>): boolean =>
  r.tenantId === s.tenantId && r.userId === s.userId && r.namespace === s.namespace;

/** Configuration and type contract for `MemoryDriverOptions`. */
export interface MemoryDriverOptions {
  /** Oldest records of a scope are dropped above this number (default: `10_000`). */
  maxRecordsPerScope?: number;
  /** Keep records of its own in each worker of `listenCluster()` (default: `false`). */
  perWorker?: boolean;
  /** Drivers with the same name share their records between the workers of `listenCluster()`. Only needed for one that is created after the start. */
  name?: string;
}

/** Bounded in-memory driver (oldest-first eviction per scope). The workers of `listenCluster()` share its records. */
export const memoryDriver = (options: MemoryDriverOptions = {}): MemoryDriver => {
  checkLimits('memoryDriver()', { maxRecordsPerScope: options.maxRecordsPerScope });
  const max = Math.max(1, options.maxRecordsPerScope ?? 10_000);
  const local = recordTable(max);
  if (options.perWorker) return local;
  const id = sharedId('memory', options.name, memoryDriver, max);
  const run = (method: 'put' | 'get' | 'delete' | 'list', ...args: any[]): Promise<any> => {
    const link = clusterLink();
    return link ? link.call('memory', [id, max, method, args]) : (local[method] as (...a: any[]) => Promise<any>)(...args);
  };
  const driver: MemoryDriver = {
    put: (r) => run('put', r),
    get: (s, key) => run('get', s, key),
    delete: (s, key) => run('delete', s, key),
    list: (s) => run('list', s)
  };
  const link = clusterLink();
  if (!link) return driver;
  const inMain = (method: 'lock' | 'unlock', ...args: unknown[]) => link.call('store', [`lock:${id}`, 10_000, method, args]);
  const locks: Pick<BareStore, 'lock' | 'unlock'> = {
    lock: (key, token, ttlMs) => inMain('lock', key, token, ttlMs),
    unlock: (key, token) => inMain('unlock', key, token)
  };
  const lock = createStoreLock(locks as BareStore, LOCK_OPTIONS);
  return { ...driver, exclusive: (s, fn) => lock(scopeKey(s), `${scopeKey(s)}:lock`, `${scopeKey(s)}:owner`, fn) };
};

const LOCK_OPTIONS = {
  ttlMs: 10_000,
  retryMs: 10,
  timeoutMs: 10_000,
  onTimeout: () => '[barejs/memory] Memory index is locked by another process'
};

/** Records read from the store at the same time by `list()`. */
const LIST_BATCH = 50;

/**
 * Persists memories in any `BareStore` (`memoryStore`, `sqliteStore`, `upstashStore`, `d1Store`).
 * `lock: false` turns off locking between processes, for a store that only one worker writes to.
 */
export const storeMemoryDriver = (store: BareStore, options: { prefix?: string; lock?: boolean } = {}): MemoryDriver => {
  if (options.lock !== false) requireAtomicStore(store, 'storeMemoryDriver()', 'set lock: false');
  const prefix = options.prefix ?? 'mem:';
  const e = encodeURIComponent;
  const base = (s: Required<MemoryScope>) => `${prefix}${e(s.tenantId)}:${e(s.userId)}:${e(s.namespace)}`;
  const recKey = (s: Required<MemoryScope>, id: string) => `${base(s)}:r:${e(id)}`;
  const idxKey = (s: Required<MemoryScope>) => `${base(s)}:idx`;
  const lock = createStoreLock(store, options.lock === false ? { ...LOCK_OPTIONS, ttlMs: 0 } : LOCK_OPTIONS);
  const withLock = <T>(k: string, fn: () => Promise<T>): Promise<T> => lock(k, `${k}:lock`, `${k}:lock-owner`, fn);
  const getAll = async (s: Required<MemoryScope>, ids: string[]): Promise<Array<MemoryRecord | undefined>> => {
    const out: Array<MemoryRecord | undefined> = [];
    for (let i = 0; i < ids.length; i += LIST_BATCH) {
      out.push(...(await Promise.all(ids.slice(i, i + LIST_BATCH).map((id) => store.get<MemoryRecord>(recKey(s, id))))));
    }
    return out;
  };
  const ttlOf = (r: MemoryRecord) => (r.expiresAt ? Math.max(1, r.expiresAt - Date.now()) : undefined);
  return {
    exclusive: (s, fn) => withLock(`${base(s)}:write`, fn),
    async put(r) {
      const s = { tenantId: r.tenantId, userId: r.userId, namespace: r.namespace };
      await withLock(idxKey(s), async () => {
        // First the list: when the store fails in between, `list()` drops a name without a record, but a record that is
        // not in the list would stay in the store, and nobody could find and delete it
        const ids = (await store.get<string[]>(idxKey(s))) ?? [];
        if (!ids.includes(r.id)) await store.set(idxKey(s), [...ids, r.id]);
        await store.set(recKey(s, r.id), r, ttlOf(r));
      });
    },
    async get(s, id) {
      return store.get<MemoryRecord>(recKey(s, id));
    },
    async delete(s, id) {
      return withLock(idxKey(s), async () => {
        const existed = (await store.get(recKey(s, id))) !== undefined;
        await store.del(recKey(s, id));
        const ids = (await store.get<string[]>(idxKey(s))) ?? [];
        await store.set(idxKey(s), ids.filter((x) => x !== id));
        return existed;
      });
    },
    async list(s) {
      const ids = (await store.get<string[]>(idxKey(s))) ?? [];
      const records = await getAll(s, ids);
      const out = records.filter((r): r is MemoryRecord => r !== undefined);
      const aliveIds = ids.filter((_, i) => records[i] !== undefined);
      if (aliveIds.length !== ids.length) {
        const aliveSet = new Set(aliveIds);
        const candidates = ids.filter((id) => !aliveSet.has(id));
        await withLock(idxKey(s), async () => {
          const cur = (await store.get<string[]>(idxKey(s))) ?? [];
          const curSet = new Set(cur);
          const listed = candidates.filter((id) => curSet.has(id));
          const again = await getAll(s, listed);
          const stillStale = new Set(listed.filter((_, i) => {
            const r = again[i];
            return !r || (r.expiresAt !== undefined && r.expiresAt <= Date.now());
          }));
          if (stillStale.size > 0) {
            const cleaned = cur.filter((id) => !stillStale.has(id));
            if (cleaned.length !== cur.length) await store.set(idxKey(s), cleaned);
          }
        });
      }
      return out;
    }
  };
};

const sanitizeMeta = (raw: unknown, depth = 0): any => {
  if (!raw || typeof raw !== 'object') return raw;
  if (depth > 8) return undefined;
  if (Array.isArray(raw)) return raw.map((x) => sanitizeMeta(x, depth + 1));
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const sv = sanitizeMeta(v, depth + 1);
    if (sv !== undefined) safe[k] = sv;
  }
  return safe;
};

const WORD_CHAR = /[\p{L}\p{N}]/u;
const WORD_SEGMENTER: { segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }> } | null =
  typeof Intl !== 'undefined' && typeof (Intl as any).Segmenter === 'function'
    ? new (Intl as any).Segmenter(undefined, { granularity: 'word' })
    : null;

const tokenize = (text: string): string[] => {
  const normalized = text.normalize('NFC').toLowerCase();
  const out: string[] = [];
  if (WORD_SEGMENTER) {
    for (const seg of WORD_SEGMENTER.segment(normalized)) {
      // Check WORD_CHAR alongside isWordLike so alphanumeric tokens (e.g. "bm25", "v0.2.26") are preserved across JSC/V8.
      if (seg.isWordLike || WORD_CHAR.test(seg.segment)) {
        out.push(seg.segment);
      }
    }
    return out;
  }
  for (const t of normalized.split(/[^\p{L}\p{M}\p{N}]+/u)) {
    if (t) out.push(t);
  }
  return out;
};

/** Milliseconds a search may use before other requests get a turn. */
const SEARCH_SLICE_MS = 10;

/** Characters of source text kept in the token cache. */
const TOKEN_CACHE_CHARS = 4_000_000;
const tokenCache = new Map<string, string[]>();
let tokenCacheChars = 0;

/** `tokenize()` for stored records, which every search reads again. */
const tokenizeCached = (text: string): string[] => {
  const hit = tokenCache.get(text);
  if (hit) return hit;
  const tokens = tokenize(text);
  if (text.length > TOKEN_CACHE_CHARS) return tokens;
  tokenCache.set(text, tokens);
  tokenCacheChars += text.length;
  for (const oldest of tokenCache.keys()) {
    if (tokenCacheChars <= TOKEN_CACHE_CHARS) break;
    tokenCache.delete(oldest);
    tokenCacheChars -= oldest.length;
  }
  return tokens;
};

const cosine = (a: number[], b: number[]): number => {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
};

const RRF_K = 60;

/** Creates a scoped memory engine. Defaults to an in-memory driver. */
export const createMemory = (options: MemoryOptions = {}): BareMemory => {
  const driver = options.driver ?? memoryDriver();
  const maxLen = options.maxContentLength ?? 16_000;
  checkLimits('createMemory()', { maxContentLength: maxLen, defaultTtlMs: options.defaultTtlMs });
  const live = (r: MemoryRecord | undefined): MemoryRecord | undefined =>
    r && (!r.expiresAt || r.expiresAt > Date.now()) ? r : undefined;
  const cleanTags = (t: unknown): string[] =>
    Array.isArray(t) ? [...new Set(t.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 64))].slice(0, 32) : [];
  const checkContent = (c: unknown): string => {
    if (typeof c !== 'string' || c.trim().length === 0) throw new Error('[barejs/memory] content must be a non-empty string');
    if (c.length > maxLen) throw new Error(`[barejs/memory] content exceeds ${maxLen} characters`);
    return c;
  };
  const getLive = async (s: Required<MemoryScope>, id: string) => {
    const r = live(await driver.get(s, id));
    return r && sameScope(r, s) ? r : undefined; // defence in depth against a misbehaving driver
  };
  const listLive = async (s: Required<MemoryScope>) =>
    (await driver.list(s)).filter((r) => live(r) && sameScope(r, s));

  // Writes read a record before they replace it, so two of them in one scope must not overlap
  const guarded = driver.exclusive?.bind(driver);
  const queues = new Map<string, Promise<void>>();
  const exclusive = <T>(s: Required<MemoryScope>, fn: () => Promise<T>): Promise<T> => {
    const key = scopeKey(s);
    if (guarded) return guarded(s, fn);
    const next = (queues.get(key) ?? Promise.resolve()).then(fn);
    const settled: Promise<void> = next.then(() => {}, () => {}).finally(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    queues.set(key, settled);
    return next;
  };

  const self: BareMemory = {
    async save(scope, input) {
      const s = normScope(scope);
      const content = checkContent(input.content);
      const id = input.id !== undefined ? checkId(input.id) : crypto.randomUUID();
      const embedding = options.embed ? await options.embed(content) : undefined;
      return exclusive(s, async () => {
        const prev = await getLive(s, id);
        const ttl = input.ttlMs ?? options.defaultTtlMs;
        const now = Date.now();
        const rec: MemoryRecord = {
          id,
          ...s,
          content,
          tags: cleanTags(input.tags),
          ...(input.metadata ? { metadata: sanitizeMeta(input.metadata) } : {}),
          links: prev?.links ?? [],
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
          ...(ttl && ttl > 0 ? { expiresAt: now + ttl } : {})
        };
        if (embedding) rec.embedding = embedding;
        await driver.put(rec);
        return rec;
      });
    },
    async get(scope, id) {
      return getLive(normScope(scope), checkId(id));
    },
    async update(scope, id, patch) {
      const s = normScope(scope);
      checkId(id);
      const content = patch.content !== undefined ? checkContent(patch.content) : undefined;
      const embedding = content !== undefined && options.embed ? await options.embed(content) : undefined;
      return exclusive(s, async () => {
        const prev = await getLive(s, id);
        if (!prev) return undefined;
        const now = Date.now();
        const next: MemoryRecord = { ...prev, updatedAt: now };
        if (content !== undefined) next.content = content;
        if (embedding) next.embedding = embedding;
        if (patch.tags !== undefined) next.tags = cleanTags(patch.tags);
        if (patch.metadata !== undefined) next.metadata = sanitizeMeta(patch.metadata);
        if (patch.ttlMs !== undefined) {
          if (patch.ttlMs > 0) next.expiresAt = now + patch.ttlMs;
          else delete next.expiresAt;
        }
        await driver.put(next);
        return next;
      });
    },
    async delete(scope, id) {
      const s = normScope(scope);
      return exclusive(s, async () => {
        const rec = await getLive(s, checkId(id));
        if (!rec) return false;
        await driver.delete(s, id);
        for (const nid of rec.links) {
          const n = await getLive(s, nid);
          if (n) await driver.put({ ...n, links: n.links.filter((x) => x !== id) });
        }
        return true;
      });
    },
    async link(scope, fromId, toId) {
      const s = normScope(scope);
      return exclusive(s, async () => {
        const a = await getLive(s, checkId(fromId));
        const b = await getLive(s, checkId(toId));
        if (!a || !b || a.id === b.id) return false; // cross-scope ids simply do not exist here
        if (!a.links.includes(b.id)) await driver.put({ ...a, links: [...a.links, b.id] });
        if (!b.links.includes(a.id)) await driver.put({ ...b, links: [...b.links, a.id] });
        return true;
      });
    },
    async list(scope, opts = {}) {
      const s = normScope(scope);
      let all = await listLive(s);
      if (opts.tag) all = all.filter((r) => r.tags.includes(opts.tag!));
      all.sort((x, y) => y.updatedAt - x.updatedAt);
      const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 100;
      return all.slice(0, Math.max(1, Math.min(rawLimit, 1000)));
    },
    async search(scope, query, opts = {}) {
      const s = normScope(scope);
      if (typeof query !== 'string' || query.trim() === '') return [];
      const safeQuery = query.length > 4096 ? query.slice(0, 4096) : query;
      const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 10;
      const limit = Math.max(1, Math.min(rawLimit, 100));
      let docs = await listLive(s);
      const filterTags = Array.isArray(opts.tags)
        ? opts.tags.filter((t): t is string => typeof t === 'string' && t.length > 0)
        : typeof opts.tags === 'string' && (opts.tags as string).length > 0
          ? [opts.tags as string]
          : [];
      if (filterTags.length > 0) docs = docs.filter((r) => filterTags.every((t) => r.tags.includes(t)));
      if (docs.length === 0) return [];

      // BM25 over content + tags
      const qTerms = [...new Set(tokenize(safeQuery))];
      const wanted = new Set(qTerms);
      const df = new Map<string, number>();
      const lens: number[] = [];
      const tfs: Array<Map<string, number>> = [];
      let total = 0;
      let sliceStart = Date.now();
      for (const d of docs) {
        const toks = tokenizeCached(`${d.content} ${d.tags.join(' ')}`);
        const tf = new Map<string, number>();
        for (const w of toks) if (wanted.has(w)) tf.set(w, (tf.get(w) ?? 0) + 1);
        for (const w of tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
        tfs.push(tf);
        lens.push(toks.length);
        total += toks.length;
        if (Date.now() - sliceStart >= SEARCH_SLICE_MS) {
          await new Promise<void>((r) => setTimeout(r, 0));
          sliceStart = Date.now();
        }
      }
      const avg = total / docs.length || 1;
      const lex = docs.map((_, i) => {
        const tf = tfs[i]!;
        let score = 0;
        for (const q of qTerms) {
          const f = tf.get(q);
          if (!f) continue;
          const n = df.get(q)!;
          const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
          score += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * lens[i]!) / avg));
        }
        return score;
      });

      let vec: number[] | undefined;
      if (options.embed) {
        const qv = await options.embed(safeQuery);
        vec = docs.map((d) => (d.embedding ? cosine(qv, d.embedding) : 0));
      }

      const rankOf = (scores: number[]) => {
        const order = scores.map((v, i) => [v, i] as const).filter(([v]) => v > 0).sort((a, b) => b[0] - a[0]);
        const ranks = new Map<number, number>();
        order.forEach(([, i], r) => ranks.set(i, r + 1));
        return ranks;
      };
      const lexRank = rankOf(lex);
      const vecRank = vec ? rankOf(vec) : undefined;

      let results: MemorySearchResult[] = [];
      docs.forEach((record, i) => {
        const lr = lexRank.get(i);
        const vr = vecRank?.get(i);
        if (!lr && !vr) return;
        const score = vecRank ? (lr ? 1 / (RRF_K + lr) : 0) + (vr ? 1 / (RRF_K + vr) : 0) : lex[i]!;
        const { embedding: _omit, ...pub } = record;
        results.push({
          record: pub as MemoryRecord,
          score,
          ...(lr ? { lexicalScore: lex[i]! } : {}),
          ...(vec && vr ? { vectorScore: vec[i]! } : {})
        });
      });
      results.sort((a, b) => b.score - a.score);
      if (opts.minScore !== undefined) results = results.filter((r) => r.score >= opts.minScore!);
      results = results.slice(0, limit);

      if (opts.includeLinked) {
        const seen = new Set(results.map((r) => r.record.id));
        const byId = new Map(docs.map((d) => [d.id, d]));
        for (const hit of [...results]) {
          for (const nid of hit.record.links) {
            const n = byId.get(nid);
            const linkedScore = hit.score / 2;
            if (n && !seen.has(nid) && results.length < limit * 2) {
              if (opts.minScore !== undefined && linkedScore < opts.minScore) continue;
              seen.add(nid);
              const { embedding: _o, ...pub } = n;
              results.push({ record: pub as MemoryRecord, score: linkedScore });
            }
          }
        }
        results.sort((a, b) => b.score - a.score);
      }
      return results;
    }
  };
  return self;
};

type ScopeResolver = MemoryScope | ((ctx: any) => MemoryScope | Promise<MemoryScope>);

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || v === '') throw new Error(`[barejs/memory] "${name}" must be a non-empty string`);
  return v;
};

/**
 * Generic memory tool definitions. The scope comes ONLY from `scope` / the resolver — never from tool
 * arguments — so a prompt-injected model cannot reach another tenant's or user's memories.
 */
export const memoryTools = (memory: BareMemory, scope: ScopeResolver): MemoryToolDef[] => {
  const sc = async (ctx: any) => (typeof scope === 'function' ? scope(ctx) : scope);
  return [
    {
      name: 'memory_save',
      description: 'Save (or overwrite by id) a long-term memory for the current user.',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          id: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } }
        },
        required: ['content']
      },
      execute: async (a, ctx) => {
        const r = await memory.save(await sc(ctx), { content: str(a.content, 'content'), id: a.id, tags: a.tags });
        return { id: r.id };
      }
    },
    {
      name: 'memory_search',
      description: 'Search the current user\'s memories and return the best matches.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
          tags: { type: 'array', items: { type: 'string' } }
        },
        required: ['query']
      },
      execute: async (a, ctx) =>
        (await memory.search(await sc(ctx), str(a.query, 'query'), { limit: a.limit, tags: a.tags })).map((h) => ({
          id: h.record.id,
          content: h.record.content,
          tags: h.record.tags,
          score: h.score
        }))
    },
    {
      name: 'memory_get',
      description: 'Fetch one memory by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: async (a, ctx) => {
        const r = await memory.get(await sc(ctx), str(a.id, 'id'));
        return r ? { id: r.id, content: r.content, tags: r.tags, links: r.links } : null;
      }
    },
    {
      name: 'memory_delete',
      description: 'Delete one memory by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: async (a, ctx) => ({ deleted: await memory.delete(await sc(ctx), str(a.id, 'id')) })
    },
    {
      name: 'memory_link',
      description: 'Link two existing memories together.',
      inputSchema: {
        type: 'object',
        properties: { from: { type: 'string' }, to: { type: 'string' } },
        required: ['from', 'to']
      },
      execute: async (a, ctx) => ({ linked: await memory.link(await sc(ctx), str(a.from, 'from'), str(a.to, 'to')) })
    }
  ];
};

/** Memory tools ready for `mcp({ tools: toMcpTools(memory, (ctx) => ({ tenantId, userId })) })`. */
export const toMcpTools = (
  memory: BareMemory,
  resolveScope: (ctx: Context) => MemoryScope | Promise<MemoryScope>
): McpCustomTool[] =>
  memoryTools(memory, resolveScope).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    handler: (args, ctx) => t.execute(args, ctx)
  }));

/** Memory tools ready for `createAgent({ tools: toAgentTools(memory, scope) })`. */
export const toAgentTools = (memory: BareMemory, scope: ScopeResolver): MemoryToolDef[] => memoryTools(memory, scope);
