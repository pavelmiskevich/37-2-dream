import type { DreamFilm, LibraryManifest } from '@dream/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLASH_WARNING, NO_FLASH_LABEL } from '../dream/lines';

const mocks = vi.hoisted(() => ({
  fetchLibrary: vi.fn<() => Promise<LibraryManifest>>(),
  FilmPlayer: vi.fn(),
  unlockAudio: vi.fn(),
  createAudioEngine: vi.fn(),
  generateFilm: vi.fn<() => DreamFilm>(),
}));

vi.mock('@dream/core', async () => {
  const actual = await vi.importActual<typeof import('@dream/core')>('@dream/core');
  return {
    ...actual,
    generateFilm: mocks.generateFilm,
  };
});

vi.mock('../film', () => ({
  fetchLibrary: mocks.fetchLibrary,
  FilmPlayer: mocks.FilmPlayer,
}));

vi.mock('../audio', () => ({
  unlockAudio: mocks.unlockAudio,
  createAudioEngine: mocks.createAudioEngine,
}));

import { startFilmSandbox } from './film';

class StubElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly children: StubElement[] = [];
  readonly listeners = new Map<string, Array<() => void>>();
  className = '';
  textContent = '';
  hidden = false;
  disabled = false;
  checked = false;
  type = '';

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: Array<StubElement | string>): void {
    for (const node of nodes) {
      if (typeof node !== 'string') this.children.push(node);
    }
  }

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) listener();
  }

  querySelector(selector: string): StubElement | null {
    const attrMatch = /^\[([^=\]]+)\]$/.exec(selector);
    for (const child of this.children) {
      if (attrMatch && child.attributes.has(attrMatch[1]!)) return child;
      if (selector.startsWith('.') && child.className === selector.slice(1)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function setupSandbox() {
  const body = new StubElement('body');
  vi.stubGlobal('document', {
    body,
    createElement: (tag: string) => new StubElement(tag),
  });
  vi.stubGlobal('window', {
    location: { search: '?sandbox=film' },
  });

  const audio = { dispose: vi.fn() };
  const player = {
    settings: { noFlash: false },
    stats: { fps: 60, misses: 0 },
    onFrame: null,
    load: vi.fn(() => Promise.resolve()),
    play: vi.fn(() => Promise.resolve()),
    hold: vi.fn(),
  };

  mocks.fetchLibrary.mockResolvedValue({ version: 1, assets: [] });
  mocks.generateFilm.mockReturnValue({
    seed: 'DREAM-8F72-A19C-37B2',
    length: 'short',
    duration: 37,
    shots: [],
    sounds: [],
    intrusions: [],
  } as unknown as DreamFilm);
  mocks.FilmPlayer.mockImplementation(function MockFilmPlayer() {
    return player;
  });
  mocks.unlockAudio.mockResolvedValue({});
  mocks.createAudioEngine.mockReturnValue(audio);

  return { body, audio, player };
}

describe('startFilmSandbox audio cleanup (#95)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('disposes audio and keeps gate hidden when player.play rejects', async () => {
    const { body, audio, player } = setupSandbox();
    player.play.mockRejectedValue(new Error('playback exploded'));

    await startFilmSandbox({} as HTMLCanvasElement);
    const gate = body.querySelector('.film-gate')!;
    const sleep = gate.querySelector('.film-gate-sleep')!;

    sleep.click();
    await flush();

    expect(mocks.createAudioEngine).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledWith(0.5);
    expect(gate.hidden).toBe(true);
    const alert = body.querySelector('[data-sandbox-error]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('playback exploded');
  });

  it('disposes audio with fade and shows the gate again when player.play completes', async () => {
    const { body, audio } = setupSandbox();

    await startFilmSandbox({} as HTMLCanvasElement);
    const gate = body.querySelector('.film-gate')!;
    const sleep = gate.querySelector('.film-gate-sleep')!;

    sleep.click();
    await flush();

    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(audio.dispose).toHaveBeenCalledWith(2);
    expect(gate.hidden).toBe(false);
    expect(body.querySelector('[data-sandbox-error]')).toBeNull();
  });
});

describe('startFilmSandbox gate (D-045)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('promises no flashes and no scares', async () => {
    expect(FLASH_WARNING).toContain('ни вспышек, ни скримеров');
    expect(NO_FLASH_LABEL).toBe('Без вспышек и скримеров');
  });

  it('warns and names the switch exactly like the main app', async () => {
    const { body } = setupSandbox();
    await startFilmSandbox({} as HTMLCanvasElement);
    const gate = body.querySelector('.film-gate')!;
    expect(gate.querySelector('.film-gate-warning')!.textContent).toBe(FLASH_WARNING);
    const option = gate.querySelector('.film-gate-option')!;
    expect(option.children.some((child) => child.textContent === NO_FLASH_LABEL)).toBe(true);
  });
});
