/**
 * Automated Documentation & Skill Integrity Checker.
 * Scans README.md, llms.txt, skills/barejs/SKILL.md, and docs/*.md to prevent
 * outdated/incorrect API snippets from ever drifting back into docs.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DOC_FILES = [
  'README.md',
  'llms.txt',
  'skills/barejs/SKILL.md',
  'docs/guide.md',
  'docs/reference.md',
  'docs/integrations.md'
];

interface Rule {
  name: string;
  regex: RegExp;
  hint: string;
}

const BANNED_SNIPPET_PATTERNS: Rule[] = [
  {
    name: '2-arg app.macro()',
    regex: /\.macro\(\s*['"`]/,
    hint: 'Use single-object map `.macro({ name: { beforeHandle?, resolve? } })`'
  },
  {
    name: 'basicAuth({ username, password })',
    regex: /basicAuth\(\s*\{\s*username\b/,
    hint: 'Use `basicAuth({ user, pass })`'
  },
  {
    name: 'healthcheck() mounted on .get()',
    regex: /\.get\(\s*['"`][^'"`]+['"`]\s*,\s*healthcheck\(/,
    hint: 'Mount `healthcheck()` via `.use(healthcheck())` (it returns a BarePlugin)'
  },
  {
    name: 'Express-style app.use(path, middleware)',
    regex: /\.use\(\s*['"`]\/[^'"`]*\*['"`]\s*,/,
    hint: 'Use `app.group(prefix, middleware, (g) => ...)` instead of `app.use("/api/*", mw)`'
  },
  {
    name: 'Hono-style ctx.json(data, status)',
    regex: /ctx\.json\([^)]+,\s*[1-5][0-9]{2}\s*\)/,
    hint: 'Use `ctx.status(code).json(data)` (or `ctx.status(code); return data;` for schema stripping)'
  }
];

let errors = 0;

for (const relPath of DOC_FILES) {
  const content = readFileSync(join(process.cwd(), relPath), 'utf8');
  const lines = content.split('\n');
  let inCodeFence = false;
  let fenceLang = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trimStart().startsWith('```')) {
      if (!inCodeFence) {
        inCodeFence = true;
        fenceLang = line.trim().slice(3).toLowerCase();
      } else {
        inCodeFence = false;
        fenceLang = '';
      }
      continue;
    }

    // Check inside TS/JS fenced blocks (skipping Do/Don't markdown tables which intentionally show wrong patterns)
    if (inCodeFence && (fenceLang === 'ts' || fenceLang === 'typescript' || fenceLang === 'tsx' || fenceLang === 'js')) {
      for (const rule of BANNED_SNIPPET_PATTERNS) {
        if (rule.regex.test(line)) {
          console.error(`❌ ${relPath}:${i + 1} [${rule.name}]: ${line.trim()}\n   → ${rule.hint}`);
          errors++;
        }
      }
    }
  }
}

// Verify examples/*.ts parse cleanly with Bun.Transpiler
const transpiler = new Bun.Transpiler({ loader: 'tsx' });
for (const file of readdirSync(join(process.cwd(), 'examples')).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))) {
  const src = readFileSync(join(process.cwd(), 'examples', file), 'utf8');
  try {
    transpiler.transformSync(src);
  } catch (err: any) {
    console.error(`❌ examples/${file} failed to parse: ${err?.message ?? err}`);
    errors++;
  }
}

if (errors > 0) {
  console.error(`\n❌ Doc verification failed with ${errors} error(s).`);
  process.exit(1);
}

console.log(`✅ Verified ${DOC_FILES.length} docs/skill files + examples/ (0 API drift issues)!`);
