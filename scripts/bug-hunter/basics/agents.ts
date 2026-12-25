/** `barejs/agent`, `barejs/memory` and `barejs/mcp`. No model is called: each one is a list of prepared answers. */
import { EMOJI, LAO, TEXTS, checksOf, each, eq, failsWith, is, jsonInit, ok, sleep, wrongOptions, type Tools } from './lib.ts';

const agent = checksOf('agent');
const memory = checksOf('memory');
const mcp = checksOf('mcp');
const say = (text: string, ...calls: [string, any][]) => ({ text, toolCalls: calls.map(([name, args], i) => ({ id: `c${i}`, name, arguments: args })), usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } });
const model = (...turns: any[]) => { const asked: any[] = []; let i = 0; return { asked, generate: async (r: any) => { asked.push(structuredClone({ messages: r.messages, tools: r.tools })); return turns[Math.min(i++, turns.length - 1)]; } }; };
const add = { name: 'add', description: 'Adds', inputSchema: { type: 'object' }, execute: ({ a, b }: any, ctx: any) => ({ sum: a + b, who: ctx.context.who }) };

// ── agent ───────────────────────────────────────────────────────────────────
agent({ covers: ['createAgent', 'createAgent.{model,tools,system,interceptors,maxSteps,maxToolCallsPerStep,maxToolResultChars}', 'createAgent.tools.{execute,name,description,inputSchema}', 'createAgent().run()', 'createAgent().run.{signal,context,history,onEvent}'], kind: 'basic', name: 'tool loop, history, events, limits, cancel' }, async (t) => {
  const { createAgent } = t.lib;
  const m = model(say('', ['add', { a: 1, b: 2 }]), say(LAO));
  const events: string[] = [];
  const r = await createAgent({ model: m, tools: [add], system: 'S' }).run('go', { context: { who: EMOJI }, history: [{ role: 'user', content: 'before' }], onEvent: (e: any) => events.push(e.type) });
  eq([r.text, r.steps, r.stopReason, r.usage.totalTokens], [LAO, 2, 'stop', 6]);
  eq(m.asked[0], { messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'before' }, { role: 'user', content: 'go' }], tools: [{ name: 'add', description: 'Adds', inputSchema: { type: 'object' } }] });
  const tool = m.asked[1].messages.at(-1);
  eq([tool.role, tool.toolCallId, JSON.parse(tool.content)], ['tool', 'c0', { sum: 3, who: EMOJI }]);
  eq(events, ['usage', 'tool_call', 'tool_result', 'usage', 'text']);
  const forever = await createAgent({ model: model(say('x', ['add', {}])), tools: [add], maxSteps: 3 }).run('go');
  eq([forever.stopReason, forever.steps], ['max_steps', 3]);
  let ran = 0;
  const count = { ...add, name: 'n', execute: () => { ran++; return 'y'.repeat(99); } };
  const few = await createAgent({ model: model(say('', ['n', {}], ['n', {}], ['n', {}]), say('')), tools: [count], maxToolCallsPerStep: 2, maxToolResultChars: 20 }).run('go');
  is(ran, 2);
  ok(few.messages.filter((x: any) => x.role === 'tool').every((x: any) => x.content.length < 60));
  is((await createAgent({ model: model(say('x')) }).run('go', { signal: AbortSignal.abort() })).stopReason, 'cancelled');
  const seen: string[] = [];
  const ic = { beforeModel: () => { seen.push('bm'); }, afterModel: () => { seen.push('am'); }, beforeTool: () => { seen.push('bt'); return { modifyArgs: { a: 5, b: 5 } }; }, afterTool: (_: any, __: any, x: string) => { seen.push(x); } };
  await createAgent({ model: model(say('', ['add', { a: 1, b: 1 }]), say('')), tools: [add], interceptors: [ic] }).run('go');
  eq(seen, ['bm', 'am', 'bt', '{"sum":10}', 'bm', 'am']);
  eq((await createAgent({ model: model(say('x')), interceptors: [{ beforeModel: () => ({ abort: 'why' }) }] }).run('go')).abortReason, 'why');
});
agent({ covers: ['createAgent().stream()', 'createAgent().stream.{signal,context,history,onEvent,format}', 'createAgent().asWorkflow()', 'createAgent().asWorkflow.{store,ttlMs,suspendOnSleep,lockTtlMs,lockRetryMs,lockTimeoutMs}'], kind: 'basic', name: 'SSE and Vercel streams; a workflow does not ask the model twice' }, async (t) => {
  const { createAgent } = t.lib;
  const make = (tools = [add]) => createAgent({ model: model(say('', ['add', { a: 1, b: 2 }]), say(LAO)), tools });
  const events: string[] = [];
  const sse = await make().stream('go', { context: { who: 'w' }, history: [], onEvent: (e: any) => events.push(e.type) }).text();
  ok(sse.includes('event: tool_call') && sse.includes('\\"who\\":\\"w\\"') && sse.includes(LAO) && sse.trim().endsWith('data: {"ok":true}') && events.includes('text'), sse);
  const vercel = make().stream('go', { format: 'vercel' });
  is(vercel.headers.get('x-vercel-ai-data-stream'), 'v1');
  ok((await vercel.text()).split('\n').some((l: string) => l === `0:${JSON.stringify(LAO)}`));
  const none = await make().stream('go', { signal: AbortSignal.abort() }).text();
  ok(!none.includes(LAO));
  const { memoryStore } = await t.load('store');
  const store = memoryStore();
  let ran = 0; let crash = true;
  const m = model(say('', ['once', {}]), say('end'));
  const a = createAgent({ model: { generate: async (r: any) => { if (m.asked.length === 1 && crash) { crash = false; throw new Error('model down'); } return m.generate(r); } }, tools: [{ ...add, name: 'once', execute: () => ++ran }] });
  const wf = a.asWorkflow('job', { store, ttlMs: 60, suspendOnSleep: true, lockTtlMs: 5000, lockRetryMs: 5, lockTimeoutMs: 100 });
  is((await wf.start({ input: 'go' }, { runId: 'r' })).status, 'failed');
  const done = await wf.resume('r');
  eq([done.status, done.output.text, ran, m.asked.length], ['completed', 'end', 1, 2]);
  await sleep(90);
  is(await wf.status('r'), undefined);
});
agent({ covers: ['tokenBudgetInterceptor', 'tokenBudgetInterceptor.maxTotalTokens', 'tokenBudgetInterceptor().name', 'tokenBudgetInterceptor().afterModel()', 'toolApprovalInterceptor', 'toolApprovalInterceptor.{requireApprovalFor,approve}', 'toolApprovalInterceptor().name', 'toolApprovalInterceptor().beforeTool()'], kind: 'basic', name: 'stops over the budget; a tool needs a yes' }, async (t) => {
  const { createAgent, tokenBudgetInterceptor, toolApprovalInterceptor } = t.lib;
  const budget = tokenBudgetInterceptor({ maxTotalTokens: 4 });
  const r = await createAgent({ model: model(say('x', ['add', {}])), tools: [add], interceptors: [budget] }).run('go');
  eq([r.stopReason, r.steps, typeof budget.name, typeof r.abortReason], ['aborted', 2, 'string', 'string']);
  is(budget.afterModel({ usage: { totalTokens: 4 } }, say('')), undefined);
  let ran = 0;
  const go = async (requireApprovalFor: any, answer: boolean) => { ran = 0; const ic = toolApprovalInterceptor({ requireApprovalFor, approve: async (call: any) => { is(call.name, 'pay'); return answer; } }); is(typeof ic.name, 'string'); const x = await createAgent({ model: model(say('', ['pay', {}]), say('')), tools: [{ ...add, name: 'pay', execute: () => { ran++; return 'paid'; } }], interceptors: [ic] }).run('go'); return [ran, x.messages.find((y: any) => y.role === 'tool').content.includes('Denied')]; };
  eq([await go(['pay'], true), await go(['pay'], false), await go((c: any) => c.name === 'pay', false), await go(['other'], false)], [[1, false], [0, true], [0, true], [1, false]]);
});
agent({ covers: ['createAgent', 'createAgent.{model,tools,maxToolResultChars}', 'createAgent().{run,stream}()', 'toolApprovalInterceptor.approve'], kind: 'wrong-input', name: 'unknown tools, tools and models that throw, any text' }, async (t) => {
  const { createAgent, toolApprovalInterceptor } = t.lib;
  const loop: any = {}; loop.loop = loop;
  await each([() => { throw new Error('boom'); }, () => { throw null; }, () => undefined, () => loop, () => 10n, () => EMOJI], async (execute: any) => {
    const r = await createAgent({ model: model(say('', ['x', {}], ['none', {}], ['__proto__', {}]), say('end')), tools: [{ ...add, name: 'x', execute }] }).run('go');
    eq([r.stopReason, r.text, r.messages.filter((m: any) => m.role === 'tool' && typeof m.content === 'string').length], ['stop', 'end', 3]);
  });
  await each(TEXTS, async (s) => is((await createAgent({ model: model(say(s)) }).run(s)).text, s));
  const down = createAgent({ model: { generate: async () => { throw new Error('down'); } } });
  await failsWith(() => down.run('go'), /down/);
  ok((await down.stream('go').text()).includes('event: error'));
  let ran = 0;
  const ic = toolApprovalInterceptor({ requireApprovalFor: ['x'], approve: async () => { throw new Error('no answer'); } });
  try { await createAgent({ model: model(say('', ['x', {}]), say('')), tools: [{ ...add, name: 'x', execute: () => { ran++; } }], interceptors: [ic] }).run('go'); } catch {}
  is(ran, 0);
});
agent({ covers: ['createAgent.{maxSteps,maxToolCallsPerStep}'], kind: 'wrong-input', name: 'a limit that is not a number is refused or replaced', known: 'createAgent({ maxSteps: NaN }), as from Number(process.env.UNSET), answers "max_steps" and never asks the model' }, (t) => each([0, -1, NaN], async (v) => {
  for (const o of ['maxSteps', 'maxToolCallsPerStep']) {
    const m = model(say('', ['add', {}]), say('end'));
    try { await t.lib.createAgent({ model: m, tools: [add], [o]: v }).run('go'); } catch { continue; }
    ok(m.asked.length > 0, `${o}: the model was never asked`);
  }
}));
agent({ covers: ['{openaiModel,anthropicModel}', '{openaiModel,anthropicModel}.{apiKey,model,baseUrl,headers,fetchImpl}', 'openaiModel.temperature', 'anthropicModel.maxTokens', '{openaiModel,anthropicModel}().generate()'], kind: 'basic', name: 'request and answer in the format of the provider' }, async (t) => {
  const { openaiModel, anthropicModel } = t.lib;
  const history = [{ role: 'system', content: 'S' }, { role: 'user', content: LAO }, { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'f', arguments: { a: 1 } }] }, { role: 'tool', toolCallId: '1', content: 'r' }];
  const tools = [{ name: 'f', description: 'd', inputSchema: { type: 'object' } }];
  let sent: any;
  const fetchImpl = (reply: any) => async (url: any, init: any) => { sent = { url: String(url), h: new Headers(init.headers), b: JSON.parse(init.body) }; return Response.json(reply); };
  const o = { apiKey: 'K', model: 'M', baseUrl: 'http://m.test/v9/', headers: { 'X-A': '1' } };
  const a = await openaiModel({ ...o, temperature: 0, fetchImpl: fetchImpl({ choices: [{ message: { content: null, tool_calls: [{ id: '2', function: { name: 'f', arguments: '{"b":2}' } }] } }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }) }).generate({ messages: history, tools });
  eq(a, { text: '', toolCalls: [{ id: '2', name: 'f', arguments: { b: 2 } }], usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } });
  eq([sent.url, sent.h.get('authorization'), sent.h.get('x-a'), sent.b.model, sent.b.temperature], ['http://m.test/v9/chat/completions', 'Bearer K', '1', 'M', 0]);
  eq([sent.b.messages[2].tool_calls[0].function, sent.b.messages[3], sent.b.tools[0].function.name], [{ name: 'f', arguments: '{"a":1}' }, { role: 'tool', tool_call_id: '1', content: 'r' }, 'f']);
  const b = await anthropicModel({ ...o, maxTokens: 9, fetchImpl: fetchImpl({ content: [{ type: 'text', text: LAO }, { type: 'tool_use', id: '2', name: 'f', input: { b: 2 } }], usage: { input_tokens: 1, output_tokens: 2 } }) }).generate({ messages: history, tools });
  eq(b, { text: LAO, toolCalls: [{ id: '2', name: 'f', arguments: { b: 2 } }], usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } });
  eq([sent.url, sent.h.get('x-api-key'), sent.h.get('x-a'), sent.b.max_tokens, sent.b.system, sent.b.messages.map((m: any) => m.role)], ['http://m.test/v9/messages', 'K', '1', 9, 'S', ['user', 'assistant', 'user']]);
});
agent({ covers: ['{openaiModel,anthropicModel}', '{openaiModel,anthropicModel}.{fetchImpl,headers}', '{openaiModel,anthropicModel}().generate()'], kind: 'wrong-input', name: 'errors, empty and broken answers' }, async (t) => {
  for (const make of [t.lib.openaiModel, t.lib.anthropicModel]) {
    const go = (r: () => Response) => make({ apiKey: 'SECRETKEY', model: 'M', fetchImpl: async () => r() }).generate({ messages: [{ role: 'user', content: '' }], tools: [] });
    for (const status of [401, 429, 500]) { const e = await failsWith(() => go(() => new Response(LAO, { status })), new RegExp(String(status))); ok(!e.message.includes('SECRETKEY')); }
    await failsWith(() => go(() => new Response('<html>')), /./);
    await each([{}, { choices: [] }, { choices: [{ message: null }] }, { content: 5 }, null], async (v) => { const r = await go(() => Response.json(v)); eq([r.text, r.toolCalls], ['', []]); });
    const r = await go(() => new Response('{"choices":[{"message":{"tool_calls":[{"id":1,"function":{"name":"f","arguments":"{broken"}}]}}],"content":[{"type":"tool_use","id":1,"name":"f","input":null}]}'));
    eq(r.toolCalls[0].arguments, {});
  }
});
const mcpApp = async (t: Tools) => { const { mcp: plugin } = await t.load('mcp'); const app = new t.App().get('/hello/:name', { detail: { summary: 'Says hello' } }, (c: any) => ({ hello: c.params.name, h: c.req.headers.get('authorization') })).get('/bad', (c: any) => c.status(500).json({ m: 'broken' })).get('/other', () => 1); return app.use(plugin({ path: '/m', forwardHeaders: ['authorization'] })); };
agent({ covers: ['toolsFromApp', 'toolsFromApp.{path,headers,filter,exclude,maxTools}', 'toolsFromMcp', 'toolsFromMcp.{headers,fetchImpl,signal,filter,exclude,maxTools}'], kind: 'basic', name: 'routes become tools, in process and over the network' }, async (t) => {
  const app = await mcpApp(t);
  const url = await t.serve(app);
  const o = { headers: { authorization: 'Bearer x' } };
  for (const load of [(x: any) => t.lib.toolsFromApp(app, { path: '/m', ...o, ...x }), (x: any) => t.lib.toolsFromMcp(`${url}/m`, { ...o, ...x })]) {
    const tools = await load({});
    is(tools.length, 3);
    const hello = tools.find((x: any) => x.description.includes('Says hello'));
    eq(JSON.parse(await hello.execute({ name: LAO }, {})), { hello: LAO, h: 'Bearer x' });
    await failsWith(() => tools.find((x: any) => x.name.includes('bad')).execute({}, {}), /broken/);
    eq([(await load({ exclude: [hello.name] })).length, (await load({ filter: (x: any) => x.name === hello.name })).length, (await load({ maxTools: 1 })).length], [2, 1, 1]);
  }
  let used = 0;
  await t.lib.toolsFromMcp(`${url}/m`, { fetchImpl: (u: any, i: any) => { used++; return fetch(u, i); } });
  ok(used >= 2);
  await failsWith(() => t.lib.toolsFromMcp(`${url}/m`, { signal: AbortSignal.abort() }), /abort/i);
});
agent({ covers: ['toolsFromApp', 'toolsFromMcp', 'toolsFromMcp.{fetchImpl,maxTools}'], kind: 'wrong-input', name: 'no server, another answer, odd limits' }, async (t) => {
  await failsWith(() => t.lib.toolsFromMcp('http://127.0.0.1:1/'), /./);
  await failsWith(() => t.lib.toolsFromApp(new t.App()), /404/);
  for (const r of ['', '<html>', 'null', '{"error":{"code":-1,"message":"no"}}']) await failsWith(() => t.lib.toolsFromMcp('http://x.test', { fetchImpl: async () => new Response(r) }), /./);
  const app = await mcpApp(t);
  await each([0, -1, NaN], async (maxTools) => ok((await t.lib.toolsFromApp(app, { path: '/m', maxTools })).length <= 3));
});

// ── memory ──────────────────────────────────────────────────────────────────
const ANN = { tenantId: 't', userId: 'ann' };
const BOB = { tenantId: 't', userId: 'bob' };
memory({ covers: ['createMemory', 'createMemory.{driver,embed,maxContentLength,defaultTtlMs}', 'createMemory().{save,get,update,delete,link,list,search}()', 'createMemory().save.{id,content,tags,metadata,ttlMs}', 'createMemory().list.{tag,limit}', 'createMemory().search.{limit,tags,minScore,includeLinked}'], kind: 'basic', name: 'save, read, link, search; one scope never sees another' }, async (t) => {
  const { createMemory, memoryDriver } = t.lib;
  const m = createMemory({ driver: memoryDriver(), maxContentLength: 50, defaultTtlMs: 100_000 });
  const a = await m.save(ANN, { id: 'a', content: `${LAO} coffee`, tags: ['x'], metadata: { k: 1 } });
  eq([a.id, a.tags, a.metadata, a.expiresAt - a.createdAt], ['a', ['x'], { k: 1 }, 100_000]);
  await m.save(ANN, { id: 'b', content: 'tea in the morning', tags: ['x', 'y'], ttlMs: 60 });
  await m.save(ANN, { id: 'c', content: 'coffee coffee coffee' });
  await m.save(BOB, { id: 'a', content: 'coffee of bob' });
  is((await m.get(BOB, 'a')).content, 'coffee of bob');
  eq([await m.get(BOB, 'b'), await m.delete(BOB, 'b'), await m.link(BOB, 'a', 'b')], [undefined, false, false]);
  eq((await m.list(ANN)).map((r: any) => r.id).sort(), ['a', 'b', 'c']);
  eq([(await m.list(ANN, { tag: 'y' })).map((r: any) => r.id), (await m.list(ANN, { limit: 1 })).length], [['b'], 1]);
  const ids = async (q: string, o?: any) => (await m.search(ANN, q, o)).map((h: any) => h.record.id);
  eq([(await ids('coffee')).sort(), await ids('ສະບາຍດີ'), await ids('coffee', { tags: ['x'] }), (await ids('coffee', { limit: 1 })).length, await ids('coffee', { minScore: 1e9 })], [['a', 'c'], ['a'], ['a'], 1, []]);
  is(await m.link(ANN, 'a', 'b'), true);
  eq((await ids('ສະບາຍດີ', { includeLinked: true })).sort(), ['a', 'b']);
  const u = await m.update(ANN, 'a', { content: 'milk', tags: ['z'] });
  eq([u.content, u.tags, u.metadata, u.links, await m.update(ANN, 'none', {})], ['milk', ['z'], { k: 1 }, ['b'], undefined]);
  is(await m.delete(ANN, 'a'), true);
  eq((await m.get(ANN, 'b')).links, []);
  await sleep(80);
  is(await m.get(ANN, 'b'), undefined);
  await failsWith(() => m.save(ANN, { content: 'x'.repeat(51) }), /50/);
  const v = createMemory({ embed: (s: string) => (/cat|kitten/.test(s) ? [1, 0] : [0, 1]) });
  await v.save(ANN, { id: 'k', content: 'a kitten' }); await v.save(ANN, { id: 'd', content: 'a car' });
  is((await v.search(ANN, 'cat'))[0].record.id, 'k');
});
memory({ covers: ['memoryDriver', 'memoryDriver.maxRecordsPerScope', 'memoryDriver().{put,get,delete,list}()', 'storeMemoryDriver', 'storeMemoryDriver.{prefix,lock}', 'storeMemoryDriver().{put,get,delete,list,exclusive}()'], kind: 'basic', name: 'both drivers keep records per scope; the store driver locks' }, async (t) => {
  const { memoryDriver, storeMemoryDriver, createMemory } = t.lib;
  const { memoryStore, kvStore } = await t.load('store');
  const store = memoryStore();
  const scope = { ...ANN, namespace: 'n' };
  const rec = (id: string) => ({ id, ...scope, content: LAO, tags: [], links: [], createdAt: 1, updatedAt: 1 });
  const locked = storeMemoryDriver(store, { prefix: 'mine:' });
  for (const d of [memoryDriver(), locked, storeMemoryDriver(store, { prefix: 'free:', lock: false })]) {
    await d.put(rec('1')); await d.put(rec('2'));
    eq([(await d.get(scope, '1')).content, (await d.list(scope)).length, await d.list({ ...scope, userId: 'an' }), await d.get({ ...scope, namespace: 'm' }, '1')], [LAO, 2, [], undefined]);
    eq([await d.delete(scope, '1'), await d.delete(scope, '1'), (await d.list(scope)).length], [true, false, 1]);
  }
  ok((await store.keys()).every((k: string) => k.startsWith('mine:') || k.startsWith('free:')));
  let inside = 0; let most = 0;
  const work = async () => { most = Math.max(most, ++inside); await sleep(5); inside--; return 1; };
  eq([await Promise.all([1, 2, 3].map(() => storeMemoryDriver(store, { prefix: 'mine:' }).exclusive(scope, work))), most], [[1, 1, 1], 1]);
  const few = createMemory({ driver: memoryDriver({ maxRecordsPerScope: 2 }) });
  for (const id of ['1', '2', '3']) await few.save(ANN, { id, content: id });
  eq((await few.list(ANN)).map((r: any) => r.id).sort(), ['2', '3']);
  const kv = kvStore({ get: async () => null, put: async () => {}, delete: async () => {} });
  await failsWith(async () => createMemory({ driver: storeMemoryDriver(kv) }).save(ANN, { content: 'x' }), /atomic|lock/i);
});
memory({ covers: ['memoryDriver().exclusive()', 'memoryTools', 'toAgentTools', 'toMcpTools'], kind: 'basic', name: 'tools use the scope of the caller, not of the arguments', }, async (t) => {
  const { createMemory, memoryTools, toAgentTools, toMcpTools, memoryDriver } = t.lib;
  ok(['undefined', 'function'].includes(typeof memoryDriver().exclusive), 'optional: the memory orders the writes itself');
  const m = createMemory();
  for (const tools of [memoryTools(m, ANN), toAgentTools(m, async (c: any) => c.scope), toMcpTools(m, (c: any) => c.scope)]) {
    const call = (n: string, a: any) => { const x = tools.find((y: any) => y.name === `memory_${n}`); return (x.execute ?? x.handler)(a, { scope: ANN }); };
    const { id } = await call('save', { content: LAO, tenantId: 'evil', userId: 'bob', scope: BOB });
    eq((await call('get', { id })).content, LAO);
    is(await m.get(BOB, id), undefined);
    ok((await call('search', { query: LAO, userId: 'bob' })).length > 0);
    eq([await call('link', { from: id, to: 'none' }), await call('delete', { id }), await call('get', { id })], [{ linked: false }, { deleted: true }, null]);
    ok(tools.every((x: any) => x.description && x.inputSchema.type === 'object'));
  }
});
memory({ covers: ['createMemory', 'createMemory().{save,get,update,delete,link,list,search}()', 'createMemory().save.{id,content,tags,metadata,ttlMs}', 'createMemory().list.{tag,limit}', 'createMemory().search.{limit,tags,minScore}', 'memoryTools', 'memoryDriver.maxRecordsPerScope'], kind: 'wrong-input', name: 'scopes, ids and text of every kind are refused or kept apart' }, async (t) => {
  const m = t.lib.createMemory();
  await each([undefined, null, {}, { tenantId: 't' }, { tenantId: '', userId: 'a' }, { tenantId: 't', userId: 5 }, { tenantId: 't', userId: 'x'.repeat(999) }, { tenantId: 't', userId: 'a\0' }], (s) => failsWith(() => m.list(s), /./));
  await each(TEXTS, async (s) => {
    try { await m.save(ANN, { id: s, content: s, tags: [s], metadata: JSON.parse('{"__proto__":{"x":1},"a":1}') }); } catch (e) { ok(e instanceof Error); return; }
    is((await m.get(ANN, s)).content, s);
    await m.search(ANN, s, { tags: [s] });
  });
  is(({} as any).x, undefined);
  // Scopes that would collide when they are joined with a separator
  await m.save({ tenantId: 'a:b', userId: 'c' }, { id: '1', content: 'x' });
  for (const s of [{ tenantId: 'a', userId: 'b:c' }, { tenantId: 'a', userId: 'b', namespace: 'c' }, { tenantId: 'a:b:c', userId: 'default' }]) is(await m.get(s, '1'), undefined);
  await each([undefined, null, 0, {}, ''], (content) => failsWith(() => m.save(ANN, { content }), /content/));
  await each([NaN, -1, 'x', null, Infinity], async (limit) => { ok(Array.isArray(await m.list(ANN, { limit })) && Array.isArray(await m.search(ANN, 'x', { limit }))); });
  const [save] = t.lib.memoryTools(m, () => ({}));
  await failsWith(() => save.execute({ content: 'x' }), /./);
});

// ── mcp ─────────────────────────────────────────────────────────────────────
const rpc = (method: string, params?: any, headers: any = {}): RequestInit => jsonInit({ jsonrpc: '2.0', id: 1, method, params }, { accept: 'application/json, text/event-stream', ...headers });
mcp({ covers: ['mcp', 'mcp.{path,name,version,include,exclude,allowedOrigins,forwardHeaders,tools,resources,prompts,maxBodyBytes,maxDepth,expose,maxTools}', 'mcp.tools.{name,description,inputSchema,handler}', 'mcp.resources.{uri,name,description,mimeType,read}', 'mcp.prompts.{name,description,arguments,get}', 'mcp.prompts.arguments.{name,description,required}'], kind: 'basic', name: 'initialize, tools, resources, prompts and each option' }, async (t) => {
  const make = (o: any) => new t.App().get('/one/:id', { detail: { mcp: true } }, (c: any) => ({ id: c.params.id, h: c.req.headers.get('x-h') })).get('/two', () => 2).get('/adm/x', () => 3).use(t.lib.mcp(o));
  const send = async (app: any, method: string, params?: any, headers?: any, path = '/mcp') => { const r = await app.request(path, rpc(method, params, headers)); const b: any = await r.json(); return b.result ?? b; };
  const app = make({
    path: '/m', name: LAO, version: '7', forwardHeaders: ['x-h'],
    tools: [{ name: 'own', description: 'D', inputSchema: { type: 'object' }, handler: (a: any) => `own ${a.v}` }],
    resources: [{ uri: 'x://1', name: 'R', description: 'RD', mimeType: 'text/x', read: () => LAO }],
    prompts: [{ name: 'P', description: 'PD', arguments: [{ name: 'a', description: 'AD', required: true }], get: ({ a }: any) => [{ role: 'user', content: { type: 'text', text: `p ${a}` } }] }]
  });
  const go = (method: string, params?: any, headers?: any) => send(app, method, params, headers, '/m');
  eq((await go('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } })).serverInfo, { name: LAO, version: '7' });
  const tools = (await go('tools/list')).tools;
  is(tools.length, 4);
  eq(tools.find((x: any) => x.name === 'own').description, 'D');
  is((await go('tools/call', { name: 'own', arguments: { v: EMOJI } })).content[0].text, `own ${EMOJI}`);
  const one = tools.find((x: any) => x.name.includes('one')).name;
  eq(JSON.parse((await go('tools/call', { name: one, arguments: { id: LAO } }, { 'x-h': 'h', 'x-other': '1' })).content[0].text), { id: LAO, h: 'h' });
  eq((await go('resources/list')).resources, [{ uri: 'x://1', name: 'R', description: 'RD', mimeType: 'text/x' }]);
  eq((await go('resources/read', { uri: 'x://1' })).contents, [{ uri: 'x://1', mimeType: 'text/x', text: LAO }]);
  eq((await go('prompts/list')).prompts, [{ name: 'P', description: 'PD', arguments: [{ name: 'a', description: 'AD', required: true }] }]);
  is((await go('prompts/get', { name: 'P', arguments: { a: 'z' } })).messages[0].content.text, 'p z');
  is((await go('prompts/get', { name: 'P', arguments: {} })).error.code, -32602);
  const count = async (o: any) => (await send(make(o), 'tools/list')).tools.length;
  eq([await count({}), await count({ include: (r: any) => r.path === '/two' }), await count({ exclude: ['/adm'] }), await count({ expose: 'annotated' }), await count({ maxTools: 2 })], [3, 1, 2, 1, 2]);
  const status = async (o: any, method: string, params: any, headers: any) => (await make(o).request('/mcp', rpc(method, params, headers))).status;
  eq([await status({}, 'tools/list', {}, { origin: 'https://ok.test' }), await status({ allowedOrigins: ['https://ok.test'] }, 'tools/list', {}, { origin: 'https://ok.test' }), await status({ maxBodyBytes: 2000 }, 'tools/list', { x: 'y'.repeat(2000) }, {})], [403, 200, 413]);
  const depth = async (o: any) => (await send(make(o), 'tools/call', { name: one, arguments: { id: '1' } }, { 'x-bare-mcp-depth': '1' }));
  ok(JSON.stringify(await depth({})).toLowerCase().includes('depth'));
  ok(JSON.stringify(await depth({ maxDepth: 2 })).includes('\\"id\\"'));
});
const oauth = (t: Tools, o: any = {}) => { let who: any; const app = new t.App().get('/a', () => 1).use(t.lib.mcp({
  auth: { resource: 'https://api.test/mcp', authorizationServers: ['https://as.test'], scopesSupported: ['r', 'w'], requiredScopes: ['r'], toolScopes: { pay: ['w'] }, resourceDocumentation: 'https://docs.test', verifyToken: (tk: string) => (tk === 'bad' ? null : { sub: tk, scopes: tk.split(',') }), ...o },
  tools: [{ name: 'pay', description: '', inputSchema: {}, handler: (_: any, c: any) => { who = t.lib.getMcpAuth(c); return 'paid'; } }] })); return { app, who: () => who }; };
mcp({ covers: ['mcp.auth', 'mcp.auth.{resource,authorizationServers,scopesSupported,requiredScopes,toolScopes,resourceDocumentation,protectDiscovery,verifyToken}', 'getMcpAuth'], kind: 'basic', name: 'OAuth: metadata, 401 with a challenge, scopes, principal' }, async (t) => {
  const { app, who } = oauth(t);
  const go = (token?: string, method = 'tools/call') => app.request('/mcp', rpc(method, { name: 'pay', arguments: {} }, token ? { authorization: `Bearer ${token}` } : {}));
  const none = await go();
  ok(none.status === 401 && none.headers.get('www-authenticate')!.includes('oauth-protected-resource'));
  eq([(await go('bad')).status, (await go('w')).status, (await go('r')).status, (await go('r', 'tools/list')).status, (await go('r,w')).status], [401, 403, 403, 200, 200]);
  eq(who(), { sub: 'r,w', scopes: ['r', 'w'] });
  const meta: any = await (await app.request('/.well-known/oauth-protected-resource/mcp')).json();
  eq([meta.resource, meta.authorization_servers, meta.scopes_supported, meta.resource_documentation], ['https://api.test/mcp', ['https://as.test'], ['r', 'w'], 'https://docs.test']);
  ok((await app.request('/mcp')).status !== 401);
  is((await oauth(t, { protectDiscovery: true }).app.request('/mcp')).status, 401);
});
mcp({ covers: ['mcp', 'mcp.auth', 'mcp.auth.{resource,authorizationServers,verifyToken,requiredScopes,toolScopes}', 'mcp.{path,name,version,include,exclude,tools,resources,prompts,maxBodyBytes,maxDepth,expose,maxTools}', 'getMcpAuth'], kind: 'wrong-input', name: 'any request text is answered with an error, never a 5xx; a token check that fails lets nobody in' }, async (t) => {
  const app = new t.App().get('/one/:id', () => 1).use(t.lib.mcp({ prompts: [{ name: 'p', get: () => { throw new Error('x'); } }], resources: [{ uri: 'x://1', name: 'r', read: () => { throw new Error('x'); } }] }));
  await each([...TEXTS, 'null', '5', '[]', '{}', '[{}]', '{"jsonrpc":"2.0","id":{},"method":5}'], async (s) => ok((await app.request('/mcp', jsonInit(s))).status < 500));
  for (const m of ['tools/call', 'resources/read', 'prompts/get', 'nonsense', '__proto__']) await each([null, 5, [], {}, { name: 5 }, { name: '__proto__', arguments: 5 }, { uri: {} }, { uri: 'x://1' }, { name: 'p' }], async (p) => { const r = await app.request('/mcp', rpc(m, p)); const b: any = await r.json(); ok(r.status < 500 && (b.error || b.result), `${m}: ${r.status}`); });
  await each(TEXTS.filter((s) => s !== '\ud800'), async (id) => ok((await app.request('/mcp', rpc('tools/call', { name: 'get_one_id', arguments: { id } }))).status < 500));
  for (const verifyToken of [() => { throw new Error('x'); }, async () => undefined, () => false, () => 0, () => '']) is((await oauth(t, { verifyToken }).app.request('/mcp', rpc('tools/list', {}, { authorization: 'Bearer r' }))).status, 401);
  await failsWith(() => oauth(t, { resource: undefined }), /URL/i);
  is((await oauth(t, { verifyToken: undefined }).app.request('/mcp', rpc('tools/list', {}, { authorization: 'Bearer r' }))).status, 401);
  is(t.lib.getMcpAuth({ get: () => undefined, req: new Request('http://x.test') }), undefined);
  await wrongOptions(['path', 'name', 'version', 'exclude', 'tools', 'resources', 'prompts', 'maxBodyBytes', 'maxDepth', 'expose', 'maxTools'], (o) => new t.App().get('/', () => 1).use(t.lib.mcp(o)).request('/'));
});
