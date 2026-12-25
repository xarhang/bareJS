import type { MemoryDriver, MemoryRecord, MemoryScope } from './memory';

export const scopeKey = (s: Required<MemoryScope>): string => JSON.stringify([s.tenantId, s.userId, s.namespace]);

const clone = <T>(v: T): T => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));

/** The records of one `memoryDriver()`, in this process. */
export const recordTable = (max: number): MemoryDriver => {
  const scopes = new Map<string, Map<string, MemoryRecord>>();
  const bucket = (s: Required<MemoryScope>, create: boolean) => {
    const k = scopeKey(s);
    let b = scopes.get(k);
    if (!b && create) scopes.set(k, (b = new Map()));
    return b;
  };
  return {
    async put(r) {
      const b = bucket({ tenantId: r.tenantId, userId: r.userId, namespace: r.namespace }, true)!;
      b.delete(r.id);
      b.set(r.id, clone(r));
      while (b.size > max) b.delete(b.keys().next().value as string);
    },
    async get(s, id) {
      const r = bucket(s, false)?.get(id);
      return r ? clone(r) : undefined;
    },
    async delete(s, id) {
      return bucket(s, false)?.delete(id) ?? false;
    },
    async list(s) {
      return Array.from(bucket(s, false)?.values() ?? [], clone);
    }
  };
};
