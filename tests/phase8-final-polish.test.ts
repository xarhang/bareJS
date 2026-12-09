import { describe, it, expect } from 'bun:test';
import { z } from 'zod';
import { BareJS } from '../src/core/bare';
import { Context } from '../src/core/context';
import { Fragment, Suspense, jsx, renderToString, renderToReadableStream, htmlResponse } from '../src/utils/jsx';
import { generateOpenAPISpec } from '../src/utils/openapi';
import { mcp } from '../src/utils/mcp';

describe('Phase 8: Final Production Quality Polish (JSX, Multipart, OpenAPI, MCP)', () => {
  describe('1. jsx.ts Fragment, Suspense Direct Calls, dangerouslySetInnerHTML, htmlResponse & Stream Error', () => {
    it('renders Fragment(), Suspense(), dangerouslySetInnerHTML, htmlResponse(), and propagates stream errors', async () => {
      const frag = Fragment({ children: [jsx('span', { children: 'a' }), jsx('span', { children: 'b' })] });
      expect(await renderToString(frag)).toBe('<span>a</span><span>b</span>');

      const susp = Suspense({
        fallback: jsx('p', { children: 'loading' }),
        children: jsx('div', { dangerouslySetInnerHTML: { __html: '<b>raw</b>' } })
      });
      const res = await htmlResponse(susp, 201, { 'X-JSX': '1' });
      expect(res.status).toBe(201);
      expect(res.headers.get('x-jsx')).toBe('1');
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(await res.text()).toBe('<div><b>raw</b></div>');

      // Throwing async component propagates stream error cleanly
      const Boom = async () => { throw new Error('jsx-boom'); };
      const errStream = renderToReadableStream(jsx(Boom, {}));
      await expect(new Response(errStream).text()).rejects.toThrow('jsx-boom');
    });
  });

  describe('2. multipart.ts Streaming Error & Unconsumed Stream Skip Branches', () => {
    it('enforces maxFieldSize, maxFiles, allowedTypes, unconsumed file stream skip, and malformed stream EOF', async () => {
      const boundary = 'PolBoundary77';
      const mkReq = (body: string, ct = `multipart/form-data; boundary=${boundary}`) => {
        const ctx = new Context();
        ctx.reset(new Request('http://localhost/up', { method: 'POST', headers: { 'content-type': ct }, body }));
        return ctx;
      };

      // Non-multipart content-type -> 400
      await expect((async () => {
        for await (const _ of mkReq('x', 'text/plain').uploadStream()) { /* drain */ }
      })()).rejects.toMatchObject({ status: 400 });

      // Oversized text field -> 413
      const bigFieldBody = `--${boundary}\r\nContent-Disposition: form-data; name="bio"\r\n\r\n${'a'.repeat(50)}\r\n--${boundary}--\r\n`;
      await expect((async () => {
        for await (const _ of mkReq(bigFieldBody).uploadStream({ maxFieldSize: 10 })) { /* drain */ }
      })()).rejects.toMatchObject({ status: 413 });

      // Too many files -> 413
      const twoFiles =
        `--${boundary}\r\nContent-Disposition: form-data; name="f1"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n1\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="f2"; filename="b.txt"\r\nContent-Type: text/plain\r\n\r\n2\r\n` +
        `--${boundary}--\r\n`;
      await expect((async () => {
        for await (const part of mkReq(twoFiles).uploadStream({ maxFiles: 1 })) {
          // Intentionally do NOT consume part.stream -> exercises automatic unconsumed stream skip!
          void part;
        }
      })()).rejects.toMatchObject({ status: 413 });

      // Disallowed MIME type -> 415
      await expect((async () => {
        for await (const _ of mkReq(twoFiles).uploadStream({ allowedTypes: ['image/png'] })) { /* drain */ }
      })()).rejects.toMatchObject({ status: 415 });

      // Unconsumed stream skipped cleanly when maxFiles allows both
      const seenFiles: string[] = [];
      for await (const part of mkReq(twoFiles).uploadStream({ maxFiles: 2 })) {
        if (part.type === 'file') seenFiles.push(part.safeName!);
      }
      expect(seenFiles).toEqual(['a.txt', 'b.txt']);

      // Truncated stream (missing closing boundary) -> 400
      const truncated = `--${boundary}\r\nContent-Disposition: form-data; name="f1"\r\n\r\nno-end`;
      await expect((async () => {
        for await (const _ of mkReq(truncated).uploadStream()) { /* drain */ }
      })()).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('3. openapi.ts Zod Constraints & Standard Schema JSON Schema Extraction', () => {
    it('extracts Zod string/number checks, function __schema wrapper, and Standard Schema v1 jsonSchema.input', () => {
      const zodBody = z.object({
        email: z.string().min(5).max(100).email(),
        id: z.string().uuid(),
        age: z.number().int().min(18).max(120),
        score: z.number().gt(0).lt(100)
      });

      const stdWithJsonSchema = {
        '~standard': {
          version: 1,
          vendor: 'custom',
          validate: (v: any) => ({ value: v }),
          jsonSchema: {
            input: () => ({ type: 'object', properties: { custom: { type: 'string' } } })
          }
        }
      };

      const fnValidator = Object.assign(() => {}, {
        __schema: { type: 'object', properties: { wrapped: { type: 'boolean' } } }
      });

      const app = new BareJS();
      app.post('/zod', { body: zodBody }, () => ({ ok: true }));
      app.post('/std', { body: stdWithJsonSchema as any }, () => ({ ok: true }));
      app.post('/fn', { body: fnValidator as any }, () => ({ ok: true }));

      const spec = generateOpenAPISpec(app.routes);

      const zodProps = (spec.paths as any)['/zod'].post.requestBody.content['application/json'].schema.properties;
      expect(zodProps.email).toMatchObject({ type: 'string', minLength: 5, maxLength: 100, format: 'email' });
      expect(zodProps.id).toMatchObject({ type: 'string', format: 'uuid' });
      expect(zodProps.age).toMatchObject({ type: 'integer', minimum: 18, maximum: 120 });
      expect(zodProps.score).toMatchObject({ type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100 });

      const stdProps = (spec.paths as any)['/std'].post.requestBody.content['application/json'].schema.properties;
      expect(stdProps.custom).toEqual({ type: 'string' });

      const fnProps = (spec.paths as any)['/fn'].post.requestBody.content['application/json'].schema.properties;
      expect(fnProps.wrapped).toEqual({ type: 'boolean' });
    });
  });

  describe('4. mcp.ts Ping, Notifications, Unknown Tool, Duplicate Names & Throwing Custom Tool', () => {
    it('handles ping, notifications/initialized (202), invalid JSON-RPC (400), unknown tool (-32602), and custom tool error', async () => {
      const app = new BareJS();
      app.get('/items/:id', (ctx) => ctx.json({ id: ctx.params.id }));
      app.post('/items', (ctx) => ctx.json({ created: true }));
      app.use(
        mcp({
          endpoint: '/mcp',
          tools: [
            {
              name: 'boom_tool',
              description: 'Always throws',
              handler: async () => { throw new Error('tool exploded'); }
            }
          ]
        })
      );

      const postRpc = (body: any) =>
        app.fetch(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: typeof body === 'string' ? body : JSON.stringify(body)
          })
        );

      // Invalid JSON-RPC envelope -> 400 (-32600)
      const rBad = await postRpc({ jsonrpc: '1.0', method: 'ping' });
      expect(rBad.status).toBe(400);
      expect((await rBad.json()).error.code).toBe(-32600);

      // notifications/initialized -> 202
      const rNotif = await postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(rNotif.status).toBe(202);

      // ping -> 200 {}
      const rPing = await postRpc({ jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(rPing.status).toBe(200);
      expect((await rPing.json()).result).toEqual({});

      // Unknown tool -> -32602
      const rUnk = await postRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
      expect((await rUnk.json()).error.code).toBe(-32602);

      // Throwing custom tool -> isError: true
      const rBoom = await postRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'boom_tool', arguments: {} } });
      const boomJson = await rBoom.json();
      expect(boomJson.result.isError).toBe(true);
      expect(boomJson.result.content[0].text).toContain('tool exploded');
    });
  });
});
