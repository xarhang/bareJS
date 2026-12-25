import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { circuitBreaker } from '../src/security/resilience';

describe('circuitBreaker() and thrown client errors', () => {
  const statuses = async (error: () => unknown) => {
    const app = new BareJS();
    app.post('/x', circuitBreaker({ failureThreshold: 3 }), async (ctx: any) => {
      if (ctx.req.headers.get('x-bad')) throw error();
      return ctx.text('ok');
    });
    const send = (headers: Record<string, string> = {}) => app.fetch(new Request('http://localhost/x', { method: 'POST', body: 'a', headers }));
    for (let i = 0; i < 3; i++) await send({ 'x-bad': '1' });
    return (await send()).status;
  };

  it('stays closed for 4xx, opens for 408, 5xx and plain errors', async () => {
    expect(await statuses(() => Object.assign(new Error('bad'), { status: 400 }))).toBe(200);
    expect(await statuses(() => Object.assign(new Error('large'), { status: 413 }))).toBe(200);
    expect(await statuses(() => Object.assign(new Error('timeout'), { status: 408 }))).toBe(503);
    expect(await statuses(() => Object.assign(new Error('down'), { status: 502 }))).toBe(503);
    expect(await statuses(() => new Error('down'))).toBe(503);
  });
});
