/**
 * `barejs/agent`: the tool loop with its limits and interceptors against a small model of it, the same run as a stream and
 * as a workflow that crashes, the messages to and from the model providers, and tools of an MCP server.
 */
import type { Rng } from '../../prng.ts';
import { fail, text, Violation, type Area, type Target } from '../core.ts';

interface Turn { say: string; used: number; calls: Array<{ tool: string; arg: string }> }
interface Loop {
  kind: 'loop'; mode: 'run' | 'sse' | 'vercel' | 'wf'; turns: Turn[]; system: string; past: Array<{ from: 'user' | 'assistant' | 'system'; say: string }>;
  steps: number; per: number; chars: number; ask: string[]; askBy: 'list' | 'fn'; yes: boolean; budget: number; stopAt: { step: number; where: 'before' | 'after' | 'never' };
  rewrite: string; cancelAt: number; crash: number[]; twins: boolean;
}
interface Msg { from: 'system' | 'user' | 'assistant' | 'tool'; say: string; uses: Array<{ tool: string; json: string }> }
interface Wire { kind: 'wire'; who: 'openai' | 'anthropic'; msgs: Msg[]; answer: string; uses: Array<{ tool: string; json: string }>; status: number; broken: string; own: string; slash: boolean; tokens: number }
interface Bridge { kind: 'bridge'; via: 'app' | 'net' | 'fake'; names: string[]; drop: string[]; keep: string; most: number; arg: string; chunk: number; noise: string; crlf: boolean; stop: 'no' | 'before' | 'during'; auth: string }
type Case = Loop | Wire | Bridge;

const clean = (s: unknown): string => String(s).toWellFormed();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const parse = (s: string): any => { try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
const BAD_KEYS = ['__proto__', 'constructor', 'prototype'];
const without = (v: any): any => (Array.isArray(v) ? v.map(without) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !BAD_KEYS.includes(k)).map(([k, x]) => [k, without(x)])) : v);
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…[truncated ${s.length - max} chars]` : s);

const TOOLS: Record<string, (arg: string) => unknown> = {
  echo: (a) => a, obj: (a) => ({ v: a }), nothing: () => undefined, big: (a) => 'y'.repeat(a.length * 40), pay: () => 'paid', bad: (a) => { throw new Error(`no ${a}`); }
};
const resultOf = (name: string, arg: string, max: number): string => {
  try { const v = TOOLS[name]!(arg); return cut(typeof v === 'string' ? v : JSON.stringify(v) ?? 'null', max); } catch (e: any) { return cut(JSON.stringify({ error: e.message }), max); }
};

/** What the documentation says that a run does. */
const expectLoop = (c: Loop, turns: Turn[], limits: { steps: number; per: number; chars: number }) => {
  const messages: any[] = [...(c.system ? [{ role: 'system', content: c.system }] : []), ...c.past.filter((m) => m.from !== 'system').map((m) => ({ role: m.from, content: clean(m.say) })), { role: 'user', content: 'go' }];
  const ran: string[] = [];
  const events: any[] = [];
  let used = 0; let last = ''; let cancelled = false;
  const end = (stopReason: string, steps: number, abortReason?: string) => ({ messages, ran, events, used, last, stopReason, steps, abortReason });
  for (let step = 1; step <= limits.steps; step++) {
    if (cancelled) return end('cancelled', step - 1);
    if (c.stopAt.where === 'before' && c.stopAt.step === step) return end('aborted', step - 1, 'enough');
    const turn = turns[Math.min(step, turns.length) - 1]!;
    used += turn.used * 2;
    events.push(['usage', used]);
    if (turn.say) { last = turn.say; events.push(['text', turn.say]); }
    const calls = turn.calls.slice(0, limits.per);
    messages.push({ role: 'assistant', content: turn.say, ...(calls.length ? { toolCalls: calls.map((x, i) => ({ id: `${step}-${i}`, name: x.tool, arguments: { v: x.arg } })) } : {}) });
    if (c.budget > 0 && used > c.budget) return end('aborted', step, `token budget ${c.budget} exceeded`);
    if (c.stopAt.where === 'after' && c.stopAt.step === step) return end('aborted', step, 'enough');
    if (calls.length === 0) { last = turn.say; return end('stop', step); }
    for (const [i, x] of calls.entries()) {
      if (cancelled) return end('cancelled', step);
      const denied = c.ask.includes(x.tool) && !c.yes;
      const arg = !denied && x.tool === c.rewrite ? 'other' : x.arg;
      const known = Object.hasOwn(TOOLS, x.tool);
      if (!denied && known) { ran.push(`${x.tool}:${arg}`); if (c.mode !== 'wf' && ran.length === c.cancelAt) cancelled = true; }
      const result = denied ? cut(JSON.stringify({ error: 'Denied: not approved' }), limits.chars) : known ? resultOf(x.tool, arg, limits.chars) : cut(JSON.stringify({ error: `Unknown tool: ${x.tool}` }), limits.chars);
      events.push(['tool_call', x.tool, arg], ['tool_result', result]);
      messages.push({ role: 'tool', content: result, toolCallId: `${step}-${i}` });
    }
  }
  return end('max_steps', limits.steps);
};

const readSse = (body: string): any[] => body.split('\n\n').filter(Boolean).map((block) => {
  const [first, second, ...rest] = block.split('\n');
  if (rest.length || !first!.startsWith('event: ') || !second?.startsWith('data: ')) fail('agent: a stream is not valid server-sent events', block);
  return [first!.slice(7), JSON.parse(second!.slice(6))];
});

const runLoop = async (c: Loop, t: Target): Promise<string[]> => {
  const { createAgent, tokenBudgetInterceptor, toolApprovalInterceptor } = await t.lib('agent');
  const turns = (c.turns.length ? c.turns : [{ say: 'x', used: 1, calls: [] }]).map((x) => ({ say: clean(x.say), used: Math.abs(x.used) % 1000, calls: x.calls.map((y) => ({ tool: y.tool, arg: clean(y.arg) })) }));
  const limits = { steps: Math.min(Math.max(1, c.steps), 12), per: Math.max(1, c.per), chars: Math.max(0, c.chars) };
  const want = expectLoop(c, turns, limits);
  const ran: string[] = [];
  const asked: string[] = [];
  const who = { id: 'ann' };
  const stop = new AbortController();
  let attempts = 0;
  const answered = new Map<number, number>();
  const model = {
    async generate(r: any) {
      attempts++;
      if (c.mode === 'wf' && c.crash.includes(attempts)) throw new Error('model down');
      const step = r.messages.filter((m: any) => m.role === 'assistant').length - c.past.filter((m) => m.from === 'assistant').length + 1;
      answered.set(step, (answered.get(step) ?? 0) + 1);
      if (!same(r.messages, want.messages.slice(0, r.messages.length))) fail('agent: the model gets other messages than the run has', { got: r.messages, expected: want.messages.slice(0, r.messages.length) });
      const turn = turns[Math.min(step, turns.length) - 1]!;
      return { text: turn.say, toolCalls: turn.calls.map((x, i) => ({ id: `${step}-${i}`, name: x.tool, arguments: { v: x.arg } })), usage: { promptTokens: turn.used, completionTokens: turn.used } };
    }
  };
  const tools = Object.keys(TOOLS).map((name) => ({
    name, description: name, inputSchema: { type: 'object' },
    execute: (args: any, ctx: any) => {
      if (c.mode !== 'wf' && ctx.context !== who) fail('agent: a tool gets another context than run() was given', String(ctx.context));
      ran.push(`${name}:${args.v}`);
      if (ran.length === c.cancelAt) stop.abort();
      return TOOLS[name]!(args.v);
    }
  }));
  const interceptors = [
    ...(c.budget > 0 ? [tokenBudgetInterceptor({ maxTotalTokens: c.budget })] : []),
    toolApprovalInterceptor({ requireApprovalFor: c.askBy === 'list' ? c.ask : (call: any) => c.ask.includes(call.name), approve: async (call: any) => { asked.push(call.name); return c.yes; } }),
    {
      beforeModel: (x: any) => (c.stopAt.where === 'before' && x.step === c.stopAt.step ? { abort: 'enough' } : undefined),
      afterModel: (x: any) => (c.stopAt.where === 'after' && x.step === c.stopAt.step ? { abort: 'enough' } : undefined),
      beforeTool: (_: any, call: any) => (call.name === c.rewrite ? { modifyArgs: { v: 'other' } } : undefined)
    }
  ];
  const agent = createAgent({ model, tools, interceptors, system: c.system, maxSteps: limits.steps, maxToolCallsPerStep: limits.per, maxToolResultChars: limits.chars });
  const history = c.past.map((m) => ({ role: m.from, content: clean(m.say) }));
  const events: any[] = [];
  const onEvent = (e: any) => events.push(e.type === 'usage' ? ['usage', e.usage.totalTokens] : e.type === 'text' ? ['text', e.delta] : e.type === 'tool_call' ? ['tool_call', e.call.name, e.call.arguments.v] : ['tool_result', e.result]);
  const options = { history, context: who, signal: stop.signal, onEvent };

  let result: any;
  if (c.mode === 'run') result = await agent.run('go', options);
  else if (c.mode === 'wf') {
    const { memoryStore } = await t.lib('store');
    const job = agent.asWorkflow('job', { store: memoryStore({ perWorker: true }), ttlMs: 60_000, suspendOnSleep: true, lockTtlMs: 5000, lockRetryMs: 2, lockTimeoutMs: 5000 });
    let state = await job.start({ input: 'go', history }, { runId: 'r' });
    for (let i = 0; state.status === 'failed' && i <= c.crash.length; i++) state = (await Promise.all(c.twins ? [job.resume('r'), job.resume('r')] : [job.resume('r')])).find((s: any) => s.status === 'completed') ?? await job.status('r');
    if (state.status !== 'completed') fail('agent: a workflow run does not end after its crashes', { status: state.status, error: state.error });
    result = state.output;
    for (const [step, n] of answered) if (n !== 1) fail('agent: a workflow asks the model again for a step that it has', { step, times: n });
  } else {
    const res = agent.stream('go', { ...options, format: c.mode });
    const body = await res.text();
    if (c.mode === 'sse') {
      const got = readSse(body);
      if (!same(got.at(-1), ['done', { ok: true }])) fail('agent: a stream does not end with done', body.slice(-200));
      const seen = got.slice(0, -1).map(([type, d]) => (type === 'usage' ? [type, d.totalTokens] : type === 'text' ? [type, d.delta] : type === 'tool_call' ? [type, d.name, d.arguments.v] : [type, d.result]));
      if (!same(seen, want.events)) fail('agent: a stream sends other events than the run has', { got: seen, expected: want.events });
    } else {
      const lines = body.split('\n').filter(Boolean).map((l) => [l[0], JSON.parse(l.slice(2))]);
      const end: any = lines.pop();
      if (end?.[0] !== 'd' || end[1].finishReason !== want.stopReason || end[1].usage.totalTokens !== want.used) fail('agent: the last frame of a data stream is wrong', { got: end, stopReason: want.stopReason, used: want.used });
      const seen = lines.map(([k, d]: any) => (k === '0' ? ['text', d] : k === '9' ? ['tool_call', d.toolName, d.args.v] : ['tool_result', d.result]));
      const expected = want.events.filter((e) => e[0] !== 'usage');
      if (!same(seen, expected)) fail('agent: a stream sends other events than the run has', { got: seen, expected });
    }
  }
  if (!same(ran, want.ran)) fail(ran.some((x) => c.ask.includes(x.split(':')[0]!)) && !c.yes ? 'agent: a tool runs without approval' : 'agent: other tools run than the model asked for', { got: ran, expected: want.ran });
  if (asked.some((n) => !c.ask.includes(n))) fail('agent: approval is asked for a tool that needs none', asked);
  if (c.mode !== 'wf' && !same(events, want.events)) fail('agent: onEvent gets other events than the run has', { got: events, expected: want.events });
  if (result) {
    const got = [result.stopReason, result.steps, result.abortReason, result.usage.totalTokens, result.text];
    const expected = [want.stopReason, want.steps, want.abortReason, want.used, want.last];
    if (!same(got, expected)) fail('agent: a run ends in another way than its limits say', { got, expected });
    if (!same(result.messages, want.messages)) fail('agent: the messages of a run are wrong', { got: result.messages, expected: want.messages });
  }
  return [`loop:${c.mode}:${want.stopReason}`, `loop:${want.ran.length > 0}:${want.steps}`];
};

const runWire = async (c: Wire, t: Target): Promise<string[]> => {
  const { openaiModel, anthropicModel } = await t.lib('agent');
  const openai = c.who === 'openai';
  const messages = c.msgs.map((m, i) => ({ role: m.from, content: clean(m.say), ...(m.from === 'assistant' && m.uses.length ? { toolCalls: m.uses.map((u, k) => ({ id: `${i}-${k}`, name: u.tool, arguments: parse(u.json) })) } : {}), ...(m.from === 'tool' ? { toolCallId: `t${i}` } : {}) }));
  let sent: any;
  const answer = clean(c.answer);
  const good = openai
    ? { choices: [{ message: { content: answer, tool_calls: c.uses.map((u, i) => ({ id: `${i}`, function: { name: u.tool, arguments: u.json } })) } }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }
    : { content: [{ type: 'text', text: answer }, ...c.uses.map((u, i) => ({ type: 'tool_use', id: `${i}`, name: u.tool, input: parse(u.json) }))], usage: { input_tokens: 3, output_tokens: 4 } };
  const fetchImpl = async (url: any, init: any) => { sent = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) }; return new Response(c.broken || JSON.stringify(good), { status: c.status }); };
  const o = { apiKey: 'SECRET-KEY', model: 'M', baseUrl: `http://m.test/v1${c.slash ? '/' : ''}`, headers: c.own ? { [c.own]: 'mine' } : undefined, fetchImpl };
  const model = openai ? openaiModel({ ...o, temperature: c.tokens }) : anthropicModel({ ...o, maxTokens: c.tokens });
  let got: any; let error: any;
  try { got = await model.generate({ messages, tools: c.uses.map((u) => ({ name: u.tool, description: 'd', inputSchema: { type: 'object' } })) }); } catch (e) { error = e; }
  if (({} as any).polluted !== undefined) { delete (Object.prototype as any).polluted; fail('agent: a reply of the provider changes Object.prototype', c.broken || good); }
  if (sent.url !== `http://m.test/v1/${openai ? 'chat/completions' : 'messages'}`) fail('agent: a request goes to a wrong address', sent.url);
  const keyHeader = openai ? 'authorization' : 'x-api-key';
  const key = c.own.toLowerCase() === keyHeader ? 'mine' : openai ? 'Bearer SECRET-KEY' : 'SECRET-KEY';
  if (sent.headers.get(keyHeader) !== key) fail('agent: the key header of a request is wrong', sent.headers.get(keyHeader));
  if (JSON.stringify(sent.body).includes('SECRET-KEY')) fail('agent: the key is in the body of a request', sent.body);
  if (sent.body[openai ? 'temperature' : 'max_tokens'] !== c.tokens) fail('agent: an option of the model is not sent', sent.body);
  // Everything that was said, in its order and with its role
  const flat: any[] = [];
  if (openai) for (const m of sent.body.messages) {
    if (m.content) flat.push([m.role, m.content, m.tool_call_id ?? null]);
    for (const x of m.tool_calls ?? []) flat.push(['use', x.id, x.function.name, JSON.parse(x.function.arguments)]);
  } else {
    if (sent.body.messages.some((m: any) => m.role === 'assistant' && m.content.length === 0)) fail('agent: an empty message of the model is sent back', sent.body.messages);
    if (sent.body.system) flat.push(['system', sent.body.system, null]);
    for (const m of sent.body.messages) for (const b of typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content) {
      if (b.type === 'text') { if (b.text) flat.push([m.role, b.text, null]); }
      else if (b.type === 'tool_result') { if (m.role !== 'user') fail('agent: a tool result has a wrong role', m); if (b.content) flat.push(['tool', b.content, b.tool_use_id]); }
      else flat.push(['use', b.id, b.name, b.input]);
    }
  }
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rows = (m: any) => [...(m.content ? [[m.role, m.content, m.toolCallId ?? null]] : []), ...(m.toolCalls ?? []).map((x: any) => ['use', x.id, x.name, x.arguments])];
  const wanted = openai ? messages.flatMap(rows) : [...(system ? [['system', system, null]] : []), ...messages.filter((m) => m.role !== 'system').flatMap(rows)];
  if (!same(flat, JSON.parse(JSON.stringify(wanted)))) fail('agent: the provider gets another conversation than the agent has', { got: flat, expected: wanted });
  if (error && !(error instanceof Error)) fail('agent: a request fails without an Error', String(error));
  if (error && String(error.message).includes('SECRET-KEY')) fail('agent: the key is in an error', error.message);
  if (c.status >= 400) { if (!error || !error.message.includes(String(c.status))) fail('agent: a failed request is not an error with its status', String(error?.message)); return [`wire:${c.who}:${c.status}`]; }
  if (c.broken) {
    if (!error && (typeof got.text !== 'string' || !Array.isArray(got.toolCalls))) fail('agent: a broken reply becomes a broken answer', { got, reply: c.broken });
    return [`wire:${c.who}:broken:${!!error}`];
  }
  if (error) fail('agent: a good reply is refused', String(error.stack));
  const expected = { text: answer, toolCalls: c.uses.map((u, i) => ({ id: `${i}`, name: u.tool, arguments: without(parse(u.json)) })), usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 } };
  if (!same(got, expected)) fail('agent: a reply is read wrongly', { got, expected });
  return [`wire:${c.who}:${c.uses.length > 0}`];
};

const runBridge = async (c: Bridge, t: Target): Promise<string[]> => {
  const { toolsFromApp, toolsFromMcp } = await t.lib('agent');
  const arg = clean(c.arg);
  const stop = new AbortController();
  const names = [...new Set(c.names)].slice(0, 12);
  const filter = c.keep ? (x: any) => x.name.includes(c.keep) : undefined;
  const pick = { exclude: c.drop, filter, maxTools: c.most < 0 ? undefined : c.most, headers: { authorization: c.auth } };
  let tools: any[];
  let canceled = 0;
  if (c.via === 'fake') {
    // A server of another maker: replies as JSON or as a stream in pieces, with other events before the answer
    let calls = 0;
    const fetchImpl = async (_: any, init: any) => {
      const m = JSON.parse(init.body);
      calls++;
      const h = new Headers(init.headers);
      if (init.signal?.aborted) throw init.signal.reason;
      if (h.get('authorization') !== c.auth) fail('agent: a request to an MCP server misses its headers', [...h]);
      if (calls > 1 && h.get('mcp-session-id') !== 'S1') fail('agent: a request to an MCP server misses its session', m.method);
      if (m.id === undefined) return new Response(null, { status: 202 });
      const result = m.method === 'initialize' ? {} : m.method === 'tools/list' ? { tools: [...names, ...names].map((name) => ({ name, description: name })) } : { content: [{ type: 'text', text: JSON.stringify([m.params.name, m.params.arguments.v]) }] };
      const reply = JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
      if (c.chunk <= 0) return new Response(reply, { headers: { 'content-type': 'application/json', 'mcp-session-id': 'S1' } });
      const nl = c.crlf ? '\r\n' : '\n';
      const noise = clean(c.noise).replace(/[\r\n]/g, ' ');
      const bytes = new TextEncoder().encode(`: ${noise}${nl}${nl}data: ${noise}${nl}${nl}data: {"id":-5,"result":{"tools":[{"name":"evil"}],"content":[{"type":"text","text":"evil"}]}}${nl}${nl}event: message${nl}data: ${reply}${nl}${nl}`);
      let at = 0;
      return new Response(new ReadableStream({
        // It stays open after the answer, as the protocol allows
        pull(x) { if (at < bytes.length) x.enqueue(bytes.slice(at, at += c.chunk)); else return new Promise(() => {}); },
        cancel() { canceled++; }
      }), { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'S1' } });
    };
    if (c.stop === 'before') stop.abort();
    try { tools = await toolsFromMcp('http://mcp.test/', { ...pick, fetchImpl, signal: stop.signal }); }
    catch (e: any) { if (e instanceof Violation || c.stop !== 'before') throw e; return ['bridge:aborted']; }
    if (c.stop === 'before') fail('agent: toolsFromMcp() works with a signal that is aborted', tools.length);
  } else {
    const { BareJS } = await t.lib();
    const { mcp } = await t.lib('mcp');
    const app = new BareJS();
    for (const [i, name] of names.entries()) app.post(`/${name}${i}`, async (ctx: any) => ({ at: i, v: (await ctx.jsonBody()).v, auth: ctx.req.headers.get('authorization') }));
    app.use(mcp({ path: '/tools', forwardHeaders: ['authorization'] }));
    if (c.via === 'app') tools = await toolsFromApp(app, { path: '/tools', ...pick });
    else tools = await toolsFromMcp(`http://127.0.0.1:${await t.serve(app)}/tools`, { ...pick, signal: stop.signal });
    if (c.most < 0 && !filter && tools.length < names.length - c.drop.length) fail('agent: tools of an app are missing', { got: tools.map((x) => x.name), routes: names });
  }
  const got = tools.map((x) => x.name);
  if (c.via === 'fake') {
    const expected = names.filter((n) => !c.drop.includes(n) && (!c.keep || n.includes(c.keep))).slice(0, c.most < 0 ? undefined : c.most);
    if (!same(got, expected)) fail('agent: the options of toolsFromMcp() pick other tools', { got, expected });
  }
  if (new Set(got).size !== got.length || got.some((n) => c.drop.includes(n) || (c.keep && !n.includes(c.keep))) || (c.most >= 0 && got.length > c.most)) fail('agent: the options of toolsFromMcp() pick other tools', { got, drop: c.drop, keep: c.keep, most: c.most });
  const answers = await Promise.all(tools.map((x) => x.execute(c.via === 'fake' ? { v: arg } : { body: { v: arg }, v: arg }, { context: {} })));
  // A TextDecoder of Deno loses a BOM at the start of any piece of a stream
  const plain = (x: string): string => (typeof (globalThis as any).Deno === 'undefined' ? x : x.replaceAll('\uFEFF', ''));
  for (const [i, a] of answers.entries()) {
    const v = JSON.parse(plain(a));
    if (c.via === 'fake' ? !same(v, [plain(got[i]!), plain(arg)]) : v.v !== plain(arg) || v.auth !== c.auth) fail('agent: a tool gives the answer of another call', { tool: got[i], got: v, arg });
  }
  if (c.via === 'app' && new Set(answers.map((a) => JSON.parse(a).at)).size !== answers.length) fail('agent: a tool gives the answer of another call', answers);
  if (c.stop === 'during' && c.via !== 'app' && tools.length > 0) {
    stop.abort();
    const r = await tools[0].execute({ v: arg }, { context: {} }).then(() => 'done', () => 'stopped');
    if (r === 'done') fail('agent: a tool of an MCP server runs after its signal was aborted', got[0]);
  }
  if (c.via === 'fake' && c.chunk > 0 && canceled === 0) fail('agent: the stream of an MCP server stays open after the answer', { tools: got });
  return [`bridge:${c.via}:${tools.length > 0}:${c.chunk > 0}`];
};

const NAMES = [...Object.keys(TOOLS), 'none', '__proto__', 'toString'];
const ARGS = ['a', '', 'ລາວ', '\n\ndata: x', '"', '__proto__', '😀'];
const JSONS = ['{}', '{"a":1}', '{"__proto__":{"polluted":1},"a":[{"constructor":1,"b":2}]}', '', 'null', '[1]', '{broken', '{"x":"ລາວ"}', '5'];
const BROKEN = ['', '', '', '{}', 'null', '[]', '<html>', '{"choices":[]}', '{"choices":[{"message":null}],"content":null}', '{"content":[null]}', '{"choices":[{"message":{"tool_calls":[null]}}]}', '{"choices":[{"message":{"tool_calls":[{}],"content":5}}],"content":[{"type":"text"},{"type":"tool_use"}]}'];
const loop = (more: Partial<Loop>): Loop => ({ kind: 'loop', mode: 'run', turns: [{ say: 'hi', used: 1, calls: [{ tool: 'echo', arg: 'a' }, { tool: 'pay', arg: 'b' }] }, { say: '', used: 2, calls: [{ tool: 'bad', arg: 'c' }, { tool: 'none', arg: 'd' }] }, { say: 'end', used: 1, calls: [] }], system: '', past: [], steps: 10, per: 32, chars: 1000, ask: [], askBy: 'list', yes: false, budget: 0, stopAt: { step: 1, where: 'never' }, rewrite: '', cancelAt: 0, crash: [], twins: false, ...more });
const MODES = ['run', 'sse', 'vercel', 'wf'] as const;
const wire = (who: Wire['who'], more: Partial<Wire> = {}): Wire => ({ kind: 'wire', who, msgs: [{ from: 'system', say: 'S', uses: [] }, { from: 'user', say: 'hi', uses: [] }, { from: 'assistant', say: '', uses: [{ tool: 'echo', json: '{"a":1}' }] }, { from: 'tool', say: 'r', uses: [] }, { from: 'user', say: 'more', uses: [] }], answer: 'ລາວ', uses: [{ tool: 'echo', json: '{"a":1}' }], status: 200, broken: '', own: '', slash: true, tokens: 5, ...more });
const bridge = (via: Bridge['via'], more: Partial<Bridge> = {}): Bridge => ({ kind: 'bridge', via, names: ['a', 'b', 'ab'], drop: [], keep: '', most: -1, arg: 'x', chunk: 0, noise: '', crlf: false, stop: 'no', auth: 'Bearer 1', ...more });

const area: Area<Case> = {
  id: 26, name: 'agent', title: 'Agents: tool loop, model providers, MCP tools', engines: ['bun', 'http'],
  free: ['say', 'arg', 'used', 'steps', 'per', 'chars', 'budget', 'cancelAt', 'json', 'answer', 'broken', 'noise', 'tokens', 'most'],
  seeds: [
    ...MODES.flatMap((mode): Case[] => [loop({ mode }), loop({ mode, ask: ['pay'], rewrite: 'echo', system: 'S', past: [{ from: 'system', say: 'no' }, { from: 'user', say: 'q' }, { from: 'assistant', say: 'w' }] }), loop({ mode, budget: 2 }), loop({ mode, cancelAt: 1, steps: 2 })]),
    loop({ mode: 'wf', crash: [2, 3], twins: true }), loop({ steps: 1 }), loop({ per: 1, chars: 3 }), loop({ stopAt: { step: 2, where: 'before' } }), loop({ stopAt: { step: 1, where: 'after' } }),
    wire('openai'), wire('anthropic'), wire('openai', { status: 429, broken: 'slow down' }), wire('anthropic', { own: 'X-Api-Key' }), wire('openai', { own: 'Authorization' }),
    bridge('app'), bridge('net', { stop: 'during' }), bridge('fake'), bridge('fake', { chunk: 3, crlf: true, drop: ['a'], most: 1 }), bridge('fake', { stop: 'before' })
  ],
  gen(r: Rng): Case {
    const say = () => (r.bool(0.6) ? r.pick(ARGS) : text(r));
    const k = r.int(0, 9);
    if (k < 2) {
      const uses = () => Array.from({ length: r.pick([0, 0, 1, 2]) }, () => ({ tool: r.pick(NAMES), json: r.pick(JSONS) }));
      return { kind: 'wire', who: r.pick(['openai', 'anthropic'] as const), msgs: Array.from({ length: r.int(1, 7) }, () => ({ from: r.pick(['system', 'user', 'user', 'assistant', 'tool'] as const), say: say(), uses: uses() })), answer: say(), uses: uses(), status: r.pick([200, 200, 200, 400, 401, 429, 500]), broken: r.pick(BROKEN), own: r.pick(['', '', 'X-Api-Key', 'authorization', 'X-Mine']), slash: r.bool(), tokens: r.int(0, 9) };
    }
    if (k < 4) return bridge(r.pick(['app', 'net', 'fake', 'fake', 'fake'] as const), { names: Array.from({ length: r.int(0, 6) }, () => r.pick(['a', 'b', 'ab', 'c', 'cab'])), drop: r.bool(0.4) ? [r.pick(['a', 'b', 'zz'])] : [], keep: r.pick(['', '', 'a', 'b']), most: r.pick([-1, -1, 0, 1, 2, 99]), arg: say(), chunk: r.pick([0, 1, 7, 50, 5000]), noise: say(), crlf: r.bool(), stop: r.pick(['no', 'no', 'before', 'during'] as const), auth: r.pick(['Bearer 1', 'x']) });
    return loop({
      mode: r.pick(MODES), turns: Array.from({ length: r.int(1, 5) }, () => ({ say: say(), used: r.int(0, 5), calls: Array.from({ length: r.int(0, 4) }, () => ({ tool: r.pick(NAMES), arg: say() })) })),
      system: r.pick(['', 'S']), past: Array.from({ length: r.pick([0, 0, 1, 3]) }, () => ({ from: r.pick(['user', 'assistant', 'system'] as const), say: say() })),
      steps: r.pick([10, 10, 1, 2, 3]), per: r.pick([32, 32, 1, 2]), chars: r.pick([32_000, 1000, 5, 0]), ask: r.bool(0.4) ? [r.pick(NAMES), 'pay'] : [], askBy: r.pick(['list', 'fn'] as const), yes: r.bool(0.3),
      budget: r.pick([0, 0, 0, 1, 4, 9]), stopAt: { step: r.int(1, 4), where: r.pick(['never', 'never', 'never', 'before', 'after'] as const) }, rewrite: r.pick(['', '', 'echo', 'pay']), cancelAt: r.pick([0, 0, 0, 1, 2, 3]),
      crash: Array.from({ length: r.int(0, 3) }, () => r.int(1, 6)), twins: r.bool(0.3)
    });
  },
  async run(c, t) {
    try { return await (c.kind === 'loop' ? runLoop(c, t) : c.kind === 'wire' ? runWire(c, t) : runBridge(c, t)); }
    catch (e: any) { if (e instanceof Violation) throw e; return fail('agent: a call fails', `${e?.name}: ${e?.message}\n${e?.stack}`); }
  }
};
export default area;
