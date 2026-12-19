/**
 * Layer 5 — Zero-Dep TypeScript AST Mutation Testing Engine ("Test the Tests")
 *
 * Parses real TypeScript ASTs of critical BareJS security & core modules using `typescript`,
 * generates high-signal semantic mutants (boundary flips, equality inversions, logic operator swaps,
 * guard bypasses), and executes targeted test suites inside an isolated temporary sandbox
 * (NEVER mutates the working tree in place!).
 *
 * Reports:
 *   - Killed mutants (caught by tests — good!)
 *   - Surviving mutants (file:line + exact diff — reveals untested branches or weak assertions!)
 *   - Overall Mutation Score (%)
 *
 * Usage:
 *   bun run test:mutate
 *   bun run scripts/bug-hunter/layer5-mutation.ts --target=workflow --max-mutants=25
 */

import ts from 'typescript';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRng, type LayerReport } from './prng';

export interface MutationTarget {
  name: string;
  file: string;
  tests: string[];
}

/** Extensible registry of high-value BareJS modules & their fast targeted test suites. */
export const MUTATION_TARGETS: MutationTarget[] = [
  {
    name: 'workflow',
    file: 'src/utils/workflow.ts',
    tests: [
      'tests/arch-hardening.test.ts',
      'tests/rpc-otel-store-workflow.test.ts',
      'tests/round15-hardening.test.ts',
      'tests/phase14-squad6.test.ts',
      'tests/phase13-core-redteam-audit.test.ts'
    ]
  },
  {
    name: 'queue',
    file: 'src/utils/queue.ts',
    tests: [
      'tests/arch-hardening.test.ts',
      'tests/enterprise-scale.test.ts',
      'tests/phase14-squad6.test.ts',
      'tests/extended-subpaths.test.ts',
      'tests/phase6-utils-coverage.test.ts'
    ]
  },
  {
    name: 'mcp',
    file: 'src/utils/mcp.ts',
    tests: [
      'tests/arch-hardening.test.ts',
      'tests/mcp-and-devtools.test.ts',
      'tests/ai-native.test.ts',
      'tests/phase11-ai-native-security-audit.test.ts',
      'tests/phase13-core-redteam-audit.test.ts',
      'tests/phase14-redteam-followup.test.ts',
      'tests/phase14-squad6.test.ts',
      'tests/phase8-final-polish.test.ts',
      'tests/phase9-v0222-future-features.test.ts'
    ]
  },
  {
    name: 'cors',
    file: 'src/security/cors.ts',
    tests: [
      'tests/security-fuzz-edgecases.test.ts',
      'tests/security.test.ts',
      'tests/phase14-squad4.test.ts',
      'tests/phase5-security-coverage.test.ts',
      'tests/security-hardening.test.ts',
      'tests/phase14-redteam-followup.test.ts',
      'tests/round15-hardening.test.ts',
      'tests/audit-2026-fixes.test.ts',
      'tests/audit-fixes.test.ts'
    ]
  },
  {
    name: 'csrf',
    file: 'src/security/csrf.ts',
    tests: [
      'tests/security-hardening.test.ts',
      'tests/security.test.ts',
      'tests/round15-hardening.test.ts',
      'tests/phase13-core-redteam-audit.test.ts',
      'tests/security-audit.test.ts',
      'tests/security-qa-audit-v2.test.ts',
      'tests/security-regression.test.ts',
      'tests/audit-2026-fixes.test.ts',
      'tests/advanced.test.ts'
    ]
  },
  {
    name: 'proxy-ip',
    file: 'src/core/proxy-ip.ts',
    tests: [
      'tests/phase14-squad1.test.ts',
      'tests/security-regression.test.ts',
      'tests/security-hardening.test.ts',
      'tests/phase13-core-redteam-audit.test.ts',
      'tests/phase14-redteam-followup.test.ts',
      'tests/security-audit.test.ts',
      'tests/security-fuzz-edgecases.test.ts',
      'tests/security-qa-audit-v2.test.ts',
      'tests/audit-2026-fixes.test.ts',
      'tests/audit-fixes.test.ts'
    ]
  }
];

interface Mutant {
  id: number;
  target: MutationTarget;
  line: number;
  kind: string;
  original: string;
  replacement: string;
  start: number;
  end: number;
}

const BINARY_MUTATIONS: Partial<Record<ts.SyntaxKind, { op: string; replace: string; kind: string }>> = {
  [ts.SyntaxKind.GreaterThanEqualsToken]: { op: '>=', replace: '>', kind: 'Boundary(>= -> >)' },
  [ts.SyntaxKind.LessThanEqualsToken]: { op: '<=', replace: '<', kind: 'Boundary(<= -> <)' },
  [ts.SyntaxKind.GreaterThanToken]: { op: '>', replace: '>=', kind: 'Boundary(> -> >=)' },
  [ts.SyntaxKind.LessThanToken]: { op: '<', replace: '<=', kind: 'Boundary(< -> <=)' },
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: { op: '===', replace: '!==', kind: 'Equality(=== -> !==)' },
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: { op: '!==', replace: '===', kind: 'Equality(!== -> ===)' },
  [ts.SyntaxKind.AmpersandAmpersandToken]: { op: '&&', replace: '||', kind: 'Logic(&& -> ||)' },
  [ts.SyntaxKind.BarBarToken]: { op: '||', replace: '&&', kind: 'Logic(|| -> &&)' }
};

function collectMutants(target: MutationTarget, sourceText: string): Mutant[] {
  const sf = ts.createSourceFile(target.file, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const mutants: Mutant[] = [];
  let nextId = 1;

  const isInsideForHeader = (node: ts.Node): boolean => {
    let cur: ts.Node | undefined = node.parent;
    while (cur) {
      if (ts.isForStatement(cur) && (cur.condition === node || cur.incrementor === node)) return true;
      if (ts.isBlock(cur)) return false;
      cur = cur.parent;
    }
    return false;
  };

  const visit = (node: ts.Node) => {
    // Skip type-only nodes (interfaces, type aliases, type references)
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isTypeNode(node)) {
      return;
    }

    if (ts.isBinaryExpression(node) && !isInsideForHeader(node)) {
      const rule = BINARY_MUTATIONS[node.operatorToken.kind];
      if (rule) {
        // Avoid mutating `typeof x === 'function'` / `'string'` trivial runtime guards unless interesting,
        // still keep security/logic conditions high-signal
        const start = node.operatorToken.getStart(sf);
        const end = node.operatorToken.getEnd();
        const line = sf.getLineAndCharacterOfPosition(start).line + 1;
        mutants.push({
          id: nextId++,
          target,
          line,
          kind: rule.kind,
          original: sourceText.slice(start, end),
          replacement: rule.replace,
          start,
          end
        });
      }
    } else if (ts.isIfStatement(node)) {
      const exprStart = node.expression.getStart(sf);
      const exprEnd = node.expression.getEnd();
      const exprText = sourceText.slice(exprStart, exprEnd);
      // Only mutate compact guard conditions (skip giant multi-line expressions)
      if (exprText.length > 0 && exprText.length <= 64 && !exprText.includes('\n')) {
        const line = sf.getLineAndCharacterOfPosition(exprStart).line + 1;
        mutants.push({
          id: nextId++,
          target,
          line,
          kind: 'GuardBypass(if(cond) -> if(false))',
          original: exprText,
          replacement: 'false',
          start: exprStart,
          end: exprEnd
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return mutants;
}

function createSandbox(repoRoot: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'barejs-mutate-'));
  cpSync(join(repoRoot, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(repoRoot, 'tests'), join(dir, 'tests'), { recursive: true });
  cpSync(join(repoRoot, 'package.json'), join(dir, 'package.json'));
  cpSync(join(repoRoot, 'tsconfig.json'), join(dir, 'tsconfig.json'));
  symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}

async function runTestsInDir(dir: string, tests: string[], timeoutMs = 20_000): Promise<'killed' | 'survived' | 'timeout'> {
  const proc = Bun.spawn(['bun', 'test', '--bail=1', ...tests], {
    cwd: dir,
    stdout: 'ignore',
    stderr: 'ignore'
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch {}
  }, timeoutMs);

  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) return 'timeout';
  return code === 0 ? 'survived' : 'killed';
}

export interface MutationOptions {
  seed?: number;
  targetName?: string;
  maxMutants?: number;
  minScore?: number;
  concurrency?: number;
}

export interface TargetMutationStats {
  killed: number;
  survived: number;
  total: number;
  score: number;
}

export interface MutationSummary extends LayerReport {
  seed: number;
  killed: number;
  survived: number;
  timedOut: number;
  score: number;
  byTarget: Record<string, TargetMutationStats>;
  survivors: string[];
}

export async function runLayer5Mutation(options: MutationOptions = {}): Promise<MutationSummary> {
  const t0 = performance.now();
  const repoRoot = resolve(import.meta.dir, '../..');
  const rng = createRng(options.seed);
  const maxMutants = options.maxMutants ?? 24;
  const minScore = options.minScore ?? 0;
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 4));

  const targets = options.targetName
    ? MUTATION_TARGETS.filter((t) => t.name === options.targetName)
    : MUTATION_TARGETS;

  if (targets.length === 0) {
    throw new Error(`Unknown mutation target "${options.targetName}". Available: ${MUTATION_TARGETS.map((t) => t.name).join(', ')}`);
  }

  // Collect and shuffle candidate mutants per target so large files cannot dominate the sample
  const sourceByFile = new Map<string, string>();
  const buckets: Mutant[][] = [];
  for (const target of targets) {
    const abs = join(repoRoot, target.file);
    const src = readFileSync(abs, 'utf8');
    sourceByFile.set(target.file, src);
    const shuffled = rng.shuffle(collectMutants(target, src));
    if (shuffled.length > 0) buckets.push(shuffled);
  }

  // True round-robin stratified sampling across all targets
  const orderedBuckets = rng.shuffle(buckets);
  const sampled: Mutant[] = [];
  let round = 0;
  while (sampled.length < maxMutants) {
    let addedInRound = false;
    for (const bucket of orderedBuckets) {
      if (sampled.length >= maxMutants) break;
      const m = bucket[round];
      if (m) {
        sampled.push(m);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    round++;
  }

  let killed = 0;
  let survived = 0;
  let timedOut = 0;
  const survivors: string[] = [];
  const byTarget: Record<string, TargetMutationStats> = {};
  for (const t of targets) {
    byTarget[t.name] = { killed: 0, survived: 0, total: 0, score: 100 };
  }

  // Create `concurrency` isolated sandboxes (each worker owns its own temp copy)
  const sandboxes = Array.from({ length: Math.min(concurrency, sampled.length || 1) }, () => createSandbox(repoRoot));
  let cursor = 0;

  try {
    await Promise.all(
      sandboxes.map(async (sandboxDir) => {
        while (true) {
          const idx = cursor++;
          if (idx >= sampled.length) break;
          const m = sampled[idx]!;
          const origSrc = sourceByFile.get(m.target.file)!;
          const mutatedSrc = origSrc.slice(0, m.start) + m.replacement + origSrc.slice(m.end);
          const targetPath = join(sandboxDir, m.target.file);

          writeFileSync(targetPath, mutatedSrc, 'utf8');
          const outcome = await runTestsInDir(sandboxDir, m.target.tests);
          // Restore original file inside sandbox before next mutant
          writeFileSync(targetPath, origSrc, 'utf8');

          const stats = byTarget[m.target.name]!;
          stats.total++;
          if (outcome === 'killed') {
            killed++;
            stats.killed++;
          } else if (outcome === 'timeout') {
            timedOut++; // Infinite loop induced by mutant counts as killed
            killed++;
            stats.killed++;
          } else {
            survived++;
            stats.survived++;
            const lineSnippet = origSrc.split('\n')[m.line - 1]?.trim() ?? '';
            survivors.push(`${m.target.file}:${m.line} [${m.kind}] "${m.original}" -> "${m.replacement}" | ${lineSnippet.slice(0, 90)}`);
          }
        }
      })
    );
  } finally {
    for (const dir of sandboxes) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  for (const stats of Object.values(byTarget)) {
    stats.score = stats.total === 0 ? 100 : Math.round((stats.killed / stats.total) * 1000) / 10;
  }

  const total = killed + survived;
  const score = total === 0 ? 100 : Math.round((killed / total) * 1000) / 10;
  const passed = score >= minScore;

  return {
    layer: 'Layer 5 — AST Mutation Testing ("Test the Tests")',
    passed,
    checks: total,
    durationMs: Math.round(performance.now() - t0),
    failures: passed ? [] : [`Mutation score ${score}% is below threshold ${minScore}% (reproduce with: FUZZ_SEED=${rng.seed} bun run test:mutate --max-mutants=${maxMutants})`],
    seed: rng.seed,
    killed,
    survived,
    timedOut,
    score,
    byTarget,
    survivors
  };
}

// Direct CLI execution
if (import.meta.main) {
  const args = process.argv.slice(2);
  const getArg = (name: string): string | undefined => {
    const p = args.find((a) => a.startsWith(`--${name}=`));
    return p ? p.slice(name.length + 3) : undefined;
  };
  const seedArg = getArg('seed') ?? process.env.FUZZ_SEED;
  const seed = seedArg !== undefined && seedArg.trim() !== '' ? Number(seedArg) : undefined;
  const targetName = getArg('target');
  const maxMutants = Number(getArg('max-mutants') ?? process.env.MUTATE_MAX ?? 24);
  const minScore = Number(getArg('min-score') ?? 0);

  console.log(`🧬 BareJS Layer 5 — AST Mutation Testing (seed=${seed ?? 'random'}, maxMutants=${maxMutants}, target=${targetName ?? 'all'})...`);
  const res = await runLayer5Mutation({ seed, targetName, maxMutants, minScore });
  console.log(`\n📊 Mutation Score: ${res.score}% (${res.killed}/${res.checks} killed, ${res.survived} survived, ${res.timedOut} timed-out) in ${res.durationMs}ms [seed=${res.seed}]`);
  const targetSummary = Object.entries(res.byTarget)
    .filter(([, s]) => s.total > 0)
    .map(([name, s]) => `${name}: ${s.killed}/${s.total} (${s.score}%)`)
    .join(' | ');
  if (targetSummary) console.log(`🎯 Per-target: ${targetSummary}`);
  if (res.survivors.length > 0) {
    console.log('\n⚠️  Surviving Mutants (branches where tests could be stronger):');
    for (const s of res.survivors) console.log(`   - ${s}`);
  }

  // Build Markdown report for GitHub Step Summary and optional REPORT_FILE (used by Auto-Issue)
  const fileByTarget = new Map(MUTATION_TARGETS.map((t) => [t.name, t.file]));
  const mdLines: string[] = [
    '## 🧬 BareJS Layer 5 — AST Mutation Testing',
    '',
    `- **Status:** ${res.passed ? `✅ Passed (\`${res.score}%\` ≥ \`${minScore}%\`)` : `❌ Below Threshold (\`${res.score}%\` < \`${minScore}%\`)`}`,
    `- **Score:** **${res.score}%** (\`${res.killed}/${res.checks}\` killed, \`${res.survived}\` survived, \`${res.timedOut}\` timed-out) in \`${res.durationMs}ms\``,
    `- **Reproduce:** \`FUZZ_SEED=${res.seed} bun run test:mutate --max-mutants=${maxMutants}\``,
    '',
    '| Module | Source File | Killed | Survived | Score |',
    '| --- | --- | ---: | ---: | ---: |',
    ...Object.entries(res.byTarget)
      .filter(([, s]) => s.total > 0)
      .map(([name, s]) => `| \`${name}\` | \`${fileByTarget.get(name) ?? name}\` | ${s.killed} | ${s.survived} | **${s.score}%** |`)
  ];

  if (res.survivors.length > 0) {
    mdLines.push('', '### ⚠️ Surviving Mutants (Branches Where Tests Can Be Stronger)');
    for (const s of res.survivors) {
      mdLines.push(`- \`${s.replace(/`/g, "'")}\``);
    }
  } else {
    mdLines.push('', '🎉 **0 surviving mutants — 100% of sampled mutations were caught by tests!**');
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

  if (!res.passed) {
    console.error(`\n❌ ${res.failures.join('\n')}`);
    process.exit(1);
  }
}
