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

function setupSandbox(search = '?sandbox=film') {
  const body = new StubElement('body');
  const docListeners = new Map<string, Array<() => void>>();
  const doc = {
    body,
    createElement: (tag: string) => new StubElement(tag),
    hidden: false,
    addEventListener: (type: string, listener: () => void) => {
      docListeners.set(type, [...(docListeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: () => void) => {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((fn) => fn !== listener));
    },
  };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', {
    location: { search },
  });

  // The order sound and picture were held and released in: for #219 it matters
  // not only that both stop together, but that the sound clock runs again
  // before the player is allowed to move.
  const order: string[] = [];
  const context = {
    state: 'running',
    suspend: vi.fn(() => {
      order.push('suspend');
      context.state = 'suspended';
      return Promise.resolve();
    }),
    resume: vi.fn(() => {
      order.push('context');
      context.state = 'running';
      return Promise.resolve();
    }),
  };
  const audio = { dispose: vi.fn() };
  const player = {
    settings: { noFlash: false },
    stats: { fps: 60, misses: 0 },
    onFrame: null,
    load: vi.fn(() => Promise.resolve()),
    play: vi.fn(() => Promise.resolve()),
    hold: vi.fn(),
    pause: vi.fn(() => order.push('pause')),
    resume: vi.fn(() => order.push('player')),
    stop: vi.fn<() => void>(),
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
  mocks.unlockAudio.mockResolvedValue(context);
  mocks.createAudioEngine.mockReturnValue(audio);

  /** Hides or shows the tab the way a browser does: the state first, then the event. */
  const setHidden = (hidden: boolean) => {
    doc.hidden = hidden;
    for (const listener of docListeners.get('visibilitychange') ?? []) listener();
  };

  return { body, audio, context, order, player, setHidden };
}

describe('startFilmSandbox hidden tab (#219)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('holds sound and picture together when the tab hides and goes on in order when it shows', async () => {
    const { body, player, order, setHidden } = setupSandbox();
    player.play.mockReturnValue(new Promise<void>(() => {}));

    await startFilmSandbox({} as HTMLCanvasElement);
    const sleep = body.querySelector('.film-gate-sleep')!;
    sleep.click();
    await flush();
    expect(player.play).toHaveBeenCalledTimes(1);

    setHidden(true);
    // Both stop on the hide event: a browser stops the animation loop anyway,
    // and an unsuspended audio clock would run ahead a minute and dump all
    // skipped cues at once on return.
    expect(order).toEqual(['pause', 'suspend']);

    setHidden(false);
    await flush();
    // The sound context goes first, the film only after it: the player must
    // not advance a frame before its clock runs again.
    expect(order).toEqual(['pause', 'suspend', 'context', 'player']);
    expect(player.resume).toHaveBeenCalledTimes(1);
  });

  it('keeps the gate hidden when stop resolves playback after an audio resume failure', async () => {
    const { body, player, context, audio, setHidden } = setupSandbox();
    player.play.mockImplementation(() => new Promise<void>((resolve) => {
      player.stop.mockImplementation(() => resolve());
    }));
    context.resume.mockRejectedValueOnce(new Error('resume rejected'));
    await startFilmSandbox({} as HTMLCanvasElement);
    const sleep = body.querySelector('.film-gate-sleep')!;
    sleep.click();
    await flush();
    setHidden(true);
    setHidden(false);
    await flush();
    expect(player.stop).toHaveBeenCalledOnce();
    expect(player.resume).not.toHaveBeenCalled();
    expect(body.querySelector('[data-sandbox-error]')?.textContent).toContain('resume rejected');
    expect(body.querySelector('.film-gate')!.hidden).toBe(true);
    expect(sleep.textContent).not.toBe('Уснуть снова');
    expect(audio.dispose).toHaveBeenCalledWith(0.5);
  });

  it('starts paused when hidden during unlock and ignores a stale resume', async () => {
    const { body, player, order, setHidden } = setupSandbox();
    player.play.mockReturnValue(new Promise<void>(() => {}));
    await startFilmSandbox({} as HTMLCanvasElement);
    body.querySelector('.film-gate-sleep')!.click();
    setHidden(true);
    await flush();
    expect(order).toEqual(['pause', 'suspend']);
    setHidden(false);
    setHidden(true);
    await flush();
    expect(player.resume).not.toHaveBeenCalled();
    setHidden(false);
    await flush();
    expect(player.resume).toHaveBeenCalledTimes(1);
  });

  it('holds a silent autoplay run by picture alone', async () => {
    const { player, order, setHidden } = setupSandbox('?sandbox=film&autoplay=1');
    player.play.mockReturnValue(new Promise<void>(() => {}));

    await startFilmSandbox({} as HTMLCanvasElement);
    expect(player.play).toHaveBeenCalledTimes(1);

    setHidden(true);
    expect(order).toEqual(['pause']);
    setHidden(false);
    await flush();
    expect(order).toEqual(['pause', 'player']);
  });

  it('does nothing when the tab hides with no run on screen', async () => {
    const { order, player, setHidden } = setupSandbox();

    await startFilmSandbox({} as HTMLCanvasElement);
    setHidden(true);
    setHidden(false);
    await flush();

    expect(order).toEqual([]);
    expect(player.play).not.toHaveBeenCalled();
  });
});

describe('startFilmSandbox audio cleanup (#95)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('waits for the opening texture at t on replay and ignores repeated clicks', async () => {
    const { body, player } = setupSandbox();
    window.location.search = '?sandbox=film&t=12.5';
    await startFilmSandbox({} as HTMLCanvasElement);
    const sleep = body.querySelector('.film-gate-sleep')!;
    sleep.click();
    await flush();
    let ready!: () => void;
    player.load.mockReturnValueOnce(new Promise<void>((resolve) => { ready = resolve; }));
    sleep.click();
    sleep.click();
    await flush();
    expect(sleep.disabled).toBe(true);
    expect(player.load).toHaveBeenCalledTimes(2);
    expect(player.load).toHaveBeenLastCalledWith(expect.anything(), 12.5);
    expect(mocks.unlockAudio).toHaveBeenCalledTimes(2);
    expect(mocks.createAudioEngine).toHaveBeenCalledTimes(1);
    expect(player.play).toHaveBeenCalledTimes(1);
    ready();
    await flush();
    expect(player.play).toHaveBeenCalledTimes(2);
    expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ from: 12.5 }));
    expect(sleep.disabled).toBe(false);
  });

  it('shows the sandbox error without starting sound when the replay load fails', async () => {
    const { body, player } = setupSandbox();
    await startFilmSandbox({} as HTMLCanvasElement);
    const sleep = body.querySelector('.film-gate-sleep')!;
    sleep.click();
    await flush();
    player.load.mockRejectedValueOnce(new Error('missing opening shot'));
    sleep.click();
    await flush();
    expect(body.querySelector('[data-sandbox-error]')?.textContent).toContain('missing opening shot');
    expect(body.querySelector('.film-gate')!.hidden).toBe(true);
    expect(sleep.disabled).toBe(true);
    expect(mocks.createAudioEngine).toHaveBeenCalledTimes(1);
    expect(player.play).toHaveBeenCalledTimes(1);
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
