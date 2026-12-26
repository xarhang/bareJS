/**
 * Reads `Accept-Encoding`. The result gives those of `offered` that the client takes, the best first; at the same `q` the
 * order of `offered` decides. `identity` is in it, at its place, only when the client names it.
 */
export const createNegotiator = <T extends string>(offered: readonly T[]): ((accept: string) => ReadonlyArray<T | 'identity'>) => {
  // Browsers send few different values
  const known = new Map<string, ReadonlyArray<T | 'identity'>>();
  return (accept) => {
    const before = known.get(accept);
    if (before !== undefined) return before;

    const qMap = new Map<string, number>();
    for (const item of accept.toLowerCase().split(',')) {
      const part = item.trim();
      if (!part) continue;
      const semi = part.indexOf(';');
      const name = (semi === -1 ? part : part.slice(0, semi)).trim();
      let q = 1;
      if (semi !== -1) {
        const match = part.slice(semi + 1).match(/q\s*=\s*([0-9.]+)/);
        const parsed = match ? parseFloat(match[1]!) : NaN;
        if (Number.isFinite(parsed)) q = parsed;
      }
      qMap.set(name, q);
    }

    const other = qMap.get('*') ?? 0;
    const taken = offered.map((name): { name: T | 'identity'; q: number } => ({ name, q: qMap.get(name) ?? other }));
    taken.push({ name: 'identity', q: qMap.get('identity') ?? 0 });
    // `sort()` keeps the order of equal ones
    const best = taken.filter(({ q }) => q > 0).sort((a, b) => b.q - a.q).map(({ name }) => name);
    if (known.size < 64 && accept.length <= 128) known.set(accept, best);
    return best;
  };
};
