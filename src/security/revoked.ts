import { isWithin } from '../core/clock';
import { hashText } from '../core/text-hash';

/** Tokens and JTIs that `revokeToken()` has revoked in this process, or in the whole cluster. */
const MAX_REVOKED_TOKENS = 1_000_000;
const REVOKED_SWEEP_INTERVAL_MS = 10_000;
/** Longer than any usual JTI. A whole token is kept as a hash, because there can be many and they can be long. */
const MAX_PLAIN_LENGTH = 64;
let lastRevokedSweepAt = 0;
const FIRST_SWEEP_SIZE = 1024;
/** Expired entries are removed when there are more than this. It is twice what the last sweep left, so that sweeps stay rare. */
let sweepSize = FIRST_SWEEP_SIZE;
/** Token or JTI, shortened -> when the entry may be forgotten. */
export const revokedTokens = new Map<string, number>();

const short = (key: string): string =>
  key.length <= MAX_PLAIN_LENGTH ? key : `${key.length}:${hashText(key).toString(36)}:${hashText(key, 1).toString(36)}`;

const sweep = (now: number): void => {
  for (const [k, exp] of revokedTokens) if (now >= exp) revokedTokens.delete(k);
  sweepSize = Math.max(FIRST_SWEEP_SIZE, revokedTokens.size * 2);
};

/** Throws when `count` more entries do not fit. Forgetting an older one would make a revoked token valid again. */
export const makeRoomForRevoked = (count: number): void => {
  if (revokedTokens.size + count <= MAX_REVOKED_TOKENS) return;
  const now = Date.now();
  if (!isWithin(lastRevokedSweepAt, REVOKED_SWEEP_INTERVAL_MS, now)) {
    lastRevokedSweepAt = now;
    sweep(now);
    if (revokedTokens.size + count <= MAX_REVOKED_TOKENS) return;
  }
  throw Object.assign(new Error(`[BareJS Auth] revokeToken() can hold ${MAX_REVOKED_TOKENS} tokens that have not expired, and all are in use. Pass a revocationStore.`), { status: 503 });
};

export const setRevokedEntry = (key: string, exp: number): void => {
  revokedTokens.set(short(key), exp);
  if (revokedTokens.size > sweepSize) sweep(Date.now());
};

export const isMemRevoked = (key: string): boolean => {
  if (revokedTokens.size === 0) return false;
  const id = short(key);
  const exp = revokedTokens.get(id);
  if (exp === undefined) return false;
  if (Date.now() >= exp) {
    revokedTokens.delete(id);
    return false;
  }
  return true;
};
