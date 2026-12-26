/**
 * Automated Documentation Metrics & Version Sync (`bun run docs:sync`)
 *
 * Computes live metrics directly from the built artifacts & repository:
 *   - `EDGE_SIZE`:  minified + gzipped size of `dist/edge.js`
 *   - `CLIENT_SIZE`: minified + gzipped size of `dist/client.js`
 *   - `VERSION`:    exact version from `package.json`
 *   - `MINOR`:      major.minor.x from `package.json` (e.g. `0.3.x`)
 *   - `TEST_FILES`: count of `tests/*.test.ts` suites
 *   - `SUBPATHS`:   count of optional subpaths in the `exports` of `package.json`
 *
 * Updates all `<!-- AUTO:<KEY> -->...<!-- /AUTO:<KEY> -->` markers across `README.md`,
 * `docs/reference.md`, and `docs/index.html`, plus JSON-LD `"softwareVersion"`,
 * the header version badge in `docs/index.html`, and `"version"` in `jsr.json`.
 * It also fills the options and error codes of `llms.txt` (see `llms-reference.ts`).
 *
 * Run with `--check` (invoked automatically by `bun run test:docs`) to verify zero drift in CI.
 */

import { gzipSync } from 'bun';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { syncLlms } from './llms-reference';

export interface SyncMetrics {
  version: string;
  minor: string;
  edgeSize: string;
  clientSize: string;
  testFiles: string;
  subpaths: string;
}

export function computeMetrics(root = process.cwd()): SyncMetrics {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = String(pkg.version);
  const parts = version.split('.');
  const minor = parts.length >= 2 ? `${parts[0]}.${parts[1]}.x` : version;

  const measureGz = (relPath: string): string => {
    const abs = join(root, relPath);
    if (!existsSync(abs)) {
      throw new Error(`Missing built bundle "${relPath}" — run \`bun run build\` first.`);
    }
    const gzBytes = gzipSync(readFileSync(abs)).byteLength;
    return `${(gzBytes / 1024).toFixed(1)} KB gz`;
  };

  const testFiles = String(
    readdirSync(join(root, 'tests')).filter((f) => f.endsWith('.test.ts')).length
  );

  // Not the core and its Node.js build, and `barejs/jsx` once
  const notOptional = new Set(['.', './node', './jsx-runtime', './jsx-dev-runtime']);
  const subpaths = String(Object.keys(pkg.exports).filter((key) => !notOptional.has(key)).length);

  return {
    version,
    minor,
    edgeSize: measureGz('dist/edge.js'),
    clientSize: measureGz('dist/client.js'),
    testFiles,
    subpaths
  };
}

function replaceAutoMarkers(content: string, map: Record<string, string>): string {
  let out = content;
  for (const [key, val] of Object.entries(map)) {
    const re = new RegExp(`(<!-- AUTO:${key} -->)[\\s\\S]*?(<!-- \\/AUTO:${key} -->)`, 'g');
    out = out.replace(re, `$1${val}$2`);
  }
  return out;
}

function parseKb(val: string): number | null {
  const m = val.match(/([0-9]+(?:\.[0-9]+)?)\s*KB/i);
  return m ? Number(m[1]) : null;
}

export function syncDocs(options: { root?: string; checkOnly?: boolean; sizeToleranceKb?: number } = {}): {
  changed: string[];
  details: string[];
  metrics: SyncMetrics;
} {
  const root = options.root ?? process.cwd();
  const checkOnly = options.checkOnly === true;
  const sizeToleranceKb = options.sizeToleranceKb ?? 1.5;
  const metrics = computeMetrics(root);

  const markerMap: Record<string, string> = {
    EDGE_SIZE: metrics.edgeSize,
    CLIENT_SIZE: metrics.clientSize,
    VERSION: metrics.version,
    MINOR: metrics.minor,
    TEST_FILES: metrics.testFiles,
    SUBPATHS: metrics.subpaths
  };
  const sizeKeys = new Set(['EDGE_SIZE', 'CLIENT_SIZE']);

  const changed: string[] = [];
  const details: string[] = [];

  // 1. Markdown & HTML files with <!-- AUTO:... --> markers
  for (const rel of ['README.md', 'docs/reference.md', 'docs/index.html']) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const before = readFileSync(abs, 'utf8');

    if (checkOnly) {
      let fileDrifted = false;
      for (const [key, expected] of Object.entries(markerMap)) {
        const re = new RegExp(`<!-- AUTO:${key} -->([\\s\\S]*?)<!-- \\/AUTO:${key} -->`, 'g');
        for (const m of before.matchAll(re)) {
          const actual = m[1]!.trim();
          if (actual === expected) continue;
          if (sizeKeys.has(key)) {
            const aKb = parseKb(actual);
            const eKb = parseKb(expected);
            if (aKb !== null && eKb !== null && Math.abs(aKb - eKb) <= sizeToleranceKb) {
              continue; // Allow minor Bun bundler/minifier variance across versions
            }
          }
          fileDrifted = true;
          details.push(`${rel} [AUTO:${key}]: found "${actual}", expected "${expected}"`);
        }
      }
      if (rel === 'docs/index.html') {
        if (!before.includes(`"softwareVersion": "${metrics.version}"`)) {
          fileDrifted = true;
          details.push(`${rel} [softwareVersion]: expected "${metrics.version}"`);
        }
        if (!before.includes(`<span class="badge">v${metrics.version}</span>`)) {
          fileDrifted = true;
          details.push(`${rel} [badge]: expected "v${metrics.version}"`);
        }
      }
      if (fileDrifted) changed.push(rel);
      continue;
    }

    let after = replaceAutoMarkers(before, markerMap);
    if (rel === 'docs/index.html') {
      after = after
        .replace(/"softwareVersion":\s*"[^"]+"/, `"softwareVersion": "${metrics.version}"`)
        .replace(/(<span class="badge">)v[0-9]+\.[0-9]+\.[0-9]+[^<]*(<\/span>)/, `$1v${metrics.version}$2`);
    }

    if (after !== before) {
      changed.push(rel);
      writeFileSync(abs, after, 'utf8');
    }
  }

  // 2. Keep jsr.json version synced with package.json automatically
  const jsrAbs = join(root, 'jsr.json');
  if (existsSync(jsrAbs)) {
    const before = readFileSync(jsrAbs, 'utf8');
    const after = before.replace(/"version":\s*"[^"]+"/, `"version": "${metrics.version}"`);
    if (after !== before) {
      changed.push('jsr.json');
      details.push(`jsr.json [version]: expected "${metrics.version}"`);
      if (!checkOnly) writeFileSync(jsrAbs, after, 'utf8');
    }
  }

  // 3. Options, error codes and common mistakes for AI assistants
  for (const [rel, after] of Object.entries(syncLlms(root))) {
    if (after === readFileSync(join(root, rel), 'utf8')) continue;
    changed.push(rel);
    details.push(`${rel}: differs from docs/reference.md, docs/errors.md or the mistakes in llms.txt`);
    if (!checkOnly) writeFileSync(join(root, rel), after, 'utf8');
  }

  return { changed, details, metrics };
}

if (import.meta.main) {
  const checkOnly = process.argv.includes('--check');
  const { changed, details, metrics } = syncDocs({ checkOnly });

  if (checkOnly) {
    if (changed.length > 0) {
      console.error(`❌ Auto-synced docs are out of date (${changed.join(', ')}). Run \`bun run docs:sync\` to update.`);
      for (const d of details) console.error(`   ↳ ${d}`);
      process.exit(1);
    }
    console.log(
      `✅ Auto-synced docs verified (v${metrics.version} · edge ${metrics.edgeSize} · client ${metrics.clientSize} · ${metrics.testFiles} test suites).`
    );
  } else {
    if (changed.length > 0) {
      console.log(`✅ Updated ${changed.join(', ')} (v${metrics.version} · edge ${metrics.edgeSize} · client ${metrics.clientSize} · ${metrics.testFiles} test suites).`);
    } else {
      console.log(`✅ Docs already up to date (v${metrics.version} · edge ${metrics.edgeSize} · client ${metrics.clientSize} · ${metrics.testFiles} test suites).`);
    }
  }
}
