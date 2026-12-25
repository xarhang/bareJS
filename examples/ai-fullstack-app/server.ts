/**
 * BareJS Real-World Full-Stack AI-Native Demo
 *
 * Features:
 * - Zero-config Local Demo Mode (no API key required!) + automatic OpenAI/Anthropic switch via env vars
 * - Multilingual Agent Memory (`barejs/memory` with `Intl.Segmenter` BM25 for EN/LA/TH/ZH/JA/VI)
 * - Strict server-resolved tenant/user isolation (never trusts client/LLM scope args)
 * - Vercel AI SDK Data Stream Protocol v1 (`barejs/ai` `aiDataStream` & `barejs/agent` `stream`)
 * - OAuth 2.1 / RFC 9728 Streamable HTTP MCP server (`/mcp` + `/.well-known/oauth-protected-resource`)
 * - Browser-only typed RPC client (`barejs/client`, 3.5 KB gz) served at `/client.js`
 *
 * Run:
 *   bun run examples/ai-fullstack-app/server.ts
 *   # Optional real LLM mode:
 *   OPENAI_API_KEY=sk-... bun run examples/ai-fullstack-app/server.ts
 *   ANTHROPIC_API_KEY=sk-ant-... bun run examples/ai-fullstack-app/server.ts
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BareJS, Type, cors, healthcheck, securityHeaders, tracing, type Context } from '../../src/index';
import { aiDataStream } from '../../src/utils/ai';
import { mcp, getMcpAuth, type McpAuthPrincipal } from '../../src/utils/mcp';
import { createMemory, toAgentTools, toMcpTools, type MemoryScope } from '../../src/utils/memory';
import {
  anthropicModel,
  createAgent,
  openaiModel,
  tokenBudgetInterceptor,
  type AgentModel
} from '../../src/utils/agent';

const EXAMPLE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(EXAMPLE_DIR, '../..');

export const memory = createMemory();

// ---------------------------------------------------------------------------
// Auth helper (Demo Bearer token: "Bearer demo:<tenantId>:<userId>")
// Replace with real JWT/JWKS verification in production.
// ---------------------------------------------------------------------------
function verifyDemoToken(token: string): McpAuthPrincipal | null {
  const parts = token.split(':');
  if (parts.length !== 3 || parts[0] !== 'demo') return null;
  const [, tenantId, userId] = parts;
  if (!tenantId || !userId || !/^[a-z0-9_-]{1,32}$/i.test(tenantId) || !/^[a-z0-9_-]{1,32}$/i.test(userId)) {
    return null;
  }
  return {
    sub: userId,
    tenantId,
    scopes: ['mcp:read', 'mcp:write']
  };
}

function resolveScopeFromRequest(ctx: Pick<Context, 'req'>): MemoryScope | null {
  const auth = ctx.req.headers.get('authorization') ?? '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1]) return null;
  const principal = verifyDemoToken(match[1].trim());
  if (!principal?.tenantId) return null;
  return { tenantId: principal.tenantId, userId: principal.sub };
}

// ---------------------------------------------------------------------------
// AI Mode Detection (Zero-Config Local Demo vs OpenAI vs Anthropic)
// ---------------------------------------------------------------------------
function getAiConfig(): { mode: 'openai' | 'anthropic' | 'local-demo'; modelName: string; model: AgentModel | null } {
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    const modelName = process.env.OPENAI_MODEL || 'gpt-4o-mini';
    return { mode: 'openai', modelName, model: openaiModel({ apiKey: openaiKey, model: modelName }) };
  }
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (anthropicKey) {
    const modelName = process.env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest';
    return { mode: 'anthropic', modelName, model: anthropicModel({ apiKey: anthropicKey, model: modelName }) };
  }
  return { mode: 'local-demo', modelName: 'local-memory-assistant (no API key)', model: null };
}

// ---------------------------------------------------------------------------
// Pre-seed multilingual demo memories across 2 isolated users (alice vs bob)
// ---------------------------------------------------------------------------
let seeded = false;
export async function seedDemoMemories(): Promise<void> {
  if (seeded) return;
  seeded = true;
  const alice: MemoryScope = { tenantId: 'acme', userId: 'alice' };
  const bob: MemoryScope = { tenantId: 'acme', userId: 'bob' };

  await memory.save(alice, {
    content: 'Deploy the BareJS API to production with Docker and BM25 v0.2.27',
    tags: ['ops', 'english']
  });
  await memory.save(alice, {
    content: 'ຂ້ອຍມັກດື່ມກາເຟລາວຕອນເຊົ້າ ແລະ ກິນເຂົ້າໜຽວ',
    tags: ['personal', 'lao']
  });
  await memory.save(alice, {
    content: '我喜欢喝中国茶和咖啡，下周去东京出差',
    tags: ['travel', 'chinese']
  });
  await memory.save(alice, {
    content: '東京で美味しいラーメンを食べた',
    tags: ['food', 'japanese']
  });
  await memory.save(bob, {
    content: 'Bob private sprint notes: migrate Redis cache to SQLite store',
    tags: ['private', 'ops']
  });
}

// Load browser-only barejs/client ESM bundle (built dist/client.js or on-the-fly Bun.build fallback)
let cachedClientJs: string | null = null;
async function getBrowserClientJs(): Promise<string> {
  if (cachedClientJs) return cachedClientJs;
  const distClient = join(REPO_ROOT, 'dist/client.js');
  if (existsSync(distClient)) {
    cachedClientJs = readFileSync(distClient, 'utf8');
    return cachedClientJs;
  }
  const built = await Bun.build({
    entrypoints: [join(REPO_ROOT, 'src/client/index.ts')],
    target: 'browser',
    format: 'esm',
    minify: true
  });
  if (!built.success || !built.outputs[0]) {
    throw new Error('Failed to build browser barejs/client bundle');
  }
  cachedClientJs = await built.outputs[0].text();
  return cachedClientJs;
}

const indexHtml = readFileSync(join(EXAMPLE_DIR, 'index.html'), 'utf8');

// ---------------------------------------------------------------------------
// BareJS Application
// ---------------------------------------------------------------------------
export const app = new BareJS()
  .use(
    securityHeaders({
      // Allow inline script/style for the single-file demo HTML UI
      contentSecurityPolicy: false
    }),
    cors(),
    tracing(),
    healthcheck({ path: '/health', readyPath: '/ready', version: '0.2.27' })
  )
  .get('/', (ctx) => ctx.html(indexHtml))
  .get('/client.js', async () => {
    const js = await getBrowserClientJs();
    return new Response(js, {
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=60'
      }
    });
  })
  .get('/api/info', () => {
    const ai = getAiConfig();
    return {
      framework: 'BareJS',
      version: '0.2.27',
      aiMode: ai.mode,
      model: ai.modelName,
      features: ['barejs/client', 'barejs/ai', 'barejs/memory (Intl.Segmenter)', 'barejs/mcp (OAuth 2.1)', 'barejs/agent']
    };
  })
  .get('/api/memories', async (ctx) => {
    const scope = resolveScopeFromRequest(ctx);
    if (!scope) return ctx.problem(401, { code: 'UNAUTHORIZED', detail: 'Missing or invalid demo Bearer token' });
    await seedDemoMemories();
    const records = await memory.list(scope, { limit: 50 });
    return { scope, records };
  })
  .post(
    '/api/memories',
    {
      body: Type.Object({
        content: Type.String({ minLength: 1, maxLength: 4000 }),
        tags: Type.Optional(Type.Array(Type.String()))
      })
    },
    async (ctx) => {
      const scope = resolveScopeFromRequest(ctx);
      if (!scope) return ctx.problem(401, { code: 'UNAUTHORIZED', detail: 'Missing or invalid demo Bearer token' });
      const content = ctx.body.content.trim();
      if (!content) {
        return ctx.problem(400, { code: 'INVALID_INPUT', detail: 'Memory content must be non-empty' });
      }
      await seedDemoMemories();
      const record = await memory.save(scope, {
        content,
        tags: ctx.body.tags
      });
      ctx.status(201);
      return { record };
    }
  )
  .delete('/api/memories/:id', async (ctx) => {
    const scope = resolveScopeFromRequest(ctx);
    if (!scope) return ctx.problem(401, { code: 'UNAUTHORIZED', detail: 'Missing or invalid demo Bearer token' });
    const id = ctx.params.id;
    if (!id || id.length > 128 || /[\u0000-\u001f]/.test(id)) {
      return ctx.problem(400, { code: 'INVALID_ID', detail: 'Invalid memory id' });
    }
    await seedDemoMemories();
    const deleted = await memory.delete(scope, id);
    if (!deleted) return ctx.problem(404, { code: 'MEMORY_NOT_FOUND', detail: 'Memory not found in your tenant scope' });
    return { deleted: true, id };
  })
  .get('/api/memories/search', async (ctx) => {
    const scope = resolveScopeFromRequest(ctx);
    if (!scope) return ctx.problem(401, { code: 'UNAUTHORIZED', detail: 'Missing or invalid demo Bearer token' });
    await seedDemoMemories();
    const q = ctx.query.q ?? '';
    if (!q.trim()) {
      const records = await memory.list(scope, { limit: 50 });
      return {
        scope,
        query: '',
        hits: records.map((record) => ({ record, score: 0 }))
      };
    }
    const hits = await memory.search(scope, q, { limit: 20 });
    return { scope, query: q, hits };
  })
  .post(
    '/api/chat',
    {
      body: Type.Object({
        prompt: Type.String({ minLength: 1, maxLength: 4000 })
      })
    },
    async (ctx) => {
      const scope = resolveScopeFromRequest(ctx);
      if (!scope) return ctx.problem(401, { code: 'UNAUTHORIZED', detail: 'Missing or invalid demo Bearer token' });
      const prompt = ctx.body.prompt.trim();
      if (!prompt) {
        return ctx.problem(400, { code: 'INVALID_INPUT', detail: 'Prompt must be non-empty' });
      }
      await seedDemoMemories();
      const ai = getAiConfig();

      // Mode 1: Real LLM via barejs/agent (when OPENAI_API_KEY or ANTHROPIC_API_KEY is configured)
      if (ai.model) {
        const agent = createAgent({
          model: ai.model,
          system: `You are a helpful multilingual assistant for user "${scope.userId}" in tenant "${scope.tenantId}". Use your memory tools to recall and save facts. Reply in the same language as the user.`,
          tools: toAgentTools(memory, scope),
          interceptors: [tokenBudgetInterceptor({ maxTotalTokens: 20_000 })]
        });
        return agent.stream(prompt, { format: 'vercel', signal: ctx.req.signal });
      }

      // Mode 2: Zero-Config Local Memory-Aware Assistant (no API key required!)
      return aiDataStream(async (emit) => {
        const saveMatch = prompt.match(/^(?:remember|save|note|ບັນທຶກ|ຈື່ໄວ້|记住|覚えて)[:\s]+(.+)$/i);
        let replyText = '';

        if (saveMatch?.[1]) {
          const contentToSave = saveMatch[1].trim();
          emit.toolCall({ toolCallId: 'call_save_1', toolName: 'memory_save', args: { content: contentToSave } });
          const saved = await memory.save(scope, { content: contentToSave, tags: ['chat'] });
          emit.toolResult({ toolCallId: 'call_save_1', result: { id: saved.id, saved: true } });
          replyText = `Saved to ${scope.tenantId}/${scope.userId} memory (${saved.id}): "${saved.content}". Try searching for it or switching users to verify tenant isolation!`;
        } else {
          emit.toolCall({ toolCallId: 'call_search_1', toolName: 'memory_search', args: { query: prompt } });
          const hits = await memory.search(scope, prompt, { limit: 3 });
          emit.toolResult({
            toolCallId: 'call_search_1',
            result: hits.map((h) => ({ id: h.record.id, score: Number(h.score.toFixed(3)), content: h.record.content }))
          });

          if (hits.length > 0) {
            const topLines = hits
              .map((h, i) => `${i + 1}. [BM25 ${h.score.toFixed(2)}] ${h.record.content}`)
              .join('\n');
            replyText = `Found ${hits.length} matching memor${hits.length === 1 ? 'y' : 'ies'} in ${scope.tenantId}/${scope.userId}:\n${topLines}`;
          } else {
            replyText = `No memories matched "${prompt}" in ${scope.tenantId}/${scope.userId}. Tip: start your message with "Remember: ..." (or "ບັນທຶກ: ...") to save a new memory, or set OPENAI_API_KEY / ANTHROPIC_API_KEY for a live LLM.`;
          }
        }

        // Stream word-by-word to demonstrate real-time Vercel AI SDK Data Stream v1 frames
        const chunks = replyText.match(/\S+\s*/g) ?? [replyText];
        for (const chunk of chunks) {
          if (emit.signal.aborted) return;
          emit.text(chunk);
          await new Promise((r) => setTimeout(r, 15));
        }

        emit.finish({
          finishReason: 'stop',
          usage: {
            promptTokens: Math.ceil(prompt.length / 4),
            completionTokens: Math.ceil(replyText.length / 4),
            totalTokens: Math.ceil((prompt.length + replyText.length) / 4)
          }
        });
      });
    }
  )
  // Mount OAuth 2.1 protected Streamable HTTP MCP server with tenant-isolated memory tools
  .use(
    mcp({
      path: '/mcp',
      name: 'barejs-ai-fullstack',
      version: '0.2.27',
      auth: {
        resource: 'http://localhost:3000/mcp',
        authorizationServers: ['http://localhost:3000'],
        scopesSupported: ['mcp:read', 'mcp:write'],
        requiredScopes: ['mcp:read'],
        verifyToken: verifyDemoToken
      },
      tools: toMcpTools(memory, (ctx) => ({
        tenantId: getMcpAuth(ctx)!.tenantId!,
        userId: getMcpAuth(ctx)!.sub
      }))
    })
  );

export type App = typeof app;

if (import.meta.main) {
  await seedDemoMemories();
  const port = Number(process.env.PORT ?? 3000);
  const ai = getAiConfig();
  app.listen(port);
  console.log(`🔥 BareJS AI-Native Full-Stack Demo running on http://localhost:${port}`);
  console.log(`   AI Mode: ${ai.mode} (${ai.modelName})`);
  console.log(`   MCP:     http://localhost:${port}/mcp (OAuth metadata: /.well-known/oauth-protected-resource)`);
}
