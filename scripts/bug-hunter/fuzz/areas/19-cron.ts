/**
 * `app.cron()` with a cron text, on a clock that the case sets. What runs is compared with a walk over every minute of
 * the time zone, which knows nothing about how BareJS finds the next time.
 */
import type { Rng } from '../../prng.ts';
import { fail, text, type Area } from '../core.ts';

/** `behind`: how many seconds the clock of each machine is behind. All of them share a store. */
interface TimesCase { kind: 'times'; fields: string[]; zone: string; from: number; hours: number; behind: number[]; early: number }
/** Changes of the clock and pauses of the process. Whatever they are, no time may run twice. */
interface ClockCase { kind: 'clock'; fields: string[]; zone: string; from: number; steps: Array<{ do: 'pass' | 'stall' | 'set'; minutes: number }>; busy: number }
interface TextCase { kind: 'text'; text: string; zone: string }
type Case = TimesCase | ClockCase | TextCase;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The day before a change of the clocks, and ordinary days. */
const STARTS: Array<[string, number]> = [
  ['America/New_York', Date.UTC(2026, 2, 7, 22)], ['America/New_York', Date.UTC(2026, 9, 31, 22)],
  ['Europe/London', Date.UTC(2026, 2, 28, 20)], ['Europe/London', Date.UTC(2026, 9, 24, 20)],
  ['Australia/Lord_Howe', Date.UTC(2026, 9, 3, 6)], ['Australia/Lord_Howe', Date.UTC(2026, 3, 4, 6)],
  ['Africa/Cairo', Date.UTC(2026, 3, 23, 12)], ['Africa/Cairo', Date.UTC(2026, 9, 29, 12)],
  ['America/Havana', Date.UTC(2026, 2, 7, 22)], ['America/Havana', Date.UTC(2026, 9, 31, 22)],
  ['Asia/Vientiane', Date.UTC(2026, 11, 27, 4)], ['Asia/Kathmandu', Date.UTC(2026, 11, 31, 10)], ['UTC', Date.UTC(2028, 1, 28, 12)]
];

const formats = new Map<string, Intl.DateTimeFormat>();
/** What the clock in the time zone shows, as if it were UTC. */
const wallAt = (time: number, zone: string): number => {
  let f = formats.get(zone);
  if (!f) formats.set(zone, f = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }));
  return Date.parse(`${f.format(time).replace(' ', 'T')}Z`);
};

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
/** Whether `n` is one of the values of a field that `gen()` makes. */
const has = (field: string, n: number, [min, max]: readonly [number, number]): boolean => field.split(',').some((part) => {
  const [range, step] = part.split('/') as [string, string?];
  const [a, b] = range === '*' ? [min, max] : range.split('-').map(Number) as [number, number?];
  const to = b ?? (step ? max : a);
  return n >= a && n <= to && (n - a) % Number(step ?? 1) === 0;
});
const matches = (fields: string[], wall: number): boolean => {
  const d = new Date(wall);
  const on = (i: number, n: number) => has(fields[i]!, n, RANGES[i]!);
  const date = on(2, d.getUTCDate());
  const weekday = on(4, d.getUTCDay()) || (d.getUTCDay() === 0 && on(4, 7));
  return on(0, d.getUTCMinutes()) && on(1, d.getUTCHours()) && on(3, d.getUTCMonth() + 1) &&
    (fields[2] !== '*' && fields[4] !== '*' ? date || weekday : date && weekday);
};

/** Every time from `from` (without) to `to` (with) that must run. */
const expected = (fields: string[], zone: string, from: number, to: number): number[] => {
  const follows = fields[0]!.startsWith('*') || fields[1]!.startsWith('*');
  const out = new Set<number>();
  const shown = new Set<number>();
  // Starts earlier, to know which times the clock has shown before
  let last = wallAt(from - 6 * HOUR - MINUTE, zone);
  for (let t = Math.ceil(from / MINUTE) * MINUTE - 6 * HOUR; t <= to; t += MINUTE) {
    const wall = wallAt(t, zone);
    if (follows) { if (matches(fields, wall)) out.add(t); } else {
      if (!shown.has(wall) && matches(fields, wall)) out.add(t);
      // What the clock skips runs as much later as it skips
      for (let skipped = last + MINUTE; skipped < wall; skipped += MINUTE) if (matches(fields, skipped)) out.add(t + skipped - last - MINUTE);
      shown.add(wall);
    }
    last = wall;
  }
  return [...out].filter((t) => t > from && t <= to).sort((a, b) => a - b);
};

/**
 * Runs `body` with timers that only `pass()` moves, and a clock that is `ahead` of them. A timer keeps the `behind` that
 * was set when it was made, so that each machine has its own clock.
 */
const simulate = async (from: number, body: (c: { ahead: number; up: number; behind: number; pass(ms: number): Promise<void> }) => Promise<void>, early = 0): Promise<void> => {
  const g: any = globalThis;
  const real = [Date.now, performance.now, g.setTimeout, g.clearTimeout, g.clearInterval];
  const timers = new Map<number, { at: number; behind: number; fn: () => void }>();
  let lastId = 0;
  const settle = async () => { for (let i = 0; i < 30; i++) await null; };
  const c = {
    ahead: from, up: 0, behind: 0,
    async pass(ms: number) {
      const end = c.up + ms;
      await settle();
      for (;;) {
        let id = 0;
        for (const [i, t] of timers) if (t.at <= end && (id === 0 || t.at < timers.get(id)!.at)) id = i;
        if (id === 0) break;
        const timer = timers.get(id)!;
        timers.delete(id);
        c.up = Math.max(c.up, timer.at);
        c.behind = timer.behind;
        timer.fn();
        await settle();
        c.behind = 0;
      }
      c.up = end;
    }
  };
  Date.now = () => c.ahead + c.up - c.behind;
  performance.now = () => c.up;
  g.setTimeout = (fn: () => void, ms = 0) => { timers.set(++lastId, { at: c.up + Math.max(1, ms > 10 * early ? ms - early : ms), behind: c.behind, fn }); return lastId; };
  g.clearTimeout = g.clearInterval = (id: any) => { timers.delete(id); };
  try { await body(c); } finally { [Date.now, performance.now, g.setTimeout, g.clearTimeout, g.clearInterval] = real as any; }
};

const isValid = (fields: string[]): boolean => fields.length === 5 && fields.every((f, i) => f.split(',').every((part) => {
  const [min, max] = RANGES[i]!;
  const m = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
  const [a, b, step] = m ? m.slice(1).map((n) => (n === undefined ? undefined : Number(n))) : [];
  return m && (a === undefined || (a >= min && a <= max)) && (b === undefined || (b >= a! && b <= max)) && (step === undefined || (step >= 1 && step <= max + 1));
}));

const iso = (times: number[]) => times.slice(0, 8).map((t) => new Date(t).toISOString());
/** `false` when the text gives no time at all. The mutator also makes texts that are wrong. */
const start = (app: any, c: { fields: string[]; zone: string }, fn: () => unknown, more: any = {}): boolean => {
  try {
    app.cron('job', c.fields.join(' '), fn, { timezone: c.zone, ...more });
    return true;
  } catch (err: any) {
    if (err instanceof RangeError && (/never comes/.test(err.message) || !isValid(c.fields))) return false;
    throw err;
  }
};

const runTimes = async (c: TimesCase, t: any): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { memoryStore } = await t.lib('store');
  const store = memoryStore();
  const runs: number[] = [];
  let known = true;
  const hours = Math.min(c.hours, 60);
  await simulate(c.from, async (clock) => {
    const apps = c.behind.map((seconds) => {
      const app = new BareJS();
      clock.behind = seconds * 1000;
      known = start(app, c, () => { runs.push(Math.floor(Date.now() / MINUTE) * MINUTE); }, c.behind.length > 1 ? { store } : {}) && known;
      clock.behind = 0;
      return app;
    });
    await clock.pass(hours * HOUR);
    await Promise.all(apps.map((a) => a.stop()));
    const count = runs.length;
    await clock.pass(25 * HOUR);
    if (runs.length > count) fail('cron text: runs after stop()', { ...c, count, runs: runs.length });
  }, c.early);
  if (!known) return ['times:never'];
  // The first clock that comes to a time runs it. A clock that is behind also has times from before the start of the others.
  const end = c.from + hours * HOUR - Math.min(...c.behind) * 1000 - 1000;
  const want = expected(c.fields, c.zone, c.from - Math.max(...c.behind) * 1000, end);
  const got = runs.filter((r) => r <= end).sort((a, b) => a - b);
  if (JSON.stringify(got) !== JSON.stringify(want)) fail('cron text: runs at other times than the text says', { ...c, got: iso(got), want: iso(want), 'got runs': got.length, 'wanted runs': want.length });
  return [`times:${c.zone}:${Math.min(want.length, 5)}:${c.behind.length}`];
};

const runClock = async (c: ClockCase, t: any): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const runs: number[] = [];
  let overlap = false;
  let active = 0;
  let known = true;
  await simulate(c.from, async (clock) => {
    const app = new BareJS();
    known = start(app, c, async () => {
      if (active++ > 0) overlap = true;
      runs.push(Math.floor(Date.now() / MINUTE));
      if (c.busy > 0) await new Promise<void>((done) => (globalThis as any).setTimeout(done, c.busy * MINUTE));
      active--;
    });
    let calm = true;
    for (const s of c.steps) {
      const ms = Math.max(0, Math.min(3000, s.minutes)) * MINUTE;
      if (s.do === 'pass') await clock.pass(ms);
      else if (s.do === 'stall') { clock.up += ms; calm = false; await clock.pass(1); }
      else { clock.ahead += (s.minutes % 2 === 0 ? 1 : -1) * ms; calm = false; }
    }
    // Set back by an hour or less, the clock shows times again that have run
    const back = c.steps.some((s) => s.do === 'set' && s.minutes % 2 !== 0);
    if (known && !back && new Set(runs).size !== runs.length) fail('cron text: one time runs twice', { ...c, runs: iso(runs.map((r) => r * MINUTE)) });
    if (overlap) fail('cron text: a run overlaps the one before', c);
    // Whatever happened, it goes on
    if (known && c.busy === 0) {
      const before = runs.length;
      const now = Date.now();
      await clock.pass(26 * HOUR);
      const want = expected(c.fields, c.zone, now + 62 * MINUTE, now + 26 * HOUR - MINUTE).length;
      if (runs.length - before < want) fail('cron text: a job stops after the clock was set or the process stood still', { ...c, calm, got: runs.length - before, want });
    }
    await app.stop();
  });
  return [`clock:${known}:${Math.min(runs.length, 5)}:${c.steps.map((s) => s.do).join('')}`];
};

/** Any text either runs or is refused at once with a `RangeError` that names the job. */
const runText = async (c: TextCase, t: any): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const app = new BareJS();
  const start = performance.now();
  try {
    app.cron('job', c.text, () => {}, { timezone: c.zone });
  } catch (err: any) {
    if (!(err instanceof RangeError) || !err.message.includes('cron("job")')) fail('cron text: a wrong text gives an unclear error', { ...c, err: String(err) });
    return [`text:${err.message.replace(/"[^"]*"|\d+/g, '').slice(0, 60)}`];
  } finally {
    await app.stop();
    const ms = performance.now() - start;
    if (ms > 1000) fail('cron text: a text takes long to read', { ...c, ms });
  }
  const fields = c.text.trim().split(/\s+/);
  if (!c.text.trim().startsWith('@') && (fields.length !== 5 || fields.some((f) => !/^[\d*,\-/A-Za-z]+$/.test(f)))) fail('cron text: a wrong text is accepted', c);
  return ['text:ok'];
};

const field = (r: Rng, i: number): string => {
  const [min, max] = RANGES[i]!;
  const one = () => { const a = r.int(min, max); return r.pick([`${a}`, `${a}`, `${a}-${r.int(a, max)}`, `${a}/${r.int(1, 9)}`, `${min}-${max}/${r.int(1, 9)}`]); };
  return r.pick(['*', '*', `*/${r.int(1, 9)}`, one(), one(), `${one()},${one()}`]);
};
const fieldsOf = (r: Rng): string[] => [field(r, 0), r.bool() ? String(r.int(0, 3)) : field(r, 1), r.bool(0.7) ? '*' : field(r, 2), r.bool(0.8) ? '*' : field(r, 3), r.bool(0.7) ? '*' : field(r, 4)];
const startOf = (r: Rng): { zone: string; from: number } => { const [zone, at] = r.pick(STARTS); return { zone, from: at + r.int(0, 86_400) * 1000 }; };

const area: Area<Case> = {
  id: 19, name: 'cron', title: 'app.cron() with a cron text runs at the right times, once', engines: ['bun', 'http'],
  free: ['text'], timeoutMs: 20_000,
  seeds: [
    ...STARTS.flatMap(([zone, from]): Case[] => [['30', '2'], ['0', '0'], ['15', '1,2,3'], ['*/20', '*'], ['30', '*/2'], ['*', '23']].map(([m, h]) => ({ kind: 'times', fields: [m!, h!, '*', '*', '*'], zone, from, hours: 48, behind: [0], early: 0 }))),
    { kind: 'times', fields: ['*', '*', '*', '*', '*'], zone: 'UTC', from: Date.UTC(2026, 11, 28), hours: 6, behind: [0, 2, 900], early: 3 },
    { kind: 'clock', fields: ['0', '9', '*', '*', '*'], zone: 'UTC', from: Date.UTC(2026, 11, 28), steps: [{ do: 'pass', minutes: 600 }, { do: 'set', minutes: 59 }, { do: 'stall', minutes: 1500 }, { do: 'set', minutes: 2880 }], busy: 0 },
    { kind: 'clock', fields: ['0', '9', '*', '*', '*'], zone: 'UTC', from: Date.UTC(2026, 11, 28), steps: [{ do: 'pass', minutes: 600 }, { do: 'set', minutes: 1441 }], busy: 0 },
    { kind: 'clock', fields: ['*', '*', '*', '*', '*'], zone: 'UTC', from: Date.UTC(2026, 11, 28), steps: [{ do: 'pass', minutes: 30 }, { do: 'stall', minutes: 5 }], busy: 3 },
    ...['0 9 * * 1', '@daily', '@reboot', '0 0 30 2 *', '* * * * * *', 'JAN * * * *', '0 0 * JAN-MAR MON,FRI-SUN', ''].map((s): Case => ({ kind: 'text', text: s, zone: 'Asia/Vientiane' }))
  ],
  gen(r) {
    switch (r.pick(['times', 'times', 'clock', 'text'] as const)) {
      case 'times': return { kind: 'times', fields: fieldsOf(r), ...startOf(r), hours: r.int(1, 60), behind: r.bool(0.7) ? [0] : Array.from({ length: r.int(2, 3) }, () => r.pick([0, 0, 1, 30, 90, 1500])), early: r.pick([0, 0, 1, 5]) };
      case 'clock': return { kind: 'clock', fields: fieldsOf(r), ...startOf(r), steps: Array.from({ length: r.int(1, 5) }, () => ({ do: r.pick(['pass', 'stall', 'set'] as const), minutes: r.pick([1, 2, 29, 31, 59, 61, 120, 600, 1441, 2880]) })), busy: r.pick([0, 0, 0.5, 3, 70]) };
      default: return { kind: 'text', text: r.bool(0.6) ? fieldsOf(r).join(' ') + (r.bool() ? text(r, 5) : '') : text(r), zone: r.pick(STARTS)[0] };
    }
  },
  run: (c, t) => (c.kind === 'times' ? runTimes(c, t) : c.kind === 'clock' ? runClock(c, t) : runText(c, t))
};
export default area;
