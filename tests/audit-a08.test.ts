import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { BareJS } from '../src/index';
import { serveUws } from '../src/runtime/uws';
import { createAgent, toolsFromMcp, type AgentTool } from '../src/utils/agent';
import { parseOpenAISSE } from '../src/utils/ai';
import { mcp } from '../src/utils/mcp';
import { createOtlpExporter } from '../src/utils/otel';
import { sendWebhook, signWebhookPayload, verifyWebhook } from '../src/utils/webhooks';

const enc = new TextEncoder();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const callTool = (name: string, init: RequestInit = {}) =>
  new Request('http://localhost/mcp', {
    method: 'POST',
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as any) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })
  });

/** A stream of `head`, then `n` small chunks without a newline, then `tail`. */
const longLine = (head: string, n: number, tail: string) => {
  let i = -1;
  const chunk = enc.encode('a'.repeat(64));
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i++ < 0) c.enqueue(enc.encode(head));
      else if (i <= n) c.enqueue(chunk);
      else { c.enqueue(enc.encode(tail)); c.close(); }
    }
  });
};

describe('webhooks', () => {
  it('settles when the receiver answers 101 Switching Protocols', async () => {
    const server = net.createServer((s) => {
      s.on('error', () => {});
      s.once('data', () => s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const lookup = spyOn(dns, 'lookup').mockImplementation((async () => [{ address: '93.184.215.14', family: 4 }]) as any);
    const realRequest = http.request;
    const request = spyOn(http, 'request').mockImplementation(((o: any, cb: any) => realRequest({ ...o, host: '127.0.0.1' }, cb)) as any);
    cleanups.push(() => { server.close(); lookup.mockRestore(); request.mockRestore(); });
    const result = await Promise.race([
      sendWebhook(`http://hook.test:${(server.address() as any).port}/`, {}, { secret: 's', retries: 0, timeoutMs: 300 }),
      wait(2000)
    ]);
    expect(result).toEqual({ ok: false, status: 101, attempts: 1 });
  });

  it('checks the signature over the received bytes', async () => {
    const app = new BareJS().post('/h', verifyWebhook({ secret: 's' }), (ctx: any) => ({ got: ctx.body }));
    const send = async (body: Uint8Array<ArrayBuffer>, header: string) =>
      (await app.fetch(new Request('http://localhost/h', { method: 'POST', headers: { 'x-bare-signature': header }, body }))).status;
    const { header } = await signWebhookPayload('{"a":"\ufffd"}', 's');
    expect(await send(enc.encode('{"a":"\ufffd"}') as any, header)).toBe(200);
    expect(await send(enc.encode('\ufeff{"a":"\ufffd"}') as any, header)).toBe(401);
    expect(await send(new Uint8Array([...enc.encode('{"a":"'), 0xff, ...enc.encode('"}')]), header)).toBe(401);
  });
});

describe('mcp tools/call', () => {
  for (const trust of [true, ['10.0.0.0/8']] as const) {
    it(`gives the route the real client IP behind a proxy (${JSON.stringify(trust)})`, async () => {
      const app = new BareJS().trustProxy(trust as any).get('/ip', (ctx: any) => ctx.text(ctx.ip)).use(mcp());
      const res: any = await (await (app as any).fetch(callTool('get_ip', { headers: { 'x-forwarded-for': '203.0.113.9' } }), '10.0.0.1')).json();
      expect(res.result.content[0].text).toBe('203.0.113.9');
    });
  }

  it('does not let a client choose its IP when no proxy is trusted', async () => {
    const app = new BareJS().get('/ip', (ctx: any) => ctx.text(`${ctx.ip} ${ctx.req.headers.get('x-forwarded-for')}`)).use(mcp());
    const res: any = await (await (app as any).fetch(callTool('get_ip', { headers: { 'x-forwarded-for': '10.0.0.9' } }), '203.0.113.9')).json();
    expect(res.result.content[0].text).toBe('203.0.113.9 null');
  });

  it('stops a streaming route when the MCP client disconnects', async () => {
    let live = 0;
    const app = new BareJS()
      .get('/events', () => {
        let timer: any;
        return new Response(new ReadableStream({
          start(c) { live++; timer = setInterval(() => c.enqueue(enc.encode('data: x\n\n')), 5); },
          cancel() { clearInterval(timer); live--; }
        }));
      })
      .use(mcp());
    const ac = new AbortController();
    void Promise.resolve(app.fetch(callTool('get_events', { signal: ac.signal }))).catch(() => {});
    await wait(50);
    expect(live).toBe(1);
    ac.abort();
    await wait(50);
    expect(live).toBe(0);
  });

  it('stops a streaming route when the socket of the MCP client closes', async () => {
    let live = 0;
    const app = new BareJS()
      .get('/events', () => {
        let timer: any;
        return new Response(new ReadableStream({
          start(c) { live++; timer = setInterval(() => c.enqueue(enc.encode('data: x\n\n')), 5); },
          cancel() { clearInterval(timer); live--; }
        }));
      })
      .use(mcp());
    const server: any = app.listen(0, '127.0.0.1');
    cleanups.push(() => { void server.stop(true); });
    while (!(server.port > 0)) await wait(5);
    const body = await callTool('get_events').text();
    const sockets = Array.from({ length: 5 }, () => {
      const s = net.connect(server.port, '127.0.0.1', () => {
        s.write(`POST /mcp HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      });
      s.on('error', () => {});
      return s;
    });
    for (let i = 0; i < 100 && live < 5; i++) await wait(10);
    expect(live).toBe(5);
    for (const s of sockets) s.destroy();
    for (let i = 0; i < 50 && live > 0; i++) await wait(10);
    expect(live).toBe(0);
  });

  it('stops a streaming route when the MCP client disconnects from uWebSockets.js', async () => {
    let live = 0;
    const app = new BareJS()
      .get('/events', () => {
        let timer: any;
        return new Response(new ReadableStream({
          start(c) { live++; timer = setInterval(() => c.enqueue(enc.encode('data: x\n\n')), 5); },
          cancel() { clearInterval(timer); live--; }
        }));
      })
      .use(mcp());
    let fallback!: (res: any, req: any) => void;
    const uws: any = { ws() {}, any: (_p: string, h: any) => { fallback = h; }, listen: (_h: string, _p: number, cb: (t: any) => void) => cb({}) };
    for (const m of ['get', 'head', 'del', 'options', 'post', 'put', 'patch']) uws[m] = () => {};
    serveUws(
      { port: 0, hostname: '127.0.0.1', reusePort: false, maxRequestBodySize: 1 << 20, fetch: (r: Request, ip: any) => app.fetch(r, ip) } as any,
      { DISABLED: 0, App: () => uws, us_socket_local_port: () => 1, us_listen_socket_close() {} } as any
    );
    const body = await callTool('get_events').arrayBuffer();
    const headers: [string, string][] = [['host', 'x'], ['content-type', 'application/json'], ['content-length', String(body.byteLength)]];
    let abort!: () => void;
    let onData!: (chunk: ArrayBuffer, last: boolean) => void;
    fallback({
      cork: (fn: () => void) => fn(), writeStatus() {}, writeHeader() {}, write: () => true, end() {}, close() {}, onWritable() {},
      onAborted: (cb: () => void) => { abort = cb; },
      onData: (cb: any) => { onData = cb; },
      getRemoteAddressAsText: () => enc.encode('192.0.2.1').buffer
    }, {
      getMethod: () => 'post', getUrl: () => '/mcp', getQuery: () => '', getParameter: () => '',
      getHeader: (k: string) => headers.find(([n]) => n === k)?.[1] ?? '',
      forEach: (cb: (k: string, v: string) => void) => headers.forEach(([k, v]) => cb(k, v))
    });
    onData(body, true);
    await wait(50);
    expect(live).toBe(1);
    abort();
    await wait(50);
    expect(live).toBe(0);
  });

  it('stops reading a response that never ends', async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    const app = new BareJS()
      .get('/endless', () => new Response(new ReadableStream({ pull(c) { c.enqueue(chunk); }, cancel() { cancelled = true; } })))
      .use(mcp());
    const res: any = await (await app.fetch(callTool('get_endless'))).json();
    expect(res.result).toEqual({ content: [{ type: 'text', text: 'Tool response is too large' }], isError: true });
    expect(cancelled).toBe(true);
  });
});

describe('agent', () => {
  const tool = (name: string, execute: AgentTool['execute'] = () => 'ok'): AgentTool =>
    ({ name, description: '', inputSchema: { type: 'object' }, execute });

  it('refuses two tools with the same name', () => {
    expect(() => createAgent({ model: {} as any, tools: [tool('pay'), tool('pay')] })).toThrow('Two tools are named "pay"');
  });

  it('hides tool error text from the client in production, not from the model', async () => {
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    cleanups.push(() => { process.env.NODE_ENV = env; });
    for (const format of ['sse', 'vercel'] as const) {
      let seen = '';
      const agent = createAgent({
        model: {
          generate: async ({ messages }) => {
            const last = messages[messages.length - 1]!;
            if (last.role !== 'tool') return { text: '', toolCalls: [{ id: '1', name: 'db', arguments: {} }] };
            seen = last.content;
            return { text: 'done', toolCalls: [] };
          }
        },
        tools: [tool('db', () => { throw new Error('postgres://user:hunter2@db failed'); })]
      });
      const out = await agent.stream('x', { format }).text();
      expect(out).not.toContain('hunter2');
      expect(out).toContain('Tool execution failed');
      expect(seen).toContain('hunter2');
    }
  });

  it('parses a long model line in many chunks in linear time', async () => {
    const n = 40_000;
    const t = performance.now();
    let size = 0;
    for await (const c of parseOpenAISSE(longLine('data: {"choices":[{"delta":{"content":"', n, '"}}]}\n\n'))) size += c.text!.length;
    expect(performance.now() - t).toBeLessThan(1500);
    expect(size).toBe(n * 64);
  }, 60_000);

  it('parses a long line of a remote MCP server in linear time, and bounds it', async () => {
    const remote = async (n: number) => {
      const fetchImpl = (async (_u: any, init: any) => {
        const { id, method } = JSON.parse(init.body);
        if (method !== 'tools/list') return Response.json({ jsonrpc: '2.0', id, result: {} });
        return new Response(longLine(`data: {"id":${id},"result":{"tools":[],"x":"`, n, '"}}\n\n'), { headers: { 'content-type': 'text/event-stream' } });
      }) as any;
      const t = performance.now();
      await toolsFromMcp('http://x/', { fetchImpl });
      return performance.now() - t;
    };
    expect(await remote(32_000)).toBeLessThan(1500);
    await expect(remote(300_000)).rejects.toThrow('larger than');
  }, 60_000);
});

describe('otel', () => {
  const span = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceparent: '', method: 'GET', path: '/x', status: 200, durationMs: 1 };

  it('bounds exports and memory while the collector hangs, then recovers', async () => {
    const release: Array<() => void> = [];
    let signal: AbortSignal | undefined;
    let sent = 0;
    const errors: string[] = [];
    const exporter = createOtlpExporter({
      url: 'http://collector/',
      flushIntervalMs: 0,
      onError: (e: any) => { errors.push(e.message); throw e; },
      fetchImpl: ((_u: any, init: any) => {
        signal = init.signal;
        sent += JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans.length;
        return new Promise((r) => release.push(() => r(new Response())));
      }) as any
    });
    for (let i = 0; i < 10_000; i++) exporter.record(span);
    expect(release.length).toBe(4);
    expect(exporter.buffered).toBe(2048);
    expect(signal).toBeInstanceOf(AbortSignal);
    while (release.length) { release.pop()!(); await wait(5); }
    expect(sent).toBe(4 * 32 + 2048);
    expect(exporter.buffered).toBe(0);
    expect(errors[0]).toContain(`Dropped ${10_000 - 4 * 32 - 2048} spans`);
  });
});
