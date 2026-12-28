import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';

// Tests of the built package. They are not in enterprise-scale.test.ts, because Layer 5 runs that file without `dist/`.
describe('No-JIT fallback of the built package', () => {
  it('automatically falls back to interpreted mode under Node --disallow-code-generation-from-strings', async () => {
    const script = `
      import { BareJS } from './dist/node.js';
      const app = new BareJS();
      app.use((ctx, next) => {
        ctx.setHeader('x-csp-safe', '1');
        return next();
      });
      app.get('/users/:id', {
        response: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      }, (ctx) => ({ id: ctx.params.id, name: 'Alice', passwordHash: 'SECRET' }));
      app.get('/boom', () => { throw new Error('kaboom'); });
      app.onError((err, ctx) => ctx.status(500).json({ handled: err.message }));

      const r1 = await app.request('/users/42');
      const d1 = await r1.json();
      if (r1.status !== 200 || r1.headers.get('x-csp-safe') !== '1' || d1.id !== '42' || d1.passwordHash !== undefined) {
        throw new Error('Route/response-filter failed: ' + JSON.stringify({ status: r1.status, d1 }));
      }
      const r2 = await app.request('/missing');
      if (r2.status !== 404) throw new Error('404 failed: ' + r2.status);
      const r3 = await app.request('/boom');
      const d3 = await r3.json();
      if (r3.status !== 500 || d3.handled !== 'kaboom') throw new Error('Error handler failed: ' + JSON.stringify(d3));
      console.log('NO_JIT_OK');
    `;
    const proc = spawnSync('node', ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const stdout = (proc.stdout || '').trim();
    const stderr = (proc.stderr || '').trim();
    expect(stderr).toBe('');
    expect(proc.status).toBe(0);
    expect(stdout).toBe('NO_JIT_OK');
  });

  it('Node --disallow-code-generation-from-strings enforces TypeBox format validation in interpreted fallback', async () => {
    const script = `
      import { BareJS, Type } from './dist/node.js';
      const app = new BareJS().post('/check', {
        body: Type.Object({ email: Type.String({ format: 'email' }) }),
      }, (ctx) => ({ ok: true, email: ctx.body.email }));
      const bad = await app.request('/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email' }),
      });
      if (bad.status !== 400) throw new Error('Expected 400, got ' + bad.status);
      const ok = await app.request('/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com' }),
      });
      if (ok.status !== 200) throw new Error('Expected 200, got ' + ok.status);
      console.log('CSP_FORMAT_OK');
    `;
    const proc = spawnSync('node', ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    expect((proc.stderr || '').trim()).toBe('');
    expect(proc.status).toBe(0);
    expect((proc.stdout || '').trim()).toBe('CSP_FORMAT_OK');
  });
});
