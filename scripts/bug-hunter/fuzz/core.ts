/**
 * Shared parts of the area fuzzer: cases, rules, mutation, shrinking.
 *
 * An area turns a JSON `case` into requests and checks rules that must always hold ("a request without a token never
 * reaches a protected handler"). The expected result is always computed from the case itself, so every mutated or
 * shrunk case is still a fair test, and a failing case can be stored and replayed as plain JSON.
 */
import type { Rng } from '../prng.ts';

/** 'deno' is added by run.ts (see DENO_AREAS there). The server there is node:http as Deno provides it. */
export type Engine = 'bun' | 'http' | 'uws' | 'deno';

/** A broken rule. `rule` is the stable name of the problem: one rule is one GitHub issue. */
export class Violation extends Error {
  readonly rule: string;
  readonly detail: string;
  constructor(rule: string, detail: string) {
    super(`${rule}: ${detail}`);
    this.rule = rule;
    this.detail = detail;
  }
}

export const fail = (rule: string, detail: unknown): never => {
  throw new Violation(rule, typeof detail === 'string' ? detail : JSON.stringify(detail));
};

/** What an area may use. `lib()` loads a module of the BareJS build under test. */
export interface Target {
  engine: Engine;
  root: string;
  lib(name?: string): Promise<any>;
  /** Starts an app on a free port of 127.0.0.1 with the engine of this run. Stopped after the case. */
  serve(app: any, options?: any): Promise<number>;
  /** Runs after the case, also when it failed. */
  cleanup(fn: () => unknown): void;
}

export interface Area<C = any> {
  id: number;
  name: string;
  title: string;
  engines: Engine[];
  /** Without this in FUZZ_REDIS_URL the area is skipped. */
  needs?: 'redis';
  /** Longest time one case may take before it counts as a hang. */
  timeoutMs?: number;
  /** Keys whose strings and numbers are free text. Other values are only swapped with values of the same key. */
  free: string[];
  seeds: C[];
  gen(r: Rng): C;
  /** Throws a `Violation`, or returns what happened (used to keep cases that did something new). */
  run(c: C, t: Target): Promise<string[]>;
  /** Timing and memory rules are measured again before they count. */
  noisy?: boolean;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Text that has broken parsers before. Inserted by the mutator, on top of random characters. */
export const TOKENS = [
  '%2e', '%2E', '%2f', '%5c', '%00', '%25', '%252e', '%0d%0a', '%ZZ', '%E0%A4', '..', './', '//', '\\', '\r\n', '\n', '\r', '\0', '\t', ' ',
  ':', ';', ',', '=', '&', '?', '#', '@', '*', '"', "'", '<', '>', '&lt;', '{', '}', '[', ']', '$&', '$1', '-', '--', '\ufeff', '\ufffd', '\ud800', 'ລາວ', '😀',
  '__proto__', 'constructor', 'prototype', 'toString', 'then', 'null', 'undefined', 'NaN', '0', '-1', '1e309', '9007199254740993', 'javascript:', 'data:', ': ', '\n\n', 'data: x\n\n'
] as const;

export const text = (r: Rng, max = 12): string => {
  let s = '';
  for (let i = r.int(0, max); i > 0; i -= 3) s += r.bool(0.35) ? r.pick(TOKENS) : r.string(r.int(1, 3));
  return s;
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const mutateString = (r: Rng, s: string): string => {
  const at = r.int(0, s.length);
  switch (r.int(0, 5)) {
    case 0: return s.slice(0, at) + r.pick(TOKENS) + s.slice(at);
    case 1: return s.slice(0, at) + s.slice(at + r.int(1, 3));
    case 2: { // percent-encode one character, a classic way around a string check
      const ch = s.charCodeAt(at);
      return ch < 128 ? `${s.slice(0, at)}%${ch.toString(16).padStart(2, '0')}${s.slice(at + 1)}` : s;
    }
    case 3: return s.length < 200 ? s + s.slice(at) : s.slice(0, at);
    case 4: return s.slice(0, at) + (s[at] ?? 'a').toUpperCase() + s.slice(at + 1);
    default: return text(r);
  }
};

/** Collects the values stored under each key, so that a mutation can borrow a valid one from another case. */
const byKey = (v: any, key = '', out: Map<string, any[]> = new Map()): Map<string, any[]> => {
  if (Array.isArray(v)) for (const x of v) byKey(x, `${key}[]`, out);
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) byKey(v[k], k, out);
  if (key) (out.get(key) ?? out.set(key, []).get(key)!).push(v);
  return out;
};

export const mutate = <C>(r: Rng, base: C, other: C, free: string[]): C => {
  const c: any = { root: clone(base) };
  const donors = byKey(other, 'root');
  for (let n = r.int(1, 4); n > 0; n--) {
    const spots: Array<[any, string | number, string]> = [];
    const walk = (v: any, key: string) => {
      if (Array.isArray(v)) v.forEach((x, i) => { spots.push([v, i, `${key}[]`]); walk(x, `${key}[]`); });
      else if (v && typeof v === 'object') for (const k of Object.keys(v)) { spots.push([v, k, k]); walk(v[k], k); }
    };
    walk(c.root, 'root');
    if (spots.length === 0) break;
    const [holder, at, key] = r.pick(spots);
    // `kind` decides which other keys a case has
    if (key === 'kind') continue;
    const v = holder[at];
    const isFree = free.includes(key.replace(/\[\]$/, ''));
    if (Array.isArray(v) && r.bool(0.7)) {
      const pool = donors.get(`${key}[]`) ?? [];
      if (r.bool(0.4) && pool.length > 0) v.splice(r.int(0, v.length), 0, clone(r.pick(pool)));
      else if (v.length > 1 && r.bool()) v.splice(r.int(0, v.length - 1), 1);
      else if (v.length > 0) v.splice(r.int(0, v.length), 0, clone(r.pick(v)));
    } else if (isFree && typeof v === 'string') holder[at] = mutateString(r, v);
    else if (isFree && typeof v === 'number') holder[at] = r.pick([0, 1, v + 1, Math.max(0, v - 1), v * 2]);
    else {
      const pool = donors.get(key);
      if (pool && pool.length > 0) holder[at] = clone(r.pick(pool));
    }
  }
  return c.root;
};

/** Makes a failing case smaller while the same rule still breaks. */
export const shrink = async <C>(start: C, free: string[], stillFails: (c: C) => Promise<boolean>, budgetMs: number): Promise<C> => {
  const end = Date.now() + budgetMs;
  let best: any = { root: clone(start) };
  const attempt = async (change: (c: any) => boolean | void): Promise<boolean> => {
    const next = clone(best);
    if (change(next) === false || Date.now() > end) return false;
    if (JSON.stringify(next) === JSON.stringify(best) || !(await stillFails(next.root))) return false;
    best = next;
    return true;
  };
  const pathsOf = (v: any, path: Array<string | number> = [], out: Array<Array<string | number>> = []): typeof out => {
    out.push(path);
    if (v && typeof v === 'object') for (const k of Object.keys(v)) pathsOf(v[k], [...path, Array.isArray(v) ? Number(k) : k], out);
    return out;
  };
  const at = (c: any, path: Array<string | number>) => path.reduce((v, k) => v?.[k], c);
  let progress = true;
  while (progress && Date.now() < end) {
    progress = false;
    for (const path of pathsOf(best)) {
      const v = at(best, path);
      const last = path[path.length - 1];
      const parent = path.slice(0, -1);
      if (Array.isArray(v)) {
        for (let size = v.length; size >= 1; size = size >> 1) {
          for (let i = 0; i + size <= (at(best, path)?.length ?? 0);) {
            if (await attempt((c) => { at(c, path).splice(i, size); })) progress = true;
            else i += size;
          }
        }
        continue;
      }
      const named = [...path].reverse().find((k) => typeof k === 'string') as string | undefined;
      if (!named || !free.includes(named)) continue;
      if (typeof v === 'string' && v.length > 0) {
        for (let size = v.length; size >= 1; size = size >> 1) {
          for (let i = 0; i + size <= String(at(best, path)).length;) {
            const cut = (c: any) => { const s = at(c, path); at(c, parent)[last!] = s.slice(0, i) + s.slice(i + size); };
            if (await attempt(cut)) progress = true;
            else i += size;
          }
        }
      } else if (typeof v === 'number' && v > 1) {
        if (await attempt((c) => { at(c, parent)[last!] = Math.floor(v / 2); })) progress = true;
      }
    }
  }
  return best.root;
};
