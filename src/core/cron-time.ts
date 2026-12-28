/** The times of a cron text, such as `0 9 * * 1`, in a time zone. Uses only `Intl`, so it is the same on every runtime. */

const MINUTE = 60_000;
const DAY = 86_400_000;
/** 29 February can be 8 years away: 2096 to 2104. */
const MAX_DAYS = 366 * 8 + 3;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

const FIELDS: ReadonlyArray<{ name: string; min: number; max: number; names?: string[] }> = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of the month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS },
  { name: 'day of the week', min: 0, max: 7, names: WEEKDAYS }
];

const SHORT_FORMS = new Map([
  ['@hourly', '0 * * * *'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'],
  ['@monthly', '0 0 1 * *'],
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *']
]);

const parseField = (text: string, { name, min, max, names }: (typeof FIELDS)[number]): number[] => {
  const bad = (why: string) => new RangeError(`the ${name} "${text}" ${why}`);
  const read = (part: string): number => {
    const named = names?.indexOf(part.toUpperCase()) ?? -1;
    if (named >= 0) return named + min;
    if (!/^\d+$/.test(part)) throw bad('is not understood');
    const n = Number(part);
    if (n < min || n > max) throw bad(`must be from ${min} to ${max}`);
    return n;
  };
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const [range, stepText, ...more] = part.split('/') as [string, string?, ...string[]];
    const step = stepText === undefined ? 1 : /^\d+$/.test(stepText) ? Number(stepText) : 0;
    // A larger step, such as "every 90 minutes", would start again at each hour
    if (more.length > 0 || step < 1 || step > max + 1) throw bad(`needs a whole number from 1 to ${max + 1} after "/"`);
    let from = min;
    let to = max;
    if (range !== '*') {
      const ends = range.split('-');
      if (ends.length > 2) throw bad('is not understood');
      from = read(ends[0]!);
      to = ends.length === 2 ? read(ends[1]!) : stepText === undefined ? from : max;
      // Sunday is 0 and 7, so FRI-SUN is a range too
      if (max === 7 && to === 0 && from > 0) to = 7;
      if (to < from) throw bad('has a range that ends before it starts');
    }
    for (let n = from; n <= to; n += step) values.add(max === 7 ? n % 7 : n);
  }
  return [...values].sort((a, b) => a - b);
};

/**
 * Returns a function that gives the first time of `text` after `after`, both in milliseconds since 1970.
 * Without `timeZone`, the clock of the server counts. Throws a `RangeError` for a text or time zone that is wrong, and
 * for a date that never comes.
 *
 * When the clocks change, a job at a fixed time runs once: a skipped time runs as much later as the clock skips, and of
 * a repeated time only the first counts. A job whose minute or hour starts with `*` follows the clock.
 */
export const parseCron = (text: string, timeZone?: string): ((after: number) => number) => {
  const fields = (SHORT_FORMS.get(text.trim().toLowerCase()) ?? text).trim().split(/\s+/);
  if (fields.length !== 5) throw new RangeError(`"${text}" must have 5 parts: minute, hour, day of the month, month and day of the week`);
  const [minutes, hours, days, months, weekdays] = fields.map((field, i) => parseField(field, FIELDS[i]!)) as [number[], number[], number[], number[], number[]];
  const followsClock = fields[0]!.startsWith('*') || fields[1]!.startsWith('*');
  /** With both kinds of days given, one of them is enough, as in other crons. */
  const eitherDay = fields[2] !== '*' && fields[4] !== '*';

  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
    });
  } catch {
    throw new RangeError(`the timezone "${timeZone}" is not known. Use a name such as "Asia/Vientiane"`);
  }
  /** What the clock in the time zone is ahead of UTC at `time`. */
  const offsetAt = (time: number): number => {
    const at: Record<string, number> = {};
    for (const { type, value } of format.formatToParts(time)) at[type] = Number(value);
    return Date.UTC(at.year!, at.month! - 1, at.day!, at.hour!, at.minute!, at.second!) - Math.floor(time / 1000) * 1000;
  };

  const next = (after: number): number | undefined => {
    // `day` and `wall` are what the clock in the time zone shows, written as if it were UTC
    let day = Math.floor((after + offsetAt(after)) / DAY) * DAY - DAY;
    for (let i = 0; i < MAX_DAYS; i++, day += DAY) {
      const date = new Date(day);
      if (!months.includes(date.getUTCMonth() + 1)) continue;
      const onDate = days.includes(date.getUTCDate());
      const onWeekday = weekdays.includes(date.getUTCDay());
      if (eitherDay ? !onDate && !onWeekday : !onDate || !onWeekday) continue;
      const before = offsetAt(day - DAY);
      const later = offsetAt(day + 2 * DAY);
      let first = Infinity;
      for (const hour of hours) {
        for (const minute of minutes) {
          const wall = day + (hour * 60 + minute) * MINUTE;
          const times = before < later ? [wall - later, wall - before] : [wall - before, wall - later];
          // Looking up an offset is slow, so only for a time that can still be the answer
          if (times[1]! <= after || times[0]! >= first) continue;
          const real = before === later ? [times[0]!] : times.filter((time) => offsetAt(time) === wall - time);
          for (const time of followsClock ? real : [real[0] ?? wall - before]) if (time > after && time < first) first = time;
        }
      }
      if (first < Infinity) return first;
    }
  };
  if (next(Date.now()) === undefined) throw new RangeError(`"${text}" is a date that never comes`);
  return (after) => next(after)!;
};
