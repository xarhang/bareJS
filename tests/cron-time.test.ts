import { describe, expect, it, spyOn } from 'bun:test';
import { BareJS } from '../src/index';
import { claimCronSlot, cronRuns, endCronRun } from '../src/core/cluster-link';
import { parseCron } from '../src/core/cron-time';
import { memoryStore } from '../src/utils/store';

const at = (text: string) => Date.parse(text);
const iso = (time: number) => new Date(time).toISOString().replace(':00.000Z', 'Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Runs `body` with a clock and timers that only `pass()` moves. `early` makes each timer fire that much too soon, and
 * `set()` changes the clock but not the timers, as an administrator or NTP does.
 */
const withClock = async (
  start: string,
  body: (clock: { pass(ms: number): Promise<void>; set(time: string): void; stall(ms: number): void; now(): number; timers(): number }) => Promise<void>,
  early = 0
) => {
  const real = { now: Date.now, up: performance.now, set: globalThis.setTimeout, clear: globalThis.clearTimeout, clearInterval: globalThis.clearInterval };
  let up = 0; // time since the start, which timers follow
  let ahead = at(start);
  let lastId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const settle = async () => { for (let i = 0; i < 30; i++) await null; };
  Date.now = () => ahead + up;
  performance.now = () => up;
  (globalThis as any).setTimeout = (fn: () => void, ms = 0) => {
    timers.set(++lastId, { at: up + Math.max(ms > 10 * early ? ms - early : ms, 1), fn });
    return lastId;
  };
  (globalThis as any).clearTimeout = (globalThis as any).clearInterval = (id: any) => { timers.delete(id); };
  try {
    await body({
      async pass(ms) {
        const end = up + ms;
        await settle();
        for (;;) {
          const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
          if (!timer || timer.at > end) break;
          timers.delete(id!);
          up = Math.max(up, timer.at);
          timer.fn();
          await settle();
        }
        up = end;
      },
      set(time) { ahead = at(time) - up; },
      stall(ms) { up += ms; },
      now: Date.now,
      timers: () => timers.size
    });
  } finally {
    Date.now = real.now;
    performance.now = real.up;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
    globalThis.clearInterval = real.clearInterval;
  }
};

describe('the times of a cron text', () => {
  const times = (text: string, zone: string, after: string, count = 1) => {
    const next = parseCron(text, zone);
    const out: string[] = [];
    for (let time = at(after); out.length < count;) out.push(iso(time = next(time)));
    return out;
  };

  it('finds the next time in the time zone', () => {
    for (const [text, zone, after, expected] of [
      ['0 9 * * 1', 'Asia/Vientiane', '2026-12-27T04:00:00Z', '2026-12-28T02:00Z'],
      ['0 9 * * MON', 'UTC', '2026-12-28T09:00:00Z', '2027-01-04T09:00Z'],
      ['0 9 * * mon', 'UTC', '2026-12-28T08:59:59.999Z', '2026-12-28T09:00Z'],
      ['0 0 * * 0', 'UTC', '2026-12-28T00:00:00Z', '2027-01-03T00:00Z'],
      ['0 0 * * 7', 'UTC', '2026-12-28T00:00:00Z', '2027-01-03T00:00Z'],
      ['0 0 * * FRI-SUN', 'UTC', '2027-01-02T00:00:00Z', '2027-01-03T00:00Z'],
      ['0 0 13 * 5', 'UTC', '2026-12-27T00:00:00Z', '2027-01-01T00:00Z'], // the 13th or a Friday
      ['0 0 13 * 5', 'UTC', '2027-01-08T00:00:00Z', '2027-01-13T00:00Z'],
      ['0 0 29 2 *', 'UTC', '2096-03-01T00:00:00Z', '2104-02-29T00:00Z'],
      ['59 23 31 DEC *', 'Asia/Kathmandu', '2026-12-31T18:00:00Z', '2026-12-31T18:14Z'],
      ['5/20 3-4 * * *', 'UTC', '2026-12-28T03:45:00Z', '2026-12-28T04:05Z'],
      ['*/15 * * * *', 'UTC', '2026-12-28T03:46:10Z', '2026-12-28T04:00Z'],
      ['1,3-4,10-20/5 * * * *', 'UTC', '2026-12-28T03:04:00Z', '2026-12-28T03:10Z'],
      ['  0\t9  * * *  ', 'UTC', '2026-12-28T08:00:00Z', '2026-12-28T09:00Z'],
      ['@daily', 'Asia/Vientiane', '2026-12-28T08:00:00Z', '2026-12-28T17:00Z'],
      ['@Yearly', 'UTC', '2026-12-28T08:00:00Z', '2027-01-01T00:00Z']
    ] as const) expect([text, times(text, zone, after)[0]!]).toEqual([text, expected]);
  });

  it('uses the clock of the server without a time zone', () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const after = at('2026-12-27T04:00:00Z');
    expect(parseCron('0 9 * * 1')(after)).toBe(parseCron('0 9 * * 1', zone)(after));
  });

  it('runs a fixed time once when the clocks change', () => {
    // New York skips 2:00 to 3:00 on 8 March 2026, and has 1:00 to 2:00 twice on 1 November
    expect(times('30 2 * * *', 'America/New_York', '2026-03-07T08:00:00Z', 2)).toEqual(['2026-03-08T07:30Z', '2026-03-09T06:30Z']);
    expect(times('30 1 * * *', 'America/New_York', '2026-10-31T06:00:00Z', 2)).toEqual(['2026-11-01T05:30Z', '2026-11-02T06:30Z']);
    // Half an hour on Lord Howe Island, and midnight itself in Cairo
    expect(times('15 2 * * *', 'Australia/Lord_Howe', '2026-10-03T00:00:00Z', 2)).toEqual(['2026-10-03T15:45Z', '2026-10-04T15:15Z']);
    expect(times('0 0 * * *', 'Africa/Cairo', '2026-04-22T22:00:00Z', 2)).toEqual(['2026-04-23T22:00Z', '2026-04-24T21:00Z']);
  });

  it('follows the clock with a * in the minute or hour', () => {
    expect(times('30 * * * *', 'America/New_York', '2026-03-08T06:00:00Z', 2)).toEqual(['2026-03-08T06:30Z', '2026-03-08T07:30Z']);
    expect(times('30 * * * *', 'America/New_York', '2026-11-01T05:00:00Z', 3)).toEqual(['2026-11-01T05:30Z', '2026-11-01T06:30Z', '2026-11-01T07:30Z']);
    expect(times('*/30 2 * * *', 'America/New_York', '2026-03-08T00:00:00Z')).toEqual(['2026-03-09T06:00Z']);
  });

  it('refuses what is wrong at the start', () => {
    const app = new BareJS();
    for (const [text, why] of [
      ['', '5 parts'], ['60000', '5 parts'], ['* * * *', '5 parts'], ['0 0 9 * * 1', '5 parts'], ['@reboot', '5 parts'],
      ['60 * * * *', 'from 0 to 59'], ['* 24 * * *', 'from 0 to 23'], ['* * 0 * *', 'from 1 to 31'], ['* * * 13 *', 'from 1 to 12'], ['* * * * 8', 'from 0 to 7'],
      ['*/0 * * * *', 'after "/"'], ['*/90 * * * *', 'after "/"'], ['1/2/3 * * * *', 'after "/"'], ['*/-1 * * * *', 'after "/"'], ['5/ * * * *', 'after "/"'],
      ['5-1 * * * *', 'ends before'], ['1-2-3 * * * *', 'not understood'], ['1,,2 * * * *', 'not understood'], ['1.5 * * * *', 'not understood'],
      ['-1 * * * *', 'not understood'], ['MON * * * *', 'not understood'], ['0 0 ? * *', 'not understood'], ['0 0 L * *', 'not understood'], ['0 0 * * MON#1', 'not understood'],
      ['0 0 30 2 *', 'never comes'], ['0 0 31 4,6,9,11 *', 'never comes']
    ] as const) {
      expect(() => app.cron('job', text, () => {})).toThrow(RangeError);
      expect(() => app.cron('job', text, () => {})).toThrow(why);
    }
    expect(() => app.cron('job', '0 9 * * 1', () => {}, { timezone: 'Asia/Nope' })).toThrow('Asia/Nope');
    expect(() => app.cron('job', '0 9 * * 1', () => {}, { timezone: '' })).toThrow('timezone');
    for (const wrong of [0, -1, NaN, Infinity, null, undefined, {}]) expect(() => app.cron('job', wrong as any, () => {})).toThrow(RangeError);
  });
});

describe('app.cron() with a cron text', () => {
  it('runs at each time once, also when timers fire early', () => withClock('2026-12-27T04:00:00Z', async (clock) => {
    const runs: string[] = [];
    const app = new BareJS().cron('weekly', '0 9 * * 1', () => { runs.push(iso(Math.floor(clock.now() / 1000) * 1000)); }, { timezone: 'Asia/Vientiane' });
    await clock.pass(15 * 24 * HOUR);
    expect(runs).toEqual(['2026-12-28T02:00Z', '2027-01-04T02:00Z', '2027-01-11T02:00Z']);
    await app.stop();
    expect(clock.timers()).toBe(0);
    await clock.pass(7 * 24 * HOUR);
    expect(runs.length).toBe(3);
  }, 3));

  it('runs only the last of the times that a busy process missed, and none that is over 30 minutes late', () => withClock('2026-12-28T00:00:30Z', async (clock) => {
    let often = 0;
    let daily = 0;
    const app = new BareJS().cron('often', '* * * * *', () => { often++; }).cron('daily', '0 2 * * *', () => { daily++; }, { timezone: 'UTC' });
    clock.stall(10 * MINUTE);
    await clock.pass(1);
    expect(often).toBe(1);
    await clock.pass(MINUTE);
    expect(often).toBe(2);
    clock.stall(3 * HOUR); // the machine slept from 0:11 to 3:11
    await clock.pass(1);
    expect(often).toBe(3);
    expect(daily).toBe(0);
    await clock.pass(23 * HOUR);
    expect(daily).toBe(1);
    await app.stop();
  }));

  it('notices within a minute that the clock was set', () => withClock('2026-12-28T00:00:00Z', async (clock) => {
    const runs: string[] = [];
    const app = new BareJS().cron('daily', '0 9 * * *', () => { runs.push(iso(clock.now())); }, { timezone: 'UTC' });
    clock.set('2026-12-28T08:59:30Z');
    await clock.pass(2 * MINUTE);
    expect(runs.length).toBe(1);
    clock.set('2026-12-28T08:40:00Z'); // a little back: the same time does not run again
    await clock.pass(HOUR);
    expect(runs.length).toBe(1);
    clock.set('2020-01-01T08:00:00Z'); // it was wrong
    await clock.pass(2 * HOUR);
    expect(runs.length).toBe(2);
    expect(runs[1]!.slice(0, 15)).toBe('2020-01-01T09:0');
    clock.set('2019-12-31T10:00:00Z'); // and again, so that 9:00 on 1 January comes twice
    await clock.pass(24 * HOUR);
    expect(runs.length).toBe(3);
    await app.stop();
  }));

  it('counts several small steps back as one', () => withClock('2026-12-28T12:00:30Z', async (clock) => {
    let runs = 0;
    const app = new BareJS().cron('job', '*/10 * * * *', () => { runs++; }, { timezone: 'UTC' });
    clock.set('2026-12-28T11:30:00Z');
    await clock.pass(MINUTE);
    clock.set('2026-12-28T10:31:00Z');
    await clock.pass(25 * MINUTE); // 10:40 and 10:50, not only from 12:10 on
    expect(runs).toBe(2);
    await app.stop();
  }));

  it('skips a time while the run before goes on, and goes on after an error', () => withClock('2026-12-28T00:00:30Z', async (clock) => {
    const errors: string[] = [];
    let runs = 0;
    let finish = () => {};
    const app = new BareJS().cron('slow', '* * * * *', () => {
      if (++runs === 1) return new Promise<void>((done) => { finish = done; });
      throw new Error(`run ${runs}`);
    }, { onError: (err) => { errors.push(err.message); } });
    await clock.pass(5 * MINUTE);
    expect(runs).toBe(1);
    finish();
    await clock.pass(2 * MINUTE);
    expect(errors).toEqual(['run 2', 'run 3']);
    await app.stop();
  }));

  it('runOnStart runs at once, and counts as no time', () => withClock('2026-12-28T00:00:30Z', async (clock) => {
    let runs = 0;
    const app = new BareJS().cron('job', '* * * * *', () => { runs++; }, { runOnStart: true });
    await clock.pass(1);
    expect(runs).toBe(1);
    await clock.pass(MINUTE);
    expect(runs).toBe(2);
    await app.stop();
  }));

  it('with a store, machines whose clocks differ run each time once, and old keys go away', () => withClock('2026-12-28T00:00:30Z', async (clock) => {
    const store = memoryStore();
    const slots: string[] = [];
    const seen = { ...store, atomic: true, incr: (key: string, ttl: number) => { slots.push(key); return store.incr(key, ttl); } };
    const runs = [0, 0];
    const apps = [0, 1].map((i) => new BareJS().cron('job', '* * * * *', () => { runs[i]!++; }, { store: seen, lockTtlMs: 1, runOnStart: true }));
    await clock.pass(1);
    expect(runs[0]! + runs[1]!).toBe(1);
    for (let i = 0; i < 5; i++) {
      await clock.pass(HOUR);
      expect(runs[0]! + runs[1]!).toBe(1 + 60 * (i + 1));
    }
    expect(slots.length).toBe(2 * 301);
    // A machine that is 20 minutes behind comes to the same times later
    const { count } = await store.incr(slots.at(-41)!, 1);
    expect(count).toBeGreaterThan(1);
    expect((await store.keys('cron:')).length).toBeLessThan(130);
    await Promise.all(apps.map((app) => app.stop()));
  }));

  it('one worker of a cluster gets each time', () => {
    const [a, b] = [{}, {}];
    const now = Math.floor(Date.now() / MINUTE) * MINUTE;
    try {
      expect(claimCronSlot('text', null, a)).toBe(true);
      expect(claimCronSlot('text', null, b)).toBe(false);
      expect(claimCronSlot('text', now - 2 * MINUTE, b)).toBe(false); // the run at the start goes on
      endCronRun('text', a);
      expect(claimCronSlot('text', now - 2 * MINUTE, a)).toBe(false); // so this time was skipped
      expect(claimCronSlot('text', now - MINUTE, b)).toBe(true);
      endCronRun('text', b);
      for (const owner of [a, b]) expect(claimCronSlot('text', now - MINUTE, owner)).toBe(false);
      expect(claimCronSlot('text', now, a)).toBe(true);
      endCronRun('text', a);
      expect(claimCronSlot('text', now - MINUTE, b)).toBe(false); // too late
      cronRuns.get('text')!.slot = now + 24 * HOUR; // given out over an hour ago, while the clock was wrong
      cronRuns.get('text')!.slotAt! -= HOUR;
      expect(claimCronSlot('text', now, b)).toBe(true);
    } finally {
      cronRuns.delete('text');
    }
  });

  it('an onError that fails does not end the process', () => withClock('2026-12-28T00:00:30Z', async (clock) => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    const app = new BareJS().cron('job', '* * * * *', () => { throw new Error('a'); }, { onError: () => { throw new Error('b'); } });
    await clock.pass(2 * MINUTE);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
    await app.stop();
  }));
});
