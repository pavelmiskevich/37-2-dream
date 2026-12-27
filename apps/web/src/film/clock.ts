/**
 * Player clocks. The film runs on time, not on frames: a slow device drops
 * frames but never slows the dream down. With sound the clock is the audio
 * hardware's, so picture and sound cannot drift apart.
 */
export interface PlayerClock {
  /** Seconds, monotonic. */
  now(): number;
  /**
   * How long after an event is handed to the audio engine it is heard,
   * seconds; the player fires sound cues this much early.
   */
  latency(): number;
}

export interface AudioClockSource {
  readonly currentTime: number;
  readonly state: AudioContextState;
  getOutputTimestamp?: () => AudioTimestamp;
}

export function performanceClock(nowMs: () => number = () => performance.now()): PlayerClock {
  return { now: () => nowMs() / 1000, latency: () => 0 };
}

/**
 * The audio clock as heard (`getOutputTimestamp`), interpolated between its
 * updates with `performance.now`, so frames get smooth times. Clamped above by
 * `currentTime` so a stale timestamp after resume cannot jump ahead and
 * freeze the monotonic clock (#184). Falls back to `currentTime` where output
 * timestamps are missing.
 */
export function audioClock(
  context: AudioClockSource,
  nowMs: () => number = () => performance.now(),
): PlayerClock {
  let last = 0;
  const heard = (): number | null => {
    const stamp = typeof context.getOutputTimestamp === 'function' ? context.getOutputTimestamp() : null;
    if (
      !stamp ||
      typeof stamp.contextTime !== 'number' ||
      !Number.isFinite(stamp.contextTime) ||
      typeof stamp.performanceTime !== 'number' ||
      !Number.isFinite(stamp.performanceTime) ||
      stamp.performanceTime <= 0
    ) {
      return null;
    }
    if (context.state !== 'running') return Math.min(context.currentTime, stamp.contextTime);
    return Math.min(context.currentTime, stamp.contextTime + (nowMs() - stamp.performanceTime) / 1000);
  };
  return {
    now: () => {
      last = Math.max(last, heard() ?? context.currentTime);
      return last;
    },
    latency: () => {
      const output = heard();
      return output === null ? 0 : Math.max(0, Math.min(0.5, context.currentTime - output));
    },
  };
}
