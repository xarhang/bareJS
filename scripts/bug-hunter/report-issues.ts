/**
 * Opens and updates GitHub issues from the findings of the area fuzzer.
 *
 *   bun scripts/bug-hunter/report-issues.ts [--dry-run] <dir or findings.json>...
 *
 * One issue per area and rule. Needs the `gh` CLI with GH_TOKEN. All text in a finding is made by a fuzzer and
 * is not trusted: it reaches `gh` only through files and argument arrays.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { areaIds } from './fuzz/areas/index.ts';
import { UWS_PACKAGE } from './schedule.ts';

const LABEL = 'bug-hunter';
const MAX_NEW_ISSUES = 10;
const MAX_BODY = 60_000;
const MAX_TITLE = 200;
const MAX_DETAIL = 8_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENGINES = ['bun', 'http', 'uws', 'deno'];

export interface Problem {
  fingerprint: string;
  area: number;
  name: string;
  rule: string;
  engines: string[];
  seeds: number[];
  /** Engine, detail and case of the smallest case of this problem. */
  engine: string;
  detail: string;
  case: unknown;
}

export interface RunInfo { repository: string; commit: string; runUrl: string; date: string }

export const fingerprint = (name: string, rule: string): string => createHash('sha256').update(`${name}\n${rule}`).digest('hex').slice(0, 16);
const marker = (fp: string): string => `<!-- bug-hunter:${fp} -->`;

const findingFiles = (path: string): string[] => {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => e.isDirectory() ? findingFiles(join(path, e.name)) : basename(e.name) === 'findings.json' ? [join(path, e.name)] : []);
};

/** Confirmed findings of all files, one entry per fingerprint. */
export const collect = (paths: string[], bad: (message: string) => void = () => {}): Problem[] => {
  const problems = new Map<string, Problem>();
  for (const file of paths.flatMap(findingFiles)) {
    let data: any;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(data?.findings)) throw new Error('no list of findings');
    } catch (e: any) {
      bad(`${file}: cannot be read (${e.message})`);
      continue;
    }
    for (const f of data.findings) {
      if (typeof f?.name !== 'string' || typeof f?.rule !== 'string' || !(f.confirmed >= 2)) continue;
      const fp = fingerprint(f.name, f.rule);
      const next: Problem = {
        fingerprint: fp, area: Number(f.area), name: f.name, rule: f.rule, engines: [], seeds: [],
        engine: String(f.engine), detail: String(f.detail ?? ''), case: f.case ?? null
      };
      let problem = problems.get(fp);
      if (!problem) problems.set(fp, problem = next);
      else if (JSON.stringify(next.case).length < JSON.stringify(problem.case).length) {
        Object.assign(problem, { engine: next.engine, detail: next.detail, case: next.case });
      }
      if (!problem.engines.includes(next.engine)) problem.engines.push(next.engine);
      if (Number.isFinite(data.seed) && !problem.seeds.includes(data.seed)) problem.seeds.push(data.seed);
    }
  }
  return [...problems.values()];
};

/** Text that cannot mention a person or start an HTML comment. */
const safe = (text: string): string => text.replace(/@/g, '@\u200b').replace(/<!--/g, '<!\u200b--');
const oneLine = (text: string): string => safe(text.replace(/\s+/g, ' ').trim());

const fenced = (text: string, lang = ''): string => {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
};

/** JSON with the same value, written so that it holds no mention and no HTML comment. */
const safeJson = (value: unknown): string => JSON.stringify(value, null, 1).replace(/@/g, '\\u0040').replace(/<!--/g, '\\u003c!--');

const isFuzzerProblem = (p: Problem): boolean => p.rule.startsWith('fuzzer-error');

export const title = (p: Problem): string => {
  const what = isFuzzerProblem(p) ? `problem of the fuzzer itself in ${oneLine(p.name)}` : oneLine(p.name);
  return `[Bug-Hunter] ${what}: ${oneLine(p.rule)}`.slice(0, MAX_TITLE);
};

const sighting = (p: Problem, run: RunInfo): string => [
  `- Date: ${run.date}`,
  `- Run: ${run.runUrl || 'not run on GitHub Actions'}`,
  `- Engines: ${oneLine(p.engines.join(', '))}`,
  `- Seed: ${p.seeds.join(', ') || 'unknown'}`,
  `- Commit: ${run.commit || 'unknown'}`
].join('\n');

const steps = (p: Problem, run: RunInfo): string => {
  const uws = p.engine === 'uws';
  return fenced([
    `git clone https://github.com/${run.repository}.git barejs`,
    'cd barejs',
    ...(run.commit ? [`git checkout ${run.commit}`] : []),
    'bun install --frozen-lockfile',
    'bun run build',
    ...(uws ? [`npm install --prefix ../uws "${UWS_PACKAGE}"`] : []),
    '# save the JSON block of "Case" as finding.json in this folder',
    `bun scripts/bug-hunter/fuzz/run.ts --replay=finding.json${uws ? ' --uws=../uws' : ''}`
  ].join('\n'), 'sh');
};

/** The case and how to run it again, cut so that the text with `head` stays short enough. */
const withCase = (head: string, p: Problem, run: RunInfo): string => {
  const known = Number.isInteger(p.area) && areaIds.includes(p.area) && ENGINES.includes(p.engine);
  const replay = known ? safeJson({ area: p.area, engine: p.engine, case: p.case }) : '';
  const how = !known ? '' : ['', '', '### Steps to reproduce', 'Needs Bun, Node.js 24 for the engines `http` and `uws`, and Deno for `deno`.', steps(p, run)].join('\n');
  const block = replay ? `\n\n### Case\n${fenced(replay, 'json')}` : '';
  let body = head + block + how;
  // A case that is cut cannot be replayed, so a big one is left out as a whole
  if (body.length > MAX_BODY) body = `${head}\n\n### Case\nToo large for an issue. It is in \`findings.json\` in the artifacts of the run above.${how}`;
  return body.slice(0, MAX_BODY);
};

const expected = (p: Problem): string => ['### Expected and actual', fenced(safe(p.detail.slice(0, MAX_DETAIL)))].join('\n');

export const issueBody = (p: Problem, run: RunInfo): string => withCase([
  marker(p.fingerprint),
  isFuzzerProblem(p) ? 'The fuzzer itself failed while it ran a case. This is not known to be a problem of the framework.' : 'The area fuzzer found a problem that breaks again in a new process.',
  '', '### What is wrong', fenced(safe(p.rule.slice(0, 2000))),
  '', '### Where', sighting(p, run),
  '', expected(p)
].join('\n'), p, run);

/** With its own case, because another fault can break the same rule. */
export const commentBody = (p: Problem, run: RunInfo, reopened: boolean): string => withCase(
  [marker(p.fingerprint), reopened ? 'This problem came back, so the issue is open again.' : 'Seen again.', '', sighting(p, run), '', expected(p)].join('\n'), p, run);

export interface Options {
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  now?: Date;
}

interface Issue { number: number; state: string; body: string }

export const main = async (argv: string[], options: Options = {}): Promise<number> => {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? new Date();
  const dryRun = argv.includes('--dry-run');
  const paths = argv.filter((a) => !a.startsWith('--'));
  if (paths.length === 0) { log('Usage: report-issues.ts [--dry-run] <dir or findings.json>...'); return 2; }

  let failed = false;
  const problems = collect(paths, (message) => { failed = true; log(message); });
  if (problems.length === 0) { log('No confirmed problem, no issue to open'); return failed ? 1 : 0; }

  const commit = env.GITHUB_SHA ?? '';
  const run: RunInfo = {
    repository: env.GITHUB_REPOSITORY || 'xarhang/bareJS',
    commit: /^[0-9a-f]{7,64}$/i.test(commit) ? commit : '',
    runUrl: env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : '',
    date: now.toISOString()
  };

  if (dryRun) {
    for (const [i, p] of problems.entries()) {
      log(`--- would open or update (${i + 1} of ${problems.length}): ${title(p)}`);
      log(issueBody(p, run));
    }
    if (problems.length > MAX_NEW_ISSUES) log(`A real run opens at most ${MAX_NEW_ISSUES} new issues`);
    return failed ? 1 : 0;
  }

  const gh = (args: string[]): Promise<string> => new Promise((done, fail) => {
    execFile('gh', args, { env: env as NodeJS.ProcessEnv, maxBuffer: 256 * 1024 * 1024, timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) fail(new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${String(stderr).trim() || error.message}`));
      else done(String(stdout));
    });
  });
  /** Every page of a list, one JSON object per line. */
  const list = async (path: string, fields: string): Promise<any[]> =>
    (await gh(['api', '--paginate', path, '--jq', `.[] | ${fields}`])).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

  const scratch = mkdtempSync(join(tmpdir(), 'bug-hunter-'));
  const bodyFile = (text: string): string => {
    const file = join(scratch, 'body.md');
    writeFileSync(file, text);
    return file;
  };
  try {
    let issues: Issue[];
    try {
      issues = await list(`repos/{owner}/{repo}/issues?labels=${LABEL}&state=all&per_page=100`, 'select(.pull_request | not) | {number, state, body}');
    } catch (e: any) {
      // Without the list every problem would look new
      log(e.message);
      return 1;
    }
    let created = 0;
    let labelled = false;
    const left: string[] = [];
    for (const p of problems) {
      try {
        const matches = issues.filter((i) => String(i.body ?? '').includes(marker(p.fingerprint)));
        const open = matches.find((i) => i.state.toLowerCase() === 'open');
        if (open) {
          const since = new Date(now.getTime() - DAY_MS).toISOString();
          const recent = (await list(`repos/{owner}/{repo}/issues/${open.number}/comments?since=${since}&per_page=100`, '{created_at, body}'))
            .some((c) => String(c.body).includes(marker(p.fingerprint)) && Date.parse(c.created_at) > now.getTime() - DAY_MS);
          if (recent) { log(`#${open.number}: already commented in the last 24 hours`); continue; }
          await gh(['issue', 'comment', String(open.number), '--body-file', bodyFile(commentBody(p, run, false))]);
          log(`#${open.number}: commented`);
        } else if (matches.length > 0) {
          const last = Math.max(...matches.map((i) => i.number));
          await gh(['issue', 'reopen', String(last)]);
          await gh(['issue', 'comment', String(last), '--body-file', bodyFile(commentBody(p, run, true))]);
          log(`#${last}: reopened`);
        } else if (created >= MAX_NEW_ISSUES) {
          left.push(title(p));
        } else {
          if (!labelled) {
            labelled = true;
            await gh(['label', 'create', LABEL, '--color', 'd93f0b', '--description', 'Automated findings from Autonomous Bug-Hunter', '--force']).catch((e) => log(e.message));
          }
          // A failed call may still have made the issue, so it counts
          created++;
          await gh(['issue', 'create', '--title', title(p), '--label', LABEL, '--body-file', bodyFile(issueBody(p, run))]);
          log(`Opened: ${title(p)}`);
        }
      } catch (e: any) {
        failed = true;
        log(`${title(p)}: ${e.message}`);
      }
    }
    if (left.length > 0) log([`${left.length} more new problems, not opened in this run (at most ${MAX_NEW_ISSUES}):`, ...left.map((t) => `  ${t}`)].join('\n'));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
