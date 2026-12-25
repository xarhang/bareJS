/**
 * Refuses `NaN` as a limit. It comes from `Number(process.env.UNSET)`, and every comparison with it is false, so the
 * limit would silently not exist.
 */
export const checkLimits = (where: string, limits: Record<string, number | undefined>): void => {
  for (const name in limits) {
    if (Number.isNaN(limits[name])) throw new TypeError(`${where}: "${name}" is not a number`);
  }
};
