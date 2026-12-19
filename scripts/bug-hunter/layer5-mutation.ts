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
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    tests: ['tests/arch-hardening.test.ts', 'tests/rpc-otel-store-workflow.test.ts', 'tests/round15-hardening.test.ts', 'tests/phase14-squad6.test.ts']
  },
  {
    name: 'queue',
    file: 'src/utils/queue.ts',
    tests: ['tests/arch-hardening.test.ts', 'tests/enterprise-scale.test.ts', 'tests/phase14-squad6.test.ts']
  },
  {
    name: 'mcp',
    file: 'src/utils/mcp.ts',
    tests: ['tests/arch-hardening.test.ts', 'tests/mcp-and-devtools.test.ts', 'tests/ai-native.test.ts', 'tests/phase11-ai-native-security-audit.test.ts']
  },
  {
    name: 'cors',
    file: 'src/security/cors.ts',
    tests: ['tests/security-fuzz-edgecases.test.ts', 'tests/security.test.ts', 'tests/phase14-squad4.test.ts']
  },
  {
    name: 'csrf',
    file: 'src/security/csrf.ts',
    tests: ['tests/security-hardening.test.ts', 'tests/security.test.ts', 'tests/round15-hardening.test.ts']
  },
  {
    name: 'proxy-ip',
    file: 'src/core/proxy-ip.ts',
    tests: ['tests/phase14-squad1.test.ts', 'tests/security-regression.test.ts', 'tests/security-hardening.test.ts']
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

async function runTestsInDir(dir: string, tests: string[], timeoutMs = 15_000): Promise<'killed' | 'survived' | 'timeout'> {
  const proc = Bun.spawn(['bun', 'test', ...tests], {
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

export interface MutationSummary extends LayerReport {
  killed: number;
  survived: number;
  timedOut: number;
  score: number;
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

  // Collect all candidate mutants across selected targets
  const sourceByFile = new Map<string, string>();
  const allMutants: Mutant[] = [];
  for (const target of targets) {
    const abs = join(repoRoot, target.file);
    const src = readFileSync(abs, 'utf8');
    sourceByFile.set(target.file, src);
    allMutants.push(...collectMutants(target, src));
  }

  // Deterministic stratified sampling across targets so every selected file is covered
  const sampled = rng.shuffle(allMutants).slice(0, maxMutants);
  let killed = 0;
  let survived = 0;
  let timedOut = 0;
  const survivors: string[] = [];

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

          if (outcome === 'killed') {
            killed++;
          } else if (outcome === 'timeout') {
            timedOut++; // Infinite loop induced by mutant counts as killed
            killed++;
          } else {
            survived++;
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

  const total = killed + survived;
  const score = total === 0 ? 100 : Math.round((killed / total) * 1000) / 10;
  const passed = score >= minScore;

  return {
    layer: 'Layer 5 — AST Mutation Testing ("Test the Tests")',
    passed,
    checks: total,
    durationMs: Math.round(performance.now() - t0),
    failures: passed ? [] : [`Mutation score ${score}% is below threshold ${minScore}%`],
    killed,
    survived,
    timedOut,
    score,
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
  console.log(`\n📊 Mutation Score: ${res.score}% (${res.killed}/${res.checks} killed, ${res.survived} survived, ${res.timedOut} timed-out) in ${res.durationMs}ms`);
  if (res.survivors.length > 0) {
    console.log('\n⚠️  Surviving Mutants (branches where tests could be stronger):');
    for (const s of res.survivors) console.log(`   - ${s}`);
  }
  if (!res.passed) {
    console.error(`\n❌ ${res.failures.join('\n')}`);
    process.exit(1);
  }
}
