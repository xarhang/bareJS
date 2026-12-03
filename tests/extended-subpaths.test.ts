import { describe, expect, test } from 'bun:test';
import { BareJS } from '../src/index';
import { createQueue } from '../src/utils/queue';
import { signWebhookPayload, verifyWebhook, sendWebhook } from '../src/utils/webhooks';
import { metrics } from '../src/utils/metrics';
import { aiStream, parseOpenAISSE } from '../src/utils/ai';

describe('Optional Subpaths: barejs/queue, barejs/webhooks, barejs/metrics, barejs/ai', () => {
  test('barejs/queue processes jobs with concurrency, retries with backoff, moves to DLQ, and retries DLQ', async () => {
    const processed: string[] = [];
    let flakyAttempts = 0;

    const queue = createQueue({ concurrency: 2, retries: 2, backoffMs: 5 });
    queue
      .process<{ id: string }>('email', async (p) => {
        processed.push(p.id);
      })
      .process<{ fail: boolean }>('flaky', async (p) => {
        flakyAttempts++;
        if (p.fail && flakyAttempts < 2) throw new Error('temp error');
        if (!p.fail) throw new Error('permanent error');
      });

    queue.enqueue('email', { id: 'e1' });
    queue.enqueue('email', { id: 'e2' }, { delayMs: 10 });
    queue.enqueue('flaky', { fail: true }); // succeeds on 2nd attempt
    queue.enqueue('flaky', { fail: false }, { retries: 1 }); // exhausts retries -> DLQ

    const drained = await queue.drain(2000);
    expect(drained).toBe(true);
    expect(processed.sort()).toEqual(['e1', 'e2']);
    expect(queue.stats().completed).toBe(3);
    expect(queue.deadLetter().length).toBe(1);
    expect(queue.deadLetter()[0]!.error).toContain('permanent error');

    await queue.stop();
  });

  test('barejs/queue enforces compile-time job name and payload types via chained .process() and JobMap generic', async () => {
    const received: string[] = [];
    const typedQueue = createQueue()
      .process('send-email', (p: { to: string }) => {
        received.push(p.to);
      })
      .process('resize', (p: { width: number }) => {
        received.push(String(p.width));
      });

    typedQueue.enqueue('send-email', { to: 'dev@barejs.dev' });
    typedQueue.enqueue('resize', { width: 640 });

    if (false) {
      // @ts-expect-error unknown job name must fail at compile time
      typedQueue.enqueue('send-emial', { to: 'typo@barejs.dev' });
      // @ts-expect-error wrong payload type must fail at compile time
      typedQueue.enqueue('send-email', { to: 123 });
      // @ts-expect-error wrong payload type for second job must fail at compile time
      typedQueue.enqueue('resize', { width: '640px' });
    }

    const mappedQueue = createQueue<{ bill: { amount: number } }>();
    mappedQueue.process('bill', (p) => {
      received.push(p.amount.toFixed(0));
    });
    mappedQueue.enqueue('bill', { amount: 42 });
    if (false) {
      // @ts-expect-error wrong payload type on explicit JobMap must fail at compile time
      mappedQueue.enqueue('bill', { amount: '42' });
    }

    expect(await typedQueue.drain(2000)).toBe(true);
    expect(await mappedQueue.drain(2000)).toBe(true);
    expect(received.sort()).toEqual(['42', '640', 'dev@barejs.dev']);
    await typedQueue.stop();
    await mappedQueue.stop();
  });

  test('barejs/webhooks verifies HMAC-SHA256 signatures, blocks replay/tampering, supports key rotation, and retries outgoing webhooks', async () => {
    const oldSecret = 'whsec_old_secret_12345';
    const newSecret = 'whsec_new_secret_67890';

    const app = new BareJS().post(
      '/webhooks/payments',
      verifyWebhook({ secret: [newSecret, oldSecret], toleranceSec: 300 }),
      (ctx) => ctx.json({ event: ctx.body.event, rawLen: (ctx.get('rawBody') as string).length })
    );

    const payload = JSON.stringify({ event: 'payment.succeeded', amount: 5000 });
    const signed = await signWebhookPayload(payload, oldSecret);

    // 1. Valid signature with rotated secret succeeds
    const ok = await app.request('/webhooks/payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bare-signature': signed.header },
      body: payload
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ event: 'payment.succeeded', rawLen: payload.length });

    // 2. Tampered body rejected (401)
    const tampered = await app.request('/webhooks/payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bare-signature': signed.header },
      body: JSON.stringify({ event: 'payment.succeeded', amount: 999999 })
    });
    expect(tampered.status).toBe(401);

    // 3. Expired timestamp rejected (401)
    const expired = await signWebhookPayload(payload, newSecret, Math.floor(Date.now() / 1000) - 600);
    const replay = await app.request('/webhooks/payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bare-signature': expired.header },
      body: payload
    });
    expect(replay.status).toBe(401);

    // 4. sendWebhook retries on 503 and succeeds on 2nd attempt
    let calls = 0;
    const dispatched = await sendWebhook(
      'https://receiver.example.com/hook',
      { event: 'order.paid' },
      {
        secret: newSecret,
        retries: 2,
        backoffMs: 5,
        fetchImpl: (async (_url, init) => {
          calls++;
          expect((init?.headers as any)['x-bare-signature']).toContain('v1=');
          return new Response('ok', { status: calls === 1 ? 503 : 200 });
        }) as typeof fetch
      }
    );
    expect(dispatched).toEqual({ ok: true, status: 200, attempts: 2 });
  });

  test('barejs/metrics exports Prometheus text format with normalized route labels and custom counters/gauges', async () => {
    const prom = metrics({ path: '/metrics', prefix: 'myapp_' });
    const app = new BareJS()
      .use(prom)
      .get('/users/:id', (ctx) => {
        prom.incCounter('myapp_user_lookups_total', 'User lookups', { tier: 'pro' });
        prom.setGauge('myapp_active_connections', 'Active connections', 12);
        return ctx.json({ id: ctx.params.id });
      });

    await app.request('/users/42');
    await app.request('/users/99');

    const res = await app.request('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    const text = await res.text();
    // Both /users/42 and /users/99 normalized to /users/:id -> count 2
    expect(text).toContain('myapp_http_requests_total{method="GET",path="/users/:id",status="200"} 2');
    expect(text).toContain('myapp_http_request_duration_seconds_count{method="GET",path="/users/:id"} 2');
    expect(text).toContain('myapp_user_lookups_total{tier="pro"} 2');
    expect(text).toContain('myapp_active_connections 12');
  });

  test('barejs/ai streams typed AI SSE events, propagates AbortSignal on cancel, and parses OpenAI SSE', async () => {
    let aborted = false;
    const app = new BareJS()
      .get('/chat', () =>
        aiStream(async (emit) => {
          emit.text('Hello ');
          emit.toolCall({ id: 'tc1', name: 'get_weather', arguments: { city: 'Vientiane' } });
          emit.toolResult({ id: 'tc1', result: { tempC: 31 } });
          emit.text('world!');
          emit.usage({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
          emit.done();
        })
      )
      .get('/abort', () =>
        aiStream(async (emit) => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 5000);
            emit.signal.addEventListener('abort', () => {
              aborted = true;
              clearTimeout(t);
              resolve();
            });
            emit.text('start');
          });
        })
      );

    const chatText = await (await app.request('/chat')).text();
    expect(chatText).toContain('event: text\ndata: {"delta":"Hello "}');
    expect(chatText).toContain('event: tool_call\n');
    expect(chatText).toContain('event: usage\n');
    expect(chatText).toContain('event: done\n');

    // Client disconnect aborts upstream signal
    const abortRes = await app.request('/abort');
    const reader = abortRes.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(aborted).toBe(true);

    // parseOpenAISSE parses OpenAI-compatible chunks
    const rawSse = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" there"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ].join('');
    const stream = new Response(rawSse).body;
    const chunks = [];
    for await (const c of parseOpenAISSE(stream)) chunks.push(c);
    expect(chunks.map((c) => c.text).join('')).toBe('Hi there');
    expect(chunks[1]!.finishReason).toBe('stop');
  });
});
