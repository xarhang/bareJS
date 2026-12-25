/** Registry and helpers of the basic checks. `coverage.ts` runs them. */
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type CheckKind = 'basic' | 'wrong-input' | 'attack';
export type Runtime = 'bun' | 'node';
export interface CheckSpec {
  /**
   * Ids of `surface.ts`. Braces list several: `cors.{origin,methods}`. `App` is `BareJS` or `edge/BareEdge`, `Ctx` is `Context`
   * or `edge/EdgeContext`, by the module under test.
   */
  covers: string[];
  kind: CheckKind;
  /** What must be true, in a few words. */
  name: string;
  /** Modules that export the same names; the check runs once for each. Default: the module of the file. */
  on?: string[];
  runtimes?: Runtime[];
  /** A real problem of BareJS that is reported but not fixed yet: a failure is listed and does not fail the run. */
  known?: string;
}
export interface Tools {
  /** The module under test, as a user imports it. */
  lib: any;
  /** Its sub-path: '' is the main module. */
  module: string;
  edge: boolean;
  runtime: Runtime;
  /** The build under test: the directory of package.json. */
  root: string;
  load(module: string): Promise<any>;
  /** `BareJS`, or `BareEdge` for the edge module. */
  App: any;
  /** Listens on a free port and returns `http://127.0.0.1:port`. */
  serve(app: any, options?: any): Promise<string>;
  cleanup(fn: () => unknown): void;
  tmp(): string;
}
export type CheckFn = (t: Tools) => unknown;
export interface Check extends CheckSpec { fn: CheckFn; module: string }

export const checks: Check[] = [];
/** `check` for one sub-path: plain ids get its prefix, ids with a `/` stay as they are. */
export const checksOf = (...on: string[]) => (spec: CheckSpec, fn: CheckFn): void => {
  for (const module of spec.on ?? on) checks.push({ ...spec, covers: spec.covers.flatMap(braces).map((id) => qualify(id, module)), fn, module });
};
const qualify = (id: string, module: string): string => {
  if (id.includes('/')) return id;
  if (/^App\b/.test(id)) return id.replace('App', module === 'edge' ? 'edge/BareEdge' : 'BareJS');
  if (/^Ctx\b/.test(id)) return id.replace('Ctx', module === 'edge' ? 'edge/EdgeContext' : 'Context');
  return module ? `${module}/${id}` : id;
};
const braces = (s: string): string[] => {
  const m = /^(.*?)\{([^{}]*)\}(.*)$/.exec(s);
  return m ? m[2]!.split(',').flatMap((x) => braces(m[1] + x + m[3])) : [s];
};

export const eq: (actual: unknown, expected: unknown, message?: string) => void = assert.deepEqual;
export const is: (actual: unknown, expected: unknown, message?: string) => void = assert.equal;
export const ok: (value: unknown, message?: string) => asserts value = assert.ok;
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const until = async (f: () => unknown, ms = 3000): Promise<void> => {
  for (const end = Date.now() + ms; !(await f());) {
    if (Date.now() > end) throw new Error(`did not become true in ${ms} ms: ${f}`);
    await sleep(5);
  }
};
/** The message of the error that `f` throws or rejects with. */
export const failsWith = async (f: () => unknown, like: RegExp | number): Promise<any> => {
  let error: any;
  try { await f(); } catch (e) { error = e; }
  ok(error, `no error, expected ${like}`);
  if (typeof like === 'number') is(error.status, like, `status of "${error.message}"`);
  else assert.match(String(error.message ?? error), like);
  return error;
};

export const LAO = 'ສະບາຍດີ ນ້ຳ';
export const EMOJI = '👩‍👩‍👧‍👦🇱🇦';
/** Values of the wrong type for an option. */
export const WRONG: unknown[] = [undefined, null, '', 0, -1, 1.5, NaN, Infinity, 1e21, true, false, [], [null], {}, 'x'.repeat(20_000), LAO, EMOJI, () => {}, new Date(NaN)];
/** Text that an attacker or a careless user sends. */
export const TEXTS = ['', ' ', '0', 'null', 'undefined', '__proto__', 'constructor', LAO, EMOJI, 'x'.repeat(20_000), '\0', '%', '%00', '%zz', '../../etc/passwd', '<script>alert(1)</script>', "' OR 1=1 --", 'a\r\nx-injected: 1', '{"a":', '[]', '\ud800'];
/** The same text as a header value, which may only hold bytes. */
export const headerText = (s: string): string => Buffer.from(s, 'utf8').toString('latin1').replace(/[\0\r\n]/g, ' ');
export const short = (v: unknown): string => {
  let s: string;
  try { s = typeof v === 'string' ? JSON.stringify(v) : typeof v === 'function' ? 'function' : v instanceof Error ? String(v) : typeof v === 'number' || v === undefined ? String(v) : JSON.stringify(v) ?? String(v); } catch { s = String(v); }
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
};
/** Runs `f` for each value and names the value that broke it. */
export const each = async <T>(values: T[], f: (v: T) => unknown): Promise<void> => {
  for (const v of values) {
    try { await f(v); } catch (e: any) { throw new Error(`with ${short(v)}: ${e?.message ?? e}`, { cause: e }); }
  }
};
/**
 * A wrong option may be refused with an error at setup, or be ignored. It may not hang, break the answer (5xx) or give
 * something that is not a `Response`. Returns the responses.
 */
export const wrongOptions = async (options: string[], request: (options: any) => Promise<any>, { base = {}, allow = [] as number[] } = {}): Promise<void> => {
  for (const o of options) await each(WRONG, async (v) => {
    let res: any;
    try { res = await request({ ...base, [o]: v }); } catch (e) { ok(e instanceof Error, `${o}: threw something that is not an Error`); return; }
    ok(res instanceof Response, `${o}: the answer is not a Response`);
    ok(res.status < 500 || allow.includes(res.status), `${o}: status ${res.status} ${(await res.clone().text()).slice(0, 200)}`);
    await res.arrayBuffer();
  });
};

export const req = (path: string, init?: RequestInit): Request => new Request(new URL(path, 'http://localhost').href, init);
export const jsonInit = (body: unknown, headers: Record<string, string> = {}, method = 'POST'): RequestInit =>
  ({ method, headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
/** One request to an app with one route `/` behind `mws`. */
export const through = async (t: Tools, mws: any | any[], init: RequestInit = {}, handler: any = () => ({ ok: true }), path = '/'): Promise<Response> => {
  const app = new t.App();
  for (const m of [mws].flat()) app.use(m);
  return app.all('/*', handler).get('/', handler).post('/', handler).request(path, init);
};
export const capture = (t: Tools, name: 'log' | 'warn' | 'error' | 'info' = 'log'): string[] => {
  const lines: string[] = [];
  const old = console[name];
  console[name] = (...a: any[]) => { lines.push(a.map(String).join(' ')); };
  t.cleanup(() => { console[name] = old; });
  return lines;
};
export const env = (t: Tools, name: string, value: string | undefined): void => {
  const old = process.env[name];
  const put = (v: string | undefined) => { if (v === undefined) delete process.env[name]; else process.env[name] = v; };
  put(value);
  t.cleanup(() => put(old));
};
export const tempDir = (): { dir: string; remove(): void } => {
  const dir = mkdtempSync(join(tmpdir(), 'bare-basic-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
};
export const sha256 = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');

/** A self-signed certificate for `localhost`, made on the spot so that no key is stored in the repository. */
export const makeCertificate = (passphrase?: string): { key: string; cert: string } => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
    const body = Buffer.concat(parts);
    const len = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
    return Buffer.concat([Buffer.from([tag, ...len]), body]);
  };
  const seq = (...p: Uint8Array[]) => der(0x30, ...p);
  const hex = (s: string) => Buffer.from(s, 'hex');
  const algorithm = seq(hex('06082a8648ce3d040302')); // ecdsa-with-SHA256
  const name = seq(der(0x31, seq(hex('0603550403'), der(0x0c, Buffer.from('localhost')))));
  const time = (offset: number) => der(0x17, Buffer.from(new Date(Date.now() + offset).toISOString().replace(/[-:T]|\.\d+/g, '').slice(2)));
  const san = der(0xa3, seq(seq(hex('0603551d11'), der(0x04, seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))))));
  const tbs = seq(hex('a003020102'), hex('020101'), algorithm, name, seq(time(-864e5), time(864e5)), name, publicKey.export({ type: 'spki', format: 'der' }), san);
  const cert = seq(tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
  const key = createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' })).export({ type: 'pkcs8', format: 'pem', ...(passphrase ? { cipher: 'aes-256-cbc', passphrase } : {}) } as any) as string;
  return { key, cert: pem };
};
