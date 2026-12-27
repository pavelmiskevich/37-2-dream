import { describe, expect, it, vi } from 'vitest';
import { createPauseController, type PausableAudioContext } from './pause';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createFakeContext(initialState = 'running') {
  const resumeQueue: Array<() => Promise<void>> = [];
  const suspendMock = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const resumeMock = vi.fn<() => Promise<void>>(() => {
    const next = resumeQueue.shift();
    if (next) return next();
    context.state = 'running';
    return Promise.resolve();
  });
  const context: PausableAudioContext & { state: string } = {
    state: initialState,
    suspend: suspendMock,
    resume: resumeMock,
  };
  return {
    context,
    suspendMock,
    resumeMock,
    queueResume(fn: () => Promise<void>) {
      resumeQueue.push(fn);
    },
  };
}

function createHarness(options: { withAudio?: boolean; phase?: 'awake' | 'dreaming' | 'waking' | 'journal' } = {}) {
  const audio = options.withAudio === false ? null : createFakeContext('running');
  let context: PausableAudioContext | null = audio?.context ?? null;
  let phase = options.phase ?? 'dreaming';
  let broken = false;
  let hidden = false;
  let filmTime = 12.5;
  let pausedAt: number | null = null;

  const dataset: { paused?: string } = {};
  const pauseScreen = {
    visible: false,
    show: vi.fn(() => {
      pauseScreen.visible = true;
    }),
    hide: vi.fn(() => {
      pauseScreen.visible = false;
    }),
    onExit: vi.fn(),
  };
  const player = {
    paused: false,
    pause: vi.fn(() => {
      player.paused = true;
      pausedAt = filmTime;
    }),
    resume: vi.fn(() => {
      player.paused = false;
      if (pausedAt !== null) {
        filmTime = pausedAt;
        pausedAt = null;
      }
    }),
  };
  const awakening = {
    paused: false,
    pause: vi.fn(() => {
      awakening.paused = true;
    }),
    resume: vi.fn(() => {
      awakening.paused = false;
    }),
  };
  const keepAwake = vi.fn();

  const controller = createPauseController({
    canPause: () => !broken && (phase === 'dreaming' || phase === 'waking'),
    isHidden: () => hidden,
    getContext: () => context,
    onPause: () => {
      dataset.paused = '';
      player.pause();
      awakening.pause();
      pauseScreen.show();
    },
    onResume: () => {
      delete dataset.paused;
      pauseScreen.hide();
      player.resume();
      awakening.resume();
      keepAwake();
    },
    onReset: () => {
      delete dataset.paused;
      pauseScreen.hide();
    },
  });

  return {
    audio,
    dataset,
    pauseScreen,
    player,
    awakening,
    keepAwake,
    controller,
    get filmTime() {
      return filmTime;
    },
    set filmTime(value: number) {
      filmTime = value;
    },
    get pausedAt() {
      return pausedAt;
    },
    setPhase(next: 'awake' | 'dreaming' | 'waking' | 'journal') {
      phase = next;
    },
    setHidden(next: boolean) {
      hidden = next;
    },
    setContext(next: PausableAudioContext | null) {
      context = next;
    },
    breakDream() {
      broken = true;
      controller.reset();
    },
  };
}

describe('createPauseController (#168)', () => {
  it('keeps the pause screen visible when context.resume() rejects, then resumes on retry', async () => {
    const h = createHarness();
    h.controller.pause();
    h.audio!.context.state = 'suspended';

    h.audio!.queueResume(() => Promise.reject(new Error('NotAllowedError')));
    h.controller.resume();
    await flush();

    expect(h.controller.paused).toBe(true);
    expect(h.controller.resuming).toBe(false);
    expect(h.dataset.paused).toBe('');
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.player.resume).not.toHaveBeenCalled();
    expect(h.awakening.resume).not.toHaveBeenCalled();
    expect(h.keepAwake).not.toHaveBeenCalled();

    // Exit remains available while paused after a failure.
    h.pauseScreen.onExit();
    expect(h.pauseScreen.onExit).toHaveBeenCalledTimes(1);

    h.audio!.queueResume(() => {
      h.audio!.context.state = 'running';
      return Promise.resolve();
    });
    h.controller.resume();
    await flush();

    expect(h.controller.paused).toBe(false);
    expect(h.dataset.paused).toBeUndefined();
    expect(h.pauseScreen.visible).toBe(false);
    expect(h.player.resume).toHaveBeenCalledTimes(1);
    expect(h.awakening.resume).toHaveBeenCalledTimes(1);
    expect(h.keepAwake).toHaveBeenCalledTimes(1);
  });

  it('stays paused when context.resume() resolves but context.state is not running', async () => {
    const h = createHarness();
    h.controller.pause();
    h.audio!.context.state = 'interrupted';

    h.audio!.queueResume(() => Promise.resolve());
    h.controller.resume();
    await flush();

    expect(h.controller.paused).toBe(true);
    expect(h.dataset.paused).toBe('');
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.player.resume).not.toHaveBeenCalled();
    expect(h.awakening.resume).not.toHaveBeenCalled();
    expect(h.keepAwake).not.toHaveBeenCalled();

    h.audio!.queueResume(() => {
      h.audio!.context.state = 'running';
      return Promise.resolve();
    });
    h.controller.resume();
    await flush();

    expect(h.controller.paused).toBe(false);
    expect(h.pauseScreen.visible).toBe(false);
    expect(h.player.resume).toHaveBeenCalledTimes(1);
    expect(h.awakening.resume).toHaveBeenCalledTimes(1);
    expect(h.keepAwake).toHaveBeenCalledTimes(1);
  });

  it('handles a synchronous throw from context.resume() without hiding pause', async () => {
    const h = createHarness();
    h.controller.pause();
    h.audio!.context.state = 'suspended';

    h.audio!.queueResume(() => {
      throw new Error('InvalidStateError');
    });
    expect(() => h.controller.resume()).not.toThrow();
    await flush();

    expect(h.controller.paused).toBe(true);
    expect(h.controller.resuming).toBe(false);
    expect(h.dataset.paused).toBe('');
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.player.resume).not.toHaveBeenCalled();
    expect(h.awakening.resume).not.toHaveBeenCalled();

    h.controller.resume();
    await flush();

    expect(h.controller.paused).toBe(false);
    expect(h.pauseScreen.visible).toBe(false);
    expect(h.player.resume).toHaveBeenCalledTimes(1);
  });

  it('keeps pause visible and retry/exit accessible while context.resume() is pending, and deduplicates overlapping retries', async () => {
    const h = createHarness();
    h.controller.pause();
    h.audio!.context.state = 'suspended';

    const first = deferred();
    const second = deferred();
    h.audio!.queueResume(() => first.promise);
    h.audio!.queueResume(() => second.promise);

    h.controller.resume();
    await flush();

    expect(h.controller.paused).toBe(true);
    expect(h.controller.resuming).toBe(true);
    expect(h.dataset.paused).toBe('');
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.player.resume).not.toHaveBeenCalled();
    expect(h.awakening.resume).not.toHaveBeenCalled();
    expect(h.keepAwake).not.toHaveBeenCalled();

    // Exit stays reachable while waiting for the system.
    h.pauseScreen.onExit();
    expect(h.pauseScreen.onExit).toHaveBeenCalledTimes(1);

    // Retry while the first resume is still pending (button click or Esc).
    h.controller.resume();
    expect(h.audio!.resumeMock).toHaveBeenCalledTimes(2);
    expect(h.controller.paused).toBe(true);
    expect(h.pauseScreen.visible).toBe(true);

    // First attempt wins once audio enters running.
    h.audio!.context.state = 'running';
    first.resolve();
    await flush();

    expect(h.controller.paused).toBe(false);
    expect(h.controller.resuming).toBe(false);
    expect(h.dataset.paused).toBeUndefined();
    expect(h.pauseScreen.visible).toBe(false);
    expect(h.player.resume).toHaveBeenCalledTimes(1);
    expect(h.awakening.resume).toHaveBeenCalledTimes(1);
    expect(h.keepAwake).toHaveBeenCalledTimes(1);

    // Second attempt settling later is ignored.
    second.resolve();
    await flush();
    expect(h.player.resume).toHaveBeenCalledTimes(1);
    expect(h.awakening.resume).toHaveBeenCalledTimes(1);
    expect(h.keepAwake).toHaveBeenCalledTimes(1);
  });

  it('matches the full #168 sequence: reject, then pending, then successful resume from saved position', async () => {
    const h = createHarness();
    h.filmTime = 17.25;
    h.controller.pause();
    expect(h.pausedAt).toBe(17.25);
    h.audio!.context.state = 'interrupted';

    // 1. Rejected resume.
    h.audio!.queueResume(() => Promise.reject(new Error('Audio interrupted')));
    h.controller.resume();
    await flush();
    expect(h.controller.paused).toBe(true);
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.pausedAt).toBe(17.25);
    expect(h.player.resume).not.toHaveBeenCalled();

    // 2. Pending resume waiting for system permission.
    const pending = deferred();
    h.audio!.queueResume(() => pending.promise);
    h.controller.resume();
    await flush();
    expect(h.controller.paused).toBe(true);
    expect(h.controller.resuming).toBe(true);
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.pausedAt).toBe(17.25);
    expect(h.player.resume).not.toHaveBeenCalled();

    // 3. Interruption lifts and context transitions to running.
    h.filmTime = 99;
    h.audio!.context.state = 'running';
    pending.resolve();
    await flush();

    expect(h.controller.paused).toBe(false);
    expect(h.controller.resuming).toBe(false);
    expect(h.dataset.paused).toBeUndefined();
    expect(h.pauseScreen.visible).toBe(false);
    expect(h.player.resume).toHaveBeenCalledTimes(1);
    expect(h.awakening.resume).toHaveBeenCalledTimes(1);
    expect(h.keepAwake).toHaveBeenCalledTimes(1);
    expect(h.filmTime).toBe(17.25);
  });

  it('handles a new pause() while resume is pending and suspends stale running audio', async () => {
    const h = createHarness();
    h.controller.pause();
    expect(h.audio!.suspendMock).toHaveBeenCalledTimes(1);
    h.audio!.context.state = 'suspended';

    const stale = deferred();
    h.audio!.queueResume(() => stale.promise);
    h.controller.resume();

    // Tab goes to background while resume() is still pending.
    h.controller.pause();
    expect(h.audio!.suspendMock).toHaveBeenCalledTimes(2);
    expect(h.pauseScreen.show).toHaveBeenCalledTimes(1);
    expect(h.controller.resuming).toBe(false);

    h.audio!.context.state = 'running';
    stale.resolve();
    await flush();

    expect(h.controller.paused).toBe(true);
    expect(h.dataset.paused).toBe('');
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.player.resume).not.toHaveBeenCalled();
    expect(h.awakening.resume).not.toHaveBeenCalled();
    expect(h.keepAwake).not.toHaveBeenCalled();
    // Stale resume completed after pause: suspend again so audio does not run behind the overlay.
    expect(h.audio!.suspendMock).toHaveBeenCalledTimes(3);
  });

  it('does not let a cancelled stale resume suspend a newer retry in flight', async () => {
    const h = createHarness();
    h.controller.pause();
    h.audio!.context.state = 'suspended';

    const stale = deferred();
    const fresh = deferred();
    h.audio!.queueResume(() => stale.promise);
    h.audio!.queueResume(() => fresh.promise);

    h.controller.resume();
    h.controller.pause();
    expect(h.audio!.suspendMock).toHaveBeenCalledTimes(2);

    // Start a fresh retry before the stale promise settles.
    h.controller.resume();
    h.audio!.context.state = 'running';
    stale.resolve();
    await flush();

    // Stale settlement must not call suspend while the fresh retry is active.
    expect(h.audio!.suspendMock).toHaveBeenCalledTimes(2);
    expect(h.controller.paused).toBe(true);
    expect(h.player.resume).not.toHaveBeenCalled();

    fresh.resolve();
    await flush();
    expect(h.controller.paused).toBe(false);
    expect(h.player.resume).toHaveBeenCalledTimes(1);
  });

  it('stays paused and suspends audio when document is hidden as resume resolves', async () => {
    const h = createHarness();
    h.controller.pause();
    h.audio!.context.state = 'suspended';

    const pending = deferred();
    h.audio!.queueResume(() => pending.promise);
    h.controller.resume();

    h.setHidden(true);
    h.audio!.context.state = 'running';
    pending.resolve();
    await flush();

    expect(h.controller.paused).toBe(true);
    expect(h.pauseScreen.visible).toBe(true);
    expect(h.player.resume).not.toHaveBeenCalled();
    expect(h.awakening.resume).not.toHaveBeenCalled();
    expect(h.audio!.suspendMock).toHaveBeenCalledTimes(2);
  });

  it('ignores pending resume settlements after breakDream / reset()', async () => {
    const h = createHarness();
    h.controller.pause();
    h.audio!.context.state = 'suspended';

    const pending = deferred();
    h.audio!.queueResume(() => pending.promise);
    h.controller.resume();

    h.breakDream();
    expect(h.controller.paused).toBe(false);
    expect(h.controller.resuming).toBe(false);
    expect(h.dataset.paused).toBeUndefined();
    expect(h.pauseScreen.visible).toBe(false);

    h.audio!.context.state = 'running';
    pending.resolve();
    await flush();

    expect(h.player.resume).not.toHaveBeenCalled();
    expect(h.awakening.resume).not.toHaveBeenCalled();
    expect(h.keepAwake).not.toHaveBeenCalled();
    expect(h.audio!.suspendMock).toHaveBeenCalledTimes(1);

    // Pausing after break is a no-op.
    h.controller.pause();
    expect(h.controller.paused).toBe(false);
  });

  it('resumes synchronously when dreaming without audio (context === null)', () => {
    const h = createHarness({ withAudio: false });
    h.controller.pause();
    expect(h.controller.paused).toBe(true);
    expect(h.pauseScreen.visible).toBe(true);

    h.controller.resume();
    expect(h.controller.paused).toBe(false);
    expect(h.dataset.paused).toBeUndefined();
    expect(h.pauseScreen.visible).toBe(false);
    expect(h.player.resume).toHaveBeenCalledTimes(1);
    expect(h.awakening.resume).toHaveBeenCalledTimes(1);
    expect(h.keepAwake).toHaveBeenCalledTimes(1);
  });

  it('does not pause or resume outside dreaming/waking phases', () => {
    const h = createHarness({ phase: 'awake' });
    h.controller.pause();
    expect(h.controller.paused).toBe(false);
    expect(h.pauseScreen.show).not.toHaveBeenCalled();

    h.setPhase('journal');
    h.controller.pause();
    expect(h.controller.paused).toBe(false);
    expect(h.pauseScreen.show).not.toHaveBeenCalled();
  });
});
