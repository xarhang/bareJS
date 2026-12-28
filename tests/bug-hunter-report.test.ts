import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { areasFor, minutesFor, plan } from '../scripts/bug-hunter/schedule';
import { areaIds } from '../scripts/bug-hunter/fuzz/areas/index';
import { collect, fingerprint, issueBody, main, title } from '../scripts/bug-hunter/report-issues';

describe('fuzz schedule', () => {
  const all = [...areaIds];

  it('takes all areas, for 10 minutes at night and 5 after a push, and leaves runners free', () => {
    for (const [event, seconds] of [['schedule', '600'], ['push', '300']] as const) {
      const { matrix, seconds: time, max_parallel } = plan(event, { areas: '1', minutes: '99' });
      expect(JSON.parse(matrix!)).toEqual({ area: all });
      expect([time, max_parallel]).toEqual([seconds, '8']);
    }
  });

  it('takes the asked areas and minutes by hand', () => {
    expect(areasFor('workflow_dispatch', { areas: 'all' })).toEqual(all);
    expect(areasFor('workflow_dispatch')).toEqual(all);
    expect(areasFor('workflow_dispatch', { areas: ' 6, 16,6 ' })).toEqual([6, 16]);
    expect(minutesFor('workflow_dispatch', { minutes: '5' })).toBe(5);
    expect(plan('workflow_dispatch').seconds).toBe('2700');
  });

  it('refuses bad input', () => {
    for (const areas of ['0', '99', '1,,2', '1-4', 'x', '1.5', '-1', '1;echo']) expect(() => areasFor('workflow_dispatch', { areas })).toThrow();
    for (const minutes of ['0', '-5', '1.5', '999', 'x']) expect(() => minutesFor('workflow_dispatch', { minutes })).toThrow();
    expect(() => areasFor('pull_request')).toThrow();
  });
});

// Keeps issues and comments in a JSON file and writes down every call
const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const file = process.env.FAKE_GH_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
s.calls.push(args);
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const body = () => fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
const stop = (m) => { save(); process.stderr.write(m); process.exit(1); };
if (args[0] === 'api') {
  const m = args[2].match(/issues\\/(\\d+)\\/comments/);
  const rows = m ? s.comments.filter((c) => c.issue === Number(m[1])) : s.issues;
  for (const r of rows) console.log(JSON.stringify(r));
} else if (args[1] === 'create' && args[0] === 'issue') {
  const t = args[args.indexOf('--title') + 1];
  if (s.failOn && t.includes(s.failOn)) stop('refused');
  s.issues.push({ number: s.issues.length + 1, state: 'open', title: t, body: body() });
} else if (args[1] === 'comment') {
  s.comments.push({ issue: Number(args[2]), created_at: s.now, body: body() });
} else if (args[1] === 'reopen') {
  s.issues.find((i) => i.number === Number(args[2])).state = 'open';
}
save();
`;

// The stand-in for `gh` is a script, which Windows cannot start by its name
describe.skipIf(process.platform === 'win32')('fuzz issue reporter', () => {
  let dir: string;
  let state: string;
  let lines: string[];

  const read = () => JSON.parse(readFileSync(state, 'utf8'));
  const change = (fn: (s: any) => void) => { const s = read(); fn(s); writeFileSync(state, JSON.stringify(s)); };
  const finding = (over: Record<string, unknown> = {}) => ({
    area: 6, name: 'handlers', rule: 'status differs', detail: 'expected 200, got 500', engine: 'bun', confirmed: 3, case: { a: 1 }, ...over
  });
  const write = (sub: string, findings: unknown[], unconfirmed: unknown[] = []) => {
    mkdirSync(join(dir, 'in', sub), { recursive: true });
    writeFileSync(join(dir, 'in', sub, 'findings.json'), JSON.stringify({ seed: 7, findings, unconfirmed }));
  };
  const run = (hour = 0, args: string[] = []) => {
    const now = new Date(Date.UTC(2026, 0, 1, hour));
    change((s) => { s.now = now.toISOString(); });
    return main([...args, join(dir, 'in')], {
      now,
      log: (line) => lines.push(line),
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`, FAKE_GH_STATE: state, GITHUB_SHA: 'abcdef1234567',
        GITHUB_SERVER_URL: 'https://example.test', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1'
      }
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'report-test-'));
    state = join(dir, 'state.json');
    lines = [];
    writeFileSync(state, JSON.stringify({ issues: [], comments: [], calls: [] }));
    writeFileSync(join(dir, 'gh'), FAKE_GH);
    chmodSync(join(dir, 'gh'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('merges the files and opens one issue per area and rule', async () => {
    write('a', [finding({ case: { a: 'long case' } })], [finding({ rule: 'seen once', confirmed: 1 })]);
    write('b', [finding({ engine: 'uws' }), finding({ rule: 'fuzzer-error boom' })]);
    expect(await run()).toBe(0);
    const { issues } = read();
    expect(issues.map((i: any) => i.title)).toEqual([
      '[Bug-Hunter] handlers: status differs',
      '[Bug-Hunter] problem of the fuzzer itself in handlers: fuzzer-error boom'
    ]);
    expect(issues[0].body).toContain(`<!-- bug-hunter:${fingerprint('handlers', 'status differs')} -->`);
    expect(issues[0].body).toContain('Engines: bun, uws');
    expect(issues[0].body).toContain('--replay=finding.json --uws=../uws');
    expect(issues[0].body).toContain('git checkout abcdef1234567');
    expect(issues[0].body).toContain('https://example.test/o/r/actions/runs/1');
  });

  it('comments at most once in 24 hours', async () => {
    write('a', [finding()]);
    await run(0);
    await run(1);
    await run(2);
    await run(24);
    expect(read().comments.length).toBe(1);
    await run(26);
    expect(read().comments.length).toBe(2);
    expect(read().issues.length).toBe(1);
  });

  it('reopens a closed issue', async () => {
    write('a', [finding()]);
    await run(0);
    change((s) => { s.issues[0].state = 'closed'; });
    expect(await run(1)).toBe(0);
    const s = read();
    expect(s.issues.length).toBe(1);
    expect(s.issues[0].state).toBe('open');
    expect(s.comments[0].body).toContain('came back');
  });

  it('opens at most 10 new issues and names the rest', async () => {
    write('a', Array.from({ length: 13 }, (_, i) => finding({ rule: `rule ${i}` })));
    expect(await run()).toBe(0);
    expect(read().issues.length).toBe(10);
    expect(lines.join('\n')).toContain('3 more new problems');
  });

  it('goes on after a failed call and ends with 1', async () => {
    write('a', [finding({ rule: 'first' }), finding({ rule: 'second' })]);
    change((s) => { s.failOn = 'first'; });
    expect(await run()).toBe(1);
    expect(read().issues.map((i: any) => i.title)).toEqual(['[Bug-Hunter] handlers: second']);
  });

  it('keeps hostile text harmless', async () => {
    const proof = join(dir, 'proof');
    const nasty = `\`\`\`\`\` @someone <!-- x --> $(touch ${proof}); touch ${proof} | "' \n--flag`;
    write('a', [finding({ rule: nasty + 'r'.repeat(300), detail: nasty, case: { text: nasty } })]);
    expect(await run()).toBe(0);
    const issue = read().issues[0];
    expect(existsSync(proof)).toBe(false);
    expect(issue.title.length).toBe(200);
    expect(issue.title).not.toContain('\n');
    expect(issue.title + issue.body).not.toContain('@someone');
    expect(issue.body.match(/<!--/g)?.length).toBe(1);
    expect(issue.body).toContain('``````\n');
    // The case is still the same value after the escapes
    const json = issue.body.match(/(`{3,})json\n([\s\S]*?)\n\1/)![2];
    expect(JSON.parse(json)).toEqual({ area: 6, engine: 'bun', case: { text: nasty } });
  });

  it('keeps the body below the limit', () => {
    write('a', [finding({ case: { big: 'x'.repeat(100_000) }, detail: 'y'.repeat(100_000) })]);
    const [p] = collect([join(dir, 'in')]);
    const body = issueBody(p!, { repository: 'o/r', commit: '', runUrl: '', date: '' });
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain('Too large for an issue');
    expect(title(p!)).toBe('[Bug-Hunter] handlers: status differs');
  });

  it('calls no gh in a dry run', async () => {
    write('a', [finding()]);
    expect(await run(0, ['--dry-run'])).toBe(0);
    expect(read().calls).toEqual([]);
    expect(lines.join('\n')).toContain('would open or update');
  });

  it('includes case and reproduce steps for non-contiguous Area 21 findings', () => {
    write('a', [finding({ area: 21, name: 'chunked-body', rule: 'chunked-body: parity differs', case: { kind: 'text', mode: 'parity' } })]);
    const [p] = collect([join(dir, 'in')]);
    const body = issueBody(p!, { repository: 'o/r', commit: '', runUrl: '', date: '' });
    expect(body).toContain('### Case');
    expect(body).toContain('"area": 21');
    expect(body).toContain('### Steps to reproduce');
  });

  it('KNOWN-BUGS.md names only areas, kinds and tests that exist', async () => {
    const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    const rows = read('scripts/bug-hunter/KNOWN-BUGS.md').split('\n').filter((line) => /^\| (?!Kind of bug|---)/.test(line));
    const area = read('scripts/bug-hunter/fuzz/areas/23-other-projects.ts');
    const kinds = new Set<string>();
    expect(rows.length).toBeGreaterThan(30);
    for (const row of rows) {
      const by = row.split(' | ').at(-1)!;
      const areas = by.replace(/`[^`]*`/g, '').match(/\d+/g) ?? [];
      expect(areas.length, row).toBeGreaterThan(0);
      for (const id of areas) expect(areaIds, row).toContain(Number(id));
      for (const [, name] of by.matchAll(/`([^`]+)`/g)) {
        if (name === 'other-frameworks') continue;
        expect(area, row).toContain(`kind: '${name}'`);
        kinds.add(name!);
      }
    }
    // Every kind of area 23 is in the list
    expect([...new Set([...area.matchAll(/kind: '(\w+)'/g)].map((m) => m[1]!))].sort()).toEqual([...kinds].sort());
  });

  it('validates Area 22 EXCLUSIONS entries and includes Area 22 in areaIds', async () => {
    const mod = await import('../scripts/bug-hunter/fuzz/areas/22-release-diff');
    expect(areaIds).toContain(22);
    expect(Array.isArray(mod.EXCLUSIONS)).toBe(true);
    for (const ex of mod.EXCLUSIONS) {
      expect(typeof ex.id).toBe('string');
      expect(ex.id.length).toBeGreaterThan(0);
      expect(Number.isInteger(ex.pr) && ex.pr > 0).toBe(true);
      expect(typeof ex.reason).toBe('string');
      expect(ex.reason.trim().length).toBeGreaterThan(0);
      expect(typeof ex.match).toBe('function');
    }
    write('a', [finding({ area: 22, name: 'release-diff', rule: 'release-diff: body differs on schema' })]);
    const [p] = collect([join(dir, 'in')]);
    const body = issueBody(p!, { repository: 'o/r', commit: '', runUrl: '', date: '' });
    expect(body).toContain('"area": 22');
  });

  it('lists mutation targets whose files and tests exist', async () => {
    const { dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { spawnSync } = await import('node:child_process');
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const out = spawnSync('bun', ['scripts/bug-hunter/layer5-mutation.ts', '--list-targets'], {
      cwd: repoRoot,
      encoding: 'utf8'
    });
    expect(out.status).toBe(0);
    const parsed: Array<{ name: string; file: string; minScore: number }> = JSON.parse(out.stdout);
    const byName = new Map(parsed.map((t) => [t.name, t]));
    expect(byName.size).toBe(parsed.length);
    for (const t of parsed) expect(t.minScore, t.name).toBeGreaterThanOrEqual(65);
    for (const t of parsed) {
      expect(existsSync(join(repoRoot, t.file))).toBe(true);
    }
    // layer5-mutation.ts imports `typescript6`, which is not in deno.test.json
    if (typeof (globalThis as any).Deno === 'undefined') {
      const mod = await import('../scripts/bug-hunter/layer5-mutation');
      for (const t of mod.MUTATION_TARGETS) {
        expect(t.tests.length).toBeGreaterThan(0);
        for (const testFile of t.tests) {
          expect(existsSync(join(repoRoot, testFile))).toBe(true);
        }
      }
      expect(parsed).toEqual(mod.MUTATION_TARGETS.map((t) => ({ name: t.name, file: t.file, minScore: t.minScore ?? 75 })));
    }
  });
});
