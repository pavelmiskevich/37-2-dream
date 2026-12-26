import type { DreamFilm, LibraryManifest } from '@dream/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DREAM_BROKEN_TEXT, SLEEP_FAILED, SLEEP_FRAMES_UNAVAILABLE, SLEEP_NO_WEBGL } from './lines';
import type { SleepChoice, SleepScreenOptions } from './sleep-screen';

interface MockPlayer {
  load: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

interface MockAwakening {
  run: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}

interface MockAudioEngine {
  dispose: ReturnType<typeof vi.fn>;
}

interface MockAudioContext {
  state: AudioContextState;
  close: ReturnType<typeof vi.fn>;
  suspend: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  fetchLibrary: vi.fn<() => Promise<LibraryManifest>>(),
  FilmPlayer: vi.fn(),
  unlockAudio: vi.fn<(existing?: AudioContext, options?: { onContext?: (ctx: AudioContext) => void }) => Promise<AudioContext | MockAudioContext>>(),
  createAudioEngine: vi.fn<() => MockAudioEngine>(),
  loadSampleBank: vi.fn(() => ({})),
  createAwakening: vi.fn<() => MockAwakening>(),
  showBrokenScreen: vi.fn(),
  createPauseScreen: vi.fn(),
  createSleepScreen: vi.fn<(options: SleepScreenOptions) => unknown>(),
  mountJournalCard: vi.fn(),
  createDreamJournal: vi.fn(),
  filmJournalCard: vi.fn(() => []),
  generateFilm: vi.fn<() => DreamFilm>(),
  summarizeFilm: vi.fn(() => ({})),
}));

vi.mock('@dream/core', async () => {
  const actual = await vi.importActual<typeof import('@dream/core')>('@dream/core');
  return {
    ...actual,
    generateFilm: mocks.generateFilm,
    summarizeFilm: mocks.summarizeFilm,
  };
});

vi.mock('../film', async () => {
  const actual = await vi.importActual<typeof import('../film')>('../film');
  return {
    ...actual,
    FilmPlayer: mocks.FilmPlayer,
    fetchLibrary: mocks.fetchLibrary,
  };
});

vi.mock('../audio', async () => {
  const actual = await vi.importActual<typeof import('../audio')>('../audio');
  return {
    closeAudioContext: actual.closeAudioContext,
    unlockAudio: mocks.unlockAudio,
    createAudioEngine: mocks.createAudioEngine,
    loadSampleBank: mocks.loadSampleBank,
  };
});

vi.mock('./awakening', () => ({
  createAwakening: mocks.createAwakening,
}));

vi.mock('./broken-screen', () => ({
  showBrokenScreen: mocks.showBrokenScreen,
}));

vi.mock('./pause-screen', () => ({
  createPauseScreen: mocks.createPauseScreen,
}));

vi.mock('./sleep-screen', () => ({
  createSleepScreen: mocks.createSleepScreen,
}));

vi.mock('./settings', () => ({
  readSettings: () => ({ noFlash: false }),
  writeSettings: vi.fn(),
  readSessionNoFlash: () => null,
  writeSessionNoFlash: vi.fn(),
}));

vi.mock('../journal/card', () => ({
  mountJournalCard: mocks.mountJournalCard,
}));

vi.mock('../journal/film-card', () => ({
  filmJournalCard: mocks.filmJournalCard,
}));

vi.mock('../journal/storage', () => ({
  createDreamJournal: mocks.createDreamJournal,
}));

import { unlockAudio as realUnlockAudio } from '../audio/webaudio/unlock';
import { FilmAssetError } from '../film';
import { startDreamFilm } from './index';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function makeContext(state: AudioContextState = 'running'): MockAudioContext {
  return {
    state,
    close: vi.fn(() => Promise.resolve()),
    suspend: vi.fn(() => Promise.resolve()),
    resume: vi.fn(() => Promise.resolve()),
    addEventListener: vi.fn(),
  };
}

function makePlayer(): MockPlayer {
  return {
    load: vi.fn(() => Promise.resolve()),
    play: vi.fn(() => Promise.resolve()),
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeAwakening(): MockAwakening {
  return {
    run: vi.fn(() => Promise.resolve()),
    pause: vi.fn(),
    resume: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeAudio(): MockAudioEngine {
  return {
    dispose: vi.fn(),
  };
}

function setupDream() {
  const dataset: Record<string, string> = {};
  vi.stubGlobal('document', {
    documentElement: { dataset },
    hidden: false,
    addEventListener: vi.fn(),
  });
  vi.stubGlobal('window', {
    location: {
      search: '?seed=DREAM-8F72-A19C-37B2&length=short',
      hash: '',
      href: 'https://example.test/?seed=DREAM-8F72-A19C-37B2&length=short',
      origin: 'https://example.test',
      pathname: '/',
      reload: vi.fn(),
      assign: vi.fn(),
    },
    history: {
      state: null,
      replaceState: vi.fn(),
    },
    addEventListener: vi.fn(),
  });

  const screen = {
    setBusy: vi.fn(),
    fail: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
  };
  let onSleep!: (choice: SleepChoice) => void;
  mocks.createSleepScreen.mockImplementation((options: SleepScreenOptions) => {
    onSleep = options.onSleep;
    return screen;
  });
  mocks.createPauseScreen.mockReturnValue({
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
  });
  mocks.mountJournalCard.mockReset();
  mocks.filmJournalCard.mockReturnValue([]);
  mocks.createDreamJournal.mockReturnValue({
    record: () => ({ number: 1, seed: 'DREAM-8F72-A19C-37B2' }),
    recentSeeds: () => [],
  });
  mocks.fetchLibrary.mockResolvedValue({ version: 1, assets: [] });
  mocks.generateFilm.mockReturnValue({
    length: 'short',
    ending: 'quiet',
    awakening: { reason: 'tea_brought', temperature: 36.9 },
    shots: [],
    sounds: [],
    intrusions: [],
    duration: 37,
  } as unknown as DreamFilm);

  const player = makePlayer();
  const awakening = makeAwakening();
  const audio = makeAudio();
  const context = makeContext();

  mocks.FilmPlayer.mockImplementation(function MockFilmPlayer() {
    return player;
  });
  mocks.createAwakening.mockReturnValue(awakening);
  mocks.createAudioEngine.mockReturnValue(audio);
  mocks.unlockAudio.mockResolvedValue(context);

  startDreamFilm({} as HTMLCanvasElement, '?seed=DREAM-8F72-A19C-37B2&length=short');

  return {
    dataset,
    screen,
    player,
    awakening,
    audio,
    context,
    sleep: (choice: SleepChoice = { length: 'short', noFlash: false }) => onSleep(choice),
  };
}

describe('startDreamFilm cleanup on failure (#186)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('disposes player and closes AudioContext when player.load fails after unlock', async () => {
    const { dataset, screen, player, audio, context, sleep } = setupDream();
    player.load.mockRejectedValue(new FilmAssetError('yard-night'));

    sleep();
    await flush();

    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(audio.dispose).not.toHaveBeenCalled();
    expect(screen.fail).toHaveBeenCalledWith(SLEEP_FRAMES_UNAVAILABLE);
    expect(mocks.showBrokenScreen).not.toHaveBeenCalled();
    expect(dataset.phase).toBe('awake');
  });

  it('closes AudioContext when unlocked resolves after player.load has already failed', async () => {
    const { screen, player, sleep } = setupDream();
    const unlock = deferred<MockAudioContext>();
    mocks.unlockAudio.mockReturnValue(unlock.promise);
    player.load.mockRejectedValue(new FilmAssetError('yard-night'));

    sleep();
    await flush();

    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(screen.fail).toHaveBeenCalledWith(SLEEP_FRAMES_UNAVAILABLE);

    const lateContext = makeContext('running');
    unlock.resolve(lateContext);
    await flush();

    expect(lateContext.close).toHaveBeenCalledTimes(1);
  });

  it('does not call close when a late AudioContext is already closed', async () => {
    const { player, sleep } = setupDream();
    const unlock = deferred<MockAudioContext>();
    mocks.unlockAudio.mockReturnValue(unlock.promise);
    player.load.mockRejectedValue(new FilmAssetError('yard-night'));

    sleep();
    await flush();

    const closedContext = makeContext('closed');
    unlock.resolve(closedContext);
    await flush();

    expect(closedContext.close).not.toHaveBeenCalled();
  });

  it('disposes player, audio engine, and closes context once when createAwakening throws in awake phase', async () => {
    const { dataset, screen, player, audio, context, sleep } = setupDream();
    mocks.createAwakening.mockImplementation(() => {
      throw new Error('DOM error');
    });

    sleep();
    await flush();

    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledWith(0);
    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(screen.fail).toHaveBeenCalledWith(SLEEP_FAILED);
    expect(mocks.showBrokenScreen).not.toHaveBeenCalled();
    expect(dataset.phase).toBe('awake');
  });

  it('closes AudioContext when FilmPlayer constructor throws (WebGL error)', async () => {
    const { screen, context, sleep } = setupDream();
    mocks.FilmPlayer.mockImplementation(function BrokenFilmPlayer() {
      throw new Error('WebGL unavailable');
    });

    sleep();
    await flush();

    expect(context.close).toHaveBeenCalledTimes(1);
    expect(screen.fail).toHaveBeenCalledWith(SLEEP_NO_WEBGL);
    expect(mocks.showBrokenScreen).not.toHaveBeenCalled();
  });

  it('disposes player, awakening, and audio engine when player.play rejects during dreaming', async () => {
    const { dataset, player, awakening, audio, sleep } = setupDream();
    player.play.mockRejectedValue(new Error('render crash'));

    sleep();
    await flush();

    expect(awakening.dispose).toHaveBeenCalledTimes(1);
    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledWith(0.5);
    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.showBrokenScreen).toHaveBeenCalledWith(DREAM_BROKEN_TEXT, expect.any(Function));
    expect(dataset.broken).toBe('');
  });

  it('disposes player, awakening, and audio engine when awakening.run rejects during waking', async () => {
    const { dataset, player, awakening, audio, sleep } = setupDream();
    awakening.run.mockRejectedValue(new Error('awakening failed'));

    sleep();
    await flush();

    expect(awakening.dispose).toHaveBeenCalledTimes(1);
    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledWith(0.5);
    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.showBrokenScreen).toHaveBeenCalledWith(DREAM_BROKEN_TEXT, expect.any(Function));
    expect(dataset.broken).toBe('');
  });

  it('disposes awakening and player without double-disposing audio when mountJournalCard throws', async () => {
    const { dataset, player, awakening, audio, sleep } = setupDream();
    mocks.mountJournalCard.mockImplementation(() => {
      throw new Error('journal failed');
    });

    sleep();
    await flush();

    expect(awakening.dispose).toHaveBeenCalledTimes(1);
    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledWith(2);
    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.showBrokenScreen).toHaveBeenCalledWith(DREAM_BROKEN_TEXT, expect.any(Function));
    expect(dataset.broken).toBe('');
  });

  it('disposes awakening and player on happy path while leaving AudioContext open for journal fade', async () => {
    const { dataset, player, awakening, audio, context, sleep } = setupDream();

    sleep();
    await flush();

    expect(awakening.dispose).toHaveBeenCalledTimes(1);
    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledWith(2);
    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(context.close).not.toHaveBeenCalled();
    expect(mocks.showBrokenScreen).not.toHaveBeenCalled();
    expect(dataset.phase).toBe('journal');
  });

  it('closes AudioContext created by real unlockAudio when resume() rejects alongside player.load failure', async () => {
    const close = vi.fn(() => Promise.resolve());
    const fakeContext = {
      state: 'suspended',
      sampleRate: 48_000,
      destination: {},
      createBuffer: vi.fn(() => ({})),
      createBufferSource: vi.fn(() => ({ buffer: null, connect: vi.fn(), start: vi.fn() })),
      resume: vi.fn(() => Promise.reject(new Error('resume rejected'))),
      close,
      addEventListener: vi.fn(),
    } as unknown as AudioContext;
    vi.stubGlobal('AudioContext', function MockAudioContext() {
      return fakeContext;
    });

    const { screen, player, sleep } = setupDream();
    mocks.unlockAudio.mockImplementation(realUnlockAudio);
    player.load.mockRejectedValue(new FilmAssetError('yard-night'));

    sleep();
    await flush();

    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(screen.fail).toHaveBeenCalledWith(SLEEP_FRAMES_UNAVAILABLE);
  });

  it('closes AudioContext created by real unlockAudio immediately when resume() hangs and player.load fails', async () => {
    const close = vi.fn(() => Promise.resolve());
    const never = new Promise<void>(() => {});
    const fakeContext = {
      state: 'suspended',
      sampleRate: 48_000,
      destination: {},
      createBuffer: vi.fn(() => ({})),
      createBufferSource: vi.fn(() => ({ buffer: null, connect: vi.fn(), start: vi.fn() })),
      resume: vi.fn(() => never),
      close,
      addEventListener: vi.fn(),
    } as unknown as AudioContext;
    vi.stubGlobal('AudioContext', function MockAudioContext() {
      return fakeContext;
    });

    const { screen, player, sleep } = setupDream();
    mocks.unlockAudio.mockImplementation(realUnlockAudio);
    player.load.mockRejectedValue(new FilmAssetError('yard-night'));

    sleep();
    await flush();

    expect(player.dispose).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(screen.fail).toHaveBeenCalledWith(SLEEP_FRAMES_UNAVAILABLE);
  });
});
