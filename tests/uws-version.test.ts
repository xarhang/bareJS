import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tryLoadUws } from '../src/runtime/uws';

/** Installs a stand-in for uWebSockets.js and loads it as Node.js does. */
const load = (version: string | undefined, isRequired: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), 'bare-uws-'));
  const pkg = join(dir, 'node_modules', 'uWebSockets.js');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'uWebSockets.js', version, main: 'uws.js', exports: { require: './uws.js' } }));
  writeFileSync(join(pkg, 'uws.js'), 'module.exports = { isStandIn: true };');
  const g = globalThis as any;
  const hidden = ['Bun', 'Deno'].map((name) => [name, Object.getOwnPropertyDescriptor(g, name)] as const);
  const { cwd } = process;
  const { warn } = console;
  const warnings: string[] = [];
  try {
    for (const [name, own] of hidden) if (own) Object.defineProperty(g, name, { value: undefined, configurable: true, writable: true });
    process.cwd = () => dir;
    console.warn = (text: string) => { warnings.push(text); };
    return { mod: tryLoadUws(isRequired), warnings };
  } finally {
    process.cwd = cwd;
    console.warn = warn;
    for (const [name, own] of hidden) if (own) Object.defineProperty(g, name, own);
    rmSync(dir, { recursive: true, force: true });
  }
};

// Bun does not allow its own global to be hidden
const canHide = Object.getOwnPropertyDescriptor(globalThis, 'Bun')?.configurable !== false && Object.getOwnPropertyDescriptor(globalThis, 'Deno')?.configurable !== false;

describe.skipIf(!canHide)('uWebSockets.js versions with the Content-Length problem', () => {
  it('are not used', () => {
    for (const version of ['19.9.0', '20.44.0', '20.69.0']) {
      const { mod, warnings } = load(version, false);
      expect(mod).toBe(null);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain(version);
      expect(warnings[0]).toContain('20.70');
    }
  });

  it("throw with engine: 'uws'", () => {
    expect(() => load('20.69.0', true)).toThrow('Install 20.70 or later');
  });

  it('do not include later ones, or a build without a version', () => {
    for (const version of ['20.70.0', '20.72.0', '21.0.0', undefined]) {
      const { mod, warnings } = load(version, true);
      expect([version, mod?.isStandIn, warnings.length]).toEqual([version, true, 0]);
    }
  });
});
