// src/security/hash.ts
import { BARE_CONFIG } from '../core/config';
import { runtime } from '../runtime';

/** Messages that were shown, so that each login does not repeat them. */
const shown = new Set<string>();

/** BareJS exported `Hash`. */
export const Hash = {
  make: (data: string): Promise<string> => {
    if (!data) return Promise.reject(new Error('Password cannot be empty'));
    // A promise that was not awaited would be hashed as the text "[object Promise]"
    if (typeof data !== 'string') return Promise.reject(new TypeError('Password must be a string'));
    return runtime.password.hash(data, BARE_CONFIG.hash);
  },

  verify: async (data: string, hash: string): Promise<boolean> => {
    if (!hash || typeof hash !== 'string' || typeof data !== 'string') return false;
    try {
      return await runtime.password.verify(data, hash);
    } catch (err: any) {
      // Without the package that checks the hash, every correct password looks wrong
      const message = String(err?.message);
      if (message.startsWith('[BareJS]') && !shown.has(message)) {
        shown.add(message);
        console.error(message);
      }
      return false;
    }
  },

  needsRehash: (hash: string): boolean => {
    if (!hash || typeof hash !== 'string') return true;
    const { algorithm, memoryCost, timeCost } = BARE_CONFIG.hash;
    if (algorithm === 'bcrypt') {
      if (!/^\$2[aby]\$/.test(hash)) return true;
      const costMatch = hash.match(/^\$2[aby]\$(\d+)\$/);
      const expectedCost = Math.max(4, Math.min(31, timeCost));
      return !costMatch || Number(costMatch[1]) !== expectedCost;
    }
    if (hash.startsWith('$scrypt$')) {
      return !hash.startsWith('$scrypt$N=16384,r=8,p=1$');
    }
    if (!hash.startsWith(`$${algorithm}$`)) return true;
    const mMatch = hash.match(/(?:^|[,$])m=(\d+)(?:[,$]|$)/);
    const tMatch = hash.match(/(?:^|[,$])t=(\d+)(?:[,$]|$)/);
    return !mMatch || Number(mMatch[1]) !== memoryCost || !tMatch || Number(tMatch[1]) !== timeCost;
  }
};