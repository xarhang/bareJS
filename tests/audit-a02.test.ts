import { describe, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Context } from '../src/core/context';
import { EdgeContext } from '../src/edge/context';
import { streamMultipartUpload } from '../src/core/multipart';
import * as ProxyIp from '../src/core/proxy-ip';
import { parseSafeJson } from '../src/core/safe-json';
import { buildUwsRoutes } from '../src/core/native-routes';
import { serveUws } from '../src/runtime/uws';
import * as Server from '../src/index';
import * as Edge from '../src/edge';

const { BareJS } = Server;

const ctxFor = (init: RequestInit = {}, url = 'http://localhost/') => new Context().reset(new Request(url, init));
const elapsed = (fn: () => void) => {
  const at = performance.now();
  fn();
  return performance.now() - at;
};

const upload = async (boundary: string, body: string, chunk = body.length) => {
  const bytes = new TextEncoder().encode(body);
  let at = 0;
  const req = new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: new ReadableStream({
      pull(c) {
        if (at >= bytes.length) return c.close();
        c.enqueue(bytes.slice(at, at + chunk));
        at += chunk;
      }
    }),
    duplex: 'half'
  } as any);
  const out: any[] = [];
  for await (const p of streamMultipartUpload(req)) out.push([p.fieldName, p.value]);
  return out;
};

describe('parseSafeJson', () => {
  it('costs about as much as JSON.parse when the text names an unsafe key', () => {
    const text = `[${'0,'.repeat(499_990)}"constructor"]`;
    const best = (parse: (s: string) => any) => Math.min(...[1, 2, 3, 4].map(() => elapsed(() => parse(text))));
    expect(best(parseSafeJson) / best(JSON.parse)).toBeLessThan(5);
  });

  it('still drops unsafe keys at every depth, also when escaped', () => {
    const out = parseSafeJson('{"a":[null,1,[{"__proto__":{"x":1},"b":{"constructor":1,"\\u0070rototype":2,"ok":3}}]]}');
    expect(JSON.stringify(out)).toBe('{"a":[null,1,[{"b":{"ok":3}}]]}');
    expect(Object.hasOwn(out.a[2][0], '__proto__')).toBe(false);
  });
});

describe('uploadStream() scanning cost', () => {
  it('refuses a boundary over the RFC 2046 limit and accepts one at the limit', async () => {
    await expect(upload('-'.repeat(70) + 'x', '-'.repeat(1 << 20))).rejects.toMatchObject({ status: 400 });
    const b = 'b'.repeat(70);
    expect(await upload(b, `--${b}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--${b}--`)).toEqual([['a', '1']]);
  });

  it('refuses a boundary of several kilobytes without scanning the body', async () => {
    const at = performance.now();
    const status = await upload('-'.repeat(7_000) + 'x', '-'.repeat(1 << 20)).catch((e) => e.status);
    expect(performance.now() - at).toBeLessThan(250);
    expect(status).toBe(400);
  });

  it('stops at the preamble limit even when one chunk holds the whole body', async () => {
    const at = performance.now();
    await expect(upload('-'.repeat(69) + 'x', '-'.repeat(16 << 20))).rejects.toMatchObject({ status: 413 });
    await expect(upload('b', `${'z'.repeat(65_600)}--b${' '.repeat(100)}`)).rejects.toMatchObject({ status: 413 });
    expect(performance.now() - at).toBeLessThan(250);
    const part = '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--b--';
    for (const chunk of [1_000, 1 << 20]) expect(await upload('b', 'z'.repeat(65_536) + part, chunk)).toEqual([['a', '1']]);
  });

  it('does not search part headers again for every small chunk', async () => {
    const at = performance.now();
    await expect(upload('b', `--b\r\n${'\r'.repeat(16_000)}`, 1)).rejects.toMatchObject({ status: 400 });
    expect(performance.now() - at).toBeLessThan(300);
  });
});

describe('query and cookie parsing', () => {
  it('is linear when no pair has a value', () => {
    const query = ctxFor({}, `http://localhost/?${'a&'.repeat(400_000)}z=1`);
    expect(elapsed(() => expect(query.query).toEqual({ a: '', z: '1' }))).toBeLessThan(200);
    const cookies = ctxFor({ headers: { cookie: `${'a;'.repeat(400_000)}z=1` } });
    expect(elapsed(() => expect({ ...cookies.cookies }).toEqual({ z: '1' }))).toBeLessThan(200);
  });

  it('is linear on uWebSockets.js', () => {
    let handler: any;
    const route: any = (p: string, h: any) => { if (p === '/x') handler = h; };
    const uws: any = { ws() {}, listen: (_h: string, _p: number, cb: any) => cb({}) };
    for (const m of ['get', 'head', 'del', 'options', 'post', 'put', 'patch', 'any']) uws[m] = m === 'get' ? route : () => {};
    const app = new BareJS();
    app.get('/x', (ctx: any) => ctx.json(ctx.query));
    serveUws({ port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1 << 20, fetch: () => new Response(), uwsRoutes: buildUwsRoutes(app as any) } as any,
      { DISABLED: 0, App: () => uws, us_socket_local_port: () => 1, us_listen_socket_close() {} } as any);

    let body = '';
    const res: any = {
      cork: (fn: () => void) => fn(), writeStatus() {}, writeHeader() {}, onAborted() {},
      end: (d: any) => { body = Buffer.from(d).toString(); },
      getRemoteAddressAsText: () => Buffer.from('192.0.2.1')
    };
    const req = { getMethod: () => 'get', getUrl: () => '/x', getQuery: () => `${'a&'.repeat(400_000)}z=1`, getHeader: () => '', getParameter: () => '', forEach() {} };
    expect(elapsed(() => handler(res, req))).toBeLessThan(200);
    expect(JSON.parse(body)).toEqual({ a: '', z: '1' });
  });

  it('keeps names and values', () => {
    expect(ctxFor({}, 'http://localhost/?a&b=1&&=x&c=d=e&f=&g#h=1').query).toEqual({ a: '', b: '1', '': 'x', c: 'd=e', f: '', g: '' });
    expect({ ...ctxFor({ headers: { cookie: 'x; a=1;b=c=d; =y; e=' } }).cookies }).toEqual({ a: '1', b: 'c=d', e: '' });
  });
});

describe('signed cookies', () => {
  const pair = (set: string) => set.split(';')[0]!;

  it('are valid only under the name they were signed for', () => {
    const ctx = ctxFor();
    ctx.setCookie('nick', 'admin', { secret: 's' });
    const signed = pair(ctx._setCookies![0]!);
    const read = (cookie: string) => ({ headers: { cookie } });
    const moved = signed.replace('nick=', 'user=');
    expect(ctxFor(read(signed)).getSignedCookie('nick', 's')).toBe('admin');
    expect(ctxFor(read(moved)).getSignedCookie('user', 's')).toBeNull();
  });

  it('are valid only under the name they were signed for on edge, in the server format', async () => {
    const edge = (cookie = '') => new EdgeContext(new Request('http://localhost/', { headers: { cookie } }));
    const signer = edge();
    await signer.setCookie('nick', 'admin', { secret: 's' });
    const signed = pair(signer._setCookies![0]!);
    expect(await edge(signed).getSignedCookie('nick', 's')).toBe('admin');
    expect(await edge(signed.replace('nick=', 'user=')).getSignedCookie('user', 's')).toBeNull();
    const ctx = ctxFor();
    ctx.setCookie('nick', 'admin', { secret: 's' });
    expect(pair(ctx._setCookies![0]!)).toBe(signed);
  });

  const forged = ['admin', 'user=admin'].map((signed) => (
    { headers: { cookie: `user=admin.${createHmac('sha256', '').update(signed).digest('base64url')}` } }));

  it('refuse an empty secret', () => {
    for (const init of forged) expect(() => ctxFor(init).getSignedCookie('user', '')).toThrow('secret must not be empty');
    expect(() => ctxFor().setCookie('user', 'admin', { secret: '' })).toThrow('secret must not be empty');
  });

  it('refuse an empty secret on edge', async () => {
    const edge = (init?: RequestInit) => new EdgeContext(new Request('http://localhost/', init));
    for (const init of forged) await expect((async () => edge(init).getSignedCookie('user', ''))()).rejects.toThrow('secret must not be empty');
    await expect((async () => edge().setCookie('user', 'admin', { secret: '' }))()).rejects.toThrow('secret must not be empty');
  });
});

describe('forwarded addresses with a port', () => {
  it('strips only a real port', () => {
    expect(['1.2.3.4:5678', '[2001:db8::1]:443', '[2001:db8::1]', '1.2.3.4', '2001:db8::1', '::ffff:1.2.3.4', 'host:80', '1.2.3.4:', '1.2.3.4:123456', '[x]:1', ''].map(ProxyIp.stripForwardedPort))
      .toEqual(['1.2.3.4', '2001:db8::1', '2001:db8::1', '1.2.3.4', '2001:db8::1', '::ffff:1.2.3.4', 'host:80', '1.2.3.4:', '1.2.3.4:123456', '[x]:1', '']);
  });

  it('gives one client one address, and still skips trusted hops', async () => {
    const app = new BareJS().trustProxy(['10.0.0.0/8']);
    app.get('/', (ctx: any) => ctx.text(ctx.ip));
    const ip = async (xff: string) => (await app.fetch(new Request('http://localhost/', { headers: { 'x-forwarded-for': xff } }), '10.0.0.1' as any)).text();
    expect(await ip('203.0.113.9:50001')).toBe('203.0.113.9');
    expect(await ip('6.6.6.6, 203.0.113.9:50002, 10.0.0.7:80')).toBe('203.0.113.9');
  });
});

for (const [name, M, App] of [['server', Server, BareJS], ['edge', Edge, Edge.BareEdge]] as any) {
  it(`a new source port does not give a client a new rate limit bucket (${name})`, async () => {
    const app = new App({ trustProxy: true });
    app.trustProxy?.(true);
    app.use(M.rateLimit({ max: 2, windowMs: 60_000 }));
    app.get('/', () => 'ok');
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      seen.push((await app.fetch(new Request('http://localhost/', { headers: { 'x-forwarded-for': `203.0.113.77:${1000 + i}` } }), '10.0.0.1')).status);
    }
    expect(seen).toEqual([200, 200, 429, 429]);
  });
}

describe('rawText() then rawBytes()', () => {
  it('returns the exact bytes on a real server', async () => {
    const app = new BareJS();
    app.post('/', async (ctx: any) => {
      const text = await ctx.rawText();
      return ctx.json({ text, bytes: [...(await ctx.rawBytes())] });
    });
    const server = app.listen(0, '127.0.0.1', false);
    while (!server.port) await new Promise((r) => setTimeout(r, 5));
    try {
      const body = new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0xff]);
      const res = await fetch(`http://127.0.0.1:${server.port}/`, { method: 'POST', body });
      expect(await res.json()).toEqual({ text: 'A\ufffd', bytes: [...body] });
    } finally {
      server.stop(true);
    }
  });
});

describe('ctx.sse() callback', () => {
  it('drops a client that does not read instead of queueing without limit', async () => {
    let sent = 0;
    const res = ctxFor().sse((send, close) => {
      for (; sent < 40; sent++) send('x'.repeat(1 << 20));
      close();
    });
    const reader = res.body!.getReader();
    await expect((async () => { while (!(await reader.read()).done); })()).rejects.toThrow('too slow');
  });

  it('delivers one message larger than the limit', async () => {
    const res = ctxFor().sse((send, close) => { send('x'.repeat(17 << 20)); close(); });
    expect((await res.text()).length).toBe((17 << 20) + 8);
  });
});
