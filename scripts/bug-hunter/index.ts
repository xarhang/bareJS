/**
 * BareJS Autonomous Multi-Layer Bug-Hunter CLI (`bun run test:hunt`)
 *
 * Orchestrates all 5 bug-discovery layers with reproducible `FUZZ_SEED`:
 *   Layer 1 — Differential Oracle (JIT BareJS vs Interpreted BareJS vs BareEdge)
 *   Layer 2 — Property-Based & Seeded Security/Parser Fuzzing
 *   Layer 3 — Stateful Model Checking (Workflow / Memory / Store / Queue Chaos)
 *   Layer 4 — Concurrency & Context-Pool Isolation Hunter
 *   Layer 5 — TypeScript AST Mutation Testing (opt-in via `--layers=1,2,3,4,5` or `bun run test:mutate`)
 *
 * Usage:
 *   bun run test:hunt
 *   FUZZ_SEED=12345 HUNT_INTENSITY=deep bun run test:hunt
 *   bun run scripts/bug-hunter/index.ts --layers=1,2,3,4,5 --seed=42
 */

import { appendFileSync, writeFileSync } from 'node:fs';
import { runLayer1Differential } from './layer1-differential';
import { runLayer2FuzzProperty } from './layer2-fuzz-property';
import { runLayer3StatefulChaos } from './layer3-stateful-chaos';
import { runLayer4Concurrency } from './layer4-concurrency';
import { runLayer5Mutation } from './layer5-mutation';
import type { LayerReport } from './prng';

const args = process.argv.slice(2);
const getArg = (name: string): string | undefined => {
  const p = args.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
};

const intensity = (getArg('intensity') ?? process.env.HUNT_INTENSITY ?? 'deep').toLowerCase();
const seedInput = getArg('seed') ?? process.env.FUZZ_SEED;
const hasSeed = seedInput !== undefined && seedInput.trim() !== '';
const seed = hasSeed ? (Number(seedInput) >>> 0) : ((Date.now() ^ (Math.random() * 0x1_0000_0000)) >>> 0);
const layersArg = getArg('layers') ?? '1,2,3,4';
const enabledLayers = new Set(layersArg.split(',').map((s) => s.trim()));

const isDeep = intensity === 'deep' || intensity === 'nightly';

console.log(`\n🔎 BareJS Autonomous Multi-Layer Bug-Hunter`);
console.log(`   Seed: ${seed} (reproduce with FUZZ_SEED=${seed} bun run test:hunt)`);
console.log(`   Intensity: ${intensity} | Layers: [${Array.from(enabledLayers).join(', ')}]\n`);

const reports: LayerReport[] = [];

if (enabledLayers.has('1')) {
  reports.push(
    await runLayer1Differential({
      seed,
      rounds: isDeep ? 6 : 3,
      requestsPerRound: isDeep ? 180 : 80
    })
  );
}

if (enabledLayers.has('2')) {
  reports.push(
    await runLayer2FuzzProperty({
      seed: (seed + 1) >>> 0,
      iterations: isDeep ? 300 : 120
    })
  );
}

if (enabledLayers.has('3')) {
  reports.push(
    await runLayer3StatefulChaos({
      seed: (seed + 2) >>> 0,
      ops: isDeep ? 120 : 60
    })
  );
}

if (enabledLayers.has('4')) {
  reports.push(
    await runLayer4Concurrency({
      seed: (seed + 3) >>> 0,
      concurrency: isDeep ? 240 : 100
    })
  );
}

if (enabledLayers.has('5')) {
  const mut = await runLayer5Mutation({
    seed: (seed + 4) >>> 0,
    maxMutants: isDeep ? 36 : 16,
    minScore: Number(getArg('min-score') ?? 0)
  });
  reports.push(mut);
  console.log(`🧬 Layer 5 Mutation Score: ${mut.score}% (${mut.killed}/${mut.checks} killed, ${mut.survived} survived)`);
  if (mut.survivors.length > 0) {
    for (const s of mut.survivors.slice(0, 10)) console.log(`   ⚠️  ${s}`);
  }
}

let failed = false;
let totalChecks = 0;

console.log('\n── Bug-Hunter Summary ────────────────────────────────────────────────');
for (const r of reports) {
  totalChecks += r.checks;
  const icon = r.passed ? '✅' : '❌';
  console.log(`${icon} ${r.layer} — ${r.checks} checks (${r.durationMs}ms)`);
  if (!r.passed) {
    failed = true;
    for (const f of r.failures) {
      console.error(`   ↳ ${f}`);
    }
  }
}
console.log(`──────────────────────────────────────────────────────────────────────`);
console.log(`Total checks: ${totalChecks} | Seed: ${seed}\n`);

// Build Markdown report for GitHub Step Summary and optional REPORT_FILE (used by Auto-Issue)
const mdLines: string[] = [
  `## 🔎 BareJS Autonomous Bug-Hunter (Layers ${Array.from(enabledLayers).join(', ')})`,
  '',
  `- **Status:** ${failed ? '❌ Failures Detected' : '✅ All Layers Passed (0 bugs found)'}`,
  `- **Total Checks:** \`${totalChecks}\` | **Intensity:** \`${intensity}\``,
  `- **Reproduce:** \`FUZZ_SEED=${seed} HUNT_INTENSITY=${intensity} bun run test:hunt\``,
  '',
  '| Layer | Status | Checks | Duration |',
  '| --- | :---: | ---: | ---: |',
  ...reports.map((r) => `| ${r.layer} | ${r.passed ? '✅' : '❌'} | ${r.checks} | ${r.durationMs}ms |`)
];

if (failed) {
  mdLines.push('', '### ❌ Failures to Investigate');
  for (const r of reports) {
    for (const f of r.failures) {
      mdLines.push(`- **${r.layer}:** ${f}`);
    }
  }
}

const markdownReport = mdLines.join('\n') + '\n';
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) {
  try { appendFileSync(summaryPath, markdownReport, 'utf8'); } catch {}
}
const reportFile = getArg('report-file') ?? process.env.REPORT_FILE;
if (reportFile) {
  writeFileSync(reportFile, markdownReport, 'utf8');
}

if (failed) {
  console.error(`❌ Bug-Hunter found real discrepancies/bugs! Reproduce with: FUZZ_SEED=${seed} bun run test:hunt`);
  process.exit(1);
}
console.log(`🚀 All enabled Bug-Hunter layers passed with 0 failures!`);
