import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { areasFor, minutesFor, plan } from '../scripts/bug-hunter/schedule';
import { collect, fingerprint, issueBody, main, title } from '../scripts/bug-hunter/report-issues';

describe('fuzz schedule', () => {
  const at = (hour: number) => new Date(Date.UTC(2026, 0, 1, hour, 59));

  it('gives every area 6 runs a day, 4 areas an hour', () => {
    const runs = new Map<number, number>();
    for (let hour = 0; hour < 24; hour++) {
      const areas = areasFor('schedule', at(hour));
      expect(areas.length).toBe(4);
      for (const a of areas) runs.set(a, (runs.get(a) ?? 0) + 1);
    }
    expect([...runs.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    expect(new Set(runs.values())).toEqual(new Set([6]));
    expect(areasFor('schedule', at(1))).toEqual([5, 6, 7, 8]);
    expect(areasFor('schedule', at(4))).toEqual([1, 2, 3, 4]);
  });

  it('takes all areas for a push and the asked ones by hand', () => {
    expect(areasFor('push', at(0)).length).toBe(16);
    expect(areasFor('workflow_dispatch', at(0), { areas: 'all' }).length).toBe(16);
    expect(areasFor('workflow_dispatch', at(0), {}).length).toBe(16);
    expect(areasFor('workflow_dispatch', at(0), { areas: ' 6, 16,6 ' })).toEqual([6, 16]);
    expect(minutesFor('workflow_dispatch', { minutes: '5' })).toBe(5);
    expect(minutesFor('push', { minutes: '5' })).toBe(45);
    expect(plan('push', at(0)).seconds).toBe('2700');
  });

  it('refuses bad input', () => {
    for (const areas of ['0', '17', '1,,2', '1-4', 'x', '1.5', '-1', '1;echo']) expect(() => areasFor('workflow_dispatch', at(0), { areas })).toThrow();
    for (const minutes of ['0', '-5', '1.5', '999', 'x']) expect(() => minutesFor('workflow_dispatch', { minutes })).toThrow();
    expect(() => areasFor('pull_request', at(0))).toThrow();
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

describe('fuzz issue reporter', () => {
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
});
