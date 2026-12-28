/**
 * Refuses a limit that is not a number, such as `NaN` from `Number(process.env.UNSET)` or a word. Every comparison with it
 * is false, so the limit would silently not exist. Digits in a string compare like a number and stay allowed.
 */
export const checkLimits = (where: string, limits: Record<string, number | undefined>): void => {
  for (const name in limits) {
    const value = limits[name];
    if (value !== undefined && Number.isNaN(Number(value))) throw new TypeError(`${where}: "${name}" is not a number`);
  }
};
