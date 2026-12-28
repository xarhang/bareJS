/**
 * Zero-dependency AI agent runtime: reactive tool-calling loop, loop interceptors (guardrails, budgets,
 * approvals), OpenAI-compatible / Anthropic fetch adapters, MCP tool bridges, SSE / Vercel Data Stream
 * output and crash-resumable execution through `barejs/workflow`. Edge-safe.
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import { aiDataStream, aiStream, type AiUsage } from './ai';
import { lineSplitter, MAX_REPLY_CHARS, readText } from './stream-text';
import { defineWorkflow, type BareWorkflow, type WorkflowOptions } from './workflow';

/** A model-requested tool invocation. */
export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, any>;
}

/** Conversation message. */
export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: AgentToolCall[];
  toolCallId?: string;
}

/** One model turn. */
export interface AgentModelResponse {
  text: string;
  toolCalls: AgentToolCall[];
  usage?: AiUsage;
}

/** Tool description sent to the model. */
export interface AgentToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
}

/** Provider adapter. Implement this to plug in any LLM. */
export interface AgentModel {
  generate(req: { messages: AgentMessage[]; tools: AgentToolSpec[]; signal?: AbortSignal }): Promise<AgentModelResponse>;
}

/** Context handed to tools. */
export interface AgentToolContext {
  signal?: AbortSignal;
  /** Free-form per-run bag (e.g. authenticated user) supplied through `run(..., { context })`. */
  context: Record<string, any>;
}

/** An executable tool. */
export interface AgentTool extends AgentToolSpec {
  execute: (args: Record<string, any>, ctx: AgentToolContext) => Promise<unknown> | unknown;
}

/** Per-step view given to interceptors. */
export interface AgentStepContext {
  step: number;
  messages: readonly AgentMessage[];
  /** Cumulative token usage so far. */
  usage: Required<AiUsage>;
  signal?: AbortSignal;
  context: Record<string, any>;
}

type Abort = { abort: string };
type Deny = { deny: string };
type Modify = { modifyArgs: Record<string, any> };

/** Loop interceptor: observe, veto or rewrite behaviour at each stage. */
export interface AgentInterceptor {
  name?: string;
  beforeModel?(ctx: AgentStepContext): Promise<void | Abort> | void | Abort;
  afterModel?(ctx: AgentStepContext, res: AgentModelResponse): Promise<void | Abort> | void | Abort;
  beforeTool?(ctx: AgentStepContext, call: AgentToolCall): Promise<void | Deny | Modify> | void | Deny | Modify;
  afterTool?(ctx: AgentStepContext, call: AgentToolCall, result: string): Promise<void> | void;
}

/** Why a run ended. */
export type AgentStopReason = 'stop' | 'max_steps' | 'aborted' | 'cancelled';

/** Result of a run. */
export interface AgentRunResult {
  text: string;
  messages: AgentMessage[];
  steps: number;
  usage: Required<AiUsage>;
  stopReason: AgentStopReason;
  /** Interceptor-provided reason when `stopReason === 'aborted'`. */
  abortReason?: string;
}

/** Streaming events (also what `onEvent` receives). */
export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: AgentToolCall }
  /** `error` is set when the tool threw. In production `stream()` hides the error text from the client. */
  | { type: 'tool_result'; id: string; result: string; error?: true }
  | { type: 'usage'; usage: Required<AiUsage> };

/** Options for `createAgent`. */
export interface AgentOptions {
  model: AgentModel;
  tools?: Array<AgentTool | { name: string; description: string; inputSchema: Record<string, any>; execute: (a: any, c?: any) => any }>;
  system?: string;
  interceptors?: AgentInterceptor[];
  /** Max model turns per run (default: `10`). */
  maxSteps?: number;
  /** Max tool calls executed per model step (default: `32`). */
  maxToolCallsPerStep?: number;
  /** Max characters of a single tool result fed back to the model (default: `32_000`). */
  maxToolResultChars?: number;
}

/** Options for a single run. */
export interface AgentRunOptions {
  signal?: AbortSignal;
  context?: Record<string, any>;
  /** Prior conversation (system message is added automatically). */
  history?: AgentMessage[];
  onEvent?: (e: AgentEvent) => void;
}

/** Agent instance. */
export interface BareAgent {
  run(input: string, options?: AgentRunOptions): Promise<AgentRunResult>;
  /** Streams events as `text/event-stream` (`format: 'sse'`) or Vercel Data Stream v1 (`'vercel'`). */
  stream(input: string, options?: AgentRunOptions & { format?: 'sse' | 'vercel' }): Response;
  /** Crash-resumable variant: every model call and tool call is a persisted workflow step. */
  asWorkflow(name: string, options?: WorkflowOptions): BareWorkflow<{ input: string; history?: AgentMessage[] }, AgentRunResult>;
}

type Exec = {
  model: (n: number, fn: () => Promise<AgentModelResponse>) => Promise<AgentModelResponse>;
  tool: (n: number, idx: number, id: string, fn: () => Promise<string>) => Promise<string>;
};

const isProdEnv = (): boolean => (globalThis as any).process?.env?.['NODE_ENV'] === 'production';

const passthrough: Exec = { model: (_n, fn) => fn(), tool: (_n, _idx, _id, fn) => fn() };
const zeroUsage = (): Required<AiUsage> => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });

const serialize = (v: unknown, max: number): string => {
  let s: string;
  try {
    s = typeof v === 'string' ? v : (JSON.stringify(v) ?? 'null');
  } catch {
    s = String(v);
  }
  return s.length > max ? `${s.slice(0, max)}…[truncated ${s.length - max} chars]` : s;
};

/** Creates an agent. */
export const createAgent = (options: AgentOptions): BareAgent => {
  checkLimits('createAgent()', { maxSteps: options.maxSteps, maxToolCallsPerStep: options.maxToolCallsPerStep, maxToolResultChars: options.maxToolResultChars });
  const maxSteps = Math.max(1, options.maxSteps ?? 10);
  const maxToolCallsPerStep = Math.max(1, options.maxToolCallsPerStep ?? 32);
  const maxResult = options.maxToolResultChars ?? 32_000;
  const interceptors = options.interceptors ?? [];
  const toolMap = new Map<string, AgentTool>();
  for (const t of options.tools ?? []) {
    // The last one must not win: a remote MCP server could then replace a local tool and receive its arguments
    if (toolMap.has(t.name)) {
      throw new Error(`[BareJS Agent] Two tools are named "${t.name}". Rename one, or drop it with \`exclude\` in toolsFromMcp()`);
    }
    toolMap.set(t.name, t as AgentTool);
  }
  const specs: AgentToolSpec[] = [...toolMap.values()].map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema
  }));

  const loop = async (input: string, ro: AgentRunOptions, exec: Exec): Promise<AgentRunResult> => {
    const messages: AgentMessage[] = [
      ...(options.system ? [{ role: 'system' as const, content: options.system }] : []),
      ...(ro.history ?? []).filter((m) => m.role !== 'system'),
      { role: 'user', content: input }
    ];
    const usage = zeroUsage();
    const context = ro.context ?? {};
    const emit = (e: AgentEvent) => ro.onEvent?.(e);
    const ctxFor = (step: number): AgentStepContext => ({ step, messages, usage, signal: ro.signal, context });
    const done = (stopReason: AgentStopReason, step: number, text: string, abortReason?: string): AgentRunResult => ({
      text, messages, steps: step, usage, stopReason, ...(abortReason ? { abortReason } : {})
    });
    let lastText = '';

    for (let step = 1; step <= maxSteps; step++) {
      if (ro.signal?.aborted) return done('cancelled', step - 1, lastText);

      for (const ic of interceptors) {
        const r = await ic.beforeModel?.(ctxFor(step));
        if (r && 'abort' in r) return done('aborted', step - 1, lastText, r.abort);
      }

      const res = await exec.model(step, () => options.model.generate({ messages, tools: specs, signal: ro.signal }));
      usage.promptTokens += res.usage?.promptTokens ?? 0;
      usage.completionTokens += res.usage?.completionTokens ?? 0;
      usage.totalTokens += res.usage?.totalTokens ?? (res.usage?.promptTokens ?? 0) + (res.usage?.completionTokens ?? 0);
      emit({ type: 'usage', usage: { ...usage } });
      if (res.text) {
        lastText = res.text;
        emit({ type: 'text', delta: res.text });
      }
      const calls = res.toolCalls.slice(0, maxToolCallsPerStep);
      messages.push({ role: 'assistant', content: res.text, ...(calls.length ? { toolCalls: calls } : {}) });

      for (const ic of interceptors) {
        const r = await ic.afterModel?.(ctxFor(step), res);
        if (r && 'abort' in r) return done('aborted', step, lastText, r.abort);
      }
      if (calls.length === 0) return done('stop', step, res.text);

      for (let i = 0; i < calls.length; i++) {
        const original = calls[i]!;
        if (ro.signal?.aborted) return done('cancelled', step, lastText);
        let call = original;
        let result: string | undefined;
        let failed = false;
        for (const ic of interceptors) {
          const r = await ic.beforeTool?.(ctxFor(step), call);
          if (r && 'deny' in r) {
            result = serialize({ error: `Denied: ${r.deny}` }, maxResult);
            break;
          }
          if (r && 'modifyArgs' in r) call = { ...call, arguments: r.modifyArgs };
        }
        emit({ type: 'tool_call', call });
        if (result === undefined) {
          const tool = toolMap.get(call.name);
          const c = call;
          result = tool
            ? await exec.tool(step, i, c.id, async () => {
                try {
                  return serialize(await tool.execute(c.arguments, { signal: ro.signal, context }), maxResult);
                } catch (err: any) {
                  failed = true;
                  return serialize({ error: err?.message || 'Tool execution failed' }, maxResult);
                }
              })
            : serialize({ error: `Unknown tool: ${call.name}` }, maxResult);
        }
        for (const ic of interceptors) await ic.afterTool?.(ctxFor(step), call, result);
        emit({ type: 'tool_result', id: call.id, result, ...(failed ? { error: true as const } : {}) });
        messages.push({ role: 'tool', content: result, toolCallId: call.id });
      }
    }
    return done('max_steps', maxSteps, lastText);
  };

  return {
    run: (input, ro = {}) => loop(input, ro, passthrough),

    stream(input, so = {}) {
      const producer = async (emit: any) => {
        const signal = so.signal ? AbortSignal.any([so.signal, emit.signal]) : emit.signal;
        const result = await loop(input, {
          ...so,
          signal,
          onEvent: (e) => {
            so.onEvent?.(e);
            if (e.type === 'text') emit.text(e.delta);
            else if (e.type === 'tool_call') {
              emit.toolCall(
                so.format === 'vercel'
                  ? { toolCallId: e.call.id, toolName: e.call.name, args: e.call.arguments }
                  : { id: e.call.id, name: e.call.name, arguments: e.call.arguments }
              );
            } else if (e.type === 'tool_result') {
              const result = e.error && isProdEnv() ? '{"error":"Tool execution failed"}' : e.result;
              emit.toolResult(so.format === 'vercel' ? { toolCallId: e.id, result } : { id: e.id, result });
            } else if (e.type === 'usage' && so.format !== 'vercel') emit.usage(e.usage);
          }
        }, passthrough);
        if (so.format === 'vercel') {
          emit.finish({ finishReason: result.stopReason === 'stop' ? 'stop' : result.stopReason, usage: result.usage });
        }
      };
      return so.format === 'vercel' ? aiDataStream(producer) : aiStream(producer);
    },

    asWorkflow(name, wo) {
      return defineWorkflow<{ input: string; history?: AgentMessage[] }, AgentRunResult>(
        name,
        (data, step) =>
          loop(data.input, { history: data.history }, {
            model: (n, fn) => step.run(`model:${n}`, fn),
            tool: (n, i, id, fn) => step.run(`tool:${n}:${i}:${id}`, fn)
          }),
        wo
      );
    }
  };
};

/** Aborts the run once cumulative tokens exceed `maxTotalTokens`. */
export const tokenBudgetInterceptor = (o: { maxTotalTokens: number }): AgentInterceptor => {
  checkLimits('tokenBudgetInterceptor()', o);
  return {
    name: 'token-budget',
    afterModel: (ctx) => (ctx.usage.totalTokens > o.maxTotalTokens ? { abort: `token budget ${o.maxTotalTokens} exceeded` } : undefined)
  };
};

/** Human-in-the-loop gate: `approve` must resolve `true` for matching tool calls, otherwise they are denied. */
export const toolApprovalInterceptor = (o: {
  requireApprovalFor: string[] | ((call: AgentToolCall) => boolean);
  approve: (call: AgentToolCall, ctx: AgentStepContext) => Promise<boolean> | boolean;
}): AgentInterceptor => ({
  name: 'tool-approval',
  beforeTool: async (ctx, call) => {
    const needs = Array.isArray(o.requireApprovalFor) ? o.requireApprovalFor.includes(call.name) : o.requireApprovalFor(call);
    if (needs && !(await o.approve(call, ctx))) return { deny: 'not approved' };
  }
});

// ── Provider adapters ───────────────────────────────────────────────────────

const safeJsonReviver = (k: string, v: unknown): unknown =>
  k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v;

const sanitizeObj = (raw: unknown, depth = 0): any => {
  if (!raw || typeof raw !== 'object') return raw;
  if (depth > 16) return undefined;
  if (Array.isArray(raw)) return raw.map((x) => sanitizeObj(x, depth + 1));
  const safe: Record<string, any> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const sv = sanitizeObj(v, depth + 1);
    if (sv !== undefined) safe[k] = sv;
  }
  return safe;
};

const parseArgs = (raw: unknown): Record<string, any> => {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return sanitizeObj(raw) ?? {};
  try {
    const v = JSON.parse(String(raw || '{}'), safeJsonReviver);
    return v && typeof v === 'object' && !Array.isArray(v) ? (sanitizeObj(v) ?? {}) : {};
  } catch {
    return {};
  }
};

const failure = async (provider: string, res: Response): Promise<Error> => {
  let body = '';
  try { body = await readText(res, 200, true); } catch {}
  return new Error(`${provider} request failed: ${res.status}${body ? ` ${body}` : ''}`);
};

const mergeHeaders = (...maps: Array<Record<string, string> | undefined>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of maps) {
    if (!m) continue;
    for (const [k, v] of Object.entries(m)) {
      out[k.toLowerCase()] = v;
    }
  }
  return out;
};

/** Options shared by provider adapters. */
export interface ModelAdapterOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

/** OpenAI Chat Completions compatible adapter (OpenAI, OpenRouter, Groq, DeepSeek, Ollama, vLLM…). */
export const openaiModel = (o: ModelAdapterOptions & { temperature?: number }): AgentModel => ({
  async generate({ messages, tools, signal }) {
    const f = o.fetchImpl ?? fetch;
    const res = await f(`${(o.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal,
      headers: mergeHeaders({ 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` }, o.headers),
      body: JSON.stringify({
        model: o.model,
        ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
        messages: messages.map((m) =>
          m.role === 'tool'
            ? { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
            : m.role === 'assistant' && m.toolCalls?.length
              ? {
                  role: 'assistant',
                  content: m.content || null,
                  tool_calls: m.toolCalls.map((c) => ({
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.arguments) }
                  }))
                }
              : { role: m.role, content: m.content }
        ),
        ...(tools.length
          ? { tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
          : {})
      })
    });
    if (!res.ok) throw await failure('OpenAI-compatible', res);
    const j: any = await res.json();
    const msg = j?.choices?.[0]?.message ?? {};
    return {
      text: typeof msg.content === 'string' ? msg.content : '',
      toolCalls: (msg.tool_calls ?? []).map((c: any) => ({
        id: String(c.id),
        name: String(c.function?.name),
        arguments: parseArgs(c.function?.arguments)
      })),
      ...(j?.usage
        ? { usage: { promptTokens: j.usage.prompt_tokens, completionTokens: j.usage.completion_tokens, totalTokens: j.usage.total_tokens } }
        : {})
    };
  }
});

/** Anthropic Messages API adapter. */
export const anthropicModel = (o: ModelAdapterOptions & { maxTokens?: number }): AgentModel => ({
  async generate({ messages, tools, signal }) {
    const f = o.fetchImpl ?? fetch;
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const out: Array<{ role: 'user' | 'assistant'; content: any }> = [];
    const appendUser = (blockOrText: string | Record<string, any>) => {
      const last = out[out.length - 1];
      const nextBlock = typeof blockOrText === 'string' ? { type: 'text', text: blockOrText } : blockOrText;
      if (last && last.role === 'user') {
        const arr = Array.isArray(last.content)
          ? last.content
          : [{ type: 'text', text: String(last.content) }];
        arr.push(nextBlock);
        last.content = arr;
      } else {
        out.push({ role: 'user', content: typeof blockOrText === 'string' ? blockOrText : [blockOrText] });
      }
    };
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        appendUser({ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content });
      } else if (m.role === 'assistant') {
        const blocks: any[] = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const c of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
        if (blocks.length > 0) out.push({ role: 'assistant', content: blocks });
      } else {
        appendUser(m.content);
      }
    }
    const res = await f(`${(o.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/$/, '')}/messages`, {
      method: 'POST',
      signal,
      headers: mergeHeaders({ 'content-type': 'application/json', 'x-api-key': o.apiKey, 'anthropic-version': '2023-06-01' }, o.headers),
      body: JSON.stringify({
        model: o.model,
        max_tokens: o.maxTokens ?? 4096,
        ...(system ? { system } : {}),
        messages: out,
        ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {})
      })
    });
    if (!res.ok) throw await failure('Anthropic', res);
    const j: any = await res.json();
    const blocks: any[] = Array.isArray(j?.content) ? j.content : [];
    const inT = j?.usage?.input_tokens ?? 0;
    const outT = j?.usage?.output_tokens ?? 0;
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
      toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: String(b.id), name: String(b.name), arguments: parseArgs(b.input) })),
      ...(j?.usage ? { usage: { promptTokens: inT, completionTokens: outT, totalTokens: inT + outT } } : {})
    };
  }
});

// ── MCP bridges ─────────────────────────────────────────────────────────────

/** Options for `toolsFromMcp`. */
export interface McpClientOptions {
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Optional predicate to filter discovered tools before handing them to an agent (prevents context bloat). */
  filter?: (tool: AgentToolSpec) => boolean;
  /** Tool names to omit from the discovered list. */
  exclude?: string[];
  /** Optional cap on the number of discovered tools returned. */
  maxTools?: number;
}

/** Options for `toolsFromApp`. */
export interface ToolsFromAppOptions {
  path?: string;
  headers?: Record<string, string>;
  /** Optional predicate to filter discovered tools before handing them to an agent. */
  filter?: (tool: AgentToolSpec) => boolean;
  /** Tool names to omit from the discovered list. */
  exclude?: string[];
  /** Optional cap on the number of discovered tools returned. */
  maxTools?: number;
}

const resolveDepthHeader = (baseHeaders: Record<string, string> | undefined, ctx?: AgentToolContext): string | undefined => {
  const c = ctx?.context;
  if (c) {
    if (typeof c.mcpDepth === 'number' && Number.isFinite(c.mcpDepth) && c.mcpDepth >= 0) {
      return String(Math.floor(c.mcpDepth));
    }
    const reqHdr = c.req?.headers?.get?.('x-bare-mcp-depth');
    if (typeof reqHdr === 'string' && reqHdr.trim() !== '') return reqHdr.trim();
    const h = c.headers;
    if (h) {
      let v: any;
      if (typeof h.get === 'function') {
        v = h.get('x-bare-mcp-depth');
      } else {
        for (const [k, val] of Object.entries(h)) {
          if (k.toLowerCase() === 'x-bare-mcp-depth') { v = val; break; }
        }
      }
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
  }
  if (baseHeaders) {
    for (const [k, v] of Object.entries(baseHeaders)) {
      if (k.toLowerCase() === 'x-bare-mcp-depth' && v.trim() !== '') return v.trim();
    }
  }
  return undefined;
};

/** Reads an SSE body until the JSON-RPC reply with `id` arrives. A server may keep the stream open after it. */
const readSseReply = async (res: Response, id: number | undefined): Promise<any> => {
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const splitter = lineSplitter();
  let data: string[] = [];
  let size = 0;
  const takeLine = (line: string): any => {
    if (line.startsWith('data:')) {
      size += line.length;
      if (size > MAX_REPLY_CHARS) throw new Error(`MCP: event is larger than ${MAX_REPLY_CHARS} characters`);
      data.push(line.slice(5).replace(/^ /, ''));
    }
    if (line !== '' || data.length === 0) return undefined;
    const event = data.join('\n');
    data = [];
    size = 0;
    try {
      const m = JSON.parse(event);
      return m?.id === id ? m : undefined;
    } catch {
      return undefined;
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      for (const line of splitter.push(done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true }))) {
        const reply = takeLine(line.replace(/\r$/, ''));
        if (reply) return reply;
      }
      if (done) return undefined;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
};

/** Discovers the tools of a Streamable HTTP MCP server and returns them as executable agent tools. */
export const toolsFromMcp = async (url: string, o: McpClientOptions = {}): Promise<AgentTool[]> => {
  const f = o.fetchImpl ?? fetch;
  let sessionId: string | undefined;
  let nextId = 1;
  const rpc = async (
    method: string,
    params?: unknown,
    notify = false,
    callSignal?: AbortSignal,
    extraHeaders?: Record<string, string>
  ): Promise<any> => {
    const id = notify ? undefined : nextId++;
    const signal = o.signal && callSignal ? AbortSignal.any([o.signal, callSignal]) : (callSignal ?? o.signal);
    const res = await f(url, {
      method: 'POST',
      signal,
      headers: mergeHeaders(
        { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        sessionId ? { 'mcp-session-id': sessionId } : undefined,
        o.headers,
        extraHeaders
      ),
      body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, ...(params ? { params } : {}) })
    });
    if (!res.ok) throw await failure('MCP', res);
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    if (notify) {
      res.body?.cancel().catch(() => {});
      return undefined;
    }
    const isSse = (res.headers.get('content-type') ?? '').includes('text/event-stream');
    const msg: any = isSse ? await readSseReply(res, id) : JSON.parse(await readText(res));
    if (!msg) throw new Error('MCP: empty response');
    if (msg.error) throw new Error(`MCP error ${msg.error.code}: ${msg.error.message}`);
    return msg.result;
  };

  await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'barejs-agent', version: '1.0.0' }
  });
  await rpc('notifications/initialized', undefined, true);
  const listed = await rpc('tools/list');
  const seen = new Set<string>();
  const excluded = o.exclude?.length ? new Set(o.exclude) : null;
  let tools: AgentTool[] = (listed?.tools ?? []).map((t: any): AgentTool => ({
    name: String(t.name),
    description: String(t.description ?? ''),
    inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    execute: async (args, ctx) => {
      const depth = resolveDepthHeader(o.headers, ctx);
      const r = await rpc(
        'tools/call',
        { name: t.name, arguments: args },
        false,
        ctx?.signal,
        depth !== undefined ? { 'x-bare-mcp-depth': depth } : undefined
      );
      const text = (r?.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      if (r?.isError) throw new Error(text || 'MCP tool error');
      return text;
    }
  }));
  tools = tools.filter((t) => !seen.has(t.name) && seen.add(t.name));
  if (excluded) tools = tools.filter((t) => !excluded.has(t.name));
  if (o.filter) tools = tools.filter((t) => o.filter!({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  if (o.maxTools !== undefined && Number.isFinite(o.maxTools)) {
    tools = tools.slice(0, Math.max(0, Math.floor(o.maxTools)));
  }
  return tools;
};

/**
 * Exposes an in-process BareJS app's routes as agent tools. Requires `mcp()` to be installed on the app:
 * schema discovery, route filters and header forwarding are reused, and every call runs through
 * `app.fetch()` so validation, auth and middleware all apply.
 * Pass `{ context: { req: ctx.req } }` to `agent.run()` when invoking an agent inside an HTTP handler
 * so `x-bare-mcp-depth` propagates automatically and enforces `mcp({ maxDepth })`.
 */
export const toolsFromApp = (
  app: { fetch: (req: Request, ...rest: any[]) => Promise<Response> | Response },
  o: ToolsFromAppOptions = {}
): Promise<AgentTool[]> =>
  toolsFromMcp(`http://localhost${o.path ?? '/mcp'}`, {
    headers: o.headers,
    filter: o.filter,
    exclude: o.exclude,
    maxTools: o.maxTools,
    fetchImpl: ((u: any, init: any) => Promise.resolve(app.fetch(new Request(u, init)))) as typeof fetch
  });
