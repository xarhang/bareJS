/** Tokens, passwords and signed cookies: only what was issued as it is opens a door, on the server and on the edge alike. */
import crypto from 'node:crypto';
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area, type Target } from '../core.ts';
import { exchange, headerSafe, rawRequest } from '../net.ts';

type Case = { kind: string; [key: string]: any };
type Send = (headers: Array<[string, string]>) => Promise<{ status: number; body: string }>;

const SECRET = 'fuzz-secret-fuzz-secret-fuzz-secret-1234567890';
const HS = ['HS256', 'HS384', 'HS512'];
const RSA = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512'];
const EC: Record<string, { curve: string; n: bigint; size: number }> = {
  ES256: { curve: 'P-256', size: 32, n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n },
  ES384: { curve: 'P-384', size: 48, n: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n },
  ES512: { curve: 'P-521', size: 66, n: 0x01fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffa51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409n }
};
const ASYM = [...RSA, ...Object.keys(EC), 'EdDSA'];
const ALGS = [...HS, ...ASYM];
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const clean = (v: any): any => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).filter((k) => !UNSAFE.has(k)).map((k) => [k, clean(v[k])])) : v;
const canon = (v: any): string => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x)) ?? 'undefined';
const b64 = (v: string | Buffer): string => Buffer.from(v as any).toString('base64url');
const isObj = (v: any): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Keys are made once per process: `right` belongs to the app, `other` to a stranger. */
type Keys = { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject };
const pairs = new Map<string, Keys>();
const pair = (alg: string, who: string): Keys => {
  const type = RSA.includes(alg) ? 'rsa' : EC[alg]?.curve ?? 'ed25519';
  const id = `${type}:${who}`;
  if (!pairs.has(id)) pairs.set(id, type === 'rsa' ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) : type === 'ed25519' ? crypto.generateKeyPairSync('ed25519') : crypto.generateKeyPairSync('ec', { namedCurve: type }));
  return pairs.get(id)!;
};
const pem = (alg: string, who = 'right'): string => pair(alg, who).publicKey.export({ format: 'pem', type: 'spki' }) as string;
const jwk = (alg: string, who = 'right', more: object = {}): any => ({ ...pair(alg, who).publicKey.export({ format: 'jwk' }), ...more });
/** Signs with node:crypto, so that the code under test does not check itself. */
const signature = (alg: string, data: string, who: string): Buffer => {
  const hash = `sha${alg.slice(2)}`;
  if (HS.includes(alg)) return crypto.createHmac(hash, who === 'right' ? SECRET : `${who}-secret`).update(data).digest();
  const key = pair(alg, who).privateKey;
  if (alg === 'EdDSA') return crypto.sign(null, Buffer.from(data), key);
  if (EC[alg]) return crypto.sign(hash, Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  return crypto.sign(hash, Buffer.from(data), alg.startsWith('PS') ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: Number(alg.slice(2)) / 8 } : key);
};
/** The second signature that is valid for the same text and key: (r, n - s). */
const twin = (token: string, alg: string): string | null => {
  const ec = EC[alg];
  const parts = token.split('.');
  const sig = Buffer.from(parts[2] ?? '', 'base64url');
  if (!ec || parts.length !== 3 || sig.length !== ec.size * 2) return null;
  const s = BigInt(`0x${sig.subarray(ec.size).toString('hex')}`);
  if (s <= 0n || s >= ec.n) return null;
  return `${parts[0]}.${parts[1]}.${b64(Buffer.concat([sig.subarray(0, ec.size), Buffer.from((ec.n - s).toString(16).padStart(ec.size * 2, '0'), 'hex')]))}`;
};
const make = (alg: string, body: any, who = 'right', head: any = {}): string => { const d = `${b64(JSON.stringify({ alg, typ: 'JWT', ...head }))}.${b64(JSON.stringify(body))}`; return `${d}.${b64(signature(alg, d, who))}`; };
const line = (s: string): string => headerSafe(s).replace(/[^\x20-\x7e]/g, '').trim();
/** Only spaces and tabs are not part of a name, a no-break space is. */
const ows = (s: string): string => s.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
/** Cookie header as RFC 6265 servers read it: the last one of a name wins. */
const cookiesOf = (header: string): Record<string, string> => {
  const out: Record<string, string> = Object.create(null);
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    const k = ows(part.slice(0, i));
    if (i === -1 || !k || UNSAFE.has(k)) continue;
    const v = ows(part.slice(i + 1));
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
};

const oddKid = (token = ''): boolean => { try { const k = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()).kid; return k !== undefined && typeof k !== 'string'; } catch { return false; } };

const setClock = (t: Target): { add(ms: number): void } => {
  const [now, tick] = [Date.now, performance.now];
  let shift = 0;
  t.cleanup(() => { Date.now = now; performance.now = tick; });
  Date.now = () => now() + shift;
  performance.now = () => tick.call(performance) + shift;
  return { add: (ms) => { shift += ms; } };
};
const setFetch = (t: Target, fn: () => Promise<Response>): void => { const old = globalThis.fetch; t.cleanup(() => { globalThis.fetch = old; }); globalThis.fetch = fn as any; };
interface Side { name: 'server' | 'edge'; M: any; App: any }
const both = async (t: Target): Promise<Side[]> => {
  const [M, E] = [await t.lib(), await t.lib('edge')];
  return [{ name: 'server', M, App: M.BareJS }, { name: 'edge', M: E, App: E.BareEdge }];
};
/** A protected route. On uws the server side runs behind a real socket. */
const door = async (t: Target, side: Side, ...guards: any[]): Promise<Send> => {
  const app = new side.App();
  app.get('/x', ...guards, (ctx: any) => Response.json({ in: true, user: ctx.get('user') ?? null }));
  const port = side.name === 'server' && t.engine === 'uws' ? await t.serve(app) : 0;
  return async (headers) => {
    if (port) { const x = (await exchange(port, [rawRequest('GET', '/x', headers)], ['GET'])).list[0]; return x ? { status: x.status, body: x.body.toString() } : fail('tokens: no answer', { headers }); }
    const res: Response = await app.fetch(new Request('http://localhost/x', { headers }));
    return { status: res.status, body: await res.text() };
  };
};
const isIn = (r: { status: number; body: string }): boolean => r.body.startsWith('{"in":true');
const tryDoor = async (fn: () => Promise<Send>): Promise<Send | null> => { try { return await fn(); } catch { return null; } };

const times = (what: string): any => { const n = Math.floor(Date.now() / 1000); return ({ future: n + 3600, past: n - 3600, float: n + 1000.5, zero: 0, neg: -1, text: String(n + 3600), null: null, list: [n + 3600], huge: 1e300, bool: true } as any)[what]; };
const tamper = (r: { op: string; at: number; ch: string }, tok: string, other: string, alg: string): string => {
  const p = tok.split('.');
  const o = other.split('.');
  const i = p.length > 0 ? r.at % p.length : 0;
  const at = tok.length > 0 ? r.at % tok.length : 0;
  switch (r.op) {
    case 'flip': return `${tok.slice(0, at)}${tok[at] === 'A' ? 'B' : 'A'}${tok.slice(at + 1)}`;
    case 'insert': return tok.slice(0, at) + r.ch + tok.slice(at);
    case 'cut': return tok.slice(0, at) + tok.slice(at + 1 + (r.ch.length % 3));
    case 'end': return tok + r.ch;
    case 'start': return r.ch + tok;
    case 'swap': p[i] = o[i] ?? ''; return p.join('.');
    case 'std': return tok.replace(/-/g, '+').replace(/_/g, '/');
    case 'case': p[i] = p[i]!.toLowerCase(); return p.join('.');
    case 'pad': p[i] += '='.repeat((4 - (p[i]!.length % 4)) % 4 || 1); return p.join('.');
    // Another last letter that decodes to the same bytes
    case 'tail': { const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'; const l = c.indexOf(p[i]!.at(-1) ?? 'A'); if (p[i]!.length % 4 === 0) return tok; p[i] = p[i]!.slice(0, -1) + c[l ^ 1]; return p.join('.'); }
    case 'none': return `${b64(JSON.stringify({ alg: ['none', 'None', 'NONE', '', null][r.at % 5], typ: 'JWT' }))}.${p[1] ?? ''}.${['', p[2] ?? ''][r.ch.length % 2]}`;
    case 'body': { try { return `${p[0]}.${b64(JSON.stringify({ ...JSON.parse(Buffer.from(p[1]!, 'base64url').toString()), role: 'admin' }))}.${p[2]}`; } catch { return tok; } }
    case 'zero': return `${p[0]}.${p[1]}.${b64(Buffer.alloc(EC[alg] ? EC[alg]!.size * 2 : 64, r.at % 2))}`;
    case 'order': return EC[alg] ? `${p[0]}.${p[1]}.${b64(Buffer.concat([Buffer.alloc(EC[alg]!.size), Buffer.from(EC[alg]!.n.toString(16).padStart(EC[alg]!.size * 2, '0'), 'hex')]))}` : tok;
    case 'der': return EC[alg] ? `${p[0]}.${p[1]}.${b64(crypto.sign(`sha${alg.slice(2)}`, Buffer.from(`${p[0]}.${p[1]}`), pair(alg, 'right').privateKey))}` : tok;
    case 'nosig': return `${p[0]}.${p[1]}${r.ch.length % 2 ? '.' : ''}`;
    case 'twin': return twin(tok, alg) ?? tok;
    default: return r.ch;
  }
};

const runJwt = async (c: Case, t: Target): Promise<string[]> => {
  const alg: string = ALGS.includes(c.alg) ? c.alg : 'HS256';
  const src: string = HS.includes(alg) ? 'secret' : c.src === 'secret' ? 'pem' : c.src;
  const extraAlgs: string[] = c.algs.filter((a: string) => ALGS.includes(a) && (src === 'secret' || c.mixed || !a.startsWith('HS')) && (src === 'pem' ? [...RSA].includes(a) === RSA.includes(alg) && !EC[a] && !EC[alg] && (a === 'EdDSA') === (alg === 'EdDSA') : true));
  const allowed = [alg, ...extraAlgs, ...(c.mixed ? ['HS256'] : [])];
  const opts: any = { algorithms: allowed };
  if (src === 'secret' || c.mixed) opts.secret = SECRET;
  if (src === 'pem') opts.publicKey = c.crlf ? pem(alg).replace(/\n/g, '\r\n') : pem(alg);
  if (src === 'jwk') opts.publicKey = jwk(alg, 'right', c.bare ? {} : { alg, use: 'sig' });
  if (src === 'cryptokey') opts.publicKey = await crypto.subtle.importKey('spki', pair(alg, 'right').publicKey.export({ format: 'der', type: 'spki' }) as any, RSA.includes(alg) ? { name: alg.startsWith('PS') ? 'RSA-PSS' : 'RSASSA-PKCS1-v1_5', hash: `SHA-${alg.slice(2)}` } : EC[alg] ? { name: 'ECDSA', namedCurve: EC[alg]!.curve } : { name: 'Ed25519' }, false, ['verify']);
  if (src === 'jwks') {
    opts.jwksUri = 'https://idp.test/jwks';
    // Entries of other types and uses must not confuse the lookup.
    const keys = [{ kty: 'oct', k: b64('x'), kid: 'k0' }, { kty: 'RSA', kid: 'broken', use: 'enc' }, { kty: 'XYZ', kid: 'new' }, jwk(alg, 'right', { kid: 'k1', ...(c.bare ? {} : { alg, use: 'sig' }) })];
    setFetch(t, async () => Response.json({ keys: c.bare ? keys.toReversed() : keys }));
  }
  if (c.iss !== null) opts.issuer = c.iss;
  if (c.aud !== null) opts.audience = c.aud;
  opts.cookieName = 'tok';

  // Every token that a holder of a key could have made, with the answer it must get. Anything else must be refused.
  const issued = new Map<string, boolean | '?'>();
  const users = new Map<string, any>();
  const issue = (q: any): string => {
    const by: string = ALGS.includes(q.by) ? q.by : alg;
    const head = `{${q.hfirst ? `${q.hfirst},` : ''}"alg":${JSON.stringify(q.alg || by)}${q.kid === null ? '' : `,"kid":${JSON.stringify(q.kid)}`}${q.typ === null ? '' : `,"typ":${JSON.stringify(q.typ)}`}${q.hlast ? `,${q.hlast}` : ''}}`;
    const claims: any = { sub: 'u' };
    for (const k of ['exp', 'nbf']) if (q[k] !== 'none') claims[k] = times(q[k]);
    if (q.iss !== null) claims.iss = q.iss;
    if (q.aud !== null) claims.aud = q.aud;
    const body = q.whole !== '' ? q.whole : `{${q.first ? `${q.first},` : ''}${JSON.stringify(claims).slice(1, -1)}${q.last ? `,${q.last}` : ''}}`;
    const data = `${b64(head)}.${b64(body)}`;
    // Algorithm confusion: the public key, which everybody has, used as an HMAC secret
    const sig = q.key === 'public' ? crypto.createHmac('sha256', src === 'secret' ? '' : [pem(alg), pem(alg).trim(), JSON.stringify(jwk(alg)), pair(alg, 'right').publicKey.export({ format: 'der', type: 'spki' })][q.pub % 4] as any).update(data).digest() : signature(by, data, q.key);
    const token = `${data}.${b64(sig)}`;
    let ok: boolean | '?' = false;
    if (q.key === 'right') {
      try {
        const h = JSON.parse(Buffer.from(head).toString());
        const p = JSON.parse(Buffer.from(body).toString());
        const now = Date.now() / 1000;
        const kidOk = src !== 'jwks' || HS.includes(by) || h.kid === undefined || h.kid === '' || h.kid === 'k1';
        const time = (v: any, after: boolean) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && (after ? now < v : now >= v));
        const listed = (want: any, got: any) => want === null || [want].flat().some((w) => [got].flat().includes(w));
        // A key object, or a JWK that names its algorithm, works for that algorithm only. For other pairs of key and algorithm the answer is open.
        const usable = h.alg === by && allowed.includes(by) && (HS.includes(by) || by === alg || RSA.includes(by) === RSA.includes(alg));
        ok = usable && h.crit === undefined && kidOk && (h.kid === undefined || typeof h.kid === 'string') && isObj(p) && time(p.exp, true) && time(p.nbf, false)
          && (c.iss === null || (typeof p.iss === 'string' && listed(c.iss, p.iss))) && listed(c.aud, p.aud);
        if (ok && by !== alg && !HS.includes(by)) ok = '?';
        // Audiences are strings, a list with something else in it is an open question
        if (ok && c.aud !== null && [p.aud].flat().some((x: any) => typeof x !== 'string')) ok = '?';
        users.set(token, clean(p));
      } catch { ok = false; }
      // The edge drops a byte order mark in front of the JSON, the server refuses it. Only the key holder can make such a token.
      if (/^\ufeff/.test(body)) ok = '?';
    }
    issued.set(token, issued.has(token) ? issued.get(token)! : ok);
    return token;
  };
  const seen: string[] = [];
  const sides = await both(t);
  const doors = await Promise.all(sides.map((s) => door(t, s, s.M.bareAuth(opts))));
  const tokens: string[] = c.tokens.map(issue);
  for (let i = 0; i < tokens.length; i++) {
    const q = c.tokens[i];
    let tok = tokens[i]!;
    for (const w of q.twists) tok = tamper(w, tok, tokens[(i + 1) % tokens.length]!, alg);
    const by: string = ALGS.includes(q.by) ? q.by : alg;
    const headers: Array<[string, string]> = [];
    let got: string | undefined;
    if (q.via === 'cookie') { const v = line(`a=1; tok=${tok}`); headers.push(['cookie', v]); got = cookiesOf(v).tok; }
    else { const v = line(`${{ lower: 'bearer ', twice: 'Bearer Bearer ', wide: 'Bearer  ', bare: '', basic: 'Basic ' }[q.via as string] ?? 'Bearer '}${tok}`); if (v) headers.push(['authorization', v]); got = v.startsWith('Bearer ') ? v.slice(7) : undefined; }
    // The twin is a valid signature of the same text. Only revocation has to know it.
    const twinOf = got === undefined ? null : [...issued.keys()].find((x) => twin(x, by) === got && issued.get(got!) === undefined);
    const want = got === undefined ? false : issued.get(got) ?? (twinOf && issued.get(twinOf) ? '?' : false);
    const answers = await Promise.all(doors.map((d) => d(headers)));
    const op = q.twists.map((w: any) => w.op).join('+') || 'as issued';
    const about = { alg, src, allowed, headers, token: got, head: got && Buffer.from(got.split('.')[0]!, 'base64url').toString(), body: got && Buffer.from(got.split('.')[1] ?? '', 'base64url').toString().slice(0, 300), how: { key: q.key, op, by }, answers: answers.map((a, n) => `${sides[n]!.name} ${a.status} ${a.body.slice(0, 80)}`) };
    answers.forEach((a, n) => {
      const s = sides[n]!.name;
      if (a.status >= 500) fail(`tokens: a token ends in an internal error (${s})`, about);
      if (isIn(a) && want === false && oddKid(got)) fail(`tokens: a kid that is not text is accepted (${s})`, about);
      if (isIn(a) && want === false) fail(`tokens: a token that must be refused is accepted (${s}, ${got !== undefined && issued.has(got) ? (q.key === 'right' ? 'wrong claims or header' : `signed with ${q.key === 'public' ? 'the public key' : 'another key'}`) : 'changed after signing'})`, about);
      if (!isIn(a) && want === true) fail(`tokens: a valid token is refused (${s})`, about);
      if (!isIn(a) && a.status !== 401) fail(`tokens: refused with ${a.status} instead of 401 (${s})`, about);
      const user = users.get(got!);
      if (isIn(a) && user && canon(JSON.parse(a.body).user) !== canon(user)) fail(`tokens: ctx.user is not the payload of the token (${s})`, about);
    });
    if (isIn(answers[0]!) !== isIn(answers[1]!) && !/^\ufeff/.test(about.body || '')) fail('tokens: server and edge do not agree on a token', about);
    seen.push(`jwt:${src}:${alg}:${op.slice(0, 20)}:${q.key}:${q.via}:${want}:${answers[0]!.status}`);
  }
  return seen;
};

const runRevoke = async (c: Case, t: Target): Promise<string[]> => {
  const alg: string = ALGS.includes(c.alg) ? c.alg : 'HS256';
  const clock = setClock(t);
  const seen: string[] = [];
  for (const side of await both(t)) {
    const n = Math.floor(Date.now() / 1000);
    // Unique ids, because the built-in list is shared by the whole process
    const id = crypto.randomUUID();
    const days = c.days >= 0.5 ? c.days : 0;
    const life = days > 0 ? { exp: n + days * 86_400 } : {};
    const [tok, other] = [make(alg, { sub: 'a', jti: `${id}-a`, ...life }), make(alg, { sub: 'b', jti: `${id}-b`, ...life })];
    const list = new Set<string>();
    const store = { revoke: async (k: string) => { list.add(k); }, isRevoked: async (k: string) => { if (c.how === 'storedown') throw new Error('store down'); return list.has(k); } };
    const opts: any = { algorithms: [alg], ...(HS.includes(alg) ? { secret: SECRET } : { publicKey: jwk(alg) }) };
    if (c.how === 'store' || c.how === 'storedown') opts.revocationStore = store;
    if (c.how === 'hook') opts.isRevoked = (_: any, x: string) => list.has(x);
    if (c.how === 'hookasync') opts.isRevoked = async (_: any, x: string) => list.has(x);
    if (c.how === 'hookthrow') opts.isRevoked = async () => { throw new Error('db down'); };
    if (c.how === 'hookjti') opts.isRevoked = (p: any) => list.has(p.jti);
    const go = await door(t, side, side.M.bareAuth(opts));
    const bearer = async (x: string) => isIn(await go([['authorization', `Bearer ${x}`]]));
    const second = twin(tok, alg);
    const about = { side: side.name, how: c.how, alg, days: c.days, hours: c.hours, ttl: c.ttl };
    if (c.how === 'storedown' || c.how === 'hookthrow') { if (await bearer(tok)) fail(`tokens: the door is open while the revocation check fails (${side.name})`, about); seen.push(`revoke:${c.how}`); continue; }
    if (!(await bearer(tok)) || !(await bearer(other))) fail(`tokens: a valid token is refused (${side.name})`, about);
    const given = c.what === 'twin' && second ? second : c.what === 'jti' ? `${id}-a` : tok;
    const ttl = c.ttl > 0 ? c.ttl * 3_600_000 : undefined;
    if (c.how === 'mem') side.M.revokeToken(given, ttl);
    else if (c.how === 'store') await side.M.revokeToken(given, ttl ?? 3_600_000, store);
    else list.add(c.how === 'hookjti' ? `${id}-a` : given);
    // A hook that looks up jti values does not know tokens, and the other way round
    const known = !(c.what === 'jti' && c.how.startsWith('hook') && c.how !== 'hookjti');
    const check = async (when: string) => {
      if (known && await bearer(tok)) fail(`tokens: a revoked token is accepted ${when} (${side.name}, ${c.how.startsWith('hook') ? 'isRevoked' : c.how})`, about);
      if (known && second && await bearer(second)) fail(`tokens: the second signature of a revoked token is accepted (${side.name}, ${c.how.startsWith('hook') ? 'isRevoked' : c.how})`, about);
      if (!(await bearer(other))) fail(`tokens: revoking one token refuses another (${side.name})`, about);
    };
    await check('at once');
    if (c.how === 'mem' && !side.M.isTokenRevoked(given)) fail(`tokens: isTokenRevoked() does not know a revoked token (${side.name})`, about);
    const hours = Math.min(c.hours, days > 0 ? days * 24 - 1 : 24 * 365);
    // Without a time a token stays revoked for its whole life, and an id for one hour
    const until = c.how !== 'mem' ? Infinity : ttl !== undefined ? c.ttl : c.what === 'jti' ? 1 : Infinity;
    if (hours < until && hours > 0) { clock.add(hours * 3_600_000); await check('later'); clock.add(-hours * 3_600_000); }
    seen.push(`revoke:${c.how}:${c.what}:${alg}:${until === Infinity}`);
  }
  return seen;
};

/** Key sets: known keys survive a failing endpoint, new keys arrive, and junk tokens do not each cause a request. */
const runJwks = async (c: Case, t: Target): Promise<string[]> => {
  const alg: string = ASYM.includes(c.alg) ? c.alg : 'ES256';
  const clock = setClock(t);
  const seen: string[] = [];
  let fetches = 0;
  let state = 'ok';
  let who = 'right';
  /** What the app must have in memory: the owner of the key set and when it was loaded. */
  let loaded: { who: string; at: number } | null = null;
  const ever = new Set<string>();
  const keys = () => [jwk(alg, who, { kid: `k-${who}`, alg, use: 'sig' })];
  setFetch(t, async () => {
    fetches++;
    await sleep(0);
    switch (state) {
      case 'down': return new Response('x', { status: 503 });
      case 'error': return Response.json({ error: 'busy' });
      case 'empty': loaded = null; return Response.json({ keys: [] });
      case 'html': return new Response('<html>');
      case 'null': return Response.json(null);
      case 'reset': throw new TypeError('fetch failed');
      default: loaded = { who, at: Date.now() }; ever.add(who); return Response.json({ keys: keys() });
    }
  });
  for (const side of await both(t)) {
    state = 'ok'; who = 'right'; fetches = 0; loaded = null; ever.clear();
    let moved = 0;
    const go = await door(t, side, side.M.bareAuth({ jwksUri: 'https://idp.test/jwks', algorithms: [alg] }));
    const enter = async (x: string) => isIn(await go([['authorization', `Bearer ${x}`]]));
    const good = (w: string) => make(alg, { sub: w }, w, { kid: `k-${w}` });
    let budget = 0;
    let began = performance.now();
    let sent = 0;
    const settle = () => {
      // Without a clock change: one load, one forced reload, and one more when the set turned out to be empty
      if (sent >= 10 && performance.now() - began < 900 && fetches > 3 + budget) fail(`tokens: unknown keys cause one request each to the key server (${side.name})`, { requests: sent, fetches, steps: c.steps });
      fetches = 0; sent = 0; budget = 0; began = performance.now();
    };
    for (const s of c.steps) {
      const about = { side: side.name, alg, steps: c.steps, at: s, state, who };
      if (s.act === 'state') { state = s.to; budget++; }
      else if (s.act === 'rotate') { who = who === 'right' ? 'other' : 'right'; budget++; }
      else if (s.act === 'wait') { settle(); const ms = Math.min(Math.max(s.sec, 0), 4000) * 1000; clock.add(ms); moved += ms; began = performance.now(); }
      else if (s.act === 'junk') {
        const n = Math.min(60, Math.max(0, s.count));
        const jobs = Array.from({ length: n }, (_, i) => () => enter(s.key === 'nokid' ? make(alg, {}, 'stranger') : make(alg, {}, 'stranger', { kid: s.key === 'same' ? `k-${who}` : `z${i}` })));
        const got = s.together ? await Promise.all(jobs.map((j) => j())) : []; if (!s.together) for (const j of jobs) got.push(await j());
        sent += n;
        if (got.some(Boolean)) fail(`tokens: a token of a key that is not in the key set is accepted (${side.name})`, about);
      } else {
        // `good` uses the key that the server has now, `gone` the one from before or after it
        const w = s.act === 'gone' ? (who === 'right' ? 'other' : 'right') : who;
        const had = loaded && Date.now() - (loaded as any).at < 299_000 ? (loaded as any).who : '';
        const ok = await enter(good(w));
        sent++;
        const has = loaded ? (loaded as any).who : '';
        if (had === w && has === w && !ok) fail(`tokens: a failing key server locks out holders of valid tokens (${side.name})`, about);
        if (ok && !ever.has(w)) fail(`tokens: a key is used that was never loaded (${side.name})`, about);
        if (ok && has !== w) fail(`tokens: a key that left the key set still works (${side.name})`, about);
        seen.push(`jwks:${state}:${ok}`);
      }
    }
    settle();
    // After a pause a healthy key server always works again
    state = 'ok';
    clock.add(400_000); moved += 400_000;
    if (!(await enter(good(who)))) fail(`tokens: keys are not loaded again after the key server recovered (${side.name})`, { steps: c.steps, side: side.name });
    clock.add(-moved);
  }
  return seen;
};

/** Settings as they look when an environment variable is missing or an `await` was forgotten. */
const VALUES: Record<string, any> = { undef: undefined, null: null, empty: '', space: ' ', zero: 0, obj: {}, list: [], none: ['none'], word: 'admin', nan: NaN, listundef: [undefined], promise: Promise.resolve('real'), yes: true };
/** What everybody can guess: a value that is not text, turned into text. */
const GUESSES = ['', 'undefined', 'null', '0', 'NaN', 'true', 'none', '[object Object]', '[object Promise]'];
const runConfig = async (c: Case, t: Target): Promise<string[]> => {
  const seen: string[] = [];
  const val = (k: string) => (k in VALUES ? VALUES[k] : undefined);
  setFetch(t, async () => Response.json({ keys: [{ kty: 'oct', k: '', kid: 'x' }] }));
  for (const side of await both(t)) {
    const { M } = side;
    if (c.part === 'bare') {
      const opts = c.whole ? val(c.whole) : Object.fromEntries((c.opts ?? []).map((o: any) => [o.opt, val(o.val)]));
      const go = await tryDoor(() => door(t, side, M.bareAuth(opts)));
      if (!go) { seen.push('config:bare:throws'); continue; }
      const data = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64('{"sub":"x"}')}`;
      // A single space is a (bad) secret that somebody chose; a missing value is not
      const chosen = typeof opts === 'string' ? opts : opts?.secret;
      const list = [...GUESSES.map((k) => `${data}.${b64(crypto.createHmac('sha256', k).update(data).digest())}`), `${data}.`, `${data}.AA`, `${b64('{"alg":"none"}')}.${b64('{"sub":"x"}')}.`, 'a.b.c', make('ES256', {}, 'stranger')];
      for (const x of list) {
        const r = await go([['authorization', `Bearer ${x}`]]);
        if (isIn(r) && !(typeof chosen === 'string' && chosen.length > 0)) fail(`tokens: ${chosen ? 'bareAuth() with a secret that is not text' : 'bareAuth() without a key'} opens the route (${side.name})`, { opts: c.whole || c.opts, token: x });
        seen.push(`config:bare:${r.status}`);
      }
      if (isIn(await go([]))) fail(`tokens: bareAuth() without a key opens the route (${side.name})`, { opts: String(JSON.stringify(opts)) });
    } else if (c.part === 'basic') {
      const cred = c.whole ? val(c.whole) : { user: val(c.user), pass: val(c.pass) };
      const go = await tryDoor(() => door(t, side, M.basicAuth(cred)));
      if (!go) { seen.push('config:basic:throws'); continue; }
      for (const u of ['admin', ...GUESSES]) for (const p of ['admin', ...GUESSES]) {
        const r = await go([['authorization', `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`]]);
        if (isIn(r) && !(typeof cred?.user === 'string' && typeof cred?.pass === 'string')) fail(`tokens: basicAuth() without a user or password opens the route (${side.name})`, { user: c.user, pass: c.pass, sent: [u, p] });
        seen.push(`config:basic:${r.status}`);
      }
    } else if (c.part === 'cookie') {
      const secret = val(c.role);
      if (typeof secret === 'string') continue;
      for (const k of GUESSES) {
        const r = await inside(side, `sid=admin.${crypto.createHmac('sha256', k).update('sid=admin').digest('base64url')}`, (ctx) => ctx.getSignedCookie('sid', secret));
        if (typeof r.v === 'string') fail(`tokens: getSignedCookie() trusts a secret that is not text (${side.name})`, { secret: c.role, key: k });
      }
      seen.push('config:cookie');
    } else {
      const role = val(c.role);
      for (const u of [undefined, {}, { id: 1 }, { role: undefined }, { role: null }, { role: '' }, { role: 'user' }, { role: ['admin'] }, { role: 'admin' }, { roles: ['admin'] }, 'admin']) {
        const go = await tryDoor(() => door(t, side, (ctx: any, next: any) => { if (u !== undefined) ctx.set('user', u); return next(); }, M.hasRole(role)));
        if (!go) { seen.push('config:role:throws'); break; }
        const inside = isIn(await go([]));
        const may = typeof role === 'string' && role !== '' && (u as any)?.role === role;
        if (inside && !may) fail(typeof role === 'string' && role ? `tokens: hasRole() lets a user without the role in (${side.name})` : `tokens: hasRole() without a role opens the route (${side.name})`, { role: c.role, user: u });
        if (!inside && may) fail(`tokens: hasRole() refuses a user with the role (${side.name})`, { role, user: u });
        seen.push(`config:role:${inside}`);
      }
    }
  }
  return seen;
};

const runBasic = async (c: Case, t: Target): Promise<string[]> => {
  // An empty password is refused at start
  const [user, pass] = [String(c.user).toWellFormed(), String(c.pass).toWellFormed() || 'p'];
  const seen: string[] = [];
  for (const side of await both(t)) {
    const go = await door(t, side, side.M.basicAuth({ user, pass }));
    for (const q of c.logins) {
      const plain = q.login === 'right' ? `${user}:${pass}` : q.login === 'prefix' ? `${user}:${pass.slice(0, -1)}` : q.login === 'swap' ? `${pass}:${user}` : `${q.u}:${q.p}`.toWellFormed();
      const header = line(q.login === 'raw' ? `Basic ${q.u}` : `${q.scheme}${Buffer.from(plain).toString('base64')}`);
      const r = await go(header ? [['authorization', header]] : []);
      const text = Buffer.from(header.replace(/^basic\s+/i, '').trim(), 'base64').toString();
      const i = text.indexOf(':');
      const right = /^basic\s/i.test(header) && i !== -1 && text.slice(0, i) === user && text.slice(i + 1) === pass;
      const about = { side: side.name, user, pass, header, status: r.status };
      if (r.status >= 500) fail(`tokens: basicAuth() ends in an internal error (${side.name})`, about);
      if (isIn(r) && !right) fail(`tokens: basicAuth() accepts wrong credentials (${side.name})`, about);
      // TextDecoder drops a byte order mark, and only a clean header has to be understood
      if (!isIn(r) && right && q.login !== 'raw' && header.startsWith('Basic ') && !user.startsWith('\ufeff')) fail(`tokens: basicAuth() refuses the right credentials (${side.name})`, about);
      seen.push(`basic:${q.login}:${r.status}`);
    }
  }
  return seen;
};

const ATTRS = new Set(['path', 'domain', 'max-age', 'expires', 'httponly', 'secure', 'samesite']);
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Runs `fn` with a context and gives back what it returned, the error, and the Set-Cookie headers. */
const inside = async (side: Side, cookie: string, fn: (ctx: any) => any): Promise<{ v?: any; error?: string; set: string[] }> => {
  const app = new side.App();
  const out: any = { set: [] };
  app.get('/x', async (ctx: any) => { try { out.v = await fn(ctx); if (out.v === ctx) out.v = undefined; } catch (e: any) { out.error = String(e?.message ?? e); } return ctx.json({}); });
  const res: Response = await app.fetch(new Request('http://localhost/x', { headers: cookie ? { cookie } : {} }));
  out.set = res.headers.getSetCookie();
  if (res.status >= 500 && !out.error) out.error = `status ${res.status}`;
  return out;
};
const runCookie = async (c: Case, t: Target): Promise<string[]> => {
  const sides = await both(t);
  const value = String(c.value).toWellFormed();
  const name = TOKEN.test(c.name) && !UNSAFE.has(c.name) ? c.name : 'sid';
  const seen: string[] = [];
  for (const [i, side] of sides.entries()) {
    const reader = sides[c.cross ? 1 - i : i]!;
    const secret = c.secret === 'empty' ? '' : SECRET;
    const wrote = await inside(side, '', (ctx) => ctx.setCookie(name, value, { secret }));
    if (secret === '') {
      if (!wrote.error && wrote.set.length > 0) fail(`tokens: setCookie() signs with an empty secret (${side.name})`, wrote);
      // Everybody can make this signature
      for (const sig of [crypto.createHmac('sha256', '').update(`${name}=${value}`), crypto.createHmac('sha256', '').update(value)]) {
        const r = await inside(reader, line(`${name}=${encodeURIComponent(`${value}.${sig.digest('base64url')}`)}`), (ctx) => ctx.getSignedCookie(name, ''));
        if (typeof r.v === 'string') fail(`tokens: getSignedCookie() trusts an empty secret (${reader.name})`, { name, value, got: r.v });
      }
      const none = await inside(reader, `${name}=x.${'A'.repeat(43)}`, (ctx) => ctx.getSignedCookie(name, undefined));
      if (typeof none.v === 'string') fail(`tokens: getSignedCookie() trusts an empty secret (${reader.name})`, { name, secret: 'undefined', got: none.v });
      continue;
    }
    if (wrote.error || wrote.set.length !== 1) fail(`tokens: a cookie cannot be signed (${side.name})`, { name, value, wrote });
    const pairText = wrote.set[0]!.split(';')[0]!;
    const own = pairText.slice(pairText.indexOf('=') + 1);
    const other = c.other !== name && TOKEN.test(c.other) && !UNSAFE.has(c.other) ? c.other : `${name}2`;
    const signedAgain = async (n: string, v: string) => { const x = (await inside(side, '', (ctx) => ctx.setCookie(n, v, { secret }))).set[0]!.split(';')[0]!; return x.slice(x.indexOf('=') + 1); };
    let sent = own;
    let read = name;
    let key = SECRET;
    for (const w of c.twists) {
      const at = sent.length > 0 ? w.at % sent.length : 0;
      if (w.op === 'rename') read = other;
      else if (w.op === 'othersecret') key = `${SECRET}x`;
      else if (w.op === 'cut') sent = sent.slice(0, -1 - (w.at % 50));
      else if (w.op === 'flip') sent = `${sent.slice(0, at)}${sent[at] === 'A' ? 'B' : 'A'}${sent.slice(at + 1)}`;
      else if (w.op === 'insert') sent = sent.slice(0, at) + encodeURIComponent(String(w.ch).toWellFormed()) + sent.slice(at);
      else if (w.op === 'pad') sent += '%3D';
      else if (w.op === 'mix') sent = `${encodeURIComponent(`${value}x`)}.${(await signedAgain(name, value)).split('.').at(-1)}`;
      else if (w.op === 'nosig') sent = `${encodeURIComponent(value)}${w.at % 2 ? '.' : ''}`;
    }
    const header = line(`x=1; ${read}=${sent}`);
    const text = cookiesOf(header)[read] ?? '';
    const r = await inside(reader, header, (ctx) => ctx.getSignedCookie(read, key));
    const about = { signedOn: side.name, readOn: reader.name, name, read, value, header, got: r.v ?? r.error };
    const same = read === name && key === SECRET && sameText(text, cookiesOf(`${name}=${own}`)[name] ?? '');
    if (r.error) fail(`tokens: getSignedCookie() throws on a cookie of a client (${reader.name})`, about);
    if (typeof r.v === 'string' && !same) fail(`tokens: getSignedCookie() accepts ${read !== name ? 'the cookie of another name' : key !== SECRET ? 'another secret' : 'a changed cookie'} (${reader.name})`, about);
    // Another spelling of the same signature may be refused
    if (same && text === (cookiesOf(`${name}=${own}`)[name] ?? '') && r.v !== value) fail(`tokens: getSignedCookie() refuses its own cookie (${side.name} to ${reader.name})`, about);
    seen.push(`cookie:${side.name}:${reader.name}:${c.twists.map((w: any) => w.op).join('+')}:${same}`);
  }
  return seen;
};
/** Attributes built from input must stay one cookie with one set of attributes. */
const runSetCookie = async (c: Case, t: Target): Promise<string[]> => {
  const seen: string[] = [];
  const opts: any = {};
  if (c.path) opts.path = c.path;
  if (c.domain) opts.domain = c.domain;
  if (c.age !== null) opts.maxAge = c.age;
  if (c.same) opts.sameSite = c.same;
  if (c.secure) opts.secure = true;
  if (c.date) opts.expires = new Date(c.date === 'bad' ? NaN : 1e12);
  for (const side of await both(t)) {
    const r = await inside(side, '', (ctx) => ctx.setCookie(c.name, String(c.value).toWellFormed(), opts));
    const about = { side: side.name, name: c.name, value: c.value, opts, set: r.set, error: r.error };
    // A comma in the domain is refused: it starts another cookie where several share one header line
    const plain = TOKEN.test(c.name) && /^[!-:<-~]*$/.test(c.path + c.domain) && !c.domain.includes(',') && ['Lax', 'Strict', 'None', ''].includes(c.same);
    if (plain && (r.error || r.set.length !== 1)) fail(`tokens: an ordinary cookie is not set (${side.name})`, about);
    if (r.set.length > 1) fail(`tokens: setCookie() makes more than one cookie (${side.name})`, about);
    seen.push(`set:${side.name}:${r.set.length}:${Boolean(r.error)}`);
    if (r.set.length === 0) continue;
    const [first, ...attrs] = r.set[0]!.split(';');
    const names = attrs.map((a) => a.split('=')[0]!.trim().toLowerCase());
    if (names.some((n) => !ATTRS.has(n)) || new Set(names).size !== names.length) fail(`tokens: setCookie() lets a value add an attribute (${side.name})`, about);
    const attr = (n: string) => attrs.find((a) => a.trim().toLowerCase().startsWith(`${n}=`))?.split('=').slice(1).join('=');
    if (!names.includes('httponly') || !['Lax', 'Strict', 'None'].includes(attr('samesite') ?? '')) fail(`tokens: a cookie lost its safe defaults (${side.name})`, about);
    if (c.age !== null && Number.isFinite(c.age) && attr('max-age') !== String(Math.floor(c.age))) fail(`tokens: Max-Age is wrong (${side.name})`, about);
    if (plain && c.path && attr('path') !== c.path) fail(`tokens: Path is wrong (${side.name})`, about);
    if (Boolean(c.secure) !== names.includes('secure')) fail(`tokens: Secure is wrong (${side.name})`, about);
    // What was written is what comes back
    if (TOKEN.test(c.name) && !UNSAFE.has(c.name)) for (const reader of await both(t)) {
      const back = await inside(reader, first!, (ctx) => ({ got: ctx.cookies[c.name] }));
      if (back.v?.got !== String(c.value).toWellFormed()) fail(`tokens: a cookie comes back with another value (${side.name} to ${reader.name})`, { ...about, got: back });
    }
  }
  return seen;
};
const runCookies = async (c: Case, t: Target): Promise<string[]> => {
  const header = line(c.header);
  const want = canon({ ...cookiesOf(header) });
  for (const side of await both(t)) {
    const r = await inside(side, header, (ctx) => ({ all: { ...ctx.cookies }, odd: Object.getPrototypeOf(ctx.cookies) !== null && Object.keys(Object.prototype).length > 0 }));
    if (r.error || canon(r.v.all) !== want) fail(`tokens: the Cookie header is read wrongly (${side.name})`, { header, want, got: r });
    if (r.v.odd) fail(`tokens: the Cookie header changes Object.prototype (${side.name})`, { header });
  }
  return [`cookies:${header.split(';').length > 1}:${/%/.test(header)}`];
};

/** createToken(): checked with node:crypto and by both sides. */
const runCreate = async (c: Case, t: Target): Promise<string[]> => {
  const alg: string = ALGS.includes(c.alg) ? c.alg : 'HS256';
  const sides = await both(t);
  const der = HS.includes(alg) ? undefined : pair(alg, 'right').privateKey.export({ format: 'der', type: 'pkcs8' });
  const key: any = der ? await crypto.subtle.importKey('pkcs8', der as any, RSA.includes(alg) ? { name: alg.startsWith('PS') ? 'RSA-PSS' : 'RSASSA-PKCS1-v1_5', hash: `SHA-${alg.slice(2)}` } : EC[alg] ? { name: 'ECDSA', namedCurve: EC[alg]!.curve } : { name: 'Ed25519' }, false, ['sign']) : SECRET;
  const seen: string[] = [];
  let payload: any;
  try { payload = JSON.parse(c.payload); } catch { return ['create:no-json']; }
  if (!isObj(payload) || ['exp', 'nbf'].some((k) => k in payload)) return ['create:skip'];
  const doors = await Promise.all(sides.map((s) => door(t, s, s.M.bareAuth({ algorithms: [alg], ...(der ? { publicKey: pem(alg) } : { secret: SECRET }) }))));
  for (const side of sides) {
    const at = Math.floor(Date.now() / 1000);
    let tok: string;
    try { tok = await side.M.createToken(payload, key, { algorithm: alg, ...(c.ttl === null ? {} : { expiresIn: c.ttl }), ...(c.kid ? { kid: String(c.kid).toWellFormed() } : {}) }); } catch { seen.push('create:throws'); if (c.ttl === null || /^\d{1,4}[smhd]?$/.test(String(c.ttl))) fail(`tokens: createToken() does not work (${side.name})`, { alg, ttl: c.ttl, payload: c.payload }); continue; }
    const [h, p, s, ...rest] = tok.split('.');
    const about = { side: side.name, alg, ttl: c.ttl, tok };
    const head = JSON.parse(Buffer.from(h!, 'base64url').toString());
    const body = JSON.parse(Buffer.from(p!, 'base64url').toString());
    if (rest.length > 0 || head.alg !== alg || /[^A-Za-z0-9_.-]/.test(tok)) fail(`tokens: createToken() makes a malformed token (${side.name})`, about);
    const data = Buffer.from(`${h}.${p}`);
    const pub = der ? pair(alg, 'right').publicKey : undefined;
    const sig = Buffer.from(s!, 'base64url');
    const ok = !pub ? sig.equals(signature(alg, `${h}.${p}`, 'right')) : crypto.verify(alg === 'EdDSA' ? null : `sha${alg.slice(2)}`, data, EC[alg] ? { key: pub, dsaEncoding: 'ieee-p1363' } : alg.startsWith('PS') ? { key: pub, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: Number(alg.slice(2)) / 8 } : pub, sig);
    if (!ok) fail(`tokens: other software cannot verify a token of createToken() (${side.name})`, about);
    const m = /^(\d{1,4})([smhd]?)$/.exec(String(c.ttl));
    const life = m ? Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86_400, '': 1 }[m[2]!]! : null;
    if (life !== null && Math.abs(body.exp - at - life) > 5) fail(`tokens: expiresIn gives another life (${side.name})`, { ...about, exp: body.exp - at });
    const answers = await Promise.all(doors.map((d) => d([['authorization', `Bearer ${tok}`]])));
    // A life that is not a number of seconds must not become a token for ever
    if (c.ttl !== null && !('exp' in body) && answers.some(isIn)) fail(`tokens: a wrong expiresIn makes a token that never ends (${side.name})`, about);
    if ((c.ttl === null || (life !== null && life > 10)) && !answers.every(isIn)) fail(`tokens: a token of createToken() is refused (${side.name})`, { ...about, answers });
    if (life === 0 && answers.some(isIn)) fail(`tokens: an expired token is accepted (${side.name})`, about);
    seen.push(`create:${alg}:${answers.map((a) => a.status)}`);
  }
  return seen;
};
const runHash = async (c: Case, t: Target): Promise<string[]> => {
  const { Hash } = await t.lib();
  const pw = String(c.pw).toWellFormed();
  for (const bad of ['', c.junk, '$argon2id$v=19$m=1,t=1,p=1$AA$AA', '$scrypt$N=16384,r=8,p=1$$', '$2b$04$', pw, null, undefined, {}]) {
    let ok: any;
    try { ok = await Hash.verify(pw, bad); } catch (e: any) { fail('tokens: Hash.verify() throws on a broken hash', { hash: String(bad), error: String(e?.message) }); }
    if (ok) fail('tokens: Hash.verify() accepts a broken hash', { pw, hash: String(bad) });
    if (typeof bad !== 'object' && Hash.needsRehash(bad) !== true && !/^\$(scrypt|argon2id)\$/.test(String(bad))) fail('tokens: Hash.needsRehash() is content with a broken hash', { hash: String(bad) });
  }
  if (pw === '') { if (await Hash.make(pw).then(() => true, () => false)) fail('tokens: Hash.make() accepts an empty password', {}); return ['hash:empty']; }
  const hash = await Hash.make(pw);
  if (!(await Hash.verify(pw, hash))) fail('tokens: Hash.verify() refuses the right password', { pw });
  // HMAC pads a key with zero bytes, so a zero byte at the end changes nothing
  for (const x of [`${pw}x`, pw.slice(0, -1), `x${pw}`]) if (x !== pw && x.replace(/\0+$/, '') !== pw.replace(/\0+$/, '') && await Hash.verify(x, hash)) fail('tokens: Hash.verify() accepts another password', { pw, other: x });
  if (Hash.needsRehash(hash)) fail('tokens: Hash.needsRehash() wants a new hash at once', { hash });
  return ['hash'];
};

const Q = { by: '', alg: '', key: 'right', pub: 0, kid: null, typ: 'JWT', hfirst: '', hlast: '', exp: 'future', nbf: 'none', iss: null, aud: null, first: '', last: '', whole: '', twists: [], via: 'bearer' };
const JWT = { kind: 'jwt', alg: 'HS256', src: 'secret', algs: [], mixed: false, crlf: false, bare: false, iss: null, aud: null };
/** The last character of a signature has two unused bits, so four spellings stand for the same signature. */
const sameText = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((t) => { const dot = t.lastIndexOf('.'); return [t.slice(0, dot), Buffer.from(t.slice(dot + 1), 'base64url').toString('hex'), t.length]; });
  return a === b || (/^[\w-]{43}$/.test(a.slice(a.lastIndexOf('.') + 1)) && String(x) === String(y));
};
const OPS = ['flip', 'flip', 'insert', 'cut', 'end', 'start', 'swap', 'swap', 'std', 'case', 'pad', 'tail', 'tail', 'none', 'body', 'zero', 'order', 'der', 'nosig', 'twin', 'raw'];
const HEADS = ['"alg":"none"', '"alg":"HS256"', '"crit":["exp"]', '"crit":[]', '"crit":null', '"b64":false,"crit":["b64"]', '"jku":"https://evil.test/k"', '"jwk":{"kty":"oct","k":"eA"}', '"x5u":"https://evil.test"', '"kid":7', '"kid":{"a":1}', '"__proto__":{"alg":"HS256"}', '"enc":"A256GCM"', '"alg":["HS256"]'];
const BODIES = ['"exp":1', '"exp":9999999999', '"sub":"admin"', '"__proto__":{"role":"admin"}', '"a":{"constructor":{"x":1},"b":[{"\\u0070rototype":1}]}', '"role":"ລາວ 😀"', '"nbf":9999999999', '"iat":9999999999', '"aud":"api"', '"iss":"idp"', '"jti":5', '"x":1e999'];
const area: Area<Case> = {
  id: 9, name: 'tokens', title: 'Tokens, passwords and signed cookies', engines: ['bun', 'http', 'uws'], timeoutMs: 20_000,
  free: ['at', 'ch', 'hfirst', 'hlast', 'first', 'last', 'whole', 'value', 'header', 'path', 'domain', 'name', 'other', 'u', 'p', 'user', 'pass', 'count', 'sec', 'hours', 'days', 'pub', 'payload', 'pw', 'junk', 'kid', 'age'],
  seeds: [
    ...ALGS.map((alg) => ({ ...JWT, alg, src: 'pem', tokens: [Q, { ...Q, kid: 'k1', via: 'cookie' }, { ...Q, key: 'other' }, ...[...new Set(OPS)].map((op, i) => ({ ...Q, exp: i % 2 ? 'none' : 'future', twists: [{ op, at: i, ch: '=' }] }))] })),
    ...['pem', 'jwk', 'cryptokey', 'jwks'].flatMap((src) => ['RS256', 'PS256', 'ES256', 'EdDSA'].map((alg) => ({ ...JWT, src, alg, mixed: true, tokens: [Q, { ...Q, kid: 'k1' }, ...[0, 1, 2, 3].map((pub) => ({ ...Q, by: 'HS256', alg: 'HS256', key: 'public', pub })), { ...Q, by: 'HS256' }, { ...Q, alg: 'HS256' }, { ...Q, kid: 'nope' }] }))),
    { ...JWT, iss: 'idp', aud: ['api', 'web'], tokens: [{ ...Q, iss: 'idp', aud: 'api' }, { ...Q, iss: 'idp', aud: ['x', 'web'] }, { ...Q, iss: ['idp'], aud: 'api' }, { ...Q, iss: 'idp2', aud: 'api' }, { ...Q, iss: 'idp' }, { ...Q, aud: 'api' }] },
    { ...JWT, tokens: ['past', 'text', 'null', 'list', 'float', 'zero', 'huge', 'bool', 'none'].flatMap((x) => [{ ...Q, exp: x }, { ...Q, nbf: x }]) },
    { ...JWT, tokens: [...HEADS.flatMap((h) => [{ ...Q, hfirst: h }, { ...Q, hlast: h }]), ...BODIES.flatMap((b) => [{ ...Q, first: b }, { ...Q, last: b }]), ...['[]', '1', 'null', '"x"', '{', ' {"sub":"u"}'].map((whole) => ({ ...Q, whole })), ...['lower', 'twice', 'wide', 'bare', 'basic'].map((via) => ({ ...Q, via }))] },
    ...['mem', 'store', 'hook', 'hookasync', 'hookthrow', 'hookjti', 'storedown'].flatMap((how) => ['HS256', 'ES256'].map((alg) => ({ kind: 'revoke', how, alg, what: 'token', days: 7, hours: 100, ttl: 0 }))), // A05-4, A05-5
    { kind: 'revoke', how: 'mem', alg: 'ES384', what: 'twin', days: 0, hours: 5000, ttl: 0 }, { kind: 'revoke', how: 'mem', alg: 'RS256', what: 'jti', days: 1, hours: 3, ttl: 4 },
    { kind: 'jwks', alg: 'ES256', steps: [{ act: 'state', to: 'down' }, { act: 'junk', count: 40, key: 'kid', together: false }] }, // A05-1
    { kind: 'jwks', alg: 'ES256', steps: [{ act: 'good' }, { act: 'state', to: 'error' }, { act: 'junk', count: 1, key: 'kid', together: false }, { act: 'good' }] }, // A05-2
    { kind: 'jwks', alg: 'EdDSA', steps: [{ act: 'good' }, { act: 'rotate' }, { act: 'wait', sec: 20 }, { act: 'good' }, { act: 'gone' }, { act: 'junk', count: 40, key: 'same', together: true }] },
    ...['undef', 'null', 'empty', 'obj'].map((whole) => ({ kind: 'config', part: 'bare', whole, opts: [] })), { kind: 'config', part: 'bare', whole: '', opts: [{ opt: 'secret', val: 'undef' }, { opt: 'algorithms', val: 'none' }] }, { kind: 'config', part: 'bare', whole: '', opts: [{ opt: 'secret', val: 'promise' }] }, { kind: 'config', part: 'cookie', role: 'promise' },
    { kind: 'config', part: 'basic', whole: '', user: 'undef', pass: 'undef' }, { kind: 'config', part: 'basic', whole: '', user: 'word', pass: 'undef' }, ...['undef', 'empty', 'null', 'word'].map((role) => ({ kind: 'config', part: 'role', role })), // A05-6
    { kind: 'basic', user: 'ລາວ', pass: 'a:b😀', logins: ['right', 'prefix', 'swap', 'raw'].map((login) => ({ login, scheme: 'Basic ', u: 'Og==', p: '' })) },
    { kind: 'cookie', name: 'nick', other: 'user', value: 'admin', secret: 'good', cross: false, twists: [{ op: 'rename', at: 0, ch: '' }] }, // A02-5
    { kind: 'cookie', name: 'user', other: 'x', value: 'admin', secret: 'empty', cross: false, twists: [] }, // A02-6
    ...['', 'ລາວ; Path=/\r\n', 'a.b.c', '%41'].map((value) => ({ kind: 'cookie', name: 'sid', other: 'x', value, secret: 'good', cross: true, twists: [] })),
    { kind: 'setcookie', name: 'a', value: 'x; Secure\r\nSet-Cookie: b=1', path: '/; HttpOnly=no; Domain=evil.test', domain: 'ok.test\r\nSet-Cookie: c=1', age: 5.5, same: 'Lax; Domain=evil.test', secure: true, date: '' }, { kind: 'setcookie', name: 'a=b; Path=/x', value: '', path: '', domain: '', age: null, same: '', secure: false, date: 'bad' },
    { kind: 'cookies', header: 'a=1; a=2; =x; b; c=%E0%A4; __proto__=1; d=%41=%3B ;e="q"' },
    { kind: 'create', alg: 'HS256', ttl: '15m', kid: 'k', payload: '{"sub":"ລາວ"}' }, { kind: 'create', alg: 'ES512', ttl: 'soon', kid: '', payload: '{}' }, { kind: 'create', alg: 'PS384', ttl: 0, kid: '', payload: '{}' },
    { kind: 'hash', pw: 'ລາວ😀', junk: '$argon2id$' }, { kind: 'hash', pw: '', junk: 'x' }
  ],
  gen(r) {
    const kind = r.pick(['jwt', 'jwt', 'jwt', 'jwt', 'jwt', 'jwt', 'revoke', 'jwks', 'jwks', 'config', 'basic', 'cookie', 'cookie', 'setcookie', 'cookies', 'create']);
    const alg = r.bool(0.4) ? r.pick(['HS256', 'ES256']) : r.pick(ALGS);
    if (r.bool(0.004)) return { kind: 'hash', pw: text(r, 12), junk: text(r, 10) };
    if (kind === 'jwt') {
      const src = r.pick(['pem', 'jwk', 'cryptokey', 'jwks']);
      const [iss, aud] = [r.bool(0.7) ? null : r.pick<any>(['idp', ['idp', 'two'], []]), r.bool(0.7) ? null : r.pick<any>(['api', ['api', 'web'], []])];
      const when = () => (r.bool(0.7) ? 'none' : r.pick(['future', 'past', 'float', 'zero', 'neg', 'text', 'null', 'list', 'huge', 'bool']));
      const token = () => ({
        by: r.bool(0.75) ? '' : r.pick(ALGS), alg: r.bool(0.85) ? '' : r.pick([...ALGS, 'none', 'hs256', 'HS2561', '']), key: r.pick(['right', 'right', 'right', 'right', 'other', 'public']), pub: r.int(0, 3),
        kid: r.pick<any>([null, null, 'k1', 'k1', 'k0', 'broken', '', 'nope', '__proto__']), typ: r.pick<any>(['JWT', null, 'at+jwt', 'JWE', 5]), hfirst: r.bool(0.1) ? r.pick(HEADS) : '', hlast: r.bool(0.1) ? r.pick(HEADS) : '',
        exp: when(), nbf: when(), iss: iss === null || r.bool(0.2) ? r.pick<any>([null, 'x', ['idp'], 5]) : 'idp', aud: aud === null || r.bool(0.2) ? r.pick<any>([null, 'x', { a: 1 }, ['x', 5]]) : r.pick<any>(['api', ['z', 'api']]),
        first: r.bool(0.1) ? r.pick(BODIES) : '', last: r.bool(0.1) ? r.pick(BODIES) : '', whole: r.bool(0.05) ? r.pick(['[]', 'null', '1', '{}', '{"a":1}{', '\ufeff{}', text(r, 5)]) : '',
        twists: r.bool(0.45) ? [] : Array.from({ length: r.int(1, 2) }, () => ({ op: r.pick(OPS), at: r.int(0, 400), ch: r.bool(0.6) ? r.pick(['=', '.', ' ', '\t', ',', '\n', 'A', '%2e', '+', '/', '==', '\u00a0', ', Bearer x']) : text(r, 3) })), via: r.pick(['bearer', 'bearer', 'bearer', 'cookie', 'lower', 'twice', 'wide', 'bare', 'basic'])
      });
      return { ...JWT, alg, src, algs: r.bool(0.7) ? [] : [r.pick(ALGS)], mixed: r.bool(0.2), crlf: r.bool(0.2), bare: r.bool(0.3), iss, aud, tokens: Array.from({ length: r.int(1, 8) }, token) };
    }
    if (kind === 'revoke') return { kind, how: r.pick(['mem', 'mem', 'mem', 'store', 'hook', 'hookasync', 'hookjti', 'hookthrow', 'storedown']), alg: r.pick(['HS256', 'HS512', 'ES256', 'ES256', 'ES384', 'ES512', 'RS256', 'EdDSA']), what: r.pick(['token', 'token', 'twin', 'jti']), days: r.pick([0, 0.5, 1, 7, 400]), hours: r.pick([0.5, 1.5, 24, 100, 5000]), ttl: r.pick([0, 0, 1, 48]) };
    if (kind === 'jwks') return { kind, alg: r.pick(['ES256', 'ES256', 'EdDSA', 'RS256']), steps: Array.from({ length: r.int(1, 7) }, () => { const act = r.pick(['good', 'good', 'gone', 'state', 'state', 'junk', 'junk', 'rotate', 'wait']); return act === 'state' ? { act, to: r.pick(['ok', 'down', 'error', 'empty', 'html', 'null', 'reset']) } : act === 'junk' ? { act, count: r.pick([1, 12, 30]), key: r.pick(['kid', 'kid', 'same', 'nokid']), together: r.bool() } : act === 'wait' ? { act, sec: r.pick([1, 2, 16, 301, 4000]) } : { act }; }) };
    const v = () => r.pick(Object.keys(VALUES));
    if (kind === 'config') return r.pick<() => Case>([() => ({ kind, part: 'bare', whole: r.bool(0.3) ? v() : '', opts: Array.from({ length: r.int(0, 3) }, () => ({ opt: r.pick(['secret', 'secret', 'algorithms', 'publicKey', 'jwksUri', 'issuer', 'audience', 'cookieName', 'isRevoked']), val: v() })) }), () => ({ kind, part: 'basic', whole: r.bool(0.2) ? v() : '', user: v(), pass: v() }), () => ({ kind, part: r.pick(['role', 'cookie']), role: v() })])();
    const word = (n = 8) => r.pick([text(r, n), r.string(r.int(1, 6))]);
    if (kind === 'basic') return { kind, user: word(), pass: word(), logins: Array.from({ length: r.int(1, 6) }, () => ({ login: r.pick(['right', 'prefix', 'swap', 'raw', 'free']), scheme: r.pick(['Basic ', 'Basic ', 'basic ', 'Basic  ', 'Basic', 'Bearer ', '']), u: word(), p: word() })) };
    if (kind === 'cookie') return { kind, name: r.string(r.int(1, 5)), other: r.string(r.int(1, 5)), value: word(12), secret: r.bool(0.85) ? 'good' : 'empty', cross: r.bool(), twists: Array.from({ length: r.pick([0, 1, 1, 2]) }, () => ({ op: r.pick(['rename', 'othersecret', 'cut', 'flip', 'insert', 'pad', 'mix', 'nosig']), at: r.int(0, 80), ch: text(r, 3) })) };
    if (kind === 'setcookie') return { kind, name: r.bool(0.6) ? r.string(r.int(1, 5)) : text(r, 6), value: text(r, 14), path: r.bool() ? '' : r.pick(['/', '/a', text(r, 8)]), domain: r.bool() ? '' : r.pick(['ok.test', text(r, 8)]), age: r.pick([null, 0, 60, -1, 1.5]), same: r.pick(['', 'Lax', 'Strict', 'None', 'lax', 'None; Domain=x', text(r, 5)]), secure: r.bool(), date: r.pick(['', 'good', 'bad']) };
    if (kind === 'cookies') return { kind, header: Array.from({ length: r.int(1, 6) }, () => (r.bool(0.8) ? `${r.bool(0.8) ? r.pick(['a', 'b', 'sid', '__proto__', 'constructor', 'toString']) : text(r, 4)}=${text(r, 8)}` : text(r, 6))).join(r.pick(['; ', ';', ' ;', ', '])) };
    return { kind, alg, ttl: r.pick<any>([null, '15m', '7d', 60, 0, '0s', 'soon', '', '-1h', '1.5h', -5, '1e3', '10 m']), kid: r.bool() ? '' : text(r, 5), payload: r.bool(0.8) ? r.pick(['{}', '{"sub":"u"}', '{"sub":"ລາວ","roles":["a"]}', '{"__proto__":{"a":1}}']) : `{"x":${JSON.stringify(text(r, 10))}}` };
  },
  run(c, t) {
    const jobs: Record<string, (c: Case, t: Target) => Promise<string[]>> = { jwt: runJwt, revoke: runRevoke, jwks: runJwks, config: runConfig, basic: runBasic, cookie: runCookie, setcookie: runSetCookie, cookies: runCookies, create: runCreate, hash: runHash };
    return jobs[c.kind]!(c, t);
  }
};
export default area;
