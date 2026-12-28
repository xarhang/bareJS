/**
 * Finds the workers of `listenCluster()` that are too busy to take connections: the main process asks each of them again
 * and again whether it answers. Nobody ends such a worker. Only its new connections go to the others meanwhile.
 */

/** Type of the IPC messages for this, in both directions. Their format may change in any version. */
export const WATCH_MESSAGE = 'BARE_WATCH';
/** A worker that has not answered when the next question is due counts as busy. */
const ASK_MS = 10;
/** A worker that does next to nothing is asked only every so many times. */
const IDLE_TURNS = 3;
/** Use of a CPU from which a worker counts as active. */
const ACTIVE_CPU = 0.02;

export interface Watched {
  post(message: object, handle?: any): void;
  isBusy?: boolean;
  isIdle?: boolean;
  asked?: boolean;
}

/** `onChange` runs when a worker became busy or free. `each` runs after every round. */
export const watchWorkers = <W extends Watched>(onChange: () => void, each?: () => void) => {
  const watched = new Set<W>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let round = 0;

  const ask = () => {
    round++;
    let isNew = false;
    for (const w of watched) {
      if (w.asked) {
        if (!w.isBusy) isNew = w.isBusy = true;
      } else if (!w.isIdle || round % IDLE_TURNS === 0) {
        w.asked = true;
        w.post({ type: WATCH_MESSAGE, ask: true });
      }
    }
    if (isNew) onChange();
    each?.();
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };

  return {
    add(w: W) {
      watched.add(w);
      if (watched.size > 1) timer ??= setInterval(ask, ASK_MS);
    },
    remove(w: W) {
      watched.delete(w);
      if (watched.size < 2) stop();
    },
    /** Takes a message of a worker, and tells whether it was an answer. */
    answered(w: W, message: any): boolean {
      if (!message.free) return false;
      w.asked = false;
      w.isIdle = message.isIdle;
      if (w.isBusy) {
        w.isBusy = false;
        onChange();
      }
      return true;
    },
    stop
  };
};

/** The worker's side: answers the questions, and gives all other messages of this kind to `take`. */
export const answerMain = (take: (message: any, handle?: any) => void): ((message: object) => void) => {
  let cpu = process.cpuUsage();
  let cpuAt = performance.now();
  // Without a callback, an error would be an uncaught one
  const send = (message: object) => {
    if (process.connected) process.send!({ type: WATCH_MESSAGE, ...message }, undefined, undefined, () => {});
  };
  process.on('message', (message: any, handle: any) => {
    if (message?.type !== WATCH_MESSAGE) return;
    if (!message.ask) return take(message, handle);
    const now = performance.now();
    const used = process.cpuUsage(cpu);
    const isIdle = (used.user + used.system) / 1000 < (now - cpuAt) * ACTIVE_CPU;
    cpu = process.cpuUsage();
    cpuAt = now;
    send({ free: true, isIdle });
  });
  return send;
};
