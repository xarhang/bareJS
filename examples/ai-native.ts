/**
 * BareJS Example: OAuth-protected MCP server + tenant-isolated agent memory + AI agent loop
 * Run: bun run examples/ai-native.ts   (uses a scripted model, no API key needed)
 */
import { BareJS } from '../src/index';
import { mcp, getMcpAuth } from '../src/utils/mcp';
import { createMemory, toMcpTools } from '../src/utils/memory';
import { createAgent, toolsFromApp, tokenBudgetInterceptor, type AgentModel } from '../src/utils/agent';

const memory = createMemory();

const app = new BareJS().use(
  mcp({
    auth: {
      resource: 'https://api.example.com/mcp',
      authorizationServers: ['https://auth.example.com'],
      requiredScopes: ['mcp:read'],
      // Replace with real JWT/JWKS verification or token introspection
      verifyToken: (t) => (t === 'demo-token' ? { sub: 'alice', tenantId: 'acme', scopes: ['mcp:read'] } : null)
    },
    tools: toMcpTools(memory, (ctx) => ({ tenantId: getMcpAuth(ctx)!.tenantId!, userId: getMcpAuth(ctx)!.sub }))
  })
);

// A scripted "LLM": first turn saves a memory, second turn answers.
let turn = 0;
const model: AgentModel = {
  async generate() {
    return turn++ === 0
      ? { text: '', toolCalls: [{ id: '1', name: 'memory_save', arguments: { content: 'Alice prefers oolong tea' } }] }
      : { text: 'Got it, I will remember that.', toolCalls: [] };
  }
};

const tools = await toolsFromApp(app, { headers: { authorization: 'Bearer demo-token' } });
const agent = createAgent({ model, tools, interceptors: [tokenBudgetInterceptor({ maxTotalTokens: 10_000 })] });

const result = await agent.run('Remember my tea preference');
console.log(result.text, `(${result.steps} steps)`);
console.log(await memory.search({ tenantId: 'acme', userId: 'alice' }, 'tea'));
