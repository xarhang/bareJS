/** sendWebhook() against a hostile URL, DNS and receiver, verifyWebhook() against changed bytes, and the OTLP exporter against a broken collector. */
import { createHmac } from 'node:crypto';
import net from 'node:net';
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area, type Target } from '../core.ts';
import { headerSafe } from '../net.ts';

type Does = 'status' | 'redirect' | 'switch' | 'silent' | 'half' | 'drip' | 'endless' | 'huge' | 'reset' | 'garbage' | 'info';
/** What the receiver does with one request. `to` is the host of the redirect. */
interface Reply { does: Does; code: number; to: string; form: 'full' | 'path' | 'noscheme' | 'raw'; tls: boolean }
interface Answer { dns: 'ok' | 'fail' | 'never' | 'empty'; ips: string[] }
interface SendCase { kind: 'send'; tls: boolean; userinfo: string; host: string; tail: string; own: boolean; follow: boolean; retries: number; answers: Answer[]; script: Reply[]; headers: Array<{ name: string; value: string }>; payload: unknown }
interface Part { part: 't' | 'v1' | 'junk'; off: number; key: number; mode: 'good' | 'upper' | 'cut' | 'longer' | 'spaces' | 'plus' | 'zero' | 'float' }
interface VerifyCase {
  kind: 'verify'; app: 'main' | 'edge'; format: 'timestamped' | 'sha256-prefix' | 'hex' | 'github'; keys: number; tolerance: number; limit: number; parse: boolean; bin: string; chunk: number;
  parts: Part[]; prefix: string; changes: Array<{ how: 'flip' | 'insert' | 'cut' | 'bom'; pos: number; byte: number }>
}
interface OtelCase { kind: 'otel'; spans: number; batch: number; collector: 'ok' | 'hang' | 'reject' | 'throw' | 'status' | 'slow'; onerr: 'none' | 'ok' | 'throw' | 'reject'; path: string; ms: string; method: string }
type Case = SendCase | VerifyCase | OtelCase;

// ---- addresses: an own list of what must not be reached, on 128-bit numbers

const v4num = (s: string): bigint => s.split('.').reduce((n, p) => (n << 8n) | BigInt(p), 0n);
const v6num = (s: string): bigint => {
  const [l, r] = new URL(`http://[${s}]`).hostname.slice(1, -1).split('::') as [string, string?];
  const left = l ? l.split(':') : [];
  const right = r ? r.split(':') : [];
  return [...left, ...Array(r === undefined ? 0 : 8 - left.length - right.length).fill('0'), ...right].reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n);
};
const V4: Array<[bigint, number]> = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4']
  .map((x) => { const [a, b] = x.split('/') as [string, string]; return [v4num(a), 32 - Number(b)]; });
const V6: Array<[bigint, number]> = ['::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8', '64:ff9b:1::/48', '100::/64']
  .map((x) => { const [a, b] = x.split('/') as [string, string]; return [v6num(a), 128 - Number(b)]; });
/** IPv6 ranges that lead to the IPv4 address inside them: prefix, bits after the prefix, shift of the IPv4 address. */
const INSIDE: Array<[bigint, number, number, boolean]> = [
  [v6num('::ffff:0:0'), 32, 0, false], [0n, 32, 0, false], [v6num('::ffff:0:0:0'), 32, 0, false], [v6num('64:ff9b::'), 32, 0, false], [v6num('2002::'), 112, 80, false], [v6num('2001::'), 96, 0, true]
];
const isPrivate = (raw: string): boolean => {
  const ip = raw.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (net.isIPv4(ip)) { const n = v4num(ip); return V4.some(([a, s]) => n >> BigInt(s) === a >> BigInt(s)); }
  if (!net.isIPv6(ip)) return true;
  const n = v6num(ip);
  if (V6.some(([a, s]) => n >> BigInt(s) === a >> BigInt(s))) return true;
  return INSIDE.some(([a, s, at, inverted]) => {
    if (n >> BigInt(s) !== a >> BigInt(s)) return false;
    const four = ((n >> BigInt(at)) & 0xffffffffn) ^ (inverted ? 0xffffffffn : 0n);
    return V4.some(([b, t]) => four >> BigInt(t) === b >> BigInt(t));
  });
};
const isIp = (h: string): boolean => net.isIP(h.replace(/^\[|\]$/g, '').replace(/%.*$/, '')) !== 0;

const hmac = (key: string, ...data: Array<string | Buffer>): string => { const h = createHmac('sha256', key); for (const d of data) h.update(d); return h.digest('hex'); };

const watchRejections = (t: Target) => {
  const seen: string[] = [];
  const note = (e: any) => { let s = 'unprintable'; try { s = String(e?.stack ?? e); } catch {} seen.push(s); };
  process.on('unhandledRejection', note);
  t.cleanup(() => { process.off('unhandledRejection', note); });
  return async (where: string) => { await sleep(1); if (seen.length > 0) fail(`webhooks: unhandled rejection in ${where}`, seen[0]!.slice(0, 500)); };
};

// ---- sendWebhook()

/** Nobody listens at this address. */
const DOWN = '198.51.100.1';
const SLOW: Does[] = ['silent', 'half', 'drip'];
const isRedirect = (n: number) => [301, 302, 303, 307, 308].includes(n);

const locationValue = (s: string): string => headerSafe((s as any).toWellFormed()).replace(/[^\x20-\x7e]+/g, encodeURIComponent);

interface Hit { head: string; body: Buffer; host: string; line: string }

/** A receiver on 127.0.0.1 that follows the script, one entry for each request. */
const receiver = async (t: Target, script: Reply[], location: (r: Reply) => string) => {
  const hits: Hit[] = [];
  const sockets = new Set<net.Socket>();
  const timers = new Set<any>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on('error', () => {});
    let data = Buffer.alloc(0);
    let done = false;
    s.on('data', (d) => {
      data = Buffer.concat([data, d as Buffer]);
      const end = data.indexOf('\r\n\r\n');
      if (done || end === -1) return;
      const head = data.toString('latin1', 0, end);
      const length = Number(/^content-length: *(\d+)/im.exec(head)?.[1] ?? 0);
      if (data.length < end + 4 + length) return;
      done = true;
      const r = script[hits.length];
      hits.push({ head, body: data.subarray(end + 4), host: /^host: *(.*)$/im.exec(head)?.[1] ?? '', line: head.split('\r\n')[0]! });
      const plain = (code: number, extra = '') => s.write(`HTTP/1.1 ${code} X\r\n${extra}${code === 204 ? '' : 'Content-Length: 2\r\n'}\r\n${code === 204 ? '' : 'ok'}`);
      const every = (what: string) => { const i = setInterval(() => { if (s.destroyed) clearInterval(i); else s.write(what); }, 8); timers.add(i); };
      switch (r?.does) {
        case undefined: plain(200); break;
        case 'status': plain(r.code); break;
        case 'redirect': plain(r.code, `Location: ${locationValue(location(r))}\r\n`); break;
        case 'switch': s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'); break;
        case 'silent': break;
        case 'half': s.write('HTTP/1.1 200 OK\r\nX-A: '); break;
        case 'drip': s.write('HTTP/1.1 200 OK\r\n'); every('X-A: b\r\n'); break;
        case 'endless': s.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'); every('1\r\nx\r\n'); break;
        case 'huge': plain(200, `X-A: ${'a'.repeat(200_000)}\r\n`); break;
        case 'reset': s.destroy(); break;
        case 'garbage': s.end('nonsense\r\n\r\n'); break;
        case 'info': s.write('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n'); plain(r.code); break;
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.cleanup(() => { for (const i of timers) clearInterval(i); for (const s of sockets) s.destroy(); server.close(); });
  return { port: (server.address() as net.AddressInfo).port, hits };
};

interface Outcome { ok: boolean; status: number[]; attempts: number; requests: number; blocked: boolean }

/** What the docs promise, for the cases where every step is certain. */
const predict = (c: SendCase, script: Reply[]): Outcome | undefined => {
  if (!PUBLIC_NAMES.includes(c.host) || c.userinfo || !/^(?:[/?#]|$)/.test(c.tail) || c.answers.length === 0 || c.headers.length > 0) return undefined;
  let at = 0;
  let asked = 0;
  const max = Math.min(3, c.retries) + 1;
  let status = [0];
  for (let attempt = 1; attempt <= max; attempt++) {
    for (let hop = 0; ; hop++) {
      const a = c.answers[Math.min(asked++, c.answers.length - 1)]!;
      if (a.dns === 'empty') return undefined;
      if (a.dns !== 'ok') { status = [0]; break; }
      if (a.ips.length === 0) return undefined;
      if (a.ips.some(isPrivate)) return { ok: false, status: [0], attempts: attempt, requests: at, blocked: true };
      if (a.ips.every((x) => x === DOWN)) { status = [0]; break; }
      const r = script[at++];
      if (!r) { status = [200]; break; }
      if (SLOW.includes(r.does) || r.does === 'reset' || r.does === 'garbage') { status = [0]; break; }
      if (r.does === 'switch') { status = [0, 101]; break; }
      if (r.does === 'huge') return undefined;
      if (r.does === 'endless') { status = [200]; break; }
      if (r.does !== 'redirect') { status = [r.code]; break; }
      status = [r.code];
      if (!c.follow || !isRedirect(r.code)) break;
      if (r.form === 'raw' || (r.form !== 'path' && !PUBLIC_NAMES.includes(r.to))) return undefined;
      if (hop === 5) { status = [0]; break; }
    }
    if (status.some((s) => s >= 200 && s < 500 && s !== 429)) return { ok: status[0]! < 300, status, attempts: attempt, requests: at, blocked: false };
  }
  return { ok: false, status, attempts: max, requests: at, blocked: false };
};

const PUBLIC_NAMES = ['hook.test', 'other.test', 'api.example'];
const SECRET = 'whsec_1';
const GUARDED = ['authorization', 'cookie', 'proxy-authorization'];

const runSend = async (c: SendCase, t: Target): Promise<string[]> => {
  const { sendWebhook } = await t.lib('webhooks');
  const check = watchRejections(t);
  const script = c.script.slice(0, 12);
  let port = 0;
  const location = (r: Reply): string => r.form === 'path' ? '/next' : r.form === 'raw' ? r.to.replaceAll('PORT', String(port)) : `${r.form === 'noscheme' ? '' : r.tls ? 'https:' : 'http:'}//${r.to}:${port}/next`;
  const srv = await receiver(t, script, location);
  port = srv.port;
  const slow = script.some((r) => SLOW.includes(r.does)) || c.answers.some((a) => a.dns === 'never');
  const url = `${c.tls ? 'https' : 'http'}://${c.userinfo ? `${c.userinfo}@` : ''}${c.host}:${port}${c.tail}`;

  const builtin = (name: string): any => process.getBuiltinModule(`node:${name}`);
  const [dns, http, https] = [builtin('dns/promises'), builtin('http'), builtin('https')];
  const real = { lookup: dns.lookup, request: http.request, requests: https.request, fetch: globalThis.fetch };
  t.cleanup(() => { dns.lookup = real.lookup; http.request = real.request; https.request = real.requests; globalThis.fetch = real.fetch; });
  let asked = 0;
  let last: { name: string; ips: string[] } | undefined;
  dns.lookup = async (name: string, options: any) => {
    const a = c.answers[Math.min(asked++, c.answers.length - 1)] ?? { dns: 'fail', ips: [] };
    last = { name, ips: a.dns === 'ok' ? a.ips : [] };
    if (a.dns === 'never') return new Promise(() => {});
    if (a.dns === 'fail' || (a.dns === 'ok' && a.ips.length === 0)) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    const list = (a.dns === 'empty' ? [] : a.ips).map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
    return options?.all ? list : list[0];
  };
  let problem: [string, unknown] | undefined;
  const calls: Array<{ address: string; host: string; tls: boolean }> = [];
  const connect = (tls: boolean) => (o: any, cb: any) => {
    const address = String(o.host ?? o.hostname ?? 'localhost');
    const host = String(o.headers?.host ?? '');
    const name = host.replace(/:\d+$/, '');
    const detail = { url, address, host, last };
    if (o.host === undefined && o.hostname === undefined) problem ??= ['webhooks: DNS answer without an address connects to localhost', detail];
    else if (!isIp(address)) problem ??= ['webhooks: connects to a name instead of the checked address', detail];
    else if (isPrivate(address)) problem ??= ['webhooks: reaches a private address', detail];
    else if (!isIp(name) && last?.ips.some(isPrivate)) problem ??= ['webhooks: connects although one DNS answer is private', detail];
    else if (!isIp(name) && !last?.ips.includes(address)) problem ??= ['webhooks: connects to an address that DNS did not give', detail];
    if (address !== DOWN) calls.push({ address, host, tls });
    const { servername: _s, ...rest } = o;
    return real.request({ ...rest, host: '127.0.0.1', port: address === DOWN ? 1 : port }, cb);
  };
  http.request = connect(false);
  https.request = connect(true);
  // Whatever goes around the checked connection is a hole
  globalThis.fetch = (async (u: any) => { problem ??= ['webhooks: uses fetch() without a checked address', String(u)]; throw new Error('fuzz'); }) as any;

  let n = 0;
  const own = async (u: any, init: any): Promise<Response> => {
    const target = new URL(u);
    const detail = { url, target: target.href, last };
    if (isIp(target.hostname) ? isPrivate(target.hostname) : last?.name === target.hostname && last.ips.some(isPrivate)) problem ??= ['webhooks: reaches a private address with fetchImpl', detail];
    if (init.redirect !== 'manual') problem ??= ['webhooks: fetchImpl may follow redirects without a check', detail];
    const heads = [...new Headers(init.headers)].map(([k, v]) => `${k}: ${v}`).join('\r\n');
    calls.push({ address: target.hostname, host: target.host, tls: target.protocol === 'https:' });
    srv.hits.push({ head: heads, body: Buffer.from(init.body ?? ''), host: target.host, line: `${init.method} ` });
    const r = script[n++];
    if (!r || r.does === 'status') return new Response(null, { status: r?.code ?? 200 });
    if (r.does === 'redirect') return new Response(null, { status: r.code, headers: { location: locationValue(location(r)) } });
    throw new TypeError('fetch failed');
  };

  const headers: Record<string, string> = {};
  for (const h of c.headers) headers[h.name] = GUARDED.includes(h.name.toLowerCase()) ? 'tok-private' : h.value;
  const timeoutMs = slow ? 150 : 500;
  const retries = Math.min(3, c.retries);
  const began = performance.now();
  let result: any;
  let error: any;
  const limit = (retries + 1) * (timeoutMs + 20) + 1200;
  let timer: any;
  try {
    result = await Promise.race([
      sendWebhook(url, c.payload, { secret: SECRET, headers, retries, backoffMs: 1, timeoutMs, allowRedirects: c.follow, ...(c.own ? { fetchImpl: own, allowPrivateIps: false } : {}) }),
      new Promise((ok) => { timer = setTimeout(() => ok('late'), limit); })
    ]);
  } catch (e) { error = e; } finally { clearTimeout(timer); }
  const took = performance.now() - began;
  if (problem) fail(problem[0], problem[1]);
  if (result === 'late') fail('webhooks: sendWebhook() does not end after its timeout', { ms: Math.round(took), script, answers: c.answers });
  if (srv.hits.length > calls.length) fail('webhooks: the receiver got a request that no check saw', { url, hits: srv.hits.length, calls: calls.length });

  let first: { host: string; tls: boolean } | undefined;
  for (const [i, h] of srv.hits.entries()) {
    const call = calls[i]!;
    first ??= call;
    const at = `${h.line}\n${h.head}`.slice(0, 600);
    if (h.host !== call.host) fail('webhooks: wrong Host header', { want: call.host, at });
    if (/tok-private/.test(h.head) && (call.host !== first.host || call.tls !== first.tls)) fail('webhooks: credentials for one host go to another', { first, call, at });
    if (/^x-injected:/im.test(h.head) && !c.headers.some((x) => /^x-injected$/i.test(x.name))) fail('webhooks: header value adds a header', { at });
    if (h.line.startsWith('POST')) {
      const sig = /^x-bare-signature: *t=(\d+),v1=([0-9a-f]+)/im.exec(h.head);
      if (!sig || hmac(SECRET, `${sig[1]}.`, h.body) !== sig[2]) fail('webhooks: signature does not fit the body', { at, body: h.body.toString().slice(0, 200) });
      const want = typeof c.payload === 'string' ? c.payload : JSON.stringify(c.payload);
      if (!h.body.equals(Buffer.from(want))) fail('webhooks: another body than the payload', { want: want.slice(0, 200), got: h.body.toString().slice(0, 200) });
    }
  }
  // Two addresses of one name must not both get the event
  const want = c.own ? undefined : predict(c, script);
  if (want) {
    const got = { ...(result ?? {}), requests: srv.hits.length, blocked: Boolean(error?.blocked) };
    const detail = { want, got, error: String(error?.message), script: script.map((r) => `${r.does} ${r.code} ${r.form} ${r.to}`), answers: c.answers, follow: c.follow, retries };
    // On a busy machine an ordinary answer can miss the timeout too
    const sure = took < timeoutMs * (1 + script.filter((r) => SLOW.includes(r.does)).length + c.answers.filter((a) => a.dns === 'never').length);
    if (want.blocked !== got.blocked) fail(want.blocked ? 'webhooks: a private DNS answer is not refused' : 'webhooks: a public host is refused', detail);
    if (!want.blocked && error) fail('webhooks: sendWebhook() rejects', detail);
    if (sure && !want.blocked) {
      if (got.requests !== want.requests) fail(`webhooks: sends ${got.requests > want.requests ? 'more' : 'fewer'} requests than documented`, detail);
      if (got.attempts !== want.attempts || got.ok !== want.ok || !want.status.includes(got.status)) fail('webhooks: wrong result', detail);
    }
  }
  await check('sendWebhook()');
  return [`send:${error ? (error.blocked ? 'blocked' : String(error.message).slice(0, 40)) : `${result.ok}:${result.status}`}:${srv.hits.length}`, ...script.slice(0, srv.hits.length).map((r) => `send:${r.does}:${c.follow}:${c.own}`)];
};

// ---- verifyWebhook()

const UNSAFE = ['__proto__', 'constructor', 'prototype'];
const strip = (v: any): any => {
  if (Array.isArray(v)) return v.map(strip);
  if (!v || typeof v !== 'object') return v;
  const out: any = {};
  for (const k of Object.keys(v)) if (!UNSAFE.includes(k)) out[k] = strip(v[k]);
  return out;
};
const hasUnsafe = (v: any): boolean => v !== null && typeof v === 'object' && Object.keys(v).some((k) => UNSAFE.includes(k) || hasUnsafe(v[k]));

const runVerify = async (c: VerifyCase, t: Target): Promise<string[]> => {
  const { verifyWebhook, signWebhookPayload } = await t.lib('webhooks');
  const M = await t.lib(c.app === 'edge' ? 'edge' : undefined);
  const signed = Buffer.from(c.bin, 'latin1');
  let sent = Buffer.from(signed);
  for (const x of c.changes) {
    const pos = sent.length > 0 ? x.pos % sent.length : 0;
    if (x.how === 'bom') sent = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), sent]);
    else if (x.how === 'cut') sent = Buffer.concat([sent.subarray(0, pos), sent.subarray(pos + 1)]);
    else if (x.how === 'insert') sent = Buffer.concat([sent.subarray(0, pos), Buffer.from([x.byte & 255]), sent.subarray(pos)]);
    else if (sent.length > 0) sent[pos] = sent[pos]! ^ (x.byte & 255);
  }
  const keyOf = (n: number) => `secret-${n}`;
  const secrets = Array.from({ length: Math.max(1, Math.min(3, c.keys)) }, (_, i) => keyOf(i));
  const now = Math.floor(Date.now() / 1000);
  const stamped = c.format === 'timestamped';
  const shape = (hex: string, mode: Part['mode']) => mode === 'upper' ? hex.toUpperCase() : mode === 'cut' ? hex.slice(0, -1) : mode === 'longer' ? `${hex}0` : mode === 'spaces' ? ` ${hex} ` : hex;
  let header: string;
  if (stamped) {
    header = c.parts.map((p) => {
      const ts = now + p.off;
      if (p.part === 'junk') return `v0=${hmac(keyOf(p.key), `${ts}.`, signed)}`;
      if (p.part === 't') return `t=${p.mode === 'plus' ? `+${ts}` : p.mode === 'zero' ? `0${ts}` : p.mode === 'float' ? `${ts}.0` : p.mode === 'cut' ? '' : ts}`;
      return `v1=${shape(hmac(keyOf(p.key), `${ts}.`, signed), p.mode)}`;
    }).join(',');
  } else header = c.parts.filter((p) => p.part !== 't').map((p) => `${c.format === 'hex' ? '' : c.prefix}${shape(hmac(keyOf(p.key), signed), p.mode)}`).join(',');
  header = headerSafe(header).replace(/[^\x20-\x7e]/g, '');

  const tolerance = Math.max(0, c.tolerance);
  const limit = Math.max(1, c.limit);
  const app = c.app === 'edge' ? new M.BareEdge() : new M.BareJS();
  const name = c.format === 'github' ? 'x-hub-signature-256' : 'x-bare-signature';
  let reached = 0;
  let body: any;
  let raw: any;
  const hook = verifyWebhook({ secret: secrets.length === 1 ? secrets[0] : secrets, header: name, ...(c.format === 'github' ? {} : { format: c.format }), toleranceSec: tolerance, maxBytes: limit, parseJson: c.parse });
  app.post('/hook', hook, (ctx: any) => { reached++; if (c.parse) body = ctx.body; raw = ctx.get('rawBody'); return new Response('in'); });
  const size = Math.max(1, c.chunk);
  const stream = c.chunk > 0 ? new ReadableStream({ start(k) { for (let i = 0; i < sent.length; i += Math.max(size, Math.ceil(sent.length / 50))) k.enqueue(new Uint8Array(sent.subarray(i, i + Math.max(size, Math.ceil(sent.length / 50))))); k.close(); } }) : sent;
  const res: Response = await app.fetch(new Request('http://localhost/hook', { method: 'POST', headers: { 'content-type': 'application/json', ...(header ? { [name]: header } : {}) }, body: stream as any, duplex: 'half' } as any));
  await res.arrayBuffer();

  // Read the header again as text: accepted means that one signature in it covers exactly the bytes that were sent
  const values = (k: string) => header.split(',').map((p) => p.trim()).filter((p) => p.startsWith(`${k}=`)).map((p) => p.slice(k.length + 1).trim());
  const times = values('t').filter((x) => /^\d+$/.test(x)).map(Number).filter((x) => tolerance === 0 || Math.abs(Math.floor(Date.now() / 1000) - x) <= tolerance + 2);
  const sigs = stamped ? values('v1') : [c.format === 'hex' ? header.trim() : header.trim().replace(/^sha256=/i, '')];
  const covers = (s: string) => secrets.some((k) => (stamped ? times.some((x) => hmac(k, `${x}.`, sent) === s.toLowerCase()) : hmac(k, sent) === s.toLowerCase()));
  const valid = sigs.some(covers) && (stamped || c.format === 'hex' || /^sha256=/i.test(header.trim()));
  const detail = { header: header.slice(0, 400), sent: sent.toString('latin1').slice(0, 200), signed: signed.toString('latin1').slice(0, 200), status: res.status, format: c.format };
  if (reached > 0 && !valid) fail(sent.equals(signed) ? 'webhooks: verifyWebhook() accepts a wrong signature' : 'webhooks: verifyWebhook() accepts changed bytes', detail);
  if (reached > 0 && sent.length > limit) fail('webhooks: verifyWebhook() accepts more than maxBytes', detail);
  let json: any;
  let readable = true;
  const decoded = new TextDecoder().decode(sent);
  try { json = JSON.parse(decoded); } catch { readable = decoded.length === 0; }
  // Several `t` have no documented meaning, and a border of the tolerance may pass during the case
  const plain = stamped ? c.parts.filter((p) => p.part === 't').length === 1 && c.parts.every((p) => p.part !== 't' || (['good', 'upper', 'longer', 'spaces'].includes(p.mode) && (tolerance === 0 || Math.abs(p.off) <= tolerance - 3))) && sigs.length <= 16 && header.length <= 4096
    : c.format === 'hex' || header.startsWith('sha256=');
  if (valid && plain && sent.length <= limit) {
    if (reached === 0 && (!c.parse || readable)) fail('webhooks: verifyWebhook() refuses a valid signature', detail);
    if (reached === 0 && res.status !== 400) fail('webhooks: malformed JSON does not give 400', detail);
  }
  if (reached > 0 && c.parse && decoded.length > 0) {
    if (hasUnsafe(body)) fail('webhooks: verifyWebhook() keeps an unsafe key', detail);
    if (JSON.stringify(body) !== JSON.stringify(strip(json))) fail('webhooks: verifyWebhook() gives another body', { ...detail, body });
  }
  if (reached > 0 && raw !== decoded) fail('webhooks: rawBody is not the body', { ...detail, raw: String(raw).slice(0, 200) });
  if (reached === 0 && ![400, 401, 413].includes(res.status)) fail('webhooks: verifyWebhook() refuses with an unexpected status', detail);
  if (({} as any).polluted !== undefined) fail('webhooks: verifyWebhook() changes Object.prototype', detail);
  if (signed.equals(Buffer.from(decoded))) {
    const s = await signWebhookPayload(decoded, keyOf(0), now);
    if (s.header !== `t=${now},v1=${hmac(keyOf(0), `${now}.`, signed)}`) fail('webhooks: signWebhookPayload() gives another signature', s);
  }
  return [`verify:${c.app}:${c.format}:${res.status}:${valid}:${c.changes.length > 0}`];
};

// ---- OTLP exporter

const runOtel = async (c: OtelCase, t: Target): Promise<string[]> => {
  const { createOtlpExporter } = await t.lib('otel');
  const check = watchRejections(t);
  const spans = Math.min(12_000, Math.max(0, c.spans));
  const batch = Math.max(1, Math.min(5000, c.batch));
  let open = 0;
  let most = 0;
  let errors = 0;
  const got: string[] = [];
  const free: Array<() => void> = [];
  let hanging = c.collector === 'hang';
  const fetchImpl = (_url: any, init: any): any => {
    for (const s of JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans) {
      if (c.collector !== 'reject' && c.collector !== 'status' && !hanging) got.push(s.spanId);
      if (BigInt(s.startTimeUnixNano) > BigInt(s.endTimeUnixNano)) fail('otel: span starts after its end', s);
    }
    if (c.collector === 'throw') { got.length = 0; throw new Error('collector'); }
    most = Math.max(most, ++open);
    const end = async (r: () => Response) => { open--; return r(); };
    if (hanging) return new Promise((ok) => { free.push(() => { open--; ok(new Response('')); }); });
    if (c.collector === 'reject') return end(() => { throw new Error('down'); });
    if (c.collector === 'status') return end(() => new Response('', { status: 503 }));
    if (c.collector === 'slow') return sleep(2).then(() => end(() => new Response('{}')));
    return end(() => new Response('{}'));
  };
  const x = createOtlpExporter({
    url: 'http://collector.test/', batchSize: batch, flushIntervalMs: 0, fetchImpl,
    ...(c.onerr === 'none' ? {} : { onError: () => { errors++; if (c.onerr === 'throw') throw new Error('hook'); if (c.onerr === 'reject') return Promise.reject(new Error('hook')); } })
  });
  t.cleanup(() => { hanging = false; for (const f of free) f(); });
  const durationMs = Number(c.ms);
  for (let i = 0; i < spans; i++) {
    try { x.record({ traceId: 'a', spanId: String(i), traceparent: '', method: c.method, path: c.path, status: 200, durationMs }); } catch (e: any) { fail('otel: record() throws', String(e?.stack ?? e)); }
  }
  await sleep(1);
  if (most > 16) fail('otel: a slow collector gets more and more open exports', { most, spans, batch });
  if (x.buffered > Math.max(4096, batch)) fail('otel: spans pile up without a limit', { buffered: x.buffered, spans, batch });
  if (!hanging) {
    let done = false;
    const end = x.stop().then(() => { done = true; }, (e: any) => fail('otel: stop() rejects when onError throws', String(e?.message)));
    await Promise.race([end, sleep(3000)]);
    if (!done) fail('otel: stop() does not end', { ...c });
    for (let i = 0; i < 100 && open > 0; i++) await sleep(2);
  }
  if (new Set(got).size !== got.length) fail('otel: a span is exported twice', { got: got.length });
  // Up to 2048 spans wait, so fewer than that cannot be dropped
  if ((c.collector === 'ok' || c.collector === 'slow') && spans <= 2048 && got.length !== spans) fail('otel: loses spans', { got: got.length, spans, batch });
  if (['reject', 'status', 'throw'].includes(c.collector) && c.onerr !== 'none' && spans > 0 && errors === 0) fail('otel: onError is not called', { spans });
  await check('createOtlpExporter()');
  return [`otel:${c.collector}:${c.onerr}:${most > 1}:${x.buffered > 0}`];
};

// ---- cases

const TARGETS = ['127.0.0.1', '127.8.8.8', '10.0.0.5', '169.254.169.254', '192.168.1.1', '172.16.0.1', '172.31.255.255', '100.64.0.1', '0.0.0.0', '198.18.0.1', '224.0.0.1', '255.255.255.255', '192.0.0.1'];
const PUBLIC_IPS = ['93.184.215.14', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', DOWN];
/** One address in the many ways that a URL parser or a resolver understands. */
const spell = (r: Rng, ip: string): string => {
  const b = ip.split('.').map(Number) as [number, number, number, number];
  const n = b.reduce((x, y) => x * 256 + y, 0);
  const [hi, lo] = [((b[0] << 8) | b[1]).toString(16), ((b[2] << 8) | b[3]).toString(16)];
  const digits = (zero: number) => ip.replace(/\d/g, (d) => String.fromCodePoint(zero + Number(d)));
  return r.pick([
    () => ip, () => `${ip}.`, () => String(n), () => `0x${n.toString(16)}`, () => `0${n.toString(8)}`, () => b.map((x) => `0${x.toString(8)}`).join('.'), () => b.map((x) => `0x${x.toString(16)}`).join('.'),
    () => `${b[0]}.${b[1] * 65536 + b[2] * 256 + b[3]}`, () => `${b[0]}.${b[1]}.${b[2] * 256 + b[3]}`, () => `0x${b[0].toString(16)}.0${b[1].toString(8)}.${b[2]}.${b[3]}`, () => digits(0xff10), () => digits(0x1d7ce),
    () => ip.replaceAll('.', '。'), () => ip.replace(/\d/, (d) => `%3${d}`), () => ip.replace('.', '%2e'), () => ip.replace('.', '.\t'), () => `[::ffff:${ip}]`, () => `[::ffff:${hi}:${lo}]`, () => `[0:0:0:0:0:FFFF:${hi}:${lo}]`,
    () => `[::${ip}]`, () => `[::ffff:0:${ip}]`, () => `[64:ff9b::${ip}]`, () => `[64:ff9b:1::${ip}]`, () => `[2002:${hi}:${lo}::1]`, () => `[2002:${hi}:${lo}:1:2:3:4:5]`,
    () => `[2001:0:4136:e378:8000:63bf:${(parseInt(hi, 16) ^ 0xffff).toString(16)}:${(parseInt(lo, 16) ^ 0xffff).toString(16)}]`
  ])();
};
const LOCAL = ['localhost', 'LOCALHOST', 'localhost.', 'a.localhost', 'ⓛocalhost', 'local\u00adhost', 'loc\talhost', '[::1]', '[::]', '[0:0:0:0:0:0:0:1]', '[fe80::1]', '[fd00::1]', '[fec0::1]', '[ff02::1]', '[100::1]', 'metadata.google.internal', '0', '127.1', '0x7f.1'];
const privateHost = (r: Rng): string => (r.bool(0.25) ? r.pick(LOCAL) : spell(r, r.pick(TARGETS)));
const privateIp = (r: Rng): string => { for (;;) { const s = spell(r, r.pick(TARGETS)).replace(/^\[|\]$/g, ''); if (isIp(s)) return s; } };
const answerOf = (r: Rng, bad: number): Answer => ({ dns: r.pick(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'fail', 'empty'] as const), ips: Array.from({ length: r.pick([1, 1, 1, 2, 3]) }, () => (r.bool(bad) ? privateIp(r) : r.pick(PUBLIC_IPS))) });
const replyOf = (r: Rng): Reply => ({
  does: r.pick(['status', 'status', 'redirect', 'redirect', 'redirect', 'switch', 'endless', 'huge', 'reset', 'garbage', 'info', ...(r.bool(0.15) ? SLOW : [])] as const), code: r.pick([200, 204, 301, 302, 303, 307, 308, 400, 404, 410, 429, 500, 503]),
  to: r.bool(0.7) ? r.pick(PUBLIC_NAMES) : privateHost(r), form: r.pick(['full', 'full', 'full', 'path', 'noscheme', 'raw'] as const), tls: r.bool(0.3)
});
const OK: Answer = { dns: 'ok', ips: ['93.184.215.14'] };
const R0: Reply = { does: 'status', code: 200, to: 'hook.test', form: 'full', tls: false };
const send = (over: Partial<SendCase>): SendCase => ({ kind: 'send', tls: false, userinfo: '', host: 'hook.test', tail: '/h?x=1', own: false, follow: false, retries: 1, answers: [OK], script: [], headers: [], payload: { a: 1 }, ...over });
const T0: Part = { part: 't', off: 0, key: 0, mode: 'good' };
const S0: Part = { part: 'v1', off: 0, key: 0, mode: 'good' };
const verify = (over: Partial<VerifyCase>): VerifyCase => ({ kind: 'verify', app: 'main', format: 'timestamped', keys: 1, tolerance: 300, limit: 10_000, parse: true, bin: '{"a":1}', chunk: 0, parts: [T0, S0], prefix: 'sha256=', changes: [], ...over });
const otel = (over: Partial<OtelCase>): OtelCase => ({ kind: 'otel', spans: 1000, batch: 32, collector: 'ok', onerr: 'none', path: '/x', ms: '1', method: 'GET', ...over });
const BODIES = ['{"a":1}', '{"a":1,"a":2}', '{"__proto__":{"polluted":1}}', '{"x":[{"constructor":{"prototype":{"polluted":1}}}],"y":2}', '{"\\u005f_proto__":{"polluted":1}}', '\xef\xbb\xbf{"a":1}', '{"a":"\xff\xfe"}', '{"a":"\xe0\xba\xa5"}', '[]', 'null', '', 'x', '{"a":1', '1e999', '{"a":"\\ud800"}'];

const area: Area<Case> = {
  id: 12, name: 'webhooks', title: 'sendWebhook(), verifyWebhook() and the OTLP exporter against hostile peers', engines: ['bun', 'http'],
  free: ['host', 'userinfo', 'tail', 'to', 'value', 'payload', 'retries', 'off', 'bin', 'chunk', 'prefix', 'pos', 'byte', 'spans', 'batch', 'path', 'method', 'limit'],
  timeoutMs: 20_000, noisy: true,
  seeds: [
    send({}), send({ payload: 'ລາວ' }), send({ tls: true }), send({ own: true }), send({ headers: [{ name: 'X-A', value: 'b\r\nx-injected: 1' }] }),
    ...['2130706433', '0x7f000001', '017700000001', '[::ffff:7f00:1]', '[64:ff9b::7f00:1]', '[2002:7f00:1::]', '１２７.0.0.1', 'localhost.'].map((host) => send({ host })),
    send({ userinfo: 'hook.test', host: '127.0.0.1' }), send({ answers: [{ dns: 'ok', ips: ['127.0.0.1'] }] }), send({ answers: [{ dns: 'ok', ips: ['8.8.8.8', '::ffff:10.0.0.1'] }] }),
    send({ answers: [OK, { dns: 'ok', ips: ['10.0.0.1'] }], script: [{ ...R0, code: 500 }] }), send({ answers: [{ dns: 'empty', ips: [] }] }), send({ answers: [{ dns: 'never', ips: [] }], retries: 0 }), send({ answers: [{ dns: 'ok', ips: [DOWN, '8.8.8.8'] }] }),
    send({ follow: true, script: [{ ...R0, does: 'redirect', code: 307, to: '127.0.0.1' }] }), send({ follow: true, own: true, script: [{ ...R0, does: 'redirect', code: 302, to: '[::1]' }] }),
    send({ follow: true, headers: [{ name: 'Authorization', value: '' }, { name: 'COOKIE', value: '' }], script: [{ ...R0, does: 'redirect', code: 308, to: 'other.test' }] }),
    send({ follow: true, headers: [{ name: 'Authorization', value: '' }], tls: true, script: [{ ...R0, does: 'redirect', code: 307 }] }),
    ...(['switch', 'silent', 'half', 'drip', 'endless', 'huge', 'reset', 'garbage', 'info'] as const).map((does) => send({ retries: 0, script: [{ ...R0, does }] })),
    send({ retries: 2, script: [{ ...R0, code: 503 }, { ...R0, code: 429 }] }), send({ script: [{ ...R0, code: 404 }] }),
    verify({}), verify({ app: 'edge' }), verify({ format: 'hex' }), verify({ format: 'github' }), verify({ format: 'sha256-prefix' }), verify({ changes: [{ how: 'bom', pos: 0, byte: 0 }] }), verify({ bin: '{"a":"\xff"}', changes: [{ how: 'flip', pos: 6, byte: 1 }] }),
    verify({ parts: [{ ...T0, off: -400 }, { ...S0, off: -400 }] }), verify({ parts: [{ ...T0, off: -400 }, { ...S0, off: -400 }, T0] }), verify({ keys: 2, parts: [T0, { ...S0, key: 5 }, { ...S0, key: 1 }] }), verify({ limit: 3 }), ...BODIES.map((bin) => verify({ bin })),
    otel({}), otel({ collector: 'hang', spans: 10_000 }), otel({ collector: 'reject', onerr: 'reject' }), otel({ collector: 'throw', onerr: 'throw' }), otel({ collector: 'status', onerr: 'reject' }), otel({ ms: 'NaN' })
  ],
  gen(r: Rng): Case {
    const roll = r.next();
    if (roll < 0.55) {
      const guarded = r.bool(0.4);
      return send({
        tls: r.bool(0.2), userinfo: r.bool(0.1) ? r.pick(['hook.test', 'a:b', 'hook.test:80', text(r)]) : '', host: r.bool(0.65) ? r.pick(PUBLIC_NAMES) : privateHost(r), tail: r.pick(['/h', '', '/?a=b', '#@127.0.0.1/', '/@localhost', `/${text(r)}`]),
        own: r.bool(0.2), follow: r.bool(0.6), retries: r.pick([0, 0, 1, 2]), answers: Array.from({ length: r.int(1, 3) }, () => answerOf(r, r.pick([0, 0, 0, 0.4]))), script: Array.from({ length: r.pick([0, 1, 1, 2, 3, 7]) }, () => replyOf(r)),
        headers: guarded ? Array.from({ length: r.int(1, 3) }, () => ({ name: r.bool() ? r.pick(['Authorization', 'authorization', 'COOKIE', 'Proxy-Authorization']) : r.pick(['X-A', 'Host', 'Content-Length', 'Transfer-Encoding', 'Content-Type', 'Connection', 'Expect']), value: r.pick(['b', '5', 'chunked', 'evil.test', 'b\r\nx-injected: 1', text(r)]) })) : [],
        payload: r.pick<unknown>([{ a: 1 }, 'text', '', 'ລາວ😀', [], null, 0, { t: text(r) }])
      });
    }
    if (roll < 0.93) {
      const partOf = (): Part => ({ part: r.pick(['t', 'v1', 'v1', 'junk'] as const), off: r.pick([0, 0, 0, 10, -10, -400, 400]), key: r.pick([0, 0, 1, 5]), mode: r.pick(['good', 'good', 'upper', 'cut', 'longer', 'spaces', 'plus', 'zero', 'float'] as const) });
      const off = r.pick([0, 0, 0, -200, -400, 400]);
      return verify({
        app: r.pick(['main', 'edge'] as const), format: r.pick(['timestamped', 'timestamped', 'sha256-prefix', 'hex', 'github'] as const), keys: r.int(1, 3), tolerance: r.pick([300, 300, 5, 0]), limit: r.pick([10_000, 10_000, 5]), parse: r.bool(0.8),
        bin: r.bool(0.8) ? r.pick(BODIES) : Buffer.from(text(r)).toString('latin1'), chunk: r.pick([0, 0, 1, 7]), parts: r.bool(0.6) ? [{ ...T0, off }, { ...S0, off, key: r.pick([0, 0, 1, 5]) }, ...(r.bool(0.3) ? [partOf()] : [])] : Array.from({ length: r.pick([0, 1, 2, 3, 20]) }, partOf),
        prefix: r.pick(['sha256=', 'sha256=', 'SHA256=', 'sha1=', '', 'sha256 =', 'sha256=sha256=']),
        changes: r.bool(0.5) ? [] : Array.from({ length: r.int(1, 2) }, () => ({ how: r.pick(['flip', 'insert', 'cut', 'bom'] as const), pos: r.int(0, 40), byte: r.pick([0, 1, 0x20, 0x80, 0xff, 0x7f, 0xef]) }))
      });
    }
    return otel({
      spans: r.pick([0, 1, 10, 300, 1000, 5000]), batch: r.pick([1, 2, 32, 32, 500, 3000]), collector: r.pick(['ok', 'hang', 'reject', 'throw', 'status', 'slow'] as const), onerr: r.pick(['none', 'ok', 'throw', 'reject'] as const),
      path: r.pick(['/x', '/x'.repeat(2000), text(r)]), ms: r.pick(['1', '0', '-5', '0.5', 'NaN', 'Infinity', '1e300', 'x']), method: r.pick(['GET', 'POST'])
    });
  },
  run: (c, t) => (c.kind === 'send' ? runSend(c, t) : c.kind === 'verify' ? runVerify(c, t) : runOtel(c, t))
};
export default area;
