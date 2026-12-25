import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import net from 'node:net';
import { BareJS, Type } from '../src/index';
import { cache } from '../src/utils/cache';
import { LazyReply, LazyRequest, ON_NODE } from '../src/core/lazy-request';


/** Sends raw bytes and gives everything that comes back until the server is quiet. */
/** Ends `quietMs` after the last byte. On a busy machine the first byte can take much longer, so that has its own limit. */
const send = (port: number, data: string, quietMs = 120, firstMs = 5000): Promise<string> => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1');
  let out = '';
  let timer: any;
  const end = () => { socket.destroy(); resolve(out); };
  const arm = (ms: number) => { clearTimeout(timer); timer = setTimeout(end, ms); };
  socket.on('connect', () => { socket.write(data, 'latin1'); arm(firstMs); });
  socket.on('data', (d) => { out += d.toString('latin1'); arm(quietMs); });
  socket.on('close', () => { clearTimeout(timer); resolve(out); });
  socket.on('error', () => {});
});
const get = (path: string, headers = '') => `GET ${path} HTTP/1.1\r\nHost: a.test\r\n${headers}\r\n`;
const post = (path: string, body: string) =>
  `POST ${path} HTTP/1.1\r\nHost: a.test\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;

// These paths are only compiled in on Node.js, where `bun run test:node` runs this file
describe.skipIf(!ON_NODE)('light requests on node:http', () => {
  const late: any[] = [];
  const app = new BareJS();
  let server: any;
  let port = 0;

  beforeAll(async () => {
    app
      .get('/text', (c) => c.text('pong'))
      .get('/show/*', (c) => c.json({ url: c.req.url, a: c.getHeader('x-a') ?? null, real: c.req instanceof Request, same: c.req === c.req }))
      .get('/admin/x', (c) => c.text('admin'))
      .get('/header', (c) => { c.setHeader(c.query.k!, c.query.v!); return c.text('ok'); })
      .get('/mutate', (c) => { const r = c.text('abc'); r.headers.set('x-m', '1'); return r; })
      .get('/used', async (c) => { const r = c.text('abc'); await r.text(); return c.json({ used: r.bodyUsed, response: r instanceof Response }); })
      .get('/parts', () => new Response(new ReadableStream({
        async start(c) { for (const p of ['a', 'b', 'c']) { c.enqueue(new TextEncoder().encode(p)); await new Promise((r) => setTimeout(r, 5)); } c.close(); }
      })))
      .get('/breaks/:length', (c) => new Response(new ReadableStream({
        async start(c) { c.enqueue(new TextEncoder().encode('half')); await new Promise((r) => setTimeout(r, 2)); c.error(new Error('source failed')); }
      }), { headers: c.params.length === 'none' ? {} : { 'content-length': c.params.length! } }))
      .post('/form', async (c) => { const f = await c.req.formData(); return c.json([...f.entries()]); })
      .get('/slow/:ms', async (c) => { await new Promise((r) => setTimeout(r, Number(c.params.ms))); return c.text(`${c.params.ms}:${c.getHeader('x-a')}`); })
      .get('/late', (c) => { setTimeout(() => late.push([c.getHeader('x-a'), c.cookies.s, c.req.headers.get('x-a')]), 40); return c.text('x'); })
      .post('/late', (c) => { setTimeout(async () => late.push(await c.jsonBody()), 40); return c.text('x'); })
      .post('/schema', { body: Type.Object({ name: Type.String() }) }, (c: any) => c.json(c.body))
      .post('/ignore', (c) => c.text('ignored'))
      .post('/twice', async (c) => {
        const first = await c.rawText();
        let again = 'read';
        try { await c.req.text(); } catch { again = 'refused'; }
        return c.json([first, await c.rawText(), again, c.req.bodyUsed]);
      })
      .post('/bytes', async (c) => c.json([(await c.rawBytes()).byteLength, (await c.rawBytes()).buffer.byteLength]))
      .get('/signal', async (c) => {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          c.signal.addEventListener('abort', () => { clearTimeout(timer); late.push('aborted'); resolve(); });
        });
        return c.text('x');
      })
      .get('/cached', cache({ ttl: 60 }), (c) => c.json({ user: c.getHeader('x-user') ?? null }));
    server = app.listen(0, '127.0.0.1', false, { engine: 'http', maxRequestBodySize: 1000 });
    await server.ready;
    port = server.port;
  });
  afterAll(() => server?.stop(true));

  it('takes the light path for plain requests, and only for those', async () => {
    const { keepBody } = LazyRequest.prototype;
    const light: string[] = [];
    LazyRequest.prototype.keepBody = function () { light.push(this.url); return keepBody.call(this); };
    try {
      await send(port, get('/text?1'));
      await send(port, get('/show/../text?2'));
      await send(port, get('/text?3').replace('GET', 'HEAD'));
    } finally {
      LazyRequest.prototype.keepBody = keepBody;
    }
    expect(light).toEqual(['http://a.test/text?1']);
  });

  it('gives handlers a real request with the url that a Request has', async () => {
    for (const target of ['/show/a', '/show/a;b=1?x=1&y=%20', '/show/%2e%2e/text', '/show/.a', '/show/a..b', '//show/a', '/show/a|b', "/show/a?'", '/show/%2E./admin/x']) {
      const out = await send(port, get(target, 'X-A: 1\r\nx-a: 2\r\n'), 60);
      const { pathname } = new URL(`http://a.test${target}`);
      if (pathname.replace(/\/+/g, '/').startsWith('/show/')) {
        const seen = JSON.parse(out.split('\r\n\r\n')[1]!);
        expect(seen).toEqual({ url: new URL(`http://a.test${target}`).href.replace('.test//', '.test/'), a: '1, 2', real: true, same: true });
      } else {
        expect(out).not.toContain('"url"');
      }
    }
  });

  it('refuses a bad or repeated Host', async () => {
    for (const host of ['Host: a/b', 'Host: a@b', 'Host: 1.2.3.999', 'Host: a\r\nHost: b', 'Host: ']) {
      expect(await send(port, `GET /text HTTP/1.1\r\n${host}\r\n\r\n`, 60)).toMatch(/^HTTP\/1\.1 400/);
    }
  });

  it('keeps replies in order and requests apart on one connection', async () => {
    const out = await send(port, get('/slow/40', 'X-A: one\r\n') + get('/slow/1', 'X-A: two\r\n') + post('/ignore', '{"a":1}') + get('/text'), 200);
    expect(out.match(/40:one|1:two|ignored|pong/g)).toEqual(['40:one', '1:two', 'ignored', 'pong']);
  });

  it('closes the connection when a reply behind another one fails halfway', async () => {
    // Without a length, shorter than promised, and exactly what was promised before it failed
    for (const length of ['none', '100', '4']) {
      const start = performance.now();
      const out = await send(port, get('/parts') + get(`/breaks/${length}`) + get('/text'), 4000);
      // The server closes the connection, before `send()` gives up
      expect(performance.now() - start).toBeLessThan(3500);
      expect(out).toContain('a\r\n');
      expect(out).not.toContain('pong');
      // The first reply has an end, the failed one has none
      expect(out.split('0\r\n\r\n').length).toBe(2);
    }
  });

  it('reads a form', async () => {
    const form = (path: string, body: string) => post(path, body).replace('application/json', 'application/x-www-form-urlencoded; charset=utf-8');
    expect(await send(port, form('/form', 'a&b=1&a=2&c=%26+x&=y'))).toContain('[["a",""],["b","1"],["a","2"],["c","& x"],["","y"]]');
  });

  it('does not let a handler change how a reply is framed', async () => {
    for (const [k, v] of [['content-length', '99'], ['transfer-encoding', 'chunked'], ['x-a', 'a%0d%0aX-Evil:%201'], ['x%0d%0ax-evil', '1']]) {
      const out = await send(port, get(`/header?k=${k}&v=${v}`) + get('/text'), 80);
      expect(out.toLowerCase()).not.toContain('\r\nx-evil:');
      expect(out).toContain('pong');
      expect(out.match(/HTTP\/1\.1 /g)!.length).toBe(2);
    }
  });

  it('behaves like a real response when a handler uses the reply', async () => {
    expect(await send(port, get('/mutate'))).toContain('x-m: 1');
    expect(await send(port, get('/used'))).toContain('{"used":true,"response":true}');
  });

  it('reads a body once, and gives its own copy of the bytes', async () => {
    expect(await send(port, post('/schema', '{"name":"x","__proto__":{"a":1}}'))).toContain('{"name":"x"}');
    expect(await send(port, post('/twice', 'abc'))).toContain('["abc","abc","refused",true]');
    expect(await send(port, post('/bytes', 'abc'))).toContain('[3,3]');
    expect(await send(port, post('/twice', 'x'.repeat(1001)))).toMatch(/^HTTP\/1\.1 413/);
  });

  it('gives the same body when it comes with the headers, in pieces, or in chunks', async () => {
    const whole = post('/twice', 'abcdef');
    const wanted = '["abcdef","abcdef","refused",true]';
    expect((await send(port, whole + post('/bytes', 'xy') + whole)).match(/\["abcdef".*?\]|\[2,2\]/g)).toEqual([wanted, '[2,2]', wanted]);
    for (const cut of [1, 3, 6]) {
      const socket = net.connect(port, '127.0.0.1');
      let out = '';
      socket.on('data', (d) => { out += d; });
      socket.write(whole.slice(0, -cut));
      await new Promise((r) => setTimeout(r, 30));
      socket.write(whole.slice(-cut));
      await new Promise((r) => setTimeout(r, 60));
      socket.destroy();
      expect(out).toContain(wanted);
    }
    const chunked = 'POST /twice HTTP/1.1\r\nHost: a.test\r\nTransfer-Encoding: chunked\r\n\r\n';
    expect(await send(port, `${chunked}3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n`)).toContain(wanted);
    expect(await send(port, `${chunked}3e9\r\n${'x'.repeat(1001)}\r\n0\r\n\r\n`)).not.toContain('200 OK');
  });

  it('keeps the request for code that runs after the reply', async () => {
    late.length = 0;
    await send(port, get('/late', 'X-A: 1\r\nCookie: s=me\r\n') + get('/late', 'X-A: 2\r\nCookie: s=you\r\n') + post('/late', '{"b":1}'), 150);
    expect(late).toEqual([['1', 'me', '1'], ['2', 'you', '2'], { b: 1 }]);
  });

  it('tells the handler when the client leaves', async () => {
    late.length = 0;
    await send(port, get('/signal'), 40, 40);
    await new Promise((r) => setTimeout(r, 60));
    expect(late).toEqual(['aborted']);
  });

  it('still lets cache() see what a handler reads', async () => {
    await send(port, get('/cached', 'X-User: alice\r\n'), 60);
    expect(await send(port, get('/cached', 'X-User: bob\r\n'), 60)).toContain('{"user":"bob"}');
  });

  it('does not hold up stop() after the reply to a body that came with its headers', async () => {
    const other = new BareJS().post('/', async (c) => c.text(await c.rawText()));
    const running: any = other.listen(0, '127.0.0.1', false, { engine: 'http' });
    await running.ready;
    const socket = net.connect(running.port, '127.0.0.1');
    let out = '';
    socket.on('data', (d) => { out += d; });
    socket.write('POST / HTTP');
    await new Promise((r) => setTimeout(r, 40));
    const start = performance.now();
    const stopped = running.stop();
    socket.write('/1.1\r\nHost: a\r\nContent-Length: 3\r\n\r\nabc');
    await stopped;
    const took = performance.now() - start;
    if (!socket.closed) await new Promise((r) => socket.once('close', r));
    expect(out).toContain('abc');
    expect(took).toBeLessThan(2000);
  });

  it('gives hooks that are added later the real request', async () => {
    const seen: boolean[] = [];
    app.onRequest((req) => { seen.push(req instanceof Request); });
    expect(await send(port, get('/text'), 60)).toContain('pong');
    expect(seen).toEqual([true]);
  });
});

describe('LazyReply', () => {
  it('is only made when Node.js would send the same as for a real response', () => {
    expect(LazyReply.make('a', 200, 'text/plain', { 'x-a': '1' })).toBeInstanceOf(Response);
    for (const extra of [{ 'x-a': 'ຂ' }, { 'x-a': ' a' }, { 'x a': '1' }, { 'content-length': '5' }, { 'set-cookie': 'a=b' }, { 'x-a': 'a\nb' }]) {
      expect(LazyReply.make('a', 200, 'text/plain', extra as any)).toBeUndefined();
    }
    for (const status of [101, 204, 304, 413, 600, 200.5, NaN]) expect(LazyReply.make('a', status, 'text/plain', undefined)).toBeUndefined();
  });

  it('can be sent once', () => {
    const reply = LazyReply.make('a', 200, 'text/plain', undefined)!;
    expect(LazyReply.send(reply)?.text).toBe('a');
    expect(LazyReply.send(reply)).toBeUndefined();
    expect(reply.bodyUsed).toBe(true);
  });
});
