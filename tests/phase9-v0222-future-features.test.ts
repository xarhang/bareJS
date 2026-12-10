import { describe, it, expect } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { BareJS } from '../src/core/bare';
import { bareRpc, bareClient, bareTransformer } from '../src/client/index';
import { aiDataStream } from '../src/utils/ai';
import { mcp } from '../src/utils/mcp';

const REPO_ROOT = resolve(process.cwd());

describe('Phase 9: v0.2.22 Future Features & Security Hardening', () => {
  describe('1. barejs/client Browser-Only Subpath', () => {
    it('supports bareRpc, bareClient, and bareTransformer cleanly without server imports', async () => {
      const app = new BareJS()
        .get('/users/:id', (ctx) => ({ id: ctx.params.id, createdAt: new Date('2026-01-01T00:00:00.000Z') }))
        .post('/echo', async (ctx) => ({ echoed: await ctx.req.json() }));

      const rpc = bareRpc<typeof app>(app, { transformer: bareTransformer });
      const res = await rpc.users({ id: '42' }).get();
      expect(res.status).toBe(200);
      expect((res.data as any).id).toBe('42');

      const client = bareClient<typeof app>(app);
      const echoData = await client.post('/echo', { body: { ok: true } });
      expect((echoData as any).echoed).toEqual({ ok: true });
      const safeRes = await client.safe.post('/echo', { body: { safe: true } });
      expect(safeRes.status).toBe(200);
      expect((safeRes.data as any).echoed).toEqual({ safe: true });
    });

    it('dist/client.js contains 0 node:* imports, 0 validator imports, and stays under 8 KB gzipped', () => {
      const clientDist = join(REPO_ROOT, 'dist', 'client.js');
      if (!existsSync(clientDist)) return; // Skipped only if dist/ not built yet
      const src = readFileSync(clientDist, 'utf8');
      expect(/from\s*["']node:/.test(src)).toBe(false);
      expect(/from\s*["'](?:zod|@sinclair\/typebox)["']/.test(src)).toBe(false);
      const gzSize = gzipSync(Buffer.from(src, 'utf8')).byteLength;
      expect(gzSize).toBeLessThan(8192);
    });
  });

  describe('2. barejs/ai — aiDataStream (Vercel AI SDK Data Stream Protocol v1)', () => {
    it('emits all protocol frames (0, 2, 3, 9, a, d) with x-vercel-ai-data-stream: v1 header', async () => {
      const res = aiDataStream((emit) => {
        emit.text('Hello ');
        emit.text('World');
        emit.data({ step: 1 });
        emit.toolCall({ toolCallId: 'tc_1', toolName: 'getWeather', args: { city: 'Vientiane' } });
        emit.toolResult({ toolCallId: 'tc_1', result: { tempC: 31 } });
        emit.error('non-fatal warning');
        emit.finish({ finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } });
        // Post-finish calls must be ignored safely
        emit.text('should-be-ignored');
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('x-vercel-ai-data-stream')).toBe('v1');
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');

      const lines = (await res.text()).trim().split('\n');
      expect(lines).toEqual([
        '0:"Hello "',
        '0:"World"',
        '2:[{"step":1}]',
        '9:{"toolCallId":"tc_1","toolName":"getWeather","args":{"city":"Vientiane"}}',
        'a:{"toolCallId":"tc_1","result":{"tempC":31}}',
        '3:"non-fatal warning"',
        'd:{"finishReason":"stop","usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15}}'
      ]);
    });

    it('auto-emits finish frame when producer completes without calling finish()', async () => {
      const res = aiDataStream((emit) => {
        emit.text('auto');
      });
      const lines = (await res.text()).trim().split('\n');
      expect(lines).toEqual(['0:"auto"', 'd:{"finishReason":"stop"}']);
    });

    it('prevents protocol frame injection by JSON-escaping newlines in text deltas', async () => {
      const res = aiDataStream((emit) => {
        emit.text('safe\n3:"INJECTED_ERROR"\n0:"spoofed"');
      });
      const lines = (await res.text()).trim().split('\n');
      expect(lines.length).toBe(2);
      expect(lines[0]).toBe('0:"safe\\n3:\\"INJECTED_ERROR\\"\\n0:\\"spoofed\\""');
      expect(lines[1]).toBe('d:{"finishReason":"stop"}');
    });

    it('aborts emit.signal immediately when client cancels the stream', async () => {
      let capturedSignal: AbortSignal | null = null;
      let finishTimer: ReturnType<typeof setTimeout> | undefined;

      const res = aiDataStream(async (emit) => {
        capturedSignal = emit.signal;
        emit.text('chunk-1');
        await new Promise<void>((resolveWait) => {
          const done = () => resolveWait();
          emit.signal.addEventListener('abort', done, { once: true });
          finishTimer = setTimeout(done, 200);
        });
      });

      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.cancel();
      if (finishTimer) clearTimeout(finishTimer);
      expect(capturedSignal).not.toBeNull();
      expect(capturedSignal!.aborted).toBe(true);
    });

    it('masks internal error messages when NODE_ENV=production and preserves them in dev', async () => {
      const prevEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'development';
        const devRes = aiDataStream(() => {
          throw new Error('SECRET_DB_DSN_LEAK');
        });
        expect(await devRes.text()).toBe('3:"SECRET_DB_DSN_LEAK"\n');

        process.env.NODE_ENV = 'production';
        const prodRes = aiDataStream(() => {
          throw new Error('SECRET_DB_DSN_LEAK');
        });
        const prodBody = await prodRes.text();
        expect(prodBody).toBe('3:"AI stream failed"\n');
        expect(prodBody).not.toContain('SECRET_DB_DSN_LEAK');
      } finally {
        if (prevEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevEnv;
      }
    });
  });

  describe('3. barejs/mcp — Resources & Prompts (MCP Spec 2025-03-26)', () => {
    const rpcCall = (app: BareJS, method: string, params?: any, id = 1) =>
      app.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
        })
      );

    it('advertises capabilities accurately and handles resources/list, resources/read, prompts/list, prompts/get', async () => {
      let receivedPromptArgs: Record<string, string> | null = null;

      const app = new BareJS()
        .get('/ping', () => ({ ok: true }))
        .use(
          mcp({
            name: 'test-mcp',
            version: '0.2.22',
            resources: [
              {
                uri: 'config://app/version',
                name: 'App Version',
                description: 'Current application version',
                mimeType: 'application/json',
                read: () => JSON.stringify({ version: '0.2.22' })
              },
              {
                uri: 'blob://logo',
                name: 'Logo',
                mimeType: 'image/png',
                read: () => ({ blob: 'iVBORw0KGgo=' })
              },
              {
                uri: 'fail://boom',
                name: 'Broken Resource',
                read: () => {
                  throw new Error('INTERNAL_FS_ERROR');
                }
              }
            ],
            prompts: [
              {
                name: 'summarize',
                description: 'Summarize a topic',
                arguments: [{ name: 'topic', description: 'Topic to summarize', required: true }],
                get: (args) => {
                  receivedPromptArgs = args;
                  return [
                    { role: 'user', content: { type: 'text', text: `Summarize: ${args.topic}` } }
                  ];
                }
              },
              {
                name: 'broken_prompt',
                get: () => {
                  throw new Error('INTERNAL_PROMPT_SECRET');
                }
              }
            ]
          })
        );

      // GET discovery
      const disc = await (await app.fetch(new Request('http://localhost/mcp'))).json() as any;
      expect(disc.resourceCount).toBe(3);
      expect(disc.promptCount).toBe(2);

      // initialize capabilities
      const init = await (await rpcCall(app, 'initialize')).json() as any;
      expect(init.result.capabilities).toEqual({ tools: {}, resources: {}, prompts: {} });

      // resources/list
      const resList = await (await rpcCall(app, 'resources/list')).json() as any;
      expect(resList.result.resources.length).toBe(3);
      expect(resList.result.resources[0].uri).toBe('config://app/version');

      // resources/read (string)
      const resRead = await (await rpcCall(app, 'resources/read', { uri: 'config://app/version' })).json() as any;
      expect(resRead.result.contents).toEqual([
        { uri: 'config://app/version', mimeType: 'application/json', text: '{"version":"0.2.22"}' }
      ]);

      // resources/read (blob object)
      const blobRead = await (await rpcCall(app, 'resources/read', { uri: 'blob://logo' })).json() as any;
      expect(blobRead.result.contents).toEqual([
        { uri: 'blob://logo', mimeType: 'image/png', blob: 'iVBORw0KGgo=' }
      ]);

      // resources/read security: unknown URI, path traversal, prototype keys, non-string
      for (const badUri of ['file:///etc/passwd', '../package.json', '__proto__', 'constructor', 'toString', '', 123, null]) {
        const bad = await (await rpcCall(app, 'resources/read', { uri: badUri })).json() as any;
        expect(bad.error?.code).toBe(-32602);
      }

      // prompts/list
      const promptList = await (await rpcCall(app, 'prompts/list')).json() as any;
      expect(promptList.result.prompts.length).toBe(2);
      expect(promptList.result.prompts[0].name).toBe('summarize');

      // prompts/get with prototype pollution attempt in arguments
      const pollutedPayload = '{"jsonrpc":"2.0","id":7,"method":"prompts/get","params":{"name":"summarize","arguments":{"topic":"BareJS","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad"}}}';
      const promptRes = await (
        await app.fetch(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: pollutedPayload
          })
        )
      ).json() as any;
      expect(promptRes.result.messages[0].content.text).toBe('Summarize: BareJS');
      expect(Object.hasOwn(receivedPromptArgs!, '__proto__')).toBe(false);
      expect(Object.hasOwn(receivedPromptArgs!, 'constructor')).toBe(false);
      expect(Object.hasOwn(receivedPromptArgs!, 'prototype')).toBe(false);
      expect(({} as any).polluted).toBeUndefined();

      // prompts/get missing required argument -> -32602
      const missingArg = await (await rpcCall(app, 'prompts/get', { name: 'summarize', arguments: {} })).json() as any;
      expect(missingArg.error?.code).toBe(-32602);

      // prompts/get unknown / non-string -> -32602
      const unknownPrompt = await (await rpcCall(app, 'prompts/get', { name: 'toString' })).json() as any;
      expect(unknownPrompt.error?.code).toBe(-32602);
      const nonStrPrompt = await (await rpcCall(app, 'prompts/get', { name: 99 })).json() as any;
      expect(nonStrPrompt.error?.code).toBe(-32602);

      // Production error masking for -32603 on resources/read & prompts/get
      const prevEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        const prodResErr = await (await rpcCall(app, 'resources/read', { uri: 'fail://boom' })).json() as any;
        expect(prodResErr.error.code).toBe(-32603);
        expect(prodResErr.error.message).toBe('Resource read failed');

        const prodPromptErr = await (await rpcCall(app, 'prompts/get', { name: 'broken_prompt' })).json() as any;
        expect(prodPromptErr.error.code).toBe(-32603);
        expect(prodPromptErr.error.message).toBe('Prompt execution failed');
      } finally {
        if (prevEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevEnv;
      }
    });

    it('omits resources and prompts from initialize capabilities when not configured', async () => {
      const app = new BareJS().use(mcp());
      const init = await (await rpcCall(app, 'initialize')).json() as any;
      expect(init.result.capabilities).toEqual({ tools: {} });
    });
  });

  describe('4. Standard Schema v1 jsonSchema.output Response Projection', () => {
    const makeStandardSchema = (jsonSchema: any, shouldThrow = false) => ({
      '~standard': {
        version: 1,
        vendor: 'custom-standard',
        validate: (value: unknown) => ({ value }),
        ...(jsonSchema !== undefined
          ? {
              jsonSchema: {
                output: () => {
                  if (shouldThrow) throw new Error('unsupported target');
                  return jsonSchema;
                }
              }
            }
          : {})
      }
    });

    it('strips undeclared secret fields for Standard Schema object, nested object, and array responses', async () => {
      const UserStandardSchema = makeStandardSchema({
        type: 'object',
        properties: {
          id: { type: 'number' },
          name: { type: 'string' },
          profile: {
            type: 'object',
            properties: {
              bio: { type: 'string' }
            }
          }
        },
        required: ['id', 'name']
      });

      const UsersArraySchema = makeStandardSchema({
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'number' },
            name: { type: 'string' }
          }
        }
      });

      const app = new BareJS()
        .get('/user', { response: UserStandardSchema }, () => ({
          id: 1,
          name: 'Alice',
          passwordHash: 'bcrypt$secret',
          profile: { bio: 'Engineer', internalNotes: 'TOP_SECRET' }
        }))
        .get('/users', { response: UsersArraySchema }, () => [
          { id: 1, name: 'Alice', secret: 'nope' },
          { id: 2, name: 'Bob', apiKey: 'sk_live_123' }
        ]);

      const userJson = await (await app.fetch(new Request('http://localhost/user'))).json() as any;
      expect(userJson).toEqual({ id: 1, name: 'Alice', profile: { bio: 'Engineer' } });
      expect(userJson.passwordHash).toBeUndefined();
      expect(userJson.profile.internalNotes).toBeUndefined();

      const usersJson = await (await app.fetch(new Request('http://localhost/users'))).json() as any;
      expect(usersJson).toEqual([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' }
      ]);
    });

    it('safely handles malicious JS-injection property names in jsonSchema.output without RCE', async () => {
      const evilKey = 'a"]; globalThis.__rce = true; //';
      const EvilSchema = makeStandardSchema({
        type: 'object',
        properties: {
          [evilKey]: { type: 'string' },
          ok: { type: 'boolean' }
        }
      });

      const app = new BareJS().get('/evil', { response: EvilSchema }, () => ({
        [evilKey]: 'safe-value',
        ok: true,
        secret: 'stripped'
      }));

      const res = await (await app.fetch(new Request('http://localhost/evil'))).json() as any;
      expect((globalThis as any).__rce).toBeUndefined();
      expect(res.ok).toBe(true);
      expect(res[evilKey]).toBe('safe-value');
      expect(res.secret).toBeUndefined();
    });

    it('falls back safely when Standard Schema lacks jsonSchema.output or throws', async () => {
      const NoJsonSchema = makeStandardSchema(undefined);
      const ThrowingJsonSchema = makeStandardSchema({}, true);

      const app = new BareJS()
        .get('/no-js', { response: NoJsonSchema }, () => ({ ok: true }))
        .get('/throw-js', { response: ThrowingJsonSchema }, () => ({ ok: true }));

      expect(await (await app.fetch(new Request('http://localhost/no-js'))).json()).toEqual({ ok: true });
      expect(await (await app.fetch(new Request('http://localhost/throw-js'))).json()).toEqual({ ok: true });
    });
  });

  describe('5. jsr.json Manifest Parity', () => {
    it('exists, maps every package.json subpath, and every target file exists in src/', () => {
      const jsrPath = join(REPO_ROOT, 'jsr.json');
      expect(existsSync(jsrPath)).toBe(true);

      const jsr = JSON.parse(readFileSync(jsrPath, 'utf8'));
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

      expect(jsr.name).toBe('@xarhang/barejs');
      expect(jsr.license).toBe('MIT');

      const pkgExportKeys = Object.keys(pkg.exports).sort();
      const jsrExportKeys = Object.keys(jsr.exports).sort();
      expect(jsrExportKeys).toEqual(pkgExportKeys);

      for (const [, relTarget] of Object.entries<string>(jsr.exports)) {
        expect(existsSync(join(REPO_ROOT, relTarget))).toBe(true);
      }
    });
  });

  describe('6. Adversarial Hardening Regression Tests', () => {
    it('closes aiDataStream cleanly without hanging when a circular object is passed to emit.data()', async () => {
      const circular: any = { a: 1 };
      circular.self = circular;
      const res = aiDataStream((emit) => {
        emit.text('before');
        emit.data(circular);
        emit.text('after-should-not-emit');
      });
      const text = await res.text();
      expect(text).toBe('0:"before"\n');
    });

    it('deduplicates duplicate MCP resource URIs so resources/list matches resources/read', async () => {
      const app = new BareJS().use(
        mcp({
          resources: [
            { uri: 'cfg://a', name: 'Old', read: () => 'old' },
            { uri: 'cfg://a', name: 'New', read: () => 'new' }
          ]
        })
      );
      const list = await (
        await app.fetch(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/list' })
          })
        )
      ).json() as any;
      expect(list.result.resources.length).toBe(1);
      expect(list.result.resources[0].name).toBe('New');
    });

    it('handles cyclic JSON Schema returned by Standard Schema jsonSchema.output without stack overflow', async () => {
      const cyclicSchema: any = { type: 'object', properties: { id: { type: 'number' } } };
      cyclicSchema.properties.parent = cyclicSchema;
      const CyclicStd = {
        '~standard': {
          version: 1,
          vendor: 'cyclic-test',
          validate: (v: unknown) => ({ value: v }),
          jsonSchema: { output: () => cyclicSchema }
        }
      };
      const app = new BareJS().get('/node', { response: CyclicStd }, () => ({
        id: 1,
        secret: 'hidden',
        parent: { id: 2, secret: 'hidden2' }
      }));
      const json = await (await app.fetch(new Request('http://localhost/node'))).json() as any;
      expect(json.id).toBe(1);
      expect(json.secret).toBeUndefined();
      expect(json.parent.id).toBe(2);
      expect(json.parent.secret).toBeUndefined();
    });
  });
});
