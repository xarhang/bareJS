#!/usr/bin/env bun
/**
 * BareJS Pre-Release Security & Supply-Chain Gate
 * Runs in CI and before every npm publish to verify:
 * 1. Zero runtime `dependencies` in package.json
 * 2. No unsafe/unbounded/vulnerable peerDependencies version ranges
 * 3. Zero node:* / zod / typebox imports in dist/edge.js
 * 4. No accidental eval(), child_process, or leaked secrets in dist/
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = resolve(import.meta.dir, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const failures: string[] = [];

// 1. Zero runtime dependencies
const deps = pkg.dependencies ? Object.keys(pkg.dependencies) : [];
if (deps.length > 0) {
  failures.push(`package.json must have 0 runtime dependencies, found: ${deps.join(', ')}`);
}

// 2. Peer dependency range hygiene (no empty/wildcard ranges, no known CVE ranges)
const peers: Record<string, string> = pkg.peerDependencies || {};
for (const [name, range] of Object.entries(peers)) {
  if (!range || range.trim() === '' || range.trim() === '*' || range.trim() === 'latest') {
    failures.push(`peerDependencies["${name}"] has unsafe unbounded range: "${range}"`);
  }
}
if (peers.ws && /^\^?8\.0\.0$/.test(peers.ws.trim())) {
  failures.push(`peerDependencies["ws"]="${peers.ws}" includes CVE-2024-37890 (<8.17.1)`);
}
if (peers.zod && /^\^?3\.0\.0$/.test(peers.zod.trim())) {
  failures.push(`peerDependencies["zod"]="${peers.zod}" includes ReDoS CVE (<3.22.3)`);
}

// 3. Built dist/ security & supply-chain scan
const distDir = join(root, 'dist');
if (!existsSync(distDir)) {
  failures.push('dist/ directory missing — run `bun run build` before security audit');
} else {
  const edgePath = join(distDir, 'edge.js');
  if (existsSync(edgePath)) {
    const edgeSrc = readFileSync(edgePath, 'utf8');
    if (/from\s*["']node:/.test(edgeSrc)) {
      failures.push('dist/edge.js contains forbidden node:* import');
    }
    if (/from\s*["'](?:zod|@sinclair\/typebox)["']/.test(edgeSrc)) {
      failures.push('dist/edge.js contains forbidden static zod/@sinclair/typebox import');
    }
  }

  const clientPath = join(distDir, 'client.js');
  if (!existsSync(clientPath)) {
    failures.push('dist/client.js is missing — barejs/client bundle must be built');
  } else {
    const clientSrc = readFileSync(clientPath, 'utf8');
    if (/from\s*["']node:/.test(clientSrc)) {
      failures.push('dist/client.js contains forbidden node:* import');
    }
    if (/from\s*["'](?:zod|@sinclair\/typebox)["']/.test(clientSrc)) {
      failures.push('dist/client.js contains forbidden static zod/@sinclair/typebox import');
    }
    const clientGzBytes = gzipSync(Buffer.from(clientSrc, 'utf8')).byteLength;
    if (clientGzBytes > 8192) {
      failures.push(`dist/client.js gzip size (${clientGzBytes} B) exceeds 8 KB frontend budget`);
    }
  }

  const secretPatterns: Array<{ name: string; re: RegExp }> = [
    { name: 'direct eval()', re: /(?<!\.)\beval\s*\(/ },
    { name: 'child_process import', re: /from\s*["'](?:node:)?child_process["']/ },
    { name: 'npm token leak', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
    { name: 'GitHub PAT leak', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
    { name: 'AWS access key leak', re: /\bAKIA[0-9A-Z]{16}\b/ }
  ];

  for (const file of readdirSync(distDir)) {
    if (!file.endsWith('.js')) continue;
    const content = readFileSync(join(distDir, file), 'utf8');
    for (const pat of secretPatterns) {
      if (pat.re.test(content)) {
        failures.push(`dist/${file} matched forbidden security pattern: ${pat.name}`);
      }
    }
  }

  for (const bundleName of ['index.js', 'node.js']) {
    const bundlePath = join(distDir, bundleName);
    if (existsSync(bundlePath)) {
      const content = readFileSync(bundlePath, 'utf8');
      if (/const\s+isProd\d*\s*=\s*false\s*;/.test(content)) {
        failures.push(`dist/${bundleName} constant-folded NODE_ENV check into 'const isProd = false;'`);
      }
      if (!content.includes('NODE_ENV')) {
        failures.push(`dist/${bundleName} is missing runtime NODE_ENV lookup`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error('❌ Security & Supply-Chain Audit FAILED:\n');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log('✅ Security & Supply-Chain Audit PASSED (0 runtime deps, patched peer ranges, clean dist/ bundles)!');
