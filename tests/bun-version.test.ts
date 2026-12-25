import { describe, expect, it } from 'bun:test';
import { runtime } from '../src/runtime';
import { Hash } from '../src/security/hash';
import { warnAboutOldBun } from '../src/runtime/bun';
import { memoryStore } from '../src/utils/store';

const warningsFor = (...versions: (string | undefined)[]) => {
  const { warn } = console;
  const warnings: string[] = [];
  console.warn = (text: string) => { warnings.push(text); };
  try {
    for (const version of versions) warnAboutOldBun(version);
    return warnings;
  } finally {
    console.warn = warn;
  }
};

describe('Bun versions with an unsafe HTTP server', () => {
  it('give one warning that names the version', () => {
    for (const version of ['0.8.1', '1.1.0', '1.3.14', '1.4.3', '1.4.0-canary.20260801']) {
      const warnings = warningsFor(version, version);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain(`Bun ${version}`);
      expect(warnings[0]).toContain('Install Bun 1.4.4');
    }
  });

  it('do not include later ones, or an unknown version', () => {
    expect(warningsFor('1.4.4', '1.4.10', '1.5.0', '1.5.0-canary.20261224.1', '1.10.0', '2.0.0', undefined)).toEqual([]);
  });
});

it('memoryStore() names its own option when a limit is not a number', () => {
  expect(() => memoryStore({ maxEntries: NaN })).toThrow('memoryStore(): "maxEntries"');
  expect(() => memoryStore({ maxKnownKeys: NaN })).toThrow('memoryStore(): "maxKnownKeys"');
});

it('Hash.verify() says once which package is missing', async () => {
  const { error } = console;
  const { password } = runtime;
  const errors: string[] = [];
  console.error = (text: string) => { errors.push(text); };
  let message = '[BareJS] needs "bcryptjs"';
  (runtime as any).password = { ...password, verify: async () => { throw new Error(message); } };
  try {
    expect(await Hash.verify('a', '$2b$10$x')).toBe(false);
    expect(await Hash.verify('a', '$2b$10$x')).toBe(false);
    message = 'UnsupportedAlgorithm';
    expect(await Hash.verify('a', 'x')).toBe(false);
  } finally {
    console.error = error;
    (runtime as any).password = password;
  }
  expect(errors).toEqual(['[BareJS] needs "bcryptjs"']);
});
