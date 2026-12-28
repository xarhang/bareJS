/** The longest time that a timer can have. With a longer one, or `Infinity`, it runs at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `ms` for `setTimeout()` and `setInterval()`. */
export const timerMs = (ms: number): number => Math.min(ms, MAX_TIMER_MS);

/** Whether `now` is less than `ms` after `since`. `false` when the clock was set back since then. */
export const isWithin = (since: number, ms: number, now: number): boolean => now >= since && now - since < ms;
