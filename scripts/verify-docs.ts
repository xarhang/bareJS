/**
 * Automated Documentation, Export Parity & Skill Integrity Gate.
 * Scans README.md, llms.txt, skills/barejs/SKILL.md, docs/*.md, docs/index.html,
 * examples/*.ts, and built dist/*.js exports to prevent API drift.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { syncDocs } from './sync-docs';
import { verifyDocTypes } from './verify-docs-types';
import { verifyCoverage } from './verify-docs-coverage';
import { verifyDocsRun } from './verify-docs-run';
import { verifySite } from './verify-site';

const DOC_FILES = [
  'README.md',
  'llms.txt',
  'skills/barejs/SKILL.md',
  'docs/start.md',
  'docs/when-to-use.md',
  'docs/guide.md',
  'docs/reference.md',
  'docs/cookbook.md',
  'docs/deploy.md',
  'docs/errors.md',
  'docs/migration.md',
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

// 1. Scan all markdown docs & skill files for banned snippet patterns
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

// 2. Verify docs/index.html version matches package.json
const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
const indexHtml = readFileSync(join(process.cwd(), 'docs/index.html'), 'utf8');
if (!indexHtml.includes(`"softwareVersion": "${pkg.version}"`) || !indexHtml.includes(`v${pkg.version}`)) {
  console.error(`❌ docs/index.html version is out of sync with package.json (${pkg.version})`);
  errors++;
}

// 2b. Verify jsr.json version & export keys match package.json
const jsrPath = join(process.cwd(), 'jsr.json');
if (!existsSync(jsrPath)) {
  console.error('❌ Missing jsr.json manifest');
  errors++;
} else {
  const jsr = JSON.parse(readFileSync(jsrPath, 'utf8'));
  if (jsr.version !== pkg.version) {
    console.error(`❌ jsr.json version (${jsr.version}) is out of sync with package.json (${pkg.version})`);
    errors++;
  }
  const pkgKeys = Object.keys(pkg.exports || {}).sort().join(',');
  const jsrKeys = Object.keys(jsr.exports || {}).sort().join(',');
  if (pkgKeys !== jsrKeys) {
    console.error(`❌ jsr.json exports keys do not match package.json exports`);
    errors++;
  }
}

// 3. Verify all documented runtime exports exist on built dist/*.js bundles
const EXPECTED_EXPORTS: Record<string, string[]> = {
  'dist/index.js': [
    'BareJS', 'BareRouter', 'Context', 'Type', 'Z', 'native', 'bareClient', 'bareTreaty', 'bareTransformer',
    'bareAuth', 'createToken', 'basicAuth', 'hasRole', 'revokeToken', 'isTokenRevoked', 'Hash',
    'cors', 'csrf', 'securityHeaders', 'rateLimit', 'timeout', 'idempotency', 'createSingleflight',
    'circuitBreaker', 'redisStore', 'compress', 'staticFile', 'file', 'etag', 'html', 'raw', 'escapeHtml',
    'tracing', 'serverTiming', 'logger', 'healthcheck', 'generateOpenAPISpec', 'renderDocsHTML'
  ],
  'dist/edge.js': [
    'BareEdge', 'BareJS', 'EdgeContext', 'bareAuth', 'createToken', 'basicAuth', 'hasRole',
    'revokeToken', 'isTokenRevoked', 'cors', 'csrf', 'securityHeaders', 'rateLimit', 'timeout',
    'idempotency', 'circuitBreaker', 'createSingleflight', 'redisStore', 'healthcheck', 'logger',
    'tracing', 'serverTiming', 'html', 'raw', 'escapeHtml', 'etag', 'bareClient', 'bareTreaty', 'bareTransformer'
  ],
  'dist/client.js': ['bareRpc', 'bareClient', 'bareTreaty', 'bareTransformer'],
  'dist/store.js': ['memoryStore', 'sqliteStore', 'postgresStore', 'redisClientStore', 'upstashStore', 'd1Store', 'kvStore', 'toRateLimitStore', 'toCacheStore', 'toIdempotencyStore'],
  'dist/workflow.js': ['defineWorkflow'],
  'dist/webhooks.js': ['verifyWebhook', 'signWebhookPayload', 'sendWebhook'],
  'dist/otel.js': ['otel', 'createOtlpExporter'],
  'dist/queue.js': ['createQueue'],
  'dist/metrics.js': ['metrics'],
  'dist/devtools.js': ['devtools'],
  'dist/mcp.js': ['mcp', 'getMcpAuth'],
  'dist/agent.js': ['createAgent', 'openaiModel', 'anthropicModel', 'toolsFromApp', 'toolsFromMcp', 'tokenBudgetInterceptor', 'toolApprovalInterceptor'],
  'dist/memory.js': ['createMemory', 'memoryDriver', 'storeMemoryDriver', 'toMcpTools', 'toAgentTools'],
  'dist/ai.js': ['aiStream', 'aiDataStream', 'parseOpenAISSE'],
  'dist/cache.js': ['cache'],
  'dist/etag.js': ['etag'],
  'dist/html.js': ['html', 'raw', 'escapeHtml'],
  'dist/jsx.js': ['jsx', 'jsxs', 'Fragment', 'Suspense', 'renderToString', 'renderToReadableStream', 'htmlResponse', 'streamResponse'],
  'dist/ssg.js': ['toSSG'],
  'dist/aws-lambda.js': ['awsLambda', 'handle'],
  'dist/cloudflare-pages.js': ['cloudflarePages', 'handle'],
  'dist/netlify.js': ['netlify', 'handle'],
  'dist/vercel.js': ['vercel', 'handle']
};

for (const [relDist, syms] of Object.entries(EXPECTED_EXPORTS)) {
  const absPath = join(process.cwd(), relDist);
  if (!existsSync(absPath)) {
    console.error(`❌ Missing built bundle ${relDist} — run \`bun run build\` first`);
    errors++;
    continue;
  }
  const mod = await import(absPath);
  for (const sym of syms) {
    if (!(sym in mod)) {
      console.error(`❌ Export drift: "${sym}" is documented for ${relDist} but not exported at runtime`);
      errors++;
    }
  }
}

// 4. Verify examples/*.ts parse cleanly with Bun.Transpiler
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

// 5. Verify auto-synced metrics (Edge/Client gzip sizes, version, test suites) match built dist/
const { changed: driftedDocs, details: driftDetails, metrics: syncMetrics } = syncDocs({ checkOnly: true });
if (driftedDocs.length > 0) {
  console.error(`❌ Auto-synced docs drifted out of date (${driftedDocs.join(', ')}). Run \`bun run docs:sync\` to auto-update.`);
  for (const d of driftDetails) console.error(`   ↳ ${d}`);
  errors++;
}

// 6. Verify context7.json & docs/docs.json (Docs7) stay in sync with docs/*.md(x)
const context7Path = join(process.cwd(), 'context7.json');
if (!existsSync(context7Path)) {
  console.error('❌ Missing context7.json in repository root');
  errors++;
} else {
  try {
    JSON.parse(readFileSync(context7Path, 'utf8'));
  } catch (err: any) {
    console.error(`❌ Invalid JSON in context7.json: ${err?.message ?? err}`);
    errors++;
  }
}

const docsJsonPath = join(process.cwd(), 'docs/docs.json');
if (!existsSync(docsJsonPath)) {
  console.error('❌ Missing docs/docs.json for Docs7 hosting');
  errors++;
} else {
  try {
    const docsCfg = JSON.parse(readFileSync(docsJsonPath, 'utf8'));
    if (typeof docsCfg?.name !== 'string' || !docsCfg.name.trim()) {
      console.error('❌ docs/docs.json requires a non-empty "name"');
      errors++;
    }
    if (typeof docsCfg?.colors?.primary !== 'string' || !docsCfg.colors.primary.trim()) {
      console.error('❌ docs/docs.json requires a non-empty "colors.primary"');
      errors++;
    }
    const groups = docsCfg?.navigation?.groups;
    if (!Array.isArray(groups) || groups.length === 0) {
      console.error('❌ docs/docs.json requires non-empty "navigation.groups"');
      errors++;
    } else {
      const listedSlugs = new Set<string>();
      for (const grp of groups) {
        if (!Array.isArray(grp?.pages)) continue;
        for (const p of grp.pages) {
          if (typeof p === 'string' && p.trim()) listedSlugs.add(p.trim());
        }
      }
      for (const slug of listedSlugs) {
        const mdExists = existsSync(join(process.cwd(), 'docs', `${slug}.md`));
        const mdxExists = existsSync(join(process.cwd(), 'docs', `${slug}.mdx`));
        if (!mdExists && !mdxExists) {
          console.error(`❌ docs/docs.json references missing page "${slug}" (expected docs/${slug}.md or .mdx)`);
          errors++;
        }
      }
      const docSlugs = readdirSync(join(process.cwd(), 'docs'))
        .filter((f) => f.endsWith('.md') || f.endsWith('.mdx'))
        .map((f) => f.replace(/\.(?:md|mdx)$/, ''));
      for (const slug of docSlugs) {
        if (!listedSlugs.has(slug)) {
          console.error(`❌ docs/${slug}.md(x) is missing from docs/docs.json navigation.groups`);
          errors++;
        }
      }
    }
  } catch (err: any) {
    console.error(`❌ Invalid JSON in docs/docs.json: ${err?.message ?? err}`);
    errors++;
  }
}

// 7. Type-check code blocks, examples and documented option names against src/
const typed = await verifyDocTypes(DOC_FILES, ['docs/index.html']);
for (const e of typed.errors) console.error(`❌ ${e}`);
errors += typed.errors.length;

// 7b. The other direction: every option and every method has its place in the reference
const coverage = verifyCoverage(typed.reference);
for (const e of coverage.errors) {
  console.error(`❌ ${e}`);
  errors++;
}

// 7c. Run the code blocks and send requests to their routes
const run = await verifyDocsRun(DOC_FILES);
for (const e of run.errors) console.error(`❌ ${e}`);
errors += run.errors.length;

// 8. Render every page of the website and follow its links
const siteErrors = verifySite();
for (const e of siteErrors) console.error(`❌ ${e}`);
errors += siteErrors.length;

if (errors > 0) {
  console.error(`\n❌ Doc verification failed with ${errors} error(s).`);
  process.exit(1);
}

console.log(`✅ Verified ${DOC_FILES.length} docs/skill files + docs/index.html + docs/docs.json + context7.json + ${Object.keys(EXPECTED_EXPORTS).length} runtime export maps + examples/ + ${typed.blocks} typed code blocks (${typed.skipped} skipped) + ${run.requests} requests to ${run.ran} running examples (${run.missingLibrary} need a library that is not installed, ${run.skipped} skipped) + ${typed.options} documented options + ${coverage.checked} names of the API in the reference + auto-sync (${syncMetrics.edgeSize} edge, ${syncMetrics.clientSize} client, ${syncMetrics.testFiles} test suites) — 0 drift!`);
