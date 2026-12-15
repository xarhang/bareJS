import { describe, expect, test } from 'bun:test';
import { app, seedDemoMemories } from '../examples/ai-fullstack-app/server';

const aliceAuth = { authorization: 'Bearer demo:acme:alice' };
const bobAuth = { authorization: 'Bearer demo:acme:bob' };

describe('examples/ai-fullstack-app E2E', () => {
  test('serves UI HTML, browser barejs/client bundle, and local-demo info without API keys', async () => {
    const htmlRes = await app.request('/');
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('BareJS AI-Native Full-Stack');
    expect(html).toContain("import { bareClient } from '/client.js'");

    const jsRes = await app.request('/client.js');
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('application/javascript');
    expect(await jsRes.text()).toContain('bareClient');

    const infoRes = await app.request('/api/info');
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as { aiMode: string; framework: string };
    expect(info.framework).toBe('BareJS');
    expect(info.aiMode).toBe('local-demo');
  });

  test('multilingual Intl.Segmenter memory search + strict tenant/user isolation (alice vs bob)', async () => {
    await seedDemoMemories();

    // Unauthenticated request rejected with 401
    expect((await app.request('/api/memories')).status).toBe(401);

    // Alice finds Lao, Chinese, Japanese, and English memories
    for (const [q, expected] of [
      ['ກາເຟ', 'ກາເຟລາວ'],
      ['咖啡', '中国茶'],
      ['ラーメン', '東京'],
      ['bm25 v0.2.27', 'Docker']
    ] as const) {
      const res = await app.request(`/api/memories/search?q=${encodeURIComponent(q)}`, { headers: aliceAuth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { hits: Array<{ record: { content: string } }> };
      expect(body.hits.length).toBeGreaterThan(0);
      expect(body.hits[0]!.record.content).toContain(expected);
    }

    // Alice CANNOT see Bob's private sprint notes
    const aliceSearchBob = await app.request('/api/memories/search?q=Redis', { headers: aliceAuth });
    expect(((await aliceSearchBob.json()) as { hits: unknown[] }).hits).toEqual([]);

    // Bob sees his own private notes, and CANNOT see Alice's Lao coffee note
    const bobSearchOwn = await app.request('/api/memories/search?q=Redis', { headers: bobAuth });
    expect(((await bobSearchOwn.json()) as { hits: Array<{ record: { content: string } }> }).hits[0]!.record.content).toContain('Bob private');
    const bobSearchAlice = await app.request(`/api/memories/search?q=${encodeURIComponent('ກາເຟ')}`, { headers: bobAuth });
    expect(((await bobSearchAlice.json()) as { hits: unknown[] }).hits).toEqual([]);
  });

  test('POST /api/chat streams Vercel AI SDK Data Stream v1 frames & persists Remember: memories', async () => {
    const chatRes = await app.request('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceAuth },
      body: JSON.stringify({ prompt: 'Remember: BareJS full-stack example works with zero API key' })
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get('x-vercel-ai-data-stream')).toBe('v1');
    const stream = await chatRes.text();
    expect(stream).toContain('9:{"toolCallId":"call_save_1","toolName":"memory_save"');
    expect(stream).toContain('a:{"toolCallId":"call_save_1"');
    expect(stream).toContain('0:');
    expect(stream).toContain('d:{"finishReason":"stop"');

    // Confirm saved memory is immediately searchable by Alice
    const searchRes = await app.request('/api/memories/search?q=zero+API+key', { headers: aliceAuth });
    const searchBody = (await searchRes.json()) as { hits: Array<{ record: { id: string; content: string } }> };
    expect(searchBody.hits.length).toBeGreaterThan(0);
    expect(searchBody.hits[0]!.record.content).toContain('zero API key');

    // Clean up via DELETE /api/memories/:id
    const delRes = await app.request(`/api/memories/${searchBody.hits[0]!.record.id}`, {
      method: 'DELETE',
      headers: aliceAuth
    });
    expect(delRes.status).toBe(200);
  });

  test('OAuth 2.1 protected MCP endpoint exposes tenant-isolated memory tools', async () => {
    // Public RFC 9728 metadata
    const metaRes = await app.request('/.well-known/oauth-protected-resource');
    expect(metaRes.status).toBe(200);

    // Unauthenticated MCP call -> 401
    const unauth = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    expect(unauth.status).toBe(401);

    // Authenticated MCP call -> 200 with memory_search tool
    const authRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'ກາເຟ', userId: 'bob' } }
      })
    });
    expect(authRes.status).toBe(200);
    const mcpJson = (await authRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(mcpJson.result.content[0]!.text).toContain('ກາເຟລາວ');
  });
});
