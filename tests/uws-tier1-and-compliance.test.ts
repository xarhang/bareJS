import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { buildUwsRoutes } from '../src/core/native-routes';
import { serveUws } from '../src/runtime/uws';
import { compress } from '../src/utils/compress';
import { bunDriver } from '../src/runtime/bun';

function makeMockUws(isNative = false) {
  const routes: Record<string, Record<string, Function>> = {
    get: {},
    head: {},
    del: {},
    options: {},
    post: {},
    put: {},
    patch: {}
  };
  let anyHandler: Function | null = null;
  let wsConfig: any = null;

  const mockApp: any = {
    get: (p: string, h: Function) => { routes.get[p] = h; return mockApp; },
    head: (p: string, h: Function) => { routes.head[p] = h; return mockApp; },
    del: (p: string, h: Function) => { routes.del[p] = h; return mockApp; },
    options: (p: string, h: Function) => { routes.options[p] = h; return mockApp; },
    post: (p: string, h: Function) => { routes.post[p] = h; return mockApp; },
    put: (p: string, h: Function) => { routes.put[p] = h; return mockApp; },
    patch: (p: string, h: Function) => { routes.patch[p] = h; return mockApp; },
    any: (_p: string, h: Function) => { anyHandler = h; return mockApp; },
    ws: (_p: string, cfg: any) => { wsConfig = cfg; return mockApp; },
    listen: (_h: string, _p: number, cb: (t: any) => void) => { cb({}); return mockApp; }
  };

  const mockModule: any = {
    App: () => mockApp,
    SSLApp: () => mockApp,
    us_socket_local_port: () => 8080,
    us_listen_socket_close: () => {}
  };
  if (isNative) {
    mockModule.DISABLED = 0;
    mockModule.SHARED_COMPRESSOR = 1;
  }

  const makeRes = () => {
    let status = '200 OK';
    const headers: Array<[string, string]> = [];
    const chunks: Buffer[] = [];
    let ended = false;
    let endWithoutBodyLen: number | undefined;
    let abortedCb: Function | null = null;
    let dataCb: Function | null = null;
    const res: any = {
      cork: (fn: () => void) => fn(),
      writeStatus: (s: string) => { status = s; return res; },
      writeHeader: (k: string, v: string) => { headers.push([k.toLowerCase(), v]); return res; },
      write: (d: any) => { chunks.push(Buffer.from(d)); return true; },
      end: (d?: any) => { if (d !== undefined) chunks.push(Buffer.from(d)); ended = true; return res; },
      endWithoutBody: (len: number) => { endWithoutBodyLen = len; ended = true; return res; },
      close: () => { ended = true; },
      onAborted: (cb: Function) => { abortedCb = cb; return res; },
      onData: (cb: Function) => { dataCb = cb; return res; },
      getRemoteAddressAsText: () => Buffer.from('198.51.100.42'),
      upgrade: () => {},
      _triggerAbort: () => abortedCb?.(),
      _pushData: (buf: Buffer, isLast: boolean) =>
        dataCb?.(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), isLast),
      _result: () => ({
        status,
        headers,
        headerMap: Object.fromEntries(headers),
        bodyBuf: Buffer.concat(chunks),
        body: Buffer.concat(chunks).toString('utf8'),
        ended,
        endWithoutBodyLen
      })
    };
    return res;
  };

  const makeReq = (
    method: string,
    url: string,
    query = '',
    hdrPairs: Array<[string, string]> = [],
    params: string[] = []
  ) => {
    let forEachCalls = 0;
    return {
      getMethod: () => method.toLowerCase(),
      getUrl: () => url,
      getQuery: () => query,
      getHeader: (k: string) => hdrPairs.find(([hk]) => hk.toLowerCase() === k.toLowerCase())?.[1] ?? '',
      getParameter: (i: number) => params[i] ?? '',
      forEach: (cb: (k: string, v: string) => void) => {
        forEachCalls++;
        for (const [k, v] of hdrPairs) cb(k.toLowerCase(), v);
      },
      _forEachCalls: () => forEachCalls
    };
  };

  return { mockModule, routes, getAny: () => anyHandler, getWs: () => wsConfig, makeRes, makeReq };
}

describe('uWS Tier-1 Performance, Compliance & Bun 1.5 Options', () => {
  it('sends raw bodies, string content types and ctx headers like the other engines', async () => {
    const m = makeMockUws();
    const app = new BareJS();
    app.get('/bytes', () => new Uint8Array([1, 2]));
    app.get('/text', () => 'hi');
    app.get('/blob', (ctx) => {
      ctx.setHeader('x-extra', '1');
      return new Blob(['hi'], { type: 'image/png' });
    });
    app.get('/response', (ctx) => {
      ctx.setHeader('x-extra', '1');
      ctx.setHeader('x-own', 'context');
      return new Response('hi', { headers: { 'x-own': 'response' } });
    });
    const routes = buildUwsRoutes(app as any);
    const handle = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      fetch: (req) => app.fetch(req),
      uwsRoutes: routes
    }, m.mockModule);
    const get = async (path: string) => {
      const res = m.makeRes();
      m.routes.get[path]!(res, m.makeReq('GET', path, '', [['host', 'example.com']]));
      await new Promise((r) => setTimeout(r, 15));
      return res._result();
    };
    try {
      expect([...(await get('/bytes')).bodyBuf]).toEqual([1, 2]);
      expect((await get('/text')).headerMap['content-type']).toMatch(/^text\/plain/);
      const blob = await get('/blob');
      expect(blob.body).toBe('hi');
      expect(blob.headerMap).toMatchObject({ 'content-type': 'image/png', 'x-extra': '1' });
      expect((await get('/response')).headerMap).toMatchObject({ 'x-extra': '1', 'x-own': 'response' });
    } finally {
      handle.stop(true);
    }
  });

  it('keeps a handler that reads `arguments` off Tier-1', () => {
    const app = new BareJS();
    app.get('/args', function (ctx: any) { return ctx.text(arguments[0].req.url); } as any);
    app.get('/plain', function (ctx: any) { return ctx.text('ok'); } as any);
    expect(buildUwsRoutes(app as any).map((r) => r.path)).toEqual(['/plain']);
  });

  it('sets WebSocket maxPayloadLength to 16 MiB by default and honors custom wsMaxPayloadLength', () => {
    const m1 = makeMockUws();
    const h1 = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      fetch: () => new Response('ok'),
      ws: { routes: new Map([['/ws', {}]]), adapter: { open() {}, message() {}, close() {}, drain() {} } }
    }, m1.mockModule);
    try {
      expect(m1.getWs().maxPayloadLength).toBe(16 * 1024 * 1024);
    } finally {
      h1.stop(true);
    }

    const m2 = makeMockUws();
    const h2 = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      wsMaxPayloadLength: 128 * 1024,
      fetch: () => new Response('ok'),
      ws: { routes: new Map([['/ws', {}]]), adapter: { open() {}, message() {}, close() {}, drain() {} } }
    }, m2.mockModule);
    try {
      expect(m2.getWs().maxPayloadLength).toBe(128 * 1024);
    } finally {
      h2.stop(true);
    }
  });

  it('COMP-HEAD-CL-MATCHES-GET: HEAD returns endWithoutBody(byteLength) matching GET on Tier-1 and Tier-2', async () => {
    const m = makeMockUws();
    const app = new BareJS();
    app.get('/spec', () => 'spec ok');
    app.head('/spec', () => 'spec ok');
    app.head('/bytes', (ctx) => ctx.bytes(new Uint8Array([1, 2, 3, 4, 5]), 'application/octet-stream'));
    app.head('/json', () => ({ ok: true }));

    const handle = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      fetch: (req) => app.fetch(req),
      uwsRoutes: buildUwsRoutes(app as any)
    }, m.mockModule);

    try {
      // Tier-1 HEAD string
      const r1 = m.makeRes();
      m.routes.head['/spec']!(r1, m.makeReq('HEAD', '/spec', '', [['host', 'example.com']]));
      expect(r1._result().endWithoutBodyLen).toBe(7);
      expect(r1._result().body).toBe('');

      // Tier-1 HEAD bytes
      const r2 = m.makeRes();
      m.routes.head['/bytes']!(r2, m.makeReq('HEAD', '/bytes', '', [['host', 'example.com']]));
      expect(r2._result().endWithoutBodyLen).toBe(5);
      expect(r2._result().body).toBe('');

      // Tier-1 HEAD json
      const r3 = m.makeRes();
      m.routes.head['/json']!(r3, m.makeReq('HEAD', '/json', '', [['host', 'example.com']]));
      expect(r3._result().endWithoutBodyLen).toBe('{"ok":true}'.length);

      // Tier-2 HEAD Response with explicit content-length
      const m2 = makeMockUws();
      const h2 = serveUws({
        port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
        fetch: () => new Response('spec ok', { headers: { 'content-type': 'text/plain' } })
      }, m2.mockModule);
      try {
        const r4 = m2.makeRes();
        m2.getAny()!(r4, m2.makeReq('HEAD', '/spec', '', [['host', 'example.com']]));
        await new Promise((r) => setTimeout(r, 15));
        expect(r4._result().endWithoutBodyLen).toBe(7);
        expect(r4._result().body).toBe('');
      } finally {
        h2.stop(true);
      }
    } finally {
      handle.stop(true);
    }
  });

  it('COMP-ABSOLUTE-FORM accepts http://host/path?q=1 and rejects malformed URIs with 400', async () => {
    const m = makeMockUws();
    const app = new BareJS();
    app.get('/spec', (ctx) => `ok:${ctx.query.a || ''}`);

    const handle = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      fetch: (req) => app.fetch(req)
    }, m.mockModule);

    try {
      const rOk = m.makeRes();
      m.getAny()!(rOk, m.makeReq('GET', 'http://example.com/spec?a=42', '', [['host', 'example.com']]));
      await new Promise((r) => setTimeout(r, 15));
      expect(rOk._result().status).toContain('200');
      expect(rOk._result().body).toBe('ok:42');

      const rBad = m.makeRes();
      m.getAny()!(rBad, m.makeReq('GET', 'http://[::invalid', '', [['host', 'example.com']]));
      expect(rBad._result().status).toContain('400');

      const rRel = m.makeRes();
      m.getAny()!(rRel, m.makeReq('GET', 'relative-path', '', [['host', 'example.com']]));
      expect(rRel._result().status).toContain('400');
    } finally {
      handle.stop(true);
    }
  });

  it('COMP-UNKNOWN-METHOD returns 501 Not Implemented instead of 404', () => {
    const m = makeMockUws();
    let fetchCalled = false;
    const handle = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      fetch: () => { fetchCalled = true; return new Response('nope', { status: 404 }); }
    }, m.mockModule);

    try {
      const r = m.makeRes();
      m.getAny()!(r, m.makeReq('FOOBAR', '/spec', '', [['host', 'example.com']]));
      expect(r._result().status).toContain('501');
      expect(fetchCalled).toBe(false);
    } finally {
      handle.stop(true);
    }
  });

  it('Tier-1 native uWS Host check uses O(1) getHeader without req.forEach', () => {
    const m = makeMockUws(true);
    const app = new BareJS();
    app.get('/ping', (ctx) => ctx.text('pong'));
    const handle = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      fetch: (req) => app.fetch(req),
      uwsRoutes: buildUwsRoutes(app as any)
    }, m.mockModule);

    try {
      const reqOk = m.makeReq('GET', '/ping', '', [['host', 'api.example.com'], ['x-unused', '1']]);
      const resOk = m.makeRes();
      m.routes.get['/ping']!(resOk, reqOk);
      expect(resOk._result().body).toBe('pong');
      expect(reqOk._forEachCalls()).toBe(0);

      const reqBad = m.makeReq('GET', '/ping', '', [['host', 'evil.com/path']]);
      const resBad = m.makeRes();
      m.routes.get['/ping']!(resBad, reqBad);
      expect(resBad._result().status).toContain('400');
      expect(reqBad._forEachCalls()).toBe(0);
    } finally {
      handle.stop(true);
    }
  });

  it('Tier-1 POST supports single-chunk rawText/rawBytes, multi-chunk assembly, 413 limit, and async UAF safety', async () => {
    const m = makeMockUws(true);
    const app = new BareJS();
    app.post('/sum', (ctx) => {
      const t = ctx.rawText();
      return ctx.text(`sum:${Number(ctx.query.a || 0) + Number((t as string).trim())}`);
    });
    app.post('/echo', (ctx) => ctx.bytes(ctx.rawBytes() as Uint8Array, 'application/octet-stream'));
    app.post('/async-echo', async (ctx) => {
      const b = ctx.rawBytes() as Uint8Array;
      await new Promise((r) => setTimeout(r, 10));
      return ctx.bytes(b, 'application/octet-stream');
    });

    const uwsRoutes = buildUwsRoutes(app as any)!;
    expect(uwsRoutes.some((r) => r.method === 'POST' && r.path === '/sum')).toBe(true);
    expect(uwsRoutes.some((r) => r.method === 'POST' && r.path === '/echo')).toBe(true);
    expect(uwsRoutes.some((r) => r.method === 'POST' && r.path === '/async-echo')).toBe(true);

    const handle = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 16,
      fetch: (req) => app.fetch(req),
      uwsRoutes
    }, m.mockModule);

    try {
      // Single-chunk rawText
      const r1 = m.makeRes();
      m.routes.post['/sum']!(r1, m.makeReq('POST', '/sum', 'a=10', [['host', 'localhost']]));
      r1._pushData(Buffer.from('32'), true);
      expect(r1._result().body).toBe('sum:42');

      // Multi-chunk rawBytes
      const r2 = m.makeRes();
      m.routes.post['/echo']!(r2, m.makeReq('POST', '/echo', '', [['host', 'localhost']]));
      r2._pushData(Buffer.from('hel'), false);
      r2._pushData(Buffer.from('lo!'), true);
      expect(r2._result().body).toBe('hello!');
      expect(r2._result().headerMap['content-type']).toBe('application/octet-stream');

      // 413 Payload Too Large enforcement
      const r3 = m.makeRes();
      m.routes.post['/echo']!(r3, m.makeReq('POST', '/echo', '', [['host', 'localhost']]));
      r3._pushData(Buffer.from('x'.repeat(17)), true);
      expect(r3._result().status).toContain('413');

      // Async UAF safety: caller overwrites source ArrayBuffer immediately after onData
      const r4 = m.makeRes();
      m.routes.post['/async-echo']!(r4, m.makeReq('POST', '/async-echo', '', [['host', 'localhost']]));
      const src = Buffer.from([1, 2, 3, 4]);
      const ab = src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength);
      let dataCb: Function | null = null;
      const r4Alt = m.makeRes();
      r4Alt.onData = (cb: Function) => { dataCb = cb; return r4Alt; };
      m.routes.post['/async-echo']!(r4Alt, m.makeReq('POST', '/async-echo', '', [['host', 'localhost']]));
      dataCb!(ab, true);
      new Uint8Array(ab).fill(0);
      await new Promise((r) => setTimeout(r, 25));
      expect(Array.from(r4Alt._result().bodyBuf)).toEqual([1, 2, 3, 4]);
    } finally {
      handle.stop(true);
    }
  });

  it('Tier-1 compress() compresses JSON directly on uWS and skips when Accept-Encoding is absent or below minSize', () => {
    const m = makeMockUws(true);
    const app = new BareJS();
    app.get('/json', compress({ encodings: ['gzip'], level: 1, minSize: 32 }), () => ({
      message: 'hello world '.repeat(20)
    }));
    app.get('/tiny', compress({ encodings: ['gzip'], level: 1, minSize: 1024 }), () => ({ ok: true }));

    const uwsRoutes = buildUwsRoutes(app as any)!;
    expect(uwsRoutes.some((r) => r.path === '/json' && typeof r.compressRaw === 'function')).toBe(true);

    const handle = serveUws({
      port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1024,
      fetch: (req) => app.fetch(req),
      uwsRoutes
    }, m.mockModule);

    try {
      // Compressed
      const rGzip = m.makeRes();
      m.routes.get['/json']!(rGzip, m.makeReq('GET', '/json', '', [['host', 'localhost'], ['accept-encoding', 'gzip']]));
      expect(rGzip._result().headerMap['content-encoding']).toBe('gzip');
      expect(rGzip._result().headerMap['vary']).toBe('Accept-Encoding');
      const inflated = Buffer.from(Bun.gunzipSync(rGzip._result().bodyBuf)).toString('utf8');
      expect(JSON.parse(inflated).message).toBe('hello world '.repeat(20));

      // No Accept-Encoding
      const rPlain = m.makeRes();
      m.routes.get['/json']!(rPlain, m.makeReq('GET', '/json', '', [['host', 'localhost']]));
      expect(rPlain._result().headerMap['content-encoding']).toBeUndefined();
      expect(JSON.parse(rPlain._result().body).message).toBe('hello world '.repeat(20));

      // Below minSize
      const rTiny = m.makeRes();
      m.routes.get['/tiny']!(rTiny, m.makeReq('GET', '/tiny', '', [['host', 'localhost'], ['accept-encoding', 'gzip']]));
      expect(rTiny._result().headerMap['content-encoding']).toBeUndefined();
      expect(JSON.parse(rTiny._result().body)).toEqual({ ok: true });
    } finally {
      handle.stop(true);
    }
  });

  it('Context bytes(), rawBytes(), and rawText() work identically on Web-Standard runtime', async () => {
    const app = new BareJS();
    app.post('/echo-bytes', async (ctx) => {
      const b = await ctx.rawBytes(64);
      return ctx.bytes(b, 'application/x-custom', 201);
    });
    app.post('/echo-text', async (ctx) => {
      const t = await ctx.rawText(64);
      return ctx.text(`got:${t}`);
    });

    const r1 = await app.fetch(new Request('http://localhost/echo-bytes', {
      method: 'POST',
      body: new Uint8Array([9, 8, 7])
    }));
    expect(r1.status).toBe(201);
    expect(r1.headers.get('content-type')).toBe('application/x-custom');
    expect(Array.from(new Uint8Array(await r1.arrayBuffer()))).toEqual([9, 8, 7]);

    const r2 = await app.fetch(new Request('http://localhost/echo-text', {
      method: 'POST',
      body: 'barejs-fast'
    }));
    expect(await r2.text()).toBe('got:barejs-fast');

    const r3 = await app.fetch(new Request('http://localhost/echo-text', {
      method: 'POST',
      body: 'x'.repeat(65)
    }));
    expect(r3.status).toBe(413);
  });

  it('bunDriver.serve forwards idleTimeout, http2, and http3 options to Bun.serve', () => {
    const origServe = Bun.serve;
    let captured: any = null;
    (Bun as any).serve = (opts: any) => {
      captured = opts;
      return { port: 4321, stop: () => {} };
    };
    try {
      const h = bunDriver.serve({
        port: 0,
        hostname: '127.0.0.1',
        reusePort: false,
        maxRequestBodySize: 1024,
        idleTimeout: 120,
        http2: true,
        http3: true,
        fetch: () => new Response('ok')
      });
      expect(captured.idleTimeout).toBe(120);
      expect(captured.http2).toBe(true);
      expect(captured.http3).toBe(true);
      h.stop(true);
    } finally {
      (Bun as any).serve = origServe;
    }
  });
});
