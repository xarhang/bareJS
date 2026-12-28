/** More wrong input: options and methods that take text, numbers or callbacks and have only a basic check elsewhere. */
import { LAO, TEXTS, WRONG, capture, checksOf, each, eq, failsWith, is, jsonInit, ok, through, until, wrongOptions } from './lib.ts';

const both = checksOf('', 'edge');
const main = checksOf('');
const noStatusBreak = (s: string) => s !== '\ud800';
/** Runs `f`; an error must be an `Error`. Gives undefined after an error. */
const orError = async <T>(f: () => T | Promise<T>): Promise<T | undefined> => { try { return await f(); } catch (e) { ok(e instanceof Error, `threw ${String(e)}`); return undefined; } };

both({ covers: ['Ctx.setHeader()', 'Ctx.setCookie.{httpOnly,secure}', 'Ctx.ip', 'App.setNotFound()'], kind: 'wrong-input', name: 'no text as header or cookie value adds a header line; any not-found answer works' }, async (t) => {
  capture(t, 'error');
  await each([...TEXTS, ...WRONG] as any[], async (v) => {
    const r = await through(t, [], {}, (c: any) => { try { c.setHeader('x-a', v); } catch {} try { c.setCookie('a', v, { httpOnly: v, secure: v }); } catch {} return c.json({ ip: c.ip ?? null }); });
    ok(r.status < 500 || typeof v === 'string', String(r.status));
    is(r.headers.get('x-injected'), null);
    const lost = await orError(() => new t.App().setNotFound(() => v).request('/none'));
    ok(lost === undefined || lost instanceof Response);
  });
});
main({ covers: ['Ctx.problem.{type,title,status,detail,instance}'], kind: 'wrong-input', name: 'a problem answer with any value is still problem+json' }, async (t) => {
  capture(t, 'error');
  for (const o of ['type', 'title', 'detail', 'instance']) await each(TEXTS, async (v) => {
    const r = await through(t, [], {}, (c: any) => c.problem(418, { title: 'x', [o]: v }));
    eq([r.status, r.headers.get('content-type')!.split(';')[0], typeof (await r.json())], [418, 'application/problem+json', 'object']);
  });
  await each(WRONG, async (status) => { const r = await through(t, [], {}, (c: any) => c.problem(status, { title: 'x' })); ok(r instanceof Response && r.status >= 200); });
});
main({ covers: ['App.docs()', 'App.docs.servers.{url,description}', 'App.docs.tags.{name,description}', 'App.useLog()', 'App.onStart()'], kind: 'wrong-input', name: 'wrong setup values are refused or the app still answers' }, async (t) => {
  capture(t);
  for (const o of ['servers', 'tags']) await each(WRONG, async (v) => { const r = await orError(() => new t.App().get('/', () => 1).docs('/d', { [o]: [{ url: v, name: v, description: v }] }).request('/d/json')); ok(!r || r.status === 200, String(r?.status)); });
  await each(WRONG, async (v) => {
    const a = await orError(() => new t.App().useLog(v).get('/', () => 1).request('/'));
    ok(!a || a.status === 200);
    const b = await orError(() => new t.App().onStart(v).get('/', () => 1).request('/'));
    ok(!b || b.status === 200);
  });
});
both({ covers: ['generateOpenAPISpec.servers.{url,description}', 'generateOpenAPISpec.tags.{name,description}'], kind: 'wrong-input', name: 'any text comes back as it is' }, (t) => each(TEXTS, (s) => {
  const spec = JSON.parse(JSON.stringify(t.lib.generateOpenAPISpec([], { servers: [{ url: s, description: s }], tags: [{ name: s, description: s }] })));
  eq([spec.servers, spec.tags], [[{ url: s, description: s }], [{ name: s, description: s }]]);
}));
main({ covers: ['App.ws.{query,headers,allowedOrigins,response,onValidationError}'], kind: 'wrong-input', name: 'a socket opens only with the right query, header and origin' }, async (t) => {
  const { Type } = t.lib;
  const app = new t.App().ws('/s', { query: Type.Object({ n: Type.Integer() }), headers: Type.Object({ 'x-h': Type.String({ minLength: 1 }) }), allowedOrigins: ['https://ok.test'], open: (ws: any) => { ws.send('in'); }, message() {} });
  const go = async (query: any, headers: any) => { let end = ''; const ws = t.lib.bareClient(app).ws('/s', { query, headers }); ws.onMessage((m: any) => { end ||= m; }); ws.onClose((c: number) => { end ||= String(c); }); await until(() => end); ws.close(); return end; };
  is(await go({ n: 1 }, { 'x-h': 'h', origin: 'https://ok.test' }), 'in');
  await each(TEXTS.filter(noStatusBreak), async (n) => { if (n !== '0') is(await go({ n }, { 'x-h': 'h' }), '1008'); });
  is(await go({ n: 1 }, {}), '1008');
  for (const origin of ['https://evil.test', 'null', 'https://ok.test.evil.test']) is(await go({ n: 1 }, { 'x-h': 'h', origin }), '1008');
});
checksOf('', 'edge', 'client')({ covers: ['bareClient.transformer', 'bareClient().{safe,rpc,treaty}', 'bareRpc.{headers,fetch,transformer}'], kind: 'wrong-input', name: 'odd path parts stay one part; a transformer or fetch that throws is an error' }, async (t) => {
  const { BareJS } = await t.load('');
  const app = new BareJS().get('/a/:id', (c: any) => c.json(c.params.id)).post('/p', async (c: any) => c.json(await c.req.json()));
  const api = t.lib.bareClient(app);
  await each(TEXTS.filter((s) => s && noStatusBreak(s)), async (s) => { is((await api.rpc.a(s).get()).data, s); is((await api.treaty.a({ id: s }).get()).data, s); is((await api.safe.get('/a/:id', { params: { id: s } })).data, s); });
  const bad = { serialize: () => { throw new Error('ser'); }, deserialize: (v: any) => v };
  await failsWith(() => t.lib.bareRpc(app, { transformer: bad }).p.post({ body: {} }), /ser/);
  await failsWith(() => t.lib.bareRpc('http://x.test', { fetch: async () => { throw new Error('net'); } }).p.get(), /net/);
  await failsWith(() => t.lib.bareRpc(app, { headers: { 'a b': 'c' } }).p.get(), /./);
});
checksOf('', 'edge', 'html')({ covers: ['{html,raw}().toResponse()'], kind: 'wrong-input', name: 'a bad status or header is an error, not a broken answer' }, async (t) => {
  for (const node of [t.lib.html`x`, t.lib.raw('x')]) {
    await each([0, 99, 600, NaN], (s) => failsWith(() => node.toResponse(s), /./));
    await failsWith(() => node.toResponse(200, { 'x-a': 'a\r\nb: c' }), /./);
  }
});
main({ covers: ['schemaValidator.response'], kind: 'wrong-input', name: 'an answer that does not match the schema shows no undeclared field' }, async (t) => {
  capture(t, 'error');
  const { Type } = t.lib;
  await each([{ a: 1, secret: 1 }, { secret: 1 }, [{ secret: 1 }], null, 'x', { a: { secret: 1 } }], async (v: any) => {
    const r = await new t.App().get('/', { response: Type.Object({ a: Type.String() }) }, (c: any) => c.json(v)).request('/');
    ok(!(await r.text()).includes('secret'));
  });
});
both({ covers: ['redisStore().acquireToken()'], kind: 'wrong-input', name: 'only a clear yes of the server is a lock' }, async (t) => {
  for (const answer of [null, undefined, 0, false, 'NO', {}]) is(await t.lib.redisStore({ send: async () => answer }).acquireToken('k'), null, String(answer));
});
checksOf('mcp')({ covers: ['mcp.tools.{name,inputSchema,handler}', 'mcp.resources.{uri,mimeType,read}', 'mcp.prompts.{name,arguments,get}', 'mcp.prompts.arguments.{name,required}', 'mcp.{allowedOrigins,forwardHeaders}', 'mcp.auth.{scopesSupported,protectDiscovery}'], kind: 'wrong-input', name: 'callbacks that throw or give odd values are answered with a result or an error' }, async (t) => {
  await each([() => { throw new Error('x'); }, () => undefined, () => null, () => 5, () => LAO, async () => ({ blob: 1 }), () => []] as any[], async (f) => {
    const app = new t.App().use(t.lib.mcp({ tools: [{ name: 'f', description: '', inputSchema: {}, handler: f }], resources: [{ uri: 'x://1', name: 'r', read: f }], prompts: [{ name: 'p', get: f }] }));
    for (const [method, params] of [['tools/call', { name: 'f' }], ['resources/read', { uri: 'x://1' }], ['prompts/get', { name: 'p' }]]) {
      const r = await app.request('/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method, params }));
      const b: any = await r.json();
      ok(r.status === 200 && b.id === 1 && (b.result || b.error), `${method}: ${r.status} ${JSON.stringify(b)}`);
    }
  });
  await wrongOptions(['allowedOrigins', 'forwardHeaders'], async (o) => { const r = await new t.App().get('/', () => 1).use(t.lib.mcp(o)).request('/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { origin: 'https://evil.test' })); ok(r.status !== 200, 'a foreign origin came in'); return r; }, { allow: [500] });
});
checksOf('ai')({ covers: ['{aiStream,aiDataStream}.{headers,status}', 'aiStream(emit).{toolResult,usage,done}()', 'aiDataStream(emit).{toolCall,toolResult,finish}()'], kind: 'wrong-input', name: 'values without JSON and events after the end do not break the stream; a bad status is an error' }, async (t) => {
  const { aiStream, aiDataStream } = t.lib;
  await each(WRONG as any[], async (v) => {
    ok((await aiStream((e: any) => { e.toolResult(v); e.usage(v); e.done(); e.done(); }).text()).endsWith('event: done\ndata: {"ok":true}\n\n'));
    ok((await aiDataStream((e: any) => { e.data(v); e.toolCall({ toolCallId: v, toolName: v, args: v }); e.toolResult({ toolCallId: v, result: v }); e.finish({ finishReason: v }); e.finish(); }).text()).split('\n').filter((l: string) => l.startsWith('d:')).length === 1);
  });
  for (const make of [aiStream, aiDataStream]) { await each([99, 600, NaN], (status) => failsWith(() => make(() => {}, { status }), /./)); await failsWith(() => make(() => {}, { headers: { a: 'x\r\ny: z' } }), /./); }
});
checksOf('queue')({ covers: ['createQueue().{restore,stats,deadLetter,stop}()', 'createQueue().restore.claimLockMs'], kind: 'wrong-input', name: 'a damaged snapshot is not run; stop twice' }, async (t) => {
  const { memoryStore } = await t.load('store');
  await each([null, 5, 'x', [], {}, { pending: 'x', active: 5, delayed: {}, deadLetters: null }, { delayed: [null, {}] }], async (snapshot) => {
    const store = memoryStore();
    await store.set('bare:queue', snapshot);
    const q = t.lib.createQueue({ store });
    is(await q.restore({ claimLockMs: -1 }), 0);
    eq([q.stats().pending, q.deadLetter()], [0, []]);
    await q.stop(); await q.stop();
  });
});
checksOf('agent')({ covers: ['toolApprovalInterceptor', 'toolApprovalInterceptor.requireApprovalFor', 'toolApprovalInterceptor().beforeTool()', 'createAgent.interceptors', 'createAgent().run.{context,history,onEvent}', 'createAgent().asWorkflow()'], kind: 'wrong-input', name: 'a wrong approval list never lets the tool run; a hook that throws ends the run' }, async (t) => {
  const { createAgent, toolApprovalInterceptor } = t.lib;
  const model = () => { let i = 0; return { generate: async () => (i++ ? { text: 'end', toolCalls: [] } : { text: '', toolCalls: [{ id: '1', name: 'pay', arguments: {} }] }) }; };
  let ran = 0;
  const tools = [{ name: 'pay', description: '', inputSchema: {}, execute: () => { ran++; } }];
  await each([undefined, null, 'pay', 5, {}] as any[], async (requireApprovalFor) => { await orError(() => createAgent({ model: model(), tools, interceptors: [toolApprovalInterceptor({ requireApprovalFor, approve: () => false })] }).run('x')); is(ran, 0); });
  await each([undefined, null, 0, ''] as any[], async (answer) => { await createAgent({ model: model(), tools, interceptors: [toolApprovalInterceptor({ requireApprovalFor: ['pay'], approve: async () => answer })] }).run('x'); is(ran, 0); });
  for (const at of ['beforeModel', 'afterModel', 'beforeTool', 'afterTool']) await failsWith(() => createAgent({ model: model(), tools, interceptors: [{ [at]: () => { throw new Error(at); } }] }).run('x'), new RegExp(at));
  is((await createAgent({ model: model(), tools }).run('x', { context: undefined, history: [], onEvent: undefined })).text, 'end');
  is((await createAgent({ model: { generate: async () => { throw new Error('down'); } } }).asWorkflow('w').start({ input: 'x' })).status, 'failed');
});
checksOf('agent')({ covers: ['tokenBudgetInterceptor', 'tokenBudgetInterceptor.maxTotalTokens', 'tokenBudgetInterceptor().afterModel()'], kind: 'wrong-input', name: 'a budget that is not a number is refused or stops the run' }, (t) => each([NaN], (maxTotalTokens) => {
  let ic: any;
  try { ic = t.lib.tokenBudgetInterceptor({ maxTotalTokens }); } catch { return; }
  ok(ic.afterModel({ usage: { totalTokens: 1e9 } }, {})?.abort, 'a thousand million tokens were allowed');
}));
checksOf('memory')({ covers: ['createMemory.{embed,maxContentLength,defaultTtlMs}', 'storeMemoryDriver', 'storeMemoryDriver.{prefix,lock}', 'memoryDriver', 'toAgentTools', 'toMcpTools', 'createMemory().search.includeLinked', '{memoryDriver,storeMemoryDriver}().{put,get,delete,list}()'], kind: 'wrong-input', name: 'odd vectors, limits and prefixes; a driver that gives records of others' }, async (t) => {
  const { createMemory, memoryDriver, storeMemoryDriver, toAgentTools, toMcpTools } = t.lib;
  const { memoryStore } = await t.load('store');
  const A = { tenantId: 't', userId: 'a' };
  await each([[], [0, 0], [NaN], null, 'x', [1, 2, 3]] as any[], async (v) => { let n = 0; const m = createMemory({ embed: () => (n++ ? v : [1, 0]) }); await m.save(A, { id: '1', content: 'one two' }); const r = await orError(() => m.search(A, 'one', { includeLinked: true })); ok(!r || r.every((x: any) => Number.isFinite(x.score)), JSON.stringify(r)); });
  await failsWith(() => createMemory({ defaultTtlMs: NaN }), /"defaultTtlMs" is not a number/);
  await each([-1, 0, null] as any[], async (v) => { const m = createMemory({ defaultTtlMs: v }); await m.save(A, { id: '1', content: 'x' }); ok(await m.get(A, '1')); });
  await failsWith(() => createMemory({ maxContentLength: 0 }).save(A, { content: 'x' }), /exceeds/);
  await each(['', LAO, '%', '*'], async (prefix) => { const d = storeMemoryDriver(memoryStore(), { prefix }); const m = createMemory({ driver: d }); await m.save(A, { id: '1', content: 'x' }); eq([(await m.list(A)).length, (await m.list({ ...A, userId: 'b' })).length], [1, 0]); });
  const good = memoryDriver();
  const leaky = createMemory({ driver: { ...good, get: async () => (await good.list({ ...A, namespace: 'default' }))[0], list: () => good.list({ ...A, namespace: 'default' }) } });
  await leaky.save(A, { id: '1', content: 'private' });
  eq([await leaky.get({ ...A, userId: 'b' }, '1'), await leaky.list({ ...A, userId: 'b' }), await leaky.search({ ...A, userId: 'b' }, 'private')], [undefined, [], []]);
  for (const tools of [toAgentTools(leaky, A), toMcpTools(leaky, () => A)]) for (const x of tools) await each([{}, { id: 5, query: 5, content: 5, from: 5, to: 5 }, { id: '', query: '', content: '', from: '', to: '' }], (a) => failsWith(() => (x.execute ?? x.handler)(a, {}), /./));
});
checksOf('workflow')({ covers: ['defineWorkflow().start.runId', 'defineWorkflow().sendEvent.bufferIfNotFound', 'defineWorkflow.suspendOnSleep'], kind: 'wrong-input', name: 'odd run ids and flags' }, async (t) => {
  const wf = t.lib.defineWorkflow('w', (x: any) => x);
  await each([undefined, null, ''] as any[], async (runId) => { const r = await orError(() => wf.start(LAO, { runId })); if (r) eq([r.status, r.output, typeof r.runId], ['completed', LAO, 'string']); });
  await each([undefined, null, 0, ''] as any[], (bufferIfNotFound) => failsWith(() => wf.sendEvent('none', 'e', 1, { bufferIfNotFound }), /./));
});
