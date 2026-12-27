/**
 * Subset of `AudioContext` needed to hold and restart playback with the sound
 * clock (D-024, D-027).
 */
export interface PausableAudioContext {
  readonly state: string;
  suspend(): Promise<void>;
  resume(): Promise<void>;
}

export interface PauseControllerOptions {
  /** Whether pausing or resuming is allowed right now (dreaming/waking, not broken). */
  canPause: () => boolean;
  /** Whether the page is currently hidden (`document.hidden`). */
  isHidden?: () => boolean;
  /** Current unlocked audio context, or null when dreaming without sound. */
  getContext: () => PausableAudioContext | null;
  /** Called once when entering the paused state. */
  onPause: () => void;
  /** Called once when leaving the paused state after sound is running (or absent). */
  onResume: () => void;
  /** Called when the paused state is discarded (for example when the dream breaks). */
  onReset?: () => void;
}

export interface PauseController {
  readonly paused: boolean;
  /** True while at least one `context.resume()` call for the current pause is pending. */
  readonly resuming: boolean;
  pause(): void;
  resume(): void;
  reset(): void;
}

function suspendContext(context: PausableAudioContext | null): void {
  if (!context) return;
  try {
    void Promise.resolve(context.suspend()).catch(() => {});
  } catch {
    // Some browsers throw synchronously when suspending a closing context.
  }
}

/**
 * Coordinates the pause screen with `AudioContext.suspend()` / `resume()` so
 * the pause overlay never disappears before audio is actually running again
 * (#168). Uses a generation counter to ignore stale `resume()` settlements
 * after a newer pause, successful resume, or reset.
 */
export function createPauseController(options: PauseControllerOptions): PauseController {
  const isHidden = options.isHidden ?? (() => false);
  let paused = false;
  let generation = 0;
  let inFlight = 0;

  const finishResume = () => {
    generation++;
    inFlight = 0;
    paused = false;
    options.onResume();
  };

  return {
    get paused() {
      return paused;
    },
    get resuming() {
      return inFlight > 0;
    },
    pause() {
      if (!options.canPause()) return;
      if (paused) {
        if (inFlight > 0) {
          generation++;
          inFlight = 0;
          suspendContext(options.getContext());
        }
        return;
      }
      generation++;
      inFlight = 0;
      paused = true;
      options.onPause();
      suspendContext(options.getContext());
    },
    resume() {
      if (!paused || !options.canPause()) return;
      const context = options.getContext();
      if (!context) {
        finishResume();
        return;
      }
      const attempt = generation;
      let pending: Promise<void>;
      try {
        // Call synchronously inside the user gesture handler (D-010).
        pending = context.resume();
      } catch {
        return;
      }
      inFlight++;
      void Promise.resolve(pending).then(
        () => {
          if (attempt !== generation) {
            if (
              paused &&
              inFlight === 0 &&
              options.canPause() &&
              options.getContext() === context &&
              context.state === 'running'
            ) {
              suspendContext(context);
            }
            return;
          }
          inFlight = Math.max(0, inFlight - 1);
          if (!paused || !options.canPause() || options.getContext() !== context) return;
          if (isHidden()) {
            if (inFlight === 0 && context.state === 'running') suspendContext(context);
            return;
          }
          if (context.state !== 'running') return;
          finishResume();
        },
        () => {
          if (attempt !== generation) return;
          inFlight = Math.max(0, inFlight - 1);
        },
      );
    },
    reset() {
      generation++;
      inFlight = 0;
      paused = false;
      options.onReset?.();
    },
  };
}
