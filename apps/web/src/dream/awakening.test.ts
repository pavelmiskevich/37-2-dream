import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine, SampleId, SoundEvent } from '../audio';
import { createAwakening, type AwakeningOptions } from './awakening';
import { WAKING } from './waking';

interface FakeStyle {
  opacity: string;
}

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
  hidden = false;
  readonly style: FakeStyle = { opacity: '' };
  readonly classList = new FakeClassList();
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  readonly listeners = new Map<string, Array<() => void>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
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
}

class FakeImage extends FakeElement {
  alt = '';
  decoding = '';
  src = '';

  constructor() {
    super('img');
  }
}

interface RafHarness {
  readonly pendingCount: number;
  readonly scheduledIds: readonly number[];
  readonly cancelledIds: readonly number[];
  readonly requestCount: number;
  step(nowMs: number): void;
}

function installDomAndRaf() {
  const root = new FakeElement('body');
  const created: FakeElement[] = [];
  const pending = new Map<number, FrameRequestCallback>();
  const scheduledIds: number[] = [];
  const cancelledIds: number[] = [];
  let nextId = 1;
  let requestCount = 0;

  vi.stubGlobal('document', {
    body: root,
    createElement(tag: string) {
      const element = new FakeElement(tag);
      created.push(element);
      return element;
    },
  });
  vi.stubGlobal('Image', FakeImage);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    requestCount++;
    const id = nextId++;
    pending.set(id, callback);
    scheduledIds.push(id);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    cancelledIds.push(id);
    pending.delete(id);
  });

  const raf: RafHarness = {
    get pendingCount() {
      return pending.size;
    },
    get scheduledIds() {
      return scheduledIds;
    },
    get cancelledIds() {
      return cancelledIds;
    },
    get requestCount() {
      return requestCount;
    },
    step(nowMs: number) {
      const entry = pending.entries().next();
      if (entry.done) throw new Error('No animation frame is scheduled');
      const [id, callback] = entry.value;
      pending.delete(id);
      callback(nowMs);
    },
  };

  const findByClass = (className: string): FakeElement => {
    const found = created.find((element) => element.className === className);
    if (!found) throw new Error(`Element .${className} was not created`);
    return found;
  };

  return { root, created, raf, findByClass };
}

interface FakeAudioOverrides {
  seed?: string;
  handle?: (event: SoundEvent) => void;
  hasSample?: (sample: SampleId) => boolean;
}

function createFakeAudio(overrides: FakeAudioOverrides = {}) {
  const events: SoundEvent[] = [];
  const audio = {
    context: {} as BaseAudioContext,
    seed: overrides.seed ?? 'DREAM-8F72-A19C-37B2',
    profile: {} as AudioEngine['profile'],
    handle(event: SoundEvent) {
      events.push(event);
      overrides.handle?.(event);
    },
    isPlaying: () => false,
    hasSample: (sample: SampleId) => overrides.hasSample?.(sample) ?? false,
    layerOf: () => null,
    soundVolumeOf: () => 0,
    layerGains: () => ({ ambient: 0, location: 0, tension: 0, stinger: 0 }),
    dispose: () => {},
  } as unknown as AudioEngine;
  return { audio, events };
}

function baseOptions(audio?: AudioEngine | null): AwakeningOptions {
  return {
    reason: 'tea_brought',
    temperature: 36.9,
    frameUrl: null,
    audio,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createAwakening', () => {
  it('rejects run(), stops the loop and removes the element when audio.handle throws on the first audio event (#167)', async () => {
    const { root, raf } = installDomAndRaf();
    const boom = new Error('audio boom');
    let handleCalls = 0;
    const { audio } = createFakeAudio({
      handle() {
        handleCalls++;
        throw boom;
      },
    });
    const awakening = createAwakening(baseOptions(audio), root as unknown as HTMLElement);
    expect(root.children).toContain(awakening.element as unknown as FakeElement);

    const runPromise = awakening.run();
    expect(raf.requestCount).toBe(1);

    // Frame 1 establishes lastMs with dt = 0; dueWakingCues is [from, to), so at: 0 cues fire once time > 0.
    raf.step(0);
    expect(handleCalls).toBe(0);
    expect(raf.requestCount).toBe(2);
    const throwingFrameId = raf.scheduledIds[1];
    expect(throwingFrameId).toBeDefined();

    raf.step(16);

    await expect(runPromise).rejects.toBe(boom);
    expect(handleCalls).toBe(1);
    expect(raf.requestCount).toBe(2);
    expect(raf.pendingCount).toBe(0);
    expect(raf.cancelledIds).toContain(throwingFrameId);
    expect(root.children).toEqual([]);

    // Follow-up lifecycle calls after an error stay harmless.
    awakening.resume();
    awakening.dispose();
    expect(raf.requestCount).toBe(2);
    expect(raf.pendingCount).toBe(0);
  });

  it('rejects run() and cleans up when drawing throws inside a frame', async () => {
    const { root, raf, findByClass } = installDomAndRaf();
    const drawError = new Error('draw boom');
    const awakening = createAwakening(baseOptions(null), root as unknown as HTMLElement);
    const room = findByClass('awakening__room');
    let failOnDraw = false;
    let opacity = '';
    Object.defineProperty(room.style, 'opacity', {
      configurable: true,
      get: () => opacity,
      set: (value: string) => {
        if (failOnDraw) throw drawError;
        opacity = value;
      },
    });

    const runPromise = awakening.run();
    expect(raf.requestCount).toBe(1);
    failOnDraw = true;

    raf.step(0);

    await expect(runPromise).rejects.toBe(drawError);
    expect(raf.requestCount).toBe(1);
    expect(raf.pendingCount).toBe(0);
    expect(root.children).toEqual([]);
  });

  it('rejects run() and cleans up when audio.hasSample throws synchronously on start', async () => {
    const { root, raf } = installDomAndRaf();
    const startError = new Error('sample check boom');
    const { audio } = createFakeAudio({
      hasSample() {
        throw startError;
      },
    });
    const awakening = createAwakening(baseOptions(audio), root as unknown as HTMLElement);

    const runPromise = awakening.run();

    await expect(runPromise).rejects.toBe(startError);
    expect(raf.requestCount).toBe(0);
    expect(raf.pendingCount).toBe(0);
    expect(root.children).toEqual([]);
  });

  it('rejects run() and cleans up when drawing throws synchronously on start', async () => {
    const { root, raf, findByClass } = installDomAndRaf();
    const drawStartError = new Error('initial draw boom');
    const awakening = createAwakening(baseOptions(null), root as unknown as HTMLElement);
    const room = findByClass('awakening__room');
    Object.defineProperty(room.style, 'opacity', {
      configurable: true,
      get: () => '',
      set: () => {
        throw drawStartError;
      },
    });

    const runPromise = awakening.run();

    await expect(runPromise).rejects.toBe(drawStartError);
    expect(raf.requestCount).toBe(0);
    expect(raf.pendingCount).toBe(0);
    expect(root.children).toEqual([]);
  });

  it('resolves once when the awakening reaches its end and keeps the element until dispose()', async () => {
    const { root, raf } = installDomAndRaf();
    const { audio, events } = createFakeAudio();
    const awakening = createAwakening(baseOptions(audio), root as unknown as HTMLElement);

    let resolvedCount = 0;
    const runPromise = awakening.run().then(() => {
      resolvedCount++;
    });

    let nowMs = 0;
    while (raf.pendingCount > 0 && nowMs <= (WAKING.end + 5) * 1000) {
      raf.step(nowMs);
      nowMs += 250;
    }

    await runPromise;
    expect(resolvedCount).toBe(1);
    expect(raf.pendingCount).toBe(0);
    expect(events.length).toBeGreaterThan(0);
    expect(root.children).toContain(awakening.element as unknown as FakeElement);

    awakening.dispose();
    expect(root.children).toEqual([]);
    expect(resolvedCount).toBe(1);
  });

  it('stops and resumes frames on pause()/resume(), and resets dt across the pause', async () => {
    const { root, raf, findByClass } = installDomAndRaf();
    const awakening = createAwakening(baseOptions(null), root as unknown as HTMLElement);
    const room = findByClass('awakening__room');

    const runPromise = awakening.run();
    raf.step(0);
    raf.step(200);
    const opacityBeforePause = room.style.opacity;

    awakening.pause();
    expect(raf.pendingCount).toBe(0);

    // Calling resume while paused schedules a new frame; a large timestamp jump yields dt = 0.
    awakening.resume();
    expect(raf.pendingCount).toBe(1);
    raf.step(10_000);
    expect(room.style.opacity).toBe(opacityBeforePause);

    // Dispose cancels the scheduled frame, resolves run(), removes the element and blocks resume().
    const pendingId = raf.scheduledIds[raf.scheduledIds.length - 1];
    awakening.dispose();
    await runPromise;

    expect(raf.cancelledIds).toContain(pendingId);
    expect(raf.pendingCount).toBe(0);
    expect(root.children).toEqual([]);

    const requestsAfterDispose = raf.requestCount;
    awakening.resume();
    expect(raf.requestCount).toBe(requestsAfterDispose);
  });

  it('satisfies the outer try/finally error contract used by apps/web/src/dream/index.ts', async () => {
    const { root, raf } = installDomAndRaf();
    const boom = new Error('awakening failed');
    const { audio } = createFakeAudio({
      handle() {
        throw boom;
      },
    });
    const awakening = createAwakening(baseOptions(audio), root as unknown as HTMLElement);

    let journalShown = false;
    let disposed = false;
    let brokenError: unknown = null;

    const flow = (async () => {
      try {
        await awakening.run();
        journalShown = true;
      } finally {
        awakening.dispose();
        disposed = true;
      }
    })().catch((error: unknown) => {
      brokenError = error;
    });

    raf.step(0);
    raf.step(16);
    await flow;

    expect(brokenError).toBe(boom);
    expect(journalShown).toBe(false);
    expect(disposed).toBe(true);
    expect(root.children).toEqual([]);
    expect(raf.pendingCount).toBe(0);
  });
});
