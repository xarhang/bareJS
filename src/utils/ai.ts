export interface AiUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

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

export interface AiStreamOptions {
  /** Additional response headers. */
  headers?: Record<string, string>;
  /** HTTP status code (default: `200`). */
  status?: number;
}

export interface OpenAIStreamChunk {
  text?: string;
  toolCalls?: Array<{ index?: number; id?: string; name?: string; arguments?: string }>;
  finishReason?: string | null;
  usage?: AiUsage;
}

const _enc = new TextEncoder();
const _dec = new TextDecoder();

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
          sendEvent('error', { message: err?.message || 'AI stream failed' });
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

/**
 * Zero-dependency async generator that parses OpenAI / OpenAI-compatible SSE streams
 * (`data: {...}\n\n` / `data: [DONE]`) into clean `{ text, toolCalls, finishReason, usage }` chunks.
 */
export async function* parseOpenAISSE(
  body: ReadableStream<Uint8Array> | null
): AsyncGenerator<OpenAIStreamChunk, void, unknown> {
  if (!body) return;
  const reader = body.getReader();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += _dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line || !line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        let parsed: any;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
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
          yield chunk;
        }
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}
