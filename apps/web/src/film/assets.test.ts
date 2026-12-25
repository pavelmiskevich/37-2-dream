import type { LibraryAsset, LibraryManifest } from '@dream/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssetCache, DEPTH_TIMEOUT_MS, IMAGE_TIMEOUT_MS, IMAGE_WAIT_MS, type LoadedAsset } from './assets';
import { LOAD_RETRY_MS } from './loads';

/** A still; with a depth map when `depth` is set. */
function still(id: string, opts: { depth?: boolean } = {}): LibraryAsset {
  return {
    id,
    kind: 'still',
    file: `stills/${id}.webp`,
    ...(opts.depth ? { depth: `depth/${id}.png` } : {}),
    width: 4,
    height: 3,
    tags: { location: 'yard', motifs: ['swing'], people: 'none', mood: 'calm', time: 'night' },
    generation: { model: 'test', license: 'Apache-2.0', prompt: 'test', seed: 1, source: 'test' },
  };
}

function library(...assets: readonly LibraryAsset[]): LibraryManifest {
  return { version: 1, assets };
}

const fakeImage = { naturalWidth: 4, naturalHeight: 3 } as unknown as HTMLImageElement;

/**
 * A DOM-free image loader for tests: urls holding one of `late` answer only after
 * `IMAGE_WAIT_MS + 1000` (a response that is slow but alive), urls holding one of
 * `never` never answer at all (the request that stays open, #176), urls holding one of
 * `refuses` answer with an error at once, everything else answers at once. Counts the
 * calls per url and remembers the signal each attempt was handed.
 */
function fakeLoader(options: { late?: readonly string[]; never?: readonly string[]; refuses?: readonly string[] } = {}) {
  const counts = new Map<string, number>();
  const signals = new Map<string, AbortSignal[]>();
  const loadImage = (url: string, signal?: AbortSignal): Promise<HTMLImageElement> => {
    counts.set(url, (counts.get(url) ?? 0) + 1);
    if (signal) signals.set(url, [...(signals.get(url) ?? []), signal]);
    if (options.never?.some((part) => url.includes(part))) return new Promise<HTMLImageElement>(() => {});
    if (options.late?.some((part) => url.includes(part))) {
      // Slower than the wait for a caller, but alive and inside the hard cap.
      return new Promise((resolve) => setTimeout(() => resolve(fakeImage), IMAGE_WAIT_MS + 1000));
    }
    if (options.refuses?.some((part) => url.includes(part))) return Promise.reject(new Error(`No image at ${url}`));
    return Promise.resolve(fakeImage);
  };
  return {
    loadImage,
    calls: (url: string) => counts.get(url) ?? 0,
    /** How many urls holding one of `parts` were asked for at all. */
    asks: (...parts: string[]) => [...counts.keys()].filter((url) => parts.some((part) => url.includes(part))).length,
    /** The signal the first attempt of a url holding `part` was handed. */
    signal: (part: string): AbortSignal | undefined => [...signals].find(([url]) => url.includes(part))?.[1][0],
  };
}

/** Timers and `performance.now` (the clock of the retry pause) advance together. */
function fakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
}

/** Requests `id` without waiting; the result appears in `settled` when it settles. */
function request(cache: AssetCache, id: string) {
  const settled: { current: LoadedAsset | null | undefined } = { current: undefined };
  void cache.request(id).then((loaded) => {
    settled.current = loaded;
  });
  return settled;
}

/** Warnings whose first line matches; the film must not fill the console with its own waiting. */
function warnings(warn: { mock: { calls: unknown[][] } }, text: string): string[] {
  return warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(text));
}

describe('AssetCache with a capped image wait (#176)', () => {
  afterEach(() => vi.useRealTimers());

  it('serves a still whose depth map hangs, playing it flat', async () => {
    fakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const loader = fakeLoader({ late: ['depth/'] });
      const cache = new AssetCache(library(still('yard', { depth: true })), '/library/', undefined, loader.loadImage);
      const yard = request(cache, 'yard');

      await vi.advanceTimersByTimeAsync(DEPTH_TIMEOUT_MS);

      // The depth map is optional, so it is given much less time than the picture:
      // the shot is served on time, without depth, instead of arriving late.
      expect(DEPTH_TIMEOUT_MS).toBeLessThan(IMAGE_WAIT_MS);
      expect(yard.current).toBeDefined();
      expect(yard.current!.depth).toBeNull();
      expect(cache.get('yard')).toBe(yard.current);
      expect(loader.calls('/library/depth/yard.png')).toBe(1);
      expect(warnings(warn, 'Depth map')).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('answers "not yet" when the wait runs out, and still shows the picture that arrives late', async () => {
    fakeClock();
    const loader = fakeLoader({ late: ['stills/'] });
    const cache = new AssetCache(library(still('yard')), '/library/', undefined, loader.loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_WAIT_MS);

    expect(yard.current).toBeNull();
    expect(cache.get('yard')).toBeUndefined();
    // Waiting is not giving up: the download is still on its way, unfetched a second time.
    expect(loader.signal('stills/')?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(IMAGE_WAIT_MS + 1010);

    expect(cache.get('yard')?.asset.id).toBe('yard');
    expect(loader.calls('/library/stills/yard.webp')).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts off a download that stops answering and drops the browser request with it', async () => {
    class HangingImage {
      static last: HangingImage | undefined;
      decoding = '';
      crossOrigin = '';
      src = '';

      constructor() {
        HangingImage.last = this;
      }

      decode(): Promise<void> {
        return new Promise<void>(() => {});
      }
    }

    fakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('Image', HangingImage);
    try {
      const cache = new AssetCache(library(still('yard')), '/library/');
      const yard = request(cache, 'yard');

      expect(HangingImage.last?.src).toBe('/library/stills/yard.webp');
      await vi.advanceTimersByTimeAsync(IMAGE_WAIT_MS);

      // Only the wait ran out: the film is free to go on, the download is still alive.
      expect(yard.current).toBeNull();
      expect(HangingImage.last?.src).toBe('/library/stills/yard.webp');

      await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS - IMAGE_WAIT_MS);

      // The hard cap of one download: src is cleared, which tells the browser to drop it.
      expect(HangingImage.last?.src).toBe('');
      expect(vi.getTimerCount()).toBe(0);
      expect(warnings(warn, 'is not available')).toHaveLength(1);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('clears the deadline when the image loader throws at once', async () => {
    fakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cache = new AssetCache(library(still('yard')), '/library/', undefined, () => {
        throw new Error('No image');
      });

      expect(await cache.request('yard')).toBeNull();
      // A loader that throws before it can be waited for leaves no deadline behind.
      expect(vi.getTimerCount()).toBe(0);
      expect(warnings(warn, 'is not available')).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('asks for a stuck picture again once its download is cut off and the retry pause is over', async () => {
    fakeClock();
    let tries = 0;
    const loadImage = (url: string): Promise<HTMLImageElement> => {
      if (!url.includes('stills/')) return Promise.resolve(fakeImage);
      tries++;
      return tries === 1 ? new Promise<HTMLImageElement>(() => {}) : Promise.resolve(fakeImage);
    };
    const cache = new AssetCache(library(still('yard')), '/library/', undefined, loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_WAIT_MS);
    expect(yard.current).toBeNull();

    // Asked again while the first download is still alive: it waits for the same
    // download and does not fetch the file a second time.
    const whileAlive = request(cache, 'yard');
    await vi.advanceTimersByTimeAsync(0);
    expect(whileAlive.current).toBeUndefined();
    expect(tries).toBe(1);

    // The hard cap cuts the stuck download; the pause after a failure starts.
    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS - IMAGE_WAIT_MS);
    expect(whileAlive.current).toBeNull();
    expect(tries).toBe(1);

    const duringPause = request(cache, 'yard');
    await vi.advanceTimersByTimeAsync(0);
    expect(duringPause.current).toBeNull();
    expect(tries).toBe(1);

    await vi.advanceTimersByTimeAsync(LOAD_RETRY_MS);
    const again = request(cache, 'yard');
    await vi.advanceTimersByTimeAsync(0);
    expect(again.current).not.toBeNull();
    expect(tries).toBe(2);
    expect(cache.get('yard')).toBe(again.current);
  });

  it('serves a still flat when its depth map is refused (#81)', async () => {
    const loader = fakeLoader({ refuses: ['depth/'] });
    const cache = new AssetCache(library(still('yard', { depth: true })), '/library/', undefined, loader.loadImage);

    const yard = await cache.request('yard');

    expect(yard).not.toBeNull();
    expect(yard!.depth).toBeNull();
    expect(cache.get('yard')).toBe(yard);
  });

  it('plays a shot flat when its depth map hangs, without a second fetch', async () => {
    fakeClock();
    const loader = fakeLoader({ late: ['depth/'] });
    const cache = new AssetCache(library(still('yard', { depth: true })), '/library/', undefined, loader.loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS + 1000);

    // The depth map that came after its own deadline is not grafted onto the shot.
    expect(yard.current!.depth).toBeNull();
    expect(cache.get('yard')!.depth).toBeNull();
    expect(loader.calls('/library/depth/yard.png')).toBe(1);
  });

  it('drops a hanging still that leaves the window instead of waiting it out', async () => {
    fakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const loader = fakeLoader({ never: ['stills/'] });
      const cache = new AssetCache(library(still('yard')), '/library/', undefined, loader.loadImage);
      cache.keep(['yard']);
      const yard = request(cache, 'yard');

      await vi.advanceTimersByTimeAsync(0);
      cache.keep([]);
      await vi.advanceTimersByTimeAsync(0);

      expect(yard.current).toBeNull();
      expect(loader.signal('stills/')?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      // A shot the window called back is not a failure and is not worth a warning.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('drops a hanging still when the cache is disposed, without a warning', async () => {
    fakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const loader = fakeLoader({ never: ['stills/'] });
      const cache = new AssetCache(library(still('yard')), '/library/', undefined, loader.loadImage);
      const yard = request(cache, 'yard');

      await vi.advanceTimersByTimeAsync(0);
      cache.dispose();
      await vi.advanceTimersByTimeAsync(0);

      expect(yard.current).toBeNull();
      expect(loader.signal('stills/')?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('drops a hanging depth map when the frame itself fails', async () => {
    fakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const loader = fakeLoader({ refuses: ['stills/'], never: ['depth/'] });
      const cache = new AssetCache(library(still('yard', { depth: true })), '/library/', undefined, loader.loadImage);
      const yard = request(cache, 'yard');

      await vi.advanceTimersByTimeAsync(0);

      // One half of the still failed, so the other is not left waiting for its deadline.
      expect(yard.current).toBeNull();
      expect(loader.asks('depth/')).toBe(1);
      expect(loader.signal('depth/')?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(warnings(warn, 'Depth map')).toHaveLength(0);
      expect(warnings(warn, 'is not available')).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('uses the aspect the manifest promised when the decoded image reports no size', async () => {
    fakeClock();
    const blank = { naturalWidth: 0, naturalHeight: 0 } as unknown as HTMLImageElement;
    const cache = new AssetCache(library(still('yard')), '/library/', undefined, () => Promise.resolve(blank));

    const yard = await cache.request('yard');

    expect(yard?.aspect).toBeCloseTo(4 / 3);
  });

  it('does not pile up wait timers when warmed on every frame while loading', () => {
    fakeClock();
    const loader = fakeLoader({ never: ['stills/'] });
    const cache = new AssetCache(library(still('yard')), '/library/', undefined, loader.loadImage);

    cache.warm('yard');
    const baseline = vi.getTimerCount();
    expect(baseline).toBe(1);

    for (let frame = 0; frame < 120; frame++) cache.warm('yard');

    expect(vi.getTimerCount()).toBe(baseline);
    expect(loader.calls('/library/stills/yard.webp')).toBe(1);

    cache.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
