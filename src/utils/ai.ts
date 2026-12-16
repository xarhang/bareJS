/**
 * AI/LLM streaming helpers: structured SSE (`aiStream`), Vercel AI SDK Data Stream Protocol v1 (`aiDataStream`), and `parseOpenAISSE`.
 *
 * @module
 */

/** Configuration and type contract for `AiUsage`. */
export interface AiUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** Configuration and type contract for `AiStreamEmitter`. */
export interface AiStreamEmitter {
  /** AbortSignal triggered automatically when the client disconnects. */
  readonly signal: AbortSignal;
  /** Stream an incremental text token/delta (`event: text`). */
  text(delta: string): void;
  /** Stream a structured JSON object (`event: json`). */
  json(data: unknown): void;
  /** Stream a tool-call invocation (`event: tool_call`). */
  toolCall(call: { id: string; name: string; arguments: unknown }): void;
  /** Stream a tool-call result (`event: tool_result`). */
  toolResult(res: { id: string; result: unknown }): void;
  /** Stream token usage metadata (`event: usage`). */
  usage(usage: AiUsage): void;
  /** Stream an error event (`event: error`). */
  error(message: string, code?: string): void;
  /** Signal stream completion (`event: done`). */
  done(): void;
}

/** Configuration and type contract for `AiStreamOptions`. */
export interface AiStreamOptions {
  /** Additional response headers. */
  headers?: Record<string, string>;
  /** HTTP status code (default: `200`). */
  status?: number;
}

/** Configuration and type contract for `OpenAIStreamChunk`. */
export interface OpenAIStreamChunk {
  text?: string;
  toolCalls?: Array<{ index?: number; id?: string; name?: string; arguments?: string }>;
  finishReason?: string | null;
  usage?: AiUsage;
}

const _enc = new TextEncoder();

/**
 * Zero-dependency AI/LLM SSE streaming helper.
 * Links client disconnect (`ReadableStream.cancel`) to an `AbortController` so upstream LLM calls
 * are immediately aborted when the user clicks Stop.
 */
export const aiStream = (
  producer: (emit: AiStreamEmitter) => Promise<void> | void,
  options: AiStreamOptions = {}
): Response => {
  const abortController = new AbortController();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendEvent = (event: string, data: unknown) => {
        if (closed) return;
        try {
          const payload = typeof data === 'string' ? JSON.stringify({ delta: data }) : JSON.stringify(data);
          controller.enqueue(_enc.encode(`event: ${event}\ndata: ${payload}\n\n`));
        } catch {
          closed = true;
          abortController.abort();
          try { controller.close(); } catch {}
        }
      };

      const finish = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch {}
      };

      const emit: AiStreamEmitter = {
        signal: abortController.signal,
        text: (delta) => sendEvent('text', { delta }),
        json: (data) => sendEvent('json', data),
        toolCall: (call) => sendEvent('tool_call', call),
        toolResult: (res) => sendEvent('tool_result', res),
        usage: (u) => sendEvent('usage', u),
        error: (message, code) => sendEvent('error', { message, ...(code ? { code } : {}) }),
        done: () => {
          sendEvent('done', { ok: true });
          finish();
        }
      };

      try {
        await producer(emit);
        if (!closed) {
          sendEvent('done', { ok: true });
          finish();
        }
      } catch (err: any) {
        if (!closed && !abortController.signal.aborted) {
          const msg = isProdEnv() ? 'AI stream failed' : (err?.message || 'AI stream failed');
          sendEvent('error', { message: msg });
          finish();
        }
      }
    },
    cancel() {
      closed = true;
      abortController.abort();
    }
  });

  return new Response(stream, {
    status: options.status ?? 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      ...(options.headers ?? {})
    }
  });
};

/** Configuration and type contract for `AiDataStreamEmitter`. */
export interface AiDataStreamEmitter {
  /** AbortSignal triggered automatically when the client disconnects. */
  readonly signal: AbortSignal;
  /** Emit a text delta frame (`0:"..."\n`). */
  text(delta: string): void;
  /** Emit a custom structured data frame (`2:[...]\n`). */
  data(item: unknown): void;
  /** Emit a protocol error frame (`3:"..."\n`). */
  error(message: string): void;
  /** Emit a tool call frame (`9:{...}\n`). */
  toolCall(call: { toolCallId: string; toolName: string; args: unknown }): void;
  /** Emit a tool result frame (`a:{...}\n`). */
  toolResult(res: { toolCallId: string; result: unknown }): void;
  /** Emit the finish frame (`d:{...}\n`) and close the stream. */
  finish(meta?: { finishReason?: string; usage?: AiUsage }): void;
}

const isProdEnv = (): boolean => {
  const proc = (globalThis as any).process;
  return Boolean(proc && proc.env && proc.env['NODE_ENV'] === 'production');
};

/**
 * Zero-dependency Vercel AI SDK Data Stream Protocol v1 helper (`x-vercel-ai-data-stream: v1`).
 * Compatible with `@ai-sdk/react` `useChat` / `useCompletion` on the frontend.
 * Links client disconnect (`ReadableStream.cancel`) to `emit.signal` and JSON-escapes every frame.
 */
export const aiDataStream = (
  producer: (emit: AiDataStreamEmitter) => Promise<void> | void,
  options: AiStreamOptions = {}
): Response => {
  const abortController = new AbortController();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendFrame = (prefix: string, payload: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(_enc.encode(`${prefix}:${JSON.stringify(payload)}\n`));
        } catch {
          closed = true;
          abortController.abort();
          try { controller.close(); } catch {}
        }
      };

      const closeStream = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch {}
      };

      const emit: AiDataStreamEmitter = {
        signal: abortController.signal,
        text: (delta) => sendFrame('0', String(delta)),
        data: (item) => sendFrame('2', [item]),
        error: (message) => sendFrame('3', String(message)),
        toolCall: (call) => sendFrame('9', { toolCallId: call.toolCallId, toolName: call.toolName, args: call.args }),
        toolResult: (res) => sendFrame('a', { toolCallId: res.toolCallId, result: res.result }),
        finish: (meta) => {
          sendFrame('d', {
            finishReason: meta?.finishReason ?? 'stop',
            ...(meta?.usage ? { usage: meta.usage } : {})
          });
          closeStream();
        }
      };

      try {
        await producer(emit);
        if (!closed) {
          sendFrame('d', { finishReason: 'stop' });
          closeStream();
        }
      } catch (err: any) {
        if (!closed && !abortController.signal.aborted) {
          const msg = isProdEnv() ? 'AI stream failed' : (err?.message || 'AI stream failed');
          sendFrame('3', msg);
          closeStream();
        }
      }
    },
    cancel() {
      closed = true;
      abortController.abort();
    }
  });

  return new Response(stream, {
    status: options.status ?? 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-vercel-ai-data-stream': 'v1',
      'cache-control': 'no-cache, no-transform',
      ...(options.headers ?? {})
    }
  });
};

/**
 * Zero-dependency async generator that parses OpenAI / OpenAI-compatible SSE streams
 * (`data: {...}\n\n` / `data: [DONE]`) into clean `{ text, toolCalls, finishReason, usage }` chunks.
 */
export async function* parseOpenAISSE(
  body: ReadableStream<Uint8Array> | null
): AsyncGenerator<OpenAIStreamChunk, void, unknown> {
  if (!body) return;
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buffer = '';

  const parseLine = (rawLine: string): { done: true } | { chunk: OpenAIStreamChunk } | null => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) return null;
    const data = line.slice(5).trim();
    if (data === '[DONE]') return { done: true };
    let parsed: any;
    try {
      parsed = JSON.parse(data);
    } catch {
      return null;
    }
    const choice = parsed?.choices?.[0];
    const delta = choice?.delta;
    const chunk: OpenAIStreamChunk = {};
    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      chunk.text = delta.content;
    }
    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) {
      chunk.toolCalls = delta.tool_calls.map((tc: any) => ({
        index: tc.index,
        id: tc.id,
        name: tc.function?.name,
        arguments: tc.function?.arguments
      }));
    }
    if (choice?.finish_reason !== undefined) {
      chunk.finishReason = choice.finish_reason;
    }
    if (parsed?.usage) {
      chunk.usage = {
        promptTokens: parsed.usage.prompt_tokens,
        completionTokens: parsed.usage.completion_tokens,
        totalTokens: parsed.usage.total_tokens
      };
    }
    if (chunk.text !== undefined || chunk.toolCalls || chunk.finishReason !== undefined || chunk.usage) {
      return { chunk };
    }
    return null;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += dec.decode();
        break;
      }
      buffer += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const res = parseLine(line);
        if (res) {
          if ('done' in res) return;
          yield res.chunk;
        }
      }
    }
    if (buffer.length > 0) {
      for (const trailing of buffer.split('\n')) {
        const res = parseLine(trailing);
        if (res) {
          if ('done' in res) return;
          yield res.chunk;
        }
      }
    }
  } finally {
    try { await reader.cancel().catch(() => {}); } catch {}
    try { reader.releaseLock(); } catch {}
  }
}
