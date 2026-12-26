import type { DreamFilm, LibraryManifest } from '@dream/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine } from '../audio';
import { DREAM_BROKEN_EXIT, DREAM_BROKEN_TEXT } from './lines';
import type { SleepChoice, SleepScreenOptions } from './sleep-screen';

const mocks = vi.hoisted(() => ({
  fetchLibrary: vi.fn<() => Promise<LibraryManifest>>(),
  FilmPlayer: vi.fn(),
  unlockAudio: vi.fn(),
  createAudioEngine: vi.fn<() => AudioEngine>(),
  loadSampleBank: vi.fn(() => ({})),
  createPauseScreen: vi.fn(),
  createSleepScreen: vi.fn<(options: SleepScreenOptions) => unknown>(),
  mountJournalCard: vi.fn(),
  filmJournalCard: vi.fn(() => []),
  recordJournal: vi.fn(),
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

vi.mock('../audio', () => ({
  unlockAudio: mocks.unlockAudio,
  createAudioEngine: mocks.createAudioEngine,
  loadSampleBank: mocks.loadSampleBank,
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
}));

vi.mock('../journal/card', () => ({
  mountJournalCard: mocks.mountJournalCard,
}));

vi.mock('../journal/film-card', () => ({
  filmJournalCard: mocks.filmJournalCard,
}));

vi.mock('../journal/storage', () => ({
  createDreamJournal: () => ({
    record: mocks.recordJournal,
    recentSeeds: () => [],
  }),
}));

import { startDreamFilm } from './index';

class FakeClassList {
  private readonly names = new Set<string>();
  add(name: string): void {
    this.names.add(name);
  }
  contains(name: string): boolean {
    return this.names.has(name);
  }
}

class FakeElement {
  readonly tagName: string;
  className = '';
  textContent: string | null = null;
  type = '';
  hidden = false;
  readonly style: { opacity: string } = { opacity: '' };
  readonly classList = new FakeClassList();
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<() => void>>();
  parent: FakeElement | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }

  remove(): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  focus(): void {}

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) listener();
  }

  find(predicate: (el: FakeElement) => boolean): FakeElement | null {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const nested = child.find(predicate);
      if (nested) return nested;
    }
    return null;
  }
}

class FakeImage extends FakeElement {
  alt = '';
  decoding = '';
  src = '';
  constructor() {
    super('img');
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe('startDreamFilm awakening frame error (#167)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the real broken screen with a working exit when audio.handle throws in an awakening frame', async () => {
    const dataset: Record<string, string> = {};
    const body = new FakeElement('body');
    const pending = new Map<number, FrameRequestCallback>();
    let nextId = 1;

    vi.stubGlobal('document', {
      body,
      documentElement: { dataset },
      hidden: false,
      createElement: (tag: string) => new FakeElement(tag),
      addEventListener: vi.fn(),
    });
    vi.stubGlobal('Image', FakeImage);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      pending.delete(id);
    });
    const reload = vi.fn();
    vi.stubGlobal('window', {
      location: {
        search: '?seed=DREAM-8F72-A19C-37B2&length=short',
        hash: '',
        href: 'https://example.test/?seed=DREAM-8F72-A19C-37B2&length=short',
        origin: 'https://example.test',
        pathname: '/',
        reload,
        assign: vi.fn(),
      },
      history: { state: null, replaceState: vi.fn() },
      addEventListener: vi.fn(),
    });

    const stepRaf = (nowMs: number) => {
      const next = pending.entries().next();
      if (next.done) throw new Error('No animation frame pending');
      const [id, cb] = next.value;
      pending.delete(id);
      cb(nowMs);
    };

    const player = {
      load: vi.fn(() => Promise.resolve()),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      resume: vi.fn(),
      stop: vi.fn(),
      dispose: vi.fn(),
    };
    mocks.FilmPlayer.mockImplementation(function MockFilmPlayer() {
      return player;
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
    mocks.unlockAudio.mockResolvedValue({
      state: 'running',
      suspend: vi.fn(() => Promise.resolve()),
      resume: vi.fn(() => Promise.resolve()),
      addEventListener: vi.fn(),
    });
    const audio = {
      context: {} as BaseAudioContext,
      seed: 'DREAM-8F72-A19C-37B2',
      profile: {} as AudioEngine['profile'],
      handle: vi.fn(() => {
        throw new Error('awakening audio boom');
      }),
      isPlaying: () => false,
      hasSample: () => false,
      layerOf: () => null,
      soundVolumeOf: () => 0,
      layerGains: () => ({ ambient: 0, location: 0, tension: 0, stinger: 0 }),
      dispose: vi.fn(),
    } as unknown as AudioEngine;
    mocks.createAudioEngine.mockReturnValue(audio);
    mocks.createPauseScreen.mockReturnValue({ show: vi.fn(), hide: vi.fn(), dispose: vi.fn() });

    let onSleep!: (choice: SleepChoice) => void;
    mocks.createSleepScreen.mockImplementation((options: SleepScreenOptions) => {
      onSleep = options.onSleep;
      return { setBusy: vi.fn(), fail: vi.fn(), hide: vi.fn(), dispose: vi.fn() };
    });

    startDreamFilm({} as HTMLCanvasElement, '?seed=DREAM-8F72-A19C-37B2&length=short');
    onSleep({ length: 'short', noFlash: false });
    await flush();

    expect(dataset.phase).toBe('waking');
    expect(pending.size).toBe(1);

    stepRaf(0);
    stepRaf(16);
    await flush();

    expect(dataset.broken).toBe('');
    expect(mocks.mountJournalCard).not.toHaveBeenCalled();
    expect(mocks.recordJournal).not.toHaveBeenCalled();
    expect(pending.size).toBe(0);
    expect(body.find((el) => el.classList.contains('awakening'))).toBeNull();
    expect(player.dispose).toHaveBeenCalledTimes(1);

    const dialog = body.find((el) => el.getAttribute('role') === 'alertdialog');
    expect(dialog).not.toBeNull();
    expect(dialog!.find((el) => el.textContent === DREAM_BROKEN_TEXT)).not.toBeNull();
    const exitButton = dialog!.find((el) => el.tagName === 'BUTTON' && el.textContent === DREAM_BROKEN_EXIT);
    expect(exitButton).not.toBeNull();
    exitButton!.click();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
