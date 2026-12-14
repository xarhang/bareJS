import { describe, it, expect } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { mcp } from '../src/utils/mcp';
import { createMemory, storeMemoryDriver } from '../src/utils/memory';
import { memoryStore } from '../src/utils/store';
import { createAgent, openaiModel, toolsFromMcp, type AgentModel } from '../src/utils/agent';

describe('Phase 11: AI-Native Security Audit (MCP OAuth 2.1, Agent Memory, Agent Loop)', () => {
  describe('1. barejs/mcp OAuth 2.1 & tools/call Hardening', () => {
    it('rejects empty/whitespace sub, oversized Bearer tokens (>16KB), deduplicates scopes, and sanitizes tool args', async () => {
      let receivedArgs: Record<string, any> | null = null;
      const app = new BareJS().use(
        mcp({
          auth: {
            resource: 'https://api.example.com/mcp',
            authorizationServers: ['https://auth.example.com'],
            requiredScopes: ['mcp:read'],
            toolScopes: { admin_op: ['mcp:read', 'mcp:write'] },
            verifyToken: (tok) => {
              if (tok === 'empty-sub') return { sub: '   ', scopes: ['mcp:read'] };
              if (tok === 'reader') return { sub: 'u1', scopes: ['mcp:read'] };
              return null;
            }
          },
          tools: [
            {
              name: 'admin_op',
              description: 'Admin op',
              inputSchema: { type: 'object', properties: {} },
              handler: () => 'ok'
            },
            {
              name: 'echo_args',
              description: 'Echo args',
              inputSchema: { type: 'object', properties: {} },
              handler: (args) => {
                receivedArgs = args;
                return args;
              }
            },
            {
              name: 'boom_tool',
              description: 'Throws',
              inputSchema: { type: 'object', properties: {} },
              handler: () => {
                throw new Error('SECRET_SQL_STACK');
              }
            }
          ]
        })
      );

      // Whitespace-only sub -> 401
      const emptySub = await app.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer empty-sub' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
        })
      );
      expect(emptySub.status).toBe(401);

      // Oversized Bearer token (>16KB) -> 401 without calling verifier
      const hugeTok = await app.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${'a'.repeat(20_000)}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })
        })
      );
      expect(hugeTok.status).toBe(401);

      // Deduplicated WWW-Authenticate scopes (mcp:read appears once, not twice)
      const noWrite = await app.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer reader' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'admin_op', arguments: {} } })
        })
      );
      expect(noWrite.status).toBe(403);
      expect(noWrite.headers.get('www-authenticate')).toContain('scope="mcp:read mcp:write"');

      // Prototype-key sanitization on tools/call arguments
      const polluted = '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"echo_args","arguments":{"safe":1,"__proto__":{"polluted":true},"nested":{"constructor":"bad","ok":true}}}}';
      const callRes = await app.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer reader' },
          body: polluted
        })
      );
      expect(callRes.status).toBe(200);
      expect(Object.hasOwn(receivedArgs!, '__proto__')).toBe(false);
      expect(Object.hasOwn(receivedArgs!.nested, 'constructor')).toBe(false);
      expect(receivedArgs!.safe).toBe(1);
      expect(({} as any).polluted).toBeUndefined();

      // Custom tool error masking in NODE_ENV=production
      const prevEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        const boom = await (
          await app.fetch(
            new Request('http://localhost/mcp', {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer reader' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'boom_tool', arguments: {} } })
            })
          )
        ).json() as any;
        expect(boom.result.isError).toBe(true);
        expect(boom.result.content[0].text).toBe('Tool execution failed');
      } finally {
        if (prevEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevEnv;
      }
    });
  });

  describe('2. barejs/memory Hardening (NaN Limit, Huge Query DoS, Metadata Sanitization, TTL Index Pruning)', () => {
    it('handles NaN limit, caps huge CJK/Lao queries, strips prototype keys in metadata, and prunes expired TTL index IDs', async () => {
      const store = memoryStore();
      const mem = createMemory({ driver: storeMemoryDriver(store) });
      const scope = { tenantId: 'acme', userId: 'alice' };

      const badMeta = JSON.parse('{"ok":true,"__proto__":{"polluted":true},"constructor":"x"}');
      const saved = await mem.save(scope, { content: 'Alice loves Lao coffee ກາເຟລາວ', metadata: badMeta, ttlMs: 30 });
      expect(Object.hasOwn(saved.metadata!, '__proto__')).toBe(false);
      expect(Object.hasOwn(saved.metadata!, 'constructor')).toBe(false);
      expect(({} as any).polluted).toBeUndefined();

      // NaN limit must fall back to default, NOT return []
      const hits = await mem.search(scope, 'coffee', { limit: Number.NaN });
      expect(hits.length).toBe(1);
      const listed = await mem.list(scope, { limit: Number.NaN });
      expect(listed.length).toBe(1);

      // Huge 50,000-char Lao query capped at 4096 chars completes quickly
      const t0 = performance.now();
      await mem.search(scope, 'ກາເຟລາວ '.repeat(7000));
      expect(performance.now() - t0).toBeLessThan(500);

      // Wait for TTL expiry and verify storeMemoryDriver.list() prunes stale index ID
      await new Promise((r) => setTimeout(r, 50));
      const afterExpiry = await mem.list(scope);
      expect(afterExpiry.length).toBe(0);
      const idx = await store.get<string[]>('mem:acme:alice:default:idx');
      expect(idx).toEqual([]);
    });
  });

  describe('3. barejs/agent Hardening (maxToolCallsPerStep, Mid-Loop Abort, Prototype Sanitization, Vercel Usage, MCP Signal)', () => {
    it('caps tool calls per step, stops remaining tools on AbortSignal, sanitizes LLM args, and emits Vercel finish usage', async () => {
      const executed: string[] = [];
      const ac = new AbortController();

      const model: AgentModel = {
        async generate() {
          return {
            text: '',
            toolCalls: [
              { id: '1', name: 'step_tool', arguments: { idx: 1 } },
              { id: '2', name: 'step_tool', arguments: { idx: 2 } },
              { id: '3', name: 'step_tool', arguments: { idx: 3 } }
            ],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
          };
        }
      };

      // Mid-step abort stops tool #2 and #3 from running
      const agent = createAgent({
        model,
        maxSteps: 1,
        maxToolCallsPerStep: 2,
        tools: [
          {
            name: 'step_tool',
            description: 'step',
            inputSchema: { type: 'object', properties: {} },
            execute: (a) => {
              executed.push(String(a.idx));
              if (a.idx === 1) ac.abort();
              return 'ok';
            }
          }
        ]
      });

      const res = await agent.run('go', { signal: ac.signal });
      expect(res.stopReason).toBe('cancelled');
      expect(executed).toEqual(['1']);

      // openaiModel parseArgs strips prototype pollution from LLM tool call JSON
      const oa = openaiModel({
        apiKey: 'k',
        model: 'gpt-4o',
        fetchImpl: (async () =>
          Response.json({
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc1',
                      type: 'function',
                      function: {
                        name: 't',
                        arguments: '{"x":1,"__proto__":{"polluted":true},"constructor":"bad"}'
                      }
                    }
                  ]
                }
              }
            ],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
          })) as any
      });
      const parsed = await oa.generate({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
      expect(Object.hasOwn(parsed.toolCalls[0]!.arguments, '__proto__')).toBe(false);
      expect(Object.hasOwn(parsed.toolCalls[0]!.arguments, 'constructor')).toBe(false);
      expect(parsed.toolCalls[0]!.arguments.x).toBe(1);

      // agent.stream({ format: 'vercel' }) emits usage in d: finish frame
      const simpleAgent = createAgent({
        model: {
          async generate() {
            return { text: 'Done', toolCalls: [], usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 } };
          }
        }
      });
      const vBody = await simpleAgent.stream('hi', { format: 'vercel' }).text();
      expect(vBody).toContain('0:"Done"\n');
      expect(vBody).toContain('d:{"finishReason":"stop","usage":{"promptTokens":7,"completionTokens":3,"totalTokens":10}}\n');

      // toolsFromMcp forwards per-call ctx.signal to fetchImpl
      let seenSignal: AbortSignal | undefined;
      const mcpTools = await toolsFromMcp('http://mcp.test/mcp', {
        fetchImpl: (async (_u: any, init: any) => {
          const body = JSON.parse(String(init.body));
          if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { capabilities: {} } });
          if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
          if (body.method === 'tools/list') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'slow', description: 'slow' }] } });
          }
          seenSignal = init.signal;
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } });
        }) as any
      });
      const callAc = new AbortController();
      await mcpTools[0]!.execute({}, { signal: callAc.signal, context: {} });
      expect(seenSignal).toBe(callAc.signal);
    });
  });
});
