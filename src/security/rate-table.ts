/** The counter of one client. */
export interface RateBucket {
  count: number;
  resetAt: number;
}

interface ClientBucket extends RateBucket {
  key: string;
}

/** When the table is full, the lowest count among this many clients is dropped. */
const EVICTION_CHOICES = 8;
/** How many clients to look at when all of those are being limited. */
const EVICTION_SCAN = 32;

/** The counters of one `rateLimit()`, for at most `maxEntries` clients. */
export class RateTable {
  private readonly buckets = new Map<string, ClientBucket>();
  /** The same buckets, so that a full table can look at some of them without a walk over the map. */
  private slots: ClientBucket[] = [];
  /** The slot where the next look for a client to drop starts. */
  private hand = 0;
  /** Shared by new clients while the table holds only limited ones. Not in the table, where it could be evicted. */
  overflow: RateBucket = { count: 0, resetAt: 0 };

  constructor(private readonly windowMs: number, private readonly max: number, private readonly maxEntries: number) {}

  /** Counts one request and returns the counter it belongs to. */
  hit(key: string, now: number): RateBucket {
    const { buckets, slots, windowMs } = this;
    const known = buckets.get(key);
    if (known) {
      this.checkClock(known, now);
      if (now < known.resetAt) {
        known.count++;
      } else {
        known.count = 1;
        known.resetAt = now + windowMs;
      }
      return known;
    }
    let slot = slots.length;
    if (slot >= this.maxEntries) {
      slot = this.findDroppable(now);
      if (slot === -1) {
        this.checkClock(this.overflow, now);
        if (now >= this.overflow.resetAt) this.overflow = { count: 0, resetAt: now + windowMs };
        this.overflow.count++;
        return this.overflow;
      }
      buckets.delete(slots[slot]!.key);
    }
    const bucket = { count: 1, resetAt: now + windowMs, key };
    slots[slot] = bucket;
    buckets.set(key, bucket);
    return bucket;
  }

  /** When the clock is set back, a window ends one window from then, and not when the clock is where it was. */
  private checkClock(bucket: RateBucket, now: number): void {
    if (bucket.resetAt - now > this.windowMs) bucket.resetAt = now + this.windowMs;
  }

  /**
   * The slot of a client that has used little of its limit, or whose window is over. A client that used all or
   * most of its limit cannot start again just because many others came by, and a limited one is never dropped.
   * Returns -1 if there are only limited ones.
   */
  private findDroppable(now: number): number {
    const { slots, max } = this;
    let found = -1;
    let lowest = max + 1;
    for (let looked = 1; looked <= EVICTION_SCAN; looked++) {
      const slot = this.hand < slots.length ? this.hand : 0;
      this.hand = slot + 1;
      this.checkClock(slots[slot]!, now);
      const { count, resetAt } = slots[slot]!;
      if (now >= resetAt) return slot;
      if (count < lowest) {
        found = slot;
        lowest = count;
      }
      if (lowest === 1 || (found !== -1 && looked >= EVICTION_CHOICES)) break;
    }
    return found;
  }

  /** Forgets the counters that have expired. Returns how many are left. */
  prune(now: number): number {
    for (const [k, v] of this.buckets) if (now >= v.resetAt) this.buckets.delete(k);
    this.slots = [...this.buckets.values()];
    return this.buckets.size;
  }
}
