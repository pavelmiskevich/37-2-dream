import type { LibraryAsset, LibraryManifest } from '@dream/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssetCache, IMAGE_TIMEOUT_MS, type LoadedAsset } from './assets';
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
 * A DOM-free image loader for tests: urls holding one of `late` answer only
 * after `IMAGE_TIMEOUT_MS` (a response that hangs past the deadline), urls
 * holding one of `refuses` answer with an error at once, everything else
 * answers at once. Counts the calls per url.
 */
function fakeLoader(options: { late?: readonly string[]; refuses?: readonly string[] } = {}) {
  const calls = new Map<string, number>();
  const loadImage = (url: string): Promise<HTMLImageElement> => {
    calls.set(url, (calls.get(url) ?? 0) + 1);
    if (options.late?.some((part) => url.includes(part))) {
      return new Promise((resolve) => setTimeout(() => resolve(fakeImage), IMAGE_TIMEOUT_MS + 1000));
    }
    if (options.refuses?.some((part) => url.includes(part))) return Promise.reject(new Error(`No image at ${url}`));
    return Promise.resolve(fakeImage);
  };
  return { loadImage, calls: (url: string) => calls.get(url) ?? 0 };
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

describe('AssetCache with a capped image wait (#176)', () => {
  afterEach(() => vi.useRealTimers());

  it('serves a still whose depth map request hangs, playing it flat', async () => {
    fakeClock();
    const loader = fakeLoader({ late: ['depth/'] });
    const cache = new AssetCache(library(still('yard', { depth: true })), '/library/', undefined, loader.loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS);

    expect(yard.current).toBeDefined();
    expect(yard.current!.depth).toBeNull();
    expect(cache.get('yard')).toBe(yard.current);
  });

  it('gives up on a still image that hangs instead of waiting forever', async () => {
    fakeClock();
    const loader = fakeLoader({ late: ['stills/'] });
    const cache = new AssetCache(library(still('yard')), '/library/', undefined, loader.loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS);

    expect(yard.current).toBeNull();
    expect(cache.get('yard')).toBeUndefined();
  });

  it('ignores a still image that arrives after the timeout', async () => {
    fakeClock();
    const loader = fakeLoader({ late: ['stills/'] });
    const cache = new AssetCache(library(still('yard')), '/library/', undefined, loader.loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS + 1000);

    expect(yard.current).toBeNull();
    expect(cache.get('yard')).toBeUndefined();
    expect(loader.calls('/library/stills/yard.webp')).toBe(1);
  });

  it('ignores a depth map that arrives after the timeout; the shot stays flat', async () => {
    fakeClock();
    const loader = fakeLoader({ late: ['depth/'] });
    const cache = new AssetCache(library(still('yard', { depth: true })), '/library/', undefined, loader.loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS + 1000);

    expect(yard.current!.depth).toBeNull();
    expect(cache.get('yard')!.depth).toBeNull();
    expect(loader.calls('/library/depth/yard.png')).toBe(1);
  });

  it('asks a timed-out image again once the retry pause is over', async () => {
    fakeClock();
    let tries = 0;
    const loadImage = (url: string): Promise<HTMLImageElement> => {
      if (!url.includes('stills/')) return Promise.resolve(fakeImage);
      tries++;
      return tries === 1 ? new Promise<HTMLImageElement>(() => {}) : Promise.resolve(fakeImage);
    };
    const cache = new AssetCache(library(still('yard')), '/library/', undefined, loadImage);
    const yard = request(cache, 'yard');

    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS);
    expect(yard.current).toBeNull();

    // Asked again while the pause after a failure lasts: null at once, no new fetch.
    expect(await cache.request('yard')).toBeNull();
    expect(tries).toBe(1);

    // Once the pause is over the file is fetched anew.
    await vi.advanceTimersByTimeAsync(LOAD_RETRY_MS);
    const again = await cache.request('yard');
    expect(again).not.toBeNull();
    expect(tries).toBe(2);
    expect(cache.get('yard')).toBe(again);
  });

  it('serves a still flat when its depth map is refused (#81)', async () => {
    const loader = fakeLoader({ refuses: ['depth/'] });
    const cache = new AssetCache(library(still('yard', { depth: true })), '/library/', undefined, loader.loadImage);

    const yard = await cache.request('yard');

    expect(yard).not.toBeNull();
    expect(yard!.depth).toBeNull();
    expect(cache.get('yard')).toBe(yard);
  });
});
