export interface WakeLockSentinelLike {
  readonly released: boolean;
  release(): Promise<void>;
  addEventListener?(type: 'release', listener: () => void, options?: { once?: boolean }): void;
}

export interface WakeLockLike {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

export interface WakeLockControllerOptions {
  wakeLock?: WakeLockLike | null;
  canHold: () => boolean;
}

export interface WakeLockController {
  acquire(): void;
  release(): void;
}

/**
 * Keeps at most one Screen Wake Lock active across pause/resume cycles and
 * releases stale locks if the dream ends or fails while a request is pending.
 */
export function createWakeLockController(options: WakeLockControllerOptions): WakeLockController {
  const { wakeLock, canHold } = options;
  let sentinel: WakeLockSentinelLike | null = null;
  let inFlight = false;
  let generation = 0;

  return {
    acquire() {
      if (!wakeLock || !canHold()) return;
      if ((sentinel && !sentinel.released) || inFlight) return;

      const myGen = ++generation;
      inFlight = true;

      let pending: Promise<WakeLockSentinelLike>;
      try {
        pending = wakeLock.request('screen');
      } catch {
        inFlight = false;
        return;
      }

      void pending.then(
        (lock) => {
          if (myGen === generation) inFlight = false;
          if (myGen !== generation || !canHold()) {
            void lock.release().catch(() => {});
            return;
          }
          if (lock.released) return;

          sentinel = lock;
          const onRelease = () => {
            if (sentinel === lock) sentinel = null;
          };
          lock.addEventListener?.('release', onRelease, { once: true });
        },
        () => {
          if (myGen === generation) inFlight = false;
        },
      );
    },

    release() {
      generation += 1;
      inFlight = false;
      const current = sentinel;
      sentinel = null;
      if (current) void current.release().catch(() => {});
    },
  };
}
