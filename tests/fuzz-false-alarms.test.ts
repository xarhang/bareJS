/** Regression tests for the four fuzzer false alarms documented in issue #113. */
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Engine, Target } from '../scripts/bug-hunter/fuzz/core.ts';
import area5 from '../scripts/bug-hunter/fuzz/areas/05-raw-http.ts';
import area10 from '../scripts/bug-hunter/fuzz/areas/10-durable.ts';
import area13 from '../scripts/bug-hunter/fuzz/areas/13-slow-input.ts';
import area15 from '../scripts/bug-hunter/fuzz/areas/15-middleware-mix.ts';
import area16 from '../scripts/bug-hunter/fuzz/areas/16-engines.ts';

const root = resolve('.');
const isBun = typeof (globalThis as any).Bun?.version === 'string';
const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const hasDist = existsSync(resolve(root, 'dist/index.js')) && existsSync(resolve(root, 'dist/node.js'));
const engine: Engine = isDeno ? 'deno' : isBun ? 'bun' : 'http';

const makeTarget = (eng: Engine): { target: Target; cleanup: () => Promise<void> } => {
  const undo: Array<() => unknown> = [];
  const target: Target = {
    engine: eng,
    root,
    lib: (name = '') => import(`${root}/dist/${name || (isBun || isDeno ? 'index' : 'node')}.js`),
    cleanup: (fn) => { undo.push(fn); },
    async serve(app, options = {}) {
      undo.push(() => app.stop(true));
      const handle = await app.listen(0, '127.0.0.1', false, {
        ...(eng === 'bun' || eng === 'deno' ? {} : { engine: eng }),
        ...options
      });
      for (let i = 0; i < 200; i++) {
        let addr: any;
        try { addr = handle?.address?.(); } catch {}
        const port = Number(handle?.port || addr?.port || app.server?.port || app.server?.raw?.port || 0);
        if (port > 0) return port;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('test server did not start');
    }
  };
  return {
    target,
    cleanup: async () => {
      for (const fn of undo.reverse()) {
        try { await fn(); } catch {}
      }
    }
  };
};

describe('Fuzzer false alarms (#113)', () => {
  it('area 5: decodes leading UTF-8 BOM consistently with Request.text()', async () => {
    const src = readFileSync(resolve(root, 'scripts/bug-hunter/fuzz/areas/05-raw-http.ts'), 'utf8');
    expect(src).toContain('new TextDecoder().decode(Buffer.concat(parts))');
    expect(src).not.toContain('Buffer.concat(parts).toString()');

    if (!hasDist) return;
    const { target, cleanup } = makeTarget(engine);
    try {
      const seen = await area5.run(
        {
          reqs: [],
          gap: 0,
          split: 0,
          cut: 0,
          framing: {
            head: [{ h: 'Content-Length', c: ': ', v: '{all}', e: '\r\n' }],
            pre: '\ufeffa=1&',
            chunked: null,
            read: true
          }
        },
        target
      );
      expect(seen.length).toBeGreaterThan(0);

      // RFC-invalid chunk extension (;=1) is still delivered by Bun/Node/Deno,
      // forcing isRuntime() -> plainRead() and comparing its BOM decoding against Request.text().
      const seenRuntime = await area5.run(
        {
          reqs: [],
          gap: 0,
          split: 0,
          cut: 0,
          framing: {
            head: [{ h: 'Transfer-Encoding', c: ': ', v: 'chunked', e: '\r\n' }],
            pre: '\ufeffa=1&',
            chunked: { inside: true, size: '{n}', ext: ';=1', e1: '\r\n', e2: '\r\n', last: '0', trail: '' },
            read: true
          }
        },
        target
      );
      expect(seenRuntime).toEqual(['framing:runtime']);
    } finally {
      await cleanup();
    }
  });

  it('area 13: skips Bun on the compress event-loop blocking rule', async () => {
    const { target, cleanup } = makeTarget('bun');
    try {
      const seen = await area13.run(
        {
          target: 'compress',
          edge: false,
          prefix: '«i» ',
          unit: '«i» ',
          tail: '',
          suffix: 's',
          size: 4_000_000,
          chunk: 1_000_000
        },
        target
      );
      expect(seen).toEqual(['skip:compress']);
    } finally {
      await cleanup();
    }
  });

  it('area 10: queue snapshot check includes active and pending jobs alongside delayed', async () => {
    const src = readFileSync(resolve(root, 'scripts/bug-hunter/fuzz/areas/10-durable.ts'), 'utf8');
    expect(src).toContain("['delayed', 'active', 'pending']");

    if (!hasDist) return;
    const { target, cleanup } = makeTarget(engine);
    try {
      const seen = await area10.run(
        {
          kind: 'queue',
          store: 'memory',
          conc: 2,
          room: 20,
          claim: 'default',
          lag: false,
          hook: 'none',
          faults: [],
          lives: [
            {
              jobs: [
                { due: 'none', fails: 1, retries: 2, dur: 4, thrown: 'error', payload: 'ok', spoils: false, early: false }
              ],
              later: false,
              idle: false,
              wait: 5,
              again: false,
              end: 'stop'
            }
          ]
        },
        target
      );
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      await cleanup();
    }
  });

  it('areas 15 & 16: network requests disable keep-alive pooling across recycled ports', async () => {
    const src15 = readFileSync(resolve(root, 'scripts/bug-hunter/fuzz/areas/15-middleware-mix.ts'), 'utf8');
    const src16 = readFileSync(resolve(root, 'scripts/bug-hunter/fuzz/areas/16-engines.ts'), 'utf8');
    expect(src15).toContain("s.setHeader('connection', 'close')");
    expect(src15).toContain("headers: { connection: 'close' }");
    expect(src16).toContain("ctx.setHeader('connection', 'close')");
    expect(src16).toContain("headers: { connection: 'close' }");

    if (!hasDist) return;
    const fetchedSeed = area15.seeds.find((s: any) => s.kind === 'fetched' && s.wire);
    if (fetchedSeed) {
      const { target, cleanup } = makeTarget(engine);
      try {
        expect((await area15.run(fetchedSeed, target)).length).toBeGreaterThan(0);
      } finally {
        await cleanup();
      }
    }
    const clientSeed = area16.seeds.find((s: any) => s.kind === 'client' && s.net);
    if (clientSeed) {
      const { target, cleanup } = makeTarget(engine);
      try {
        expect((await area16.run(clientSeed, target)).length).toBeGreaterThan(0);
      } finally {
        await cleanup();
      }
    }
  });
});
